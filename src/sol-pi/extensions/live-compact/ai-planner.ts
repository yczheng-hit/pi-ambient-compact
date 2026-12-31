/*
 * SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
 * SPDX-License-Identifier: MIT
 */
/**
 * The model-backed planner of a dynamic-ai maintenance cycle.
 *
 * One generation call chooses segments and writes their summaries; one
 * verification call checks each summary against its original. Summaries that
 * fail are regenerated once with the problems found and verified again, within
 * `maintenance.maxCallsPerCycle` and `limits.maxRegenerations`. Only verified
 * summaries are returned. The models get no tools and return JSON only.
 *
 * Candidates are dropped newest first until the prompt fits the route's window;
 * a segment is never truncated to fit. A verifier can miss errors, so the
 * originals stay archived and recallable regardless.
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { LiveCompactCallConfig, LiveCompactConfig } from "../../live-compact-config.mjs";
import { estimateTextTokens } from "./budget.ts";
import { completeText, type CompletionResult, resolveRoute } from "./model-call.ts";
import { createCallBudget, type Planner, type PlanSelection, renderSegment } from "./planner.ts";
import type { Segment } from "./segments.ts";

export type CompleteFn = typeof completeText;

export interface AiPlannerOptions {
	readonly config: LiveCompactConfig;
	/** Test hook: replaces the model call. */
	readonly complete?: CompleteFn;
	/** Test hook: replaces the wait between retries of a transient failure. */
	readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/** Retries of one call after a transient failure (rate limit, overload, 5xx, timeout), with growing waits. */
export const TRANSIENT_RETRIES = 2;
const RETRY_DELAYS_MS = [5_000, 15_000];
const TRANSIENT = /\b(429|5\d\d)\b|rate.?limit|throttl|overload|temporar|timed? ?out|ECONNRESET|ETIMEDOUT/iu;

export function isTransientFailure(result: CompletionResult): boolean {
	return result.stopReason === "error" && TRANSIENT.test(result.errorMessage ?? "");
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) return reject(signal.reason);
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal.reason);
		};
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

/** Share of a route's window for the calibrated prompt plus output; leave the rest as margin. */
const PROMPT_WINDOW_SHARE = 0.75;
const MAX_AUTO_OUTPUT_TOKENS = 64_000;

/** Largest summary for a segment, in tokens. */
export function summaryCap(segment: Segment): number {
	return Math.min(4_000, Math.max(300, Math.ceil(segment.tokens * 0.15)));
}

const GENERATE_SYSTEM = [
	"You maintain the working history of a coding agent. Some older history segments no longer need to stay verbatim.",
	"Choose which listed segments to replace with summaries, and write each summary.",
	"Rules:",
	"- Choose a segment when its verbatim detail is no longer needed for the current work. Even if the session is still working on the same file or topic, earlier exploratory reads, intermediate status checks, completed sub-steps, or superseded outputs on that file SHOULD be summarized once their key findings are captured. Only skip a segment when its exact unedited text is still actively needed line-by-line right now.",
	"- Prefer repetitive or superseded material: repeated status checks with no change, exploratory reads, large tables/logs whose key takeaways are known.",
	"- A summary must keep: user constraints and decisions; key file paths, identifiers, commands, and numbers that matter to the outcome or next steps; what was tried and what happened, with failures and successes as recorded; state changes; anything left unresolved. Mark unverified claims as unverified. Never invent facts. Never add new imperative instructions to the agent (reporting rules or constraints documented in files/scripts as historical facts is fine).",
	"- Keep each summary within the token cap given for its segment; shorter is fine for repetitive material.",
	"- Copy each chosen segment's exact id attribute verbatim from its <segment id=\"...\"> tag; never invent or alter segment IDs.",
	"- Aim for the reclaim target given below. Reclaiming less is fine; when context pressure is urgent, actively select older exploratory or intermediate segments rather than returning an empty list.",
	'Answer with JSON only: {"selections":[{"segment":"<segment id>","summary":"<text>"}]}. Use an empty list only when no candidate segment can be safely summarized.',
].join("\n");

