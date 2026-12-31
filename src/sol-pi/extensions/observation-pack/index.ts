/*
 * SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
 * SPDX-License-Identifier: MIT
 */
/**
 * ObservationPack - keep large tool results reachable without replaying them.
 *
 * A large tool result is sent in full for its first few provider requests, then
 * replaced with a short, stable placeholder for every later request. The
 * original bytes are archived by observation id outside the provider context,
 * and the agent pulls exact pages back with the registered `obs_recall` tool.
 *
 * The mechanism never edits stored history. It rewrites only at the projection
 * layer (`pi.on("context")`), so the stored session stays intact and recall
 * keeps working after native compaction or a session resume. Pi hands context
 * handlers a structured clone of the conversation, and the placeholder replaces
 * the content of that clone's message objects in place: since Pi 0.87 a handler
 * that returns different message objects makes Pi collapse every
 * mid-conversation system message (prompt and tool-declaration deltas) into one
 * leading system message, which breaks the provider's cached prefix on every
 * later request. Pi 0.84 sends the edited clone too, so the handler returns
 * nothing on every version.
 *
 * Storage lives under the active Pi session directory.
 */

import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { runtimeRoot } from "../../runtime-paths.ts";
import { formatSavingsCount, renderSolPiTool, showSolPiSavings } from "../../tui.ts";
import { createLedger, type Ledger } from "./ledger.ts";
import {
	countLines,
	createObservation,
	ensureStored,
	estimateTokens,
	FULL_SENDS,
	isObservationId,
	isPureTextResult,
	observationPath,
	placeholderFor,
	type RecallChunk,
	readRecallChunk,
	searchRecall,
} from "./observation.ts";
import { MAX_QUERY_BYTES } from "./search.ts";

const RECALL_MAX_BYTES = 16 * 1024;
const RECALL_MAX_LINES = 400;
const RECALL_HEADER_RESERVE_BYTES = 512;
const RECALL_HEADER_LINES = 2;

const RECALL_LIMITS = {
	maxBytes: RECALL_MAX_BYTES - RECALL_HEADER_RESERVE_BYTES,
	maxLines: RECALL_MAX_LINES - RECALL_HEADER_LINES,
};

export interface ObservationPackOptions {
	/**
	 * Replace large tool results in the `context` projection after FULL_SENDS requests (default).
	 * Live Compact turns this off and decides replacements itself from context pressure. With it
	 * off this extension neither replaces nor archives; Live Compact archives each result (through
	 * `createObservation` and `ensureStored`) before it emits a card naming its id, so `obs_recall`
	 * keeps working.
	 */
	readonly legacyProjection?: boolean;
}

function isMissing(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/**
 * Re-archive observation `id` from the raw tool result on the current branch.
 * The id covers tool name, call id, and content hash, so a match is the same
 * payload; `ensureStored` verifies any existing object byte for byte.
 */
async function rebuildFromBranch(ctx: ExtensionContext, root: string, id: string, signal?: AbortSignal): Promise<boolean> {
	signal?.throwIfAborted();
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
		const message = entry.message;
		if (!Array.isArray(message.content) || !isPureTextResult(message)) continue;
		const observation = createObservation(message, root, 0);
		if (observation?.id !== id) continue;
		await ensureStored(observation);
		return true;
	}
	return false;
}

export function createObservationPackExtension(options: ObservationPackOptions = {}): ExtensionFactory {
	return (pi: ExtensionAPI) => {
		const sentCounts = new Map<string, number>();
		const ledgers = new Map<string, Ledger>();
		const ledgerFor = (ctx: ExtensionContext): Ledger => {
			const root = runtimeRoot(ctx);
			let ledger = ledgers.get(root);
			if (!ledger) {
				ledger = createLedger(join(root, "observation-pack", "ledger.jsonl"));
				ledgers.set(root, ledger);
			}
			return ledger;
		};

		pi.registerTool({
			name: "obs_recall",
			label: "Recall Observation",
			description: "Read a stored tool result by id and byte offset, or search it for literal text and get snippets with byte offsets.",
			promptSnippet: "Read or search a previously replaced large tool result",
			renderShell: "self",
			parameters: Type.Object({
				id: Type.String({ description: "Observation id from a placeholder" }),
				offset: Type.Optional(Type.Integer({ minimum: 0, description: "Byte offset, default 0" })),
				query: Type.Optional(Type.String({
					minLength: 1,
					maxLength: MAX_QUERY_BYTES,
					description: `Case-sensitive literal text, not regex (up to ${MAX_QUERY_BYTES} UTF-8 bytes). Omit to read raw bytes.`,
				})),
			}),
			async execute(_toolCallId, params, signal, _onUpdate, ctx) {
				if (!isObservationId(params.id)) throw new Error(`Unknown observation id: ${params.id}`);
				const offset = params.offset ?? 0;
				const root = runtimeRoot(ctx);
				const path = observationPath(root, params.id);
				const read = async () => {
					if (params.query === undefined) return readRecallChunk(path, offset, RECALL_LIMITS);
					const page = await searchRecall(path, params.query, offset, signal);
					return { ...page, bytes: Buffer.byteLength(page.text), lines: countLines(page.text) };
				};
				let chunk: RecallChunk & { matches?: number };
				try {
					chunk = await read();
				} catch (error) {
					if (!isMissing(error)) throw error;
					// A fork, clone, or moved session carries cards whose archive lives under another
					// session's runtime root. Rebuild the object from the unmodified branch history.
					if (!(await rebuildFromBranch(ctx, root, params.id, signal))) {
						throw new Error(`Unknown observation id: ${params.id}`);
					}
					chunk = await read();
				}
				const header = [
					`[obs_recall id=${params.id} offset=${offset} next_offset=${chunk.nextOffset} eof=${chunk.eof}]`,
					chunk.matches === undefined
						? `[chunk_bytes=${chunk.bytes} chunk_lines=${chunk.lines}; use next_offset to continue]`
						: `[matches=${chunk.matches}; byte offsets and JSON snippets; continue with same query and next_offset]`,
				].join("\n");
				const content = `${header}\n${chunk.text}`;
				if (Buffer.byteLength(content, "utf8") > RECALL_MAX_BYTES || countLines(content) > RECALL_MAX_LINES) {
					throw new Error("Recall output exceeded its hard limit");
				}
				const details = {
					id: params.id,
					offset,
					bytes: chunk.bytes,
					lines: chunk.lines,
					nextOffset: chunk.nextOffset,
					eof: chunk.eof,
					...(chunk.matches === undefined ? {} : { matches: chunk.matches }),
				};
				await ledgerFor(ctx)({ event: "recall", ...details });
				return {
					content: [{ type: "text", text: content }],
					details,
				};
			},
			renderCall(params, theme) {
				const offset = params.offset ?? 0;
				const verb = params.query === undefined ? "Recall" : "Search";
				const base = new Text(theme.fg("dim", `${verb} ${params.id} from byte ${offset}`), 0, 0);
				return renderSolPiTool(theme, "Observation Pack", "full observation replay avoided", base);
			},
			renderResult(result, { isPartial }, theme) {
				const details = result.details as { bytes?: number; lines?: number; matches?: number } | undefined;
				const summary = details?.matches === undefined
					? `Recalled ${details?.bytes ?? 0} bytes across ${details?.lines ?? 0} lines`
					: `Search matches on this page: ${details.matches}`;
				const base = new Text(
					theme.fg(isPartial ? "warning" : "dim", isPartial ? "Recalling the requested slice..." : summary),
					0,
					0,
				);
				return renderSolPiTool(theme, "Observation Pack", "full observation replay avoided", base);
			},
		});

		if (options.legacyProjection === false) return;
		pi.on("context", async (event, ctx: ExtensionContext) => {
			const root = runtimeRoot(ctx);
			// How many provider requests each message has already been part of,
			// counted by the assistant messages that follow it.
			const priorAssistantCounts = new Array<number>(event.messages.length);
			let assistantCount = 0;

			for (let index = event.messages.length - 1; index >= 0; index -= 1) {
				priorAssistantCounts[index] = assistantCount;
				if (event.messages[index]?.role === "assistant") assistantCount += 1;
			}

			const requestIndex = assistantCount + 1;
			for (let index = 0; index < event.messages.length; index += 1) {
				const message = event.messages[index];
				if (!message || !isPureTextResult(message)) continue;

				try {
					const observation = createObservation(message, root);
					if (!observation) continue;
					await ensureStored(observation);

					const sendCountKey = `${root}\0${observation.id}`;
					const previousSends = sentCounts.get(sendCountKey) ?? priorAssistantCounts[index] ?? 0;
					if (previousSends < FULL_SENDS) {
						await ledgerFor(ctx)({
							event: "full",
							id: observation.id,
							request: requestIndex,
							tool: observation.toolName,
							originalBytes: observation.bytes,
							originalLines: observation.lines,
							originalTokens: observation.tokens,
							contentHash: observation.contentHash,
						});
						sentCounts.set(sendCountKey, previousSends + 1);
						continue;
					}

					const placeholder = placeholderFor(observation);
					const placeholderTokens = estimateTokens(placeholder);
					const removedTokens = Math.max(0, observation.tokens - placeholderTokens);
					await ledgerFor(ctx)({
						event: "placeholder",
						id: observation.id,
						request: requestIndex,
						sendNumber: previousSends + 1,
						tool: observation.toolName,
						originalBytes: observation.bytes,
						originalLines: observation.lines,
						originalTokens: observation.tokens,
						placeholderBytes: Buffer.byteLength(placeholder, "utf8"),
						placeholderTokens,
						removedTokens,
					});
					if (previousSends === FULL_SENDS) {
						showSolPiSavings(
							ctx,
							"Observation Pack",
							formatSavingsCount(removedTokens, "context tokens avoided"),
						);
					}
					// Same message object, new content: see the note at the top of this file.
					message.content = [{ type: "text", text: placeholder }];
					sentCounts.set(sendCountKey, previousSends + 1);
				} catch (error) {
					// Fail open: a packing failure must never cost the agent its observation.
					const reason = error instanceof Error ? error.message : String(error);
					console.error(`[observationpack] fail-open for tool result: ${reason}`);
				}
			}
		});
	};
}

export {
	createObservation,
	FULL_SENDS,
	type Observation,
	PLACEHOLDER_EXCERPT_BYTES,
	placeholderFor,
	THRESHOLD_BYTES,
} from "./observation.ts";

export function registerObservationPack(pi: ExtensionAPI, options: ObservationPackOptions = {}): void {
	createObservationPackExtension(options)(pi);
}

export default registerObservationPack;