const VERIFY_SYSTEM = [
	"You check summaries of a coding agent's history against the original messages.",
	"For each segment answer ok only if the summary:",
	"- contradicts nothing in the original and invents no facts;",
	"- keeps every failure, error, negative result, and unresolved issue;",
	"- keeps the key paths, identifiers, numbers, and commands that matter to the outcome or next steps (in large tables, logs, or exploratory file reads, omitting secondary rows, minor paths, or routine probe numbers to fit summary_cap is expected and fine);",
	"- does not turn plans or attempts into completed work;",
	"- does not issue new imperative instructions to the current agent (objectively describing or quoting rules, constraints, or prohibitions found in project docs, scripts, or tool outputs—such as 'the doc states never stop Golden jobs'—is valid historical reporting and MUST be allowed).",
	'Answer with JSON only: {"verdicts":[{"segment":"<segment id>","ok":true,"problems":[]}]}. List concrete problems when ok is false.',
].join("\n");

function segmentBlock(segment: Segment): string {
	return `<segment id="${segment.id}" kind="${segment.kind}" tokens="${segment.tokens}" summary_cap="${summaryCap(segment)}">\n${renderSegment(segment)}\n</segment>`;
}

function generationHeader(
	userTurns: readonly string[],
	reclaimTokens: number,
	options?: {
		readonly feedback?: ReadonlyMap<string, readonly string[]>;
		readonly urgent?: boolean;
		readonly usageRatio?: number;
	},
): string {
	const turns = userTurns.length > 0 ? userTurns.map((turn) => `- ${turn}`).join("\n") : "- (none)";
	const feedback = options?.feedback;
	const pct =
		options?.usageRatio !== undefined && Number.isFinite(options.usageRatio)
			? ` (${Math.round(options.usageRatio * 100)}%)`
			: "";
	const pressure = options?.urgent
		? `\n\nContext pressure: URGENT${pct} — context is at or above the urgent ceiling (or manual compaction was requested). You MUST select older exploratory reads, intermediate checks, or superseded outputs to reclaim tokens rather than returning an empty selection, even if they touch the same files as current work.`
		: "";
	const notes = feedback?.size ? "\n\nA checker rejected earlier summaries of these segments. Fix every listed problem." : "";
	return `User requests in this session (verbatim, oldest first):\n${turns}\n\nReclaim target: about ${reclaimTokens} tokens.${pressure}${notes}\n\nCandidate segments (oldest first):`;
}

function feedbackFor(segment: Segment, feedback?: ReadonlyMap<string, readonly string[]>): string {
	const problems = feedback?.get(segment.id);
	return problems ? `Prior verification feedback for ${segment.id}: ${problems.join("; ") || "unspecified"}\n` : "";
}

const VERIFY_RETRY_HEADER = [
	"This is a regenerated summary pass after addressing prior verification feedback:",
	"On this retry pass, mark ok: true as long as the summary fixed the prior feedback, contains no factual contradictions or fabricated facts, and does not invert success/failure outcomes. Do NOT reject for omitting secondary intermediate details, line numbers, or minor command flags.",
].join("\n");

const verdictCost = () => 500;

function verifyBlock(segment: Segment, summary: string): string {
	return `<segment id="${segment.id}">\n<original>\n${renderSegment(segment)}\n</original>\n<summary>\n${summary}\n</summary>\n</segment>`;
}

/** Extract the first valid JSON object from a model answer (fences, surrounding prose, and trailing commas tolerated). */
export function parseJsonObject(text: string): Record<string, unknown> | undefined {
	const tryParse = (candidate: string): Record<string, unknown> | undefined => {
		const attempts = [candidate, candidate.replace(/,(\s*[}\]])/gu, "$1")];
		for (const raw of attempts) {
			try {
				const value = JSON.parse(raw) as unknown;
				if (typeof value === "object" && value !== null && !Array.isArray(value)) {
					return value as Record<string, unknown>;
				}
			} catch {
				// try next candidate
			}
		}
		return undefined;
	};
	for (const match of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/giu)) {
		const parsed = tryParse((match[1] ?? "").trim());
		if (parsed) return parsed;
	}
	const unfenced = text.replace(/```(?:json)?/giu, "");
	// Balanced brace scan that respects JSON strings & escapes so trailing prose containing `{...}`
	// never breaks parsing of an earlier valid JSON object.
	const balancedObjects: Record<string, unknown>[] = [];
	for (let i = 0; i < unfenced.length; i += 1) {
		if (unfenced[i] !== "{") continue;
		let depth = 0;
		let inString = false;
		let escaped = false;
		for (let j = i; j < unfenced.length; j += 1) {
			const ch = unfenced[j]!;
			if (inString) {
				if (escaped) escaped = false;
				else if (ch === "\\") escaped = true;
				else if (ch === '"') inString = false;
			} else if (ch === '"') {
				inString = true;
			} else if (ch === "{") {
				depth += 1;
			} else if (ch === "}") {
				depth -= 1;
				if (depth === 0) {
					const parsed = tryParse(unfenced.slice(i, j + 1));
					if (parsed) {
						if (Array.isArray(parsed.selections) || Array.isArray(parsed.verdicts)) return parsed;
						balancedObjects.push(parsed);
					}
					i = j;
					break;
				}
			}
		}
	}
	if (balancedObjects.length > 0) return balancedObjects[0];
	const start = unfenced.indexOf("{");
	const end = unfenced.lastIndexOf("}");
	if (start < 0 || end <= start) return undefined;
	return tryParse(unfenced.slice(start, end + 1));
}

/** Selections from a generation answer, checked against the candidates and caps. */
export function parseSelections(
	text: string,
	candidates: ReadonlyMap<string, Segment>,
): { readonly selections: PlanSelection[]; readonly notes: string[]; readonly invalidFormat?: boolean } {
	const notes: string[] = [];
	const parsed = parseJsonObject(text);
	if (!parsed || !Array.isArray(parsed.selections)) {
		return { selections: [], notes: ["generation answer was not the expected JSON"], invalidFormat: true };
	}
	if (parsed.selections.length === 0) {
		notes.push(`planner chose 0 of ${candidates.size} candidate segment(s)`);
		return { selections: [], notes };
	}
	const selections: PlanSelection[] = [];
	const seen = new Set<string>();
	for (const item of parsed.selections as unknown[]) {
		const record = item as { segment?: unknown; summary?: unknown };
		const id = typeof record.segment === "string" ? record.segment : undefined;
		const summary = typeof record.summary === "string" ? record.summary.trim() : "";
		const segment = id ? candidates.get(id) : undefined;
		if (!id || !segment) {
			notes.push(`unknown segment ${String(record.segment)}`);
			continue;
		}
		if (seen.has(id)) {
			notes.push(`duplicate selection ${id}`);
			continue;
		}
		const tokens = estimateTextTokens(summary);
		if (summary.length === 0) notes.push(`empty summary for ${id}`);
		else if (tokens > summaryCap(segment) * 1.5 || tokens >= segment.tokens * 0.5) notes.push(`summary too long for ${id}`);
		else {
			seen.add(id);
			selections.push({ segmentId: id, summary });
		}
	}
	return { selections, notes };
}

/** Verdicts from a verification answer; a segment without a verdict is not verified. */
export function parseVerdicts(text: string): Map<string, { readonly ok: boolean; readonly problems: readonly string[] }> {
	const verdicts = new Map<string, { ok: boolean; problems: string[] }>();
	const parsed = parseJsonObject(text);
	if (!parsed || !Array.isArray(parsed.verdicts)) return verdicts;
	for (const item of parsed.verdicts as unknown[]) {
		const record = item as { segment?: unknown; ok?: unknown; problems?: unknown };
		if (typeof record.segment !== "string") continue;
		const problems = Array.isArray(record.problems) ? record.problems.filter((problem): problem is string => typeof problem === "string") : [];
		verdicts.set(record.segment, { ok: record.ok === true, problems });
	}
	return verdicts;
}

interface PlannerRoute {
	readonly model: Model<Api>;
	readonly config: LiveCompactCallConfig;
	readonly system: string;
	readonly ratio: number;
}

function outputLimit({ config, model }: PlannerRoute): number {
	const limit = config.maxOutputTokens === "auto" ? MAX_AUTO_OUTPUT_TOKENS : config.maxOutputTokens;
	return Math.min(limit, model.maxTokens || limit);
}

/** Charge the exact rendered prompt, including user turns, feedback and any repair instruction. */
function outputRoom(route: PlannerRoute, prompt: string): number {
	const input = estimateTextTokens(route.system) + estimateTextTokens(prompt);
	return Math.floor(route.model.contextWindow * PROMPT_WINDOW_SHARE) - Math.ceil(input * route.ratio);
}

/** Pack whole blocks in priority order. A skipped block must not reserve output either. */
function fitPrompt<T>(
	route: PlannerRoute,
	header: string,
	items: readonly T[],
	block: (item: T) => string,
	outputCost: (item: T) => number,
) {
	const fitted: T[] = [];
	const omitted: T[] = [];
	const floor = Math.min(16_384, Math.floor(route.model.contextWindow * 0.2));
	let wanted = 2_000;
	let maxTokens = 0;
	let prompt = header;
	for (const item of items) {
		const nextPrompt = prompt ? `${prompt}\n${block(item)}` : block(item);
		const nextWanted = wanted + outputCost(item);
		const reserve = Math.min(outputLimit(route), Math.max(floor, nextWanted));
		if (reserve > outputRoom(route, nextPrompt)) {
			omitted.push(item);
			continue;
		}
		fitted.push(item);
		prompt = nextPrompt;
		wanted = nextWanted;
		maxTokens = reserve;
	}
	return { fitted, omitted, prompt, maxTokens };
}

export function createAiPlanner(options: AiPlannerOptions): Planner {
	const { config } = options;
	const complete = options.complete ?? completeText;
	const sleep = options.sleep ?? abortableSleep;
	const maxCalls = config.maintenance.maxCallsPerCycle;

	return async (request, ctx: ExtensionContext) => {
		const notes: string[] = [];
		let failure: string | undefined;
		const ratio = Math.max(1, request.tokenRatio ?? 1);
		const routes = request.routes ?? { summary: config.summary, verification: config.verification };
		let calls = 0;
		const budget = request.budget ?? createCallBudget(maxCalls);
		const notFittedIds = new Set<string>();
		let inputTokens = 0;
		let outputTokens = 0;
		const call = async (
			route: PlannerRoute,
			prompt: string,
			initialMaxTokens: number,
			kind: "step" | "retry" = "step",
		): Promise<CompletionResult> => {
			// Recompute for repair prompts too; neither a retry nor a large declared
			// maxTokens is allowed to consume the route's input margin.
			const limit = Math.min(outputLimit(route), outputRoom(route, prompt));
			let currentMaxTokens = Math.min(limit, initialMaxTokens);
			let lengthRetried = false;
			for (let retry = 0; ; retry += 1) {
				request.signal.throwIfAborted();
				if (currentMaxTokens < 1 || !budget.tryTake(retry === 0 ? kind : "retry")) {
					const errorMessage = currentMaxTokens < 1 ? "prompt exceeds model window" : "cycle call budget exhausted";
					return { ok: false, stopReason: "error", text: "", inputTokens: 0, outputTokens: 0, errorMessage };
				}
				calls += 1;
				const result = await complete(ctx, route.model, {
					system: route.system,
					prompt,
					maxTokens: currentMaxTokens,
					signal: request.signal,
					timeoutMs: route.config.timeoutMs,
				});
				inputTokens += result.inputTokens;
				outputTokens += result.outputTokens;
				if (budget.retriesRemaining === 0 || request.signal.aborted) return result;
				if (result.stopReason === "length" && !lengthRetried) {
					const measuredRoom = Math.floor(route.model.contextWindow * PROMPT_WINDOW_SHARE) - result.inputTokens;
					const boosted = Math.min(limit, measuredRoom, Math.max(currentMaxTokens * 2, 32_768));
					if (boosted > currentMaxTokens) {
						lengthRetried = true;
						currentMaxTokens = boosted;
						notes.push(`output hit length limit (${initialMaxTokens} tokens), retrying with ${boosted} tokens`);
						request.onProgress?.(`output hit length limit, retrying with ${boosted.toLocaleString("en-US")} max tokens…`);
						continue;
					}
				}
				if (!isTransientFailure(result) || retry >= TRANSIENT_RETRIES) return result;
				notes.push(`transient failure, retrying: ${(result.errorMessage ?? "").slice(0, 120)}`);
				request.onProgress?.(`rate-limited or transient error, retrying (${retry + 1}/${TRANSIENT_RETRIES})…`);
				await sleep(RETRY_DELAYS_MS[retry] ?? 15_000, request.signal);
			}
		};
		const done = (selections: PlanSelection[]) => ({
			selections,
			usage: { calls, inputTokens, outputTokens },
			notes,
			...(notFittedIds.size ? { notFittedIds: [...notFittedIds] } : {}),
			...(failure ? { failure } : {}),
		});
		if (budget.remaining < 2) {
			failure = "cycle call budget exhausted";
			return done([]);
		}
		const maxRegenerations = Math.min(config.limits.maxRegenerations, Math.floor((budget.remaining - 2) / 2));
		const summaryRoute = { model: resolveRoute(ctx, routes.summary), config: routes.summary, system: GENERATE_SYSTEM, ratio };
		const verifyRoute = { model: resolveRoute(ctx, routes.verification), config: routes.verification, system: VERIFY_SYSTEM, ratio };
		let pending = request.candidates;
		let feedback: Map<string, readonly string[]> | undefined;
		const accepted: PlanSelection[] = [];
		for (let attempt = 0; attempt <= maxRegenerations && pending.length > 0 && budget.remaining >= 2; attempt += 1) {
			const verifyHeader = feedback?.size ? VERIFY_RETRY_HEADER : "";
			const verificationBlock = (segment: Segment, summary: string) => feedbackFor(segment, feedback) + verifyBlock(segment, summary);
			// Probe each original alone with the shortest nonempty summary. Only the
			// actual selections and their generated text must fit as a batch below.
			const verifiable = pending.filter((segment) => {
				const probe = fitPrompt(verifyRoute, verifyHeader, [segment], (item) => verificationBlock(item, "x"), verdictCost);
				if (probe.fitted.length) return true;
				if (attempt === 0) notFittedIds.add(segment.id);
				return false;
			});
			if (verifiable.length < pending.length) {
				notes.push(`${pending.length - verifiable.length} candidate(s) did not fit the verification model`);
			}
			if (verifiable.length === 0) break;
			const header = generationHeader(request.userTurns, request.reclaimTokens, {
				feedback,
				urgent: request.urgent,
				usageRatio: request.usageRatio,
			});
			const generation = fitPrompt(summaryRoute, header, verifiable, (segment) => feedbackFor(segment, feedback) + segmentBlock(segment), summaryCap);
			if (generation.omitted.length) {
				notes.push(`${generation.omitted.length} candidate(s) did not fit the summary model`);
				// A regeneration already has a previous verification verdict.
				if (attempt === 0) for (const segment of generation.omitted) notFittedIds.add(segment.id);
			}
			pending = generation.fitted;
			if (pending.length === 0) break;
			const pendingTokens = Math.ceil(pending.reduce((sum, seg) => sum + seg.tokens, 0) * ratio);
			request.onProgress?.(
				attempt === 0
					? `summarizing ${pending.length} segment(s) (~${pendingTokens.toLocaleString("en-US")} tokens)…`
					: `regenerating ${pending.length} rejected summary(ies) (retry ${attempt}/${maxRegenerations})…`,
			);
			const generated = await call(summaryRoute, generation.prompt, generation.maxTokens);
			if (!generated.ok) {
				failure = `generation stopped: ${generated.stopReason}${generated.errorMessage ? ` (${generated.errorMessage.slice(0, 300)})` : ""}`;
				break;
			}
			const pendingMap = new Map(pending.map((segment) => [segment.id, segment]));
			let parsed = parseSelections(generated.text, pendingMap);
			if (parsed.invalidFormat && budget.retriesRemaining > 0 && !request.signal.aborted) {
				request.onProgress?.("generation output was not valid JSON, retrying with strict JSON format…");
				const repairPrompt = `${generation.prompt}\n\nIMPORTANT: Your previous response was not valid JSON. Output ONLY a single strictly valid JSON object matching {"selections":[{"segment":"<segment id>","summary":"<text>"}]} with all quotes and newlines properly escaped, and NO prose or markdown outside the JSON.`;
				const repaired = await call(summaryRoute, repairPrompt, generation.maxTokens, "retry");
				if (!repaired.ok) {
					failure = `generation stopped: ${repaired.stopReason}${repaired.errorMessage ? ` (${repaired.errorMessage.slice(0, 300)})` : ""}`;
					break;
				}
				parsed = parseSelections(repaired.text, pendingMap);
			}
			notes.push(...parsed.notes);
			if (parsed.invalidFormat) {
				failure = "generation answer was not the expected JSON";
				break;
			}
			if (parsed.selections.length === 0) break;

			const verification = fitPrompt(
				verifyRoute,
				verifyHeader,
				parsed.selections,
				({ segmentId, summary }) => verificationBlock(pendingMap.get(segmentId)!, summary),
				verdictCost,
			);
			if (verification.omitted.length) {
				notes.push(`${verification.omitted.length} selected segment(s) did not fit the verification model`);
				if (attempt === 0) for (const selection of verification.omitted) notFittedIds.add(selection.segmentId);
			}
			if (verification.fitted.length === 0) break;
			request.onProgress?.(`verifying ${verification.fitted.length} summary(ies) against originals…`);
			const verified = await call(verifyRoute, verification.prompt, verification.maxTokens);
			if (!verified.ok) {
				failure = `verification stopped: ${verified.stopReason}${verified.errorMessage ? ` (${verified.errorMessage.slice(0, 300)})` : ""}`;
				break;
			}
			let verifiedText = verified.text;
			let verifyJson = parseJsonObject(verifiedText);
			if ((!verifyJson || !Array.isArray(verifyJson.verdicts)) && budget.retriesRemaining > 0 && !request.signal.aborted) {
				request.onProgress?.("verification output was not valid JSON, retrying with strict JSON format…");
				const repairPrompt = `${verification.prompt}\n\nIMPORTANT: Your previous response was not valid JSON. Output ONLY a strictly valid JSON object matching {"verdicts":[{"segment":"<segment id>","ok":true,"problems":[]}]} with no extra prose.`;
				const repairedVerify = await call(verifyRoute, repairPrompt, verification.maxTokens, "retry");
				if (!repairedVerify.ok) {
					failure = `verification stopped: ${repairedVerify.stopReason}${repairedVerify.errorMessage ? ` (${repairedVerify.errorMessage.slice(0, 300)})` : ""}`;
					break;
				}
				verifiedText = repairedVerify.text;
				verifyJson = parseJsonObject(verifiedText);
			}
			if (!verifyJson || !Array.isArray(verifyJson.verdicts)) {
				failure = "verification answer was not the expected JSON";
				break;
			}
			const verdicts = parseVerdicts(verifiedText);
			feedback = new Map();
			for (const selection of verification.fitted) {
				const verdict = verdicts.get(selection.segmentId);
				if (verdict?.ok) accepted.push(selection);
				else feedback.set(selection.segmentId, verdict?.problems ?? ["no verdict"]);
			}
			pending = pending.filter((segment) => feedback!.has(segment.id));
		}
		if (feedback && feedback.size > 0) {
			notes.push(`${feedback.size} summary(ies) failed verification`);
		}
		return done(accepted);
	};
}
