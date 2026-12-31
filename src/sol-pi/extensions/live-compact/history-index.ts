/*
 * SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
 * SPDX-License-Identifier: MIT
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { hash } from "../observation-pack/observation.ts";
import { CHARS_PER_TOKEN, estimateMessageChars } from "./budget.ts";
import { BATCH_BEGIN, BATCH_END, findIncompleteBatches, type IncompleteBatch } from "./commit.ts";
import { isHallucinatedSummaryText, LEGACY_DISINFECT_PREFIX, stripSummaryHeader } from "./segments.ts";

type Manager = ExtensionContext["sessionManager"];
type Patch = { message: AgentMessage; content: unknown };

// Pi clones messages before the context hook. Only hash a payload if its cheap identity
// matches an edit; role and millisecond timestamp alone are not unique.
function identity(message: AgentMessage): string {
	const item = message as { timestamp?: number; toolCallId?: string };
	return `${message.role}:${item.timestamp}:${item.toolCallId ?? ""}`;
}

function fingerprint(message: AgentMessage): string {
	return hash(JSON.stringify((message as { content?: unknown }).content ?? null));
}

/** Index the active branch once, then inspect only descendants of the known leaf.
 * Pi session entries are append-only. Tree changes, missing parents, or older hosts
 * without point lookups fall back to a full rebuild from Pi's authoritative branch.
 */
export class HistoryIndex {
	private session?: string;
	private leaf?: string | null;
	private readonly messages = new Map<string, AgentMessage>();
	private readonly repairs = new Map<string, Patch>();
	private readonly pending = new Map<string, Patch>();
	readonly omissions = new Set<string>();
	incomplete: IncompleteBatch[] = [];
	lastMessage?: string;
	lastUser?: string;
	editedAfterAssistant = false;
	private prefixCount = 0;
	private prefixChars = 0;

	/** Sum the prefix before the last assistant without re-serializing old tool arguments.
	 * Never cache other extensions' provisional boundary drafts. */
	measure(messages: readonly AgentMessage[], split: number, hasDrafts: boolean) {
		const start = !hasDrafts && split >= this.prefixCount ? this.prefixCount : 0;
		let prefix = start ? this.prefixChars : 0;
		for (let i = start; i < split; i++) prefix += estimateMessageChars(messages[i]!);
		if (!hasDrafts) {
			this.prefixCount = split;
			this.prefixChars = prefix;
		}
		let tail = 0;
		for (let i = split; i < messages.length; i++) tail += estimateMessageChars(messages[i]!);
		return {
			prefix: Math.ceil(prefix / CHARS_PER_TOKEN),
			tail: Math.ceil(tail / CHARS_PER_TOKEN),
			total: Math.ceil((prefix + tail) / CHARS_PER_TOKEN),
		};
	}

	private additions(manager: Manager, leaf: string | null, session: string): SessionEntry[] | undefined {
		if (session !== this.session || this.leaf === undefined || !manager.getEntry) return;
		const delta: SessionEntry[] = [];
		let cursor = leaf;
		while (cursor !== this.leaf) {
			if (!cursor || delta.length >= 128 || this.messages.has(cursor)) return;
			const entry = manager.getEntry(cursor);
			if (!entry || entry.id !== cursor) return;
			delta.push(entry);
			cursor = entry.parentId;
		}
		return delta.reverse();
	}

	update(manager: Manager): this {
		const session = manager.getSessionId?.() ?? "";
		const leaf = manager.getLeafId?.();
		const delta = leaf === undefined ? undefined : this.additions(manager, leaf, session);
		const entries = delta ?? manager.getBranch();
		if (!delta) {
			this.prefixCount = 0;
			this.editedAfterAssistant = false;
			this.messages.clear();
			this.repairs.clear();
			this.omissions.clear();
			this.lastMessage = this.lastUser = undefined;
		}
		let checkBatches = !delta;
		for (const entry of entries) {
			if (entry.type === "compaction" || entry.type === "context_edit") {
				this.prefixCount = 0;
				this.editedAfterAssistant = true;
			}
			if (entry.type === "message") {
				this.messages.set(entry.id, entry.message);
				this.lastMessage = entry.id;
				if (entry.message.role === "assistant") this.editedAfterAssistant = false;
				if (entry.message.role === "user") this.lastUser = entry.id;
				this.inspect(entry.id, entry.message);
			} else if (entry.type === "context_edit") {
				this.repairs.delete(entry.targetId);
				this.omissions.delete(entry.targetId);
				const original = this.messages.get(entry.targetId);
				if (original && entry.replacement !== null) {
					const content = entry.replacement.content;
					const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content;
					this.inspect(entry.targetId, { ...original, content: blocks } as AgentMessage, true);
				}
				if (this.incomplete.length) checkBatches = true;
			} else if (entry.type === "custom" && (entry.customType === BATCH_BEGIN || entry.customType === BATCH_END)) {
				checkBatches = true;
			}
		}
		if (checkBatches) {
			this.incomplete = findIncompleteBatches(delta ? manager.getBranch() : entries);
			this.pending.clear();
			for (const batch of this.incomplete) {
				for (const edit of batch.remaining) {
					const message = this.messages.get(edit.targetId);
					if (message) this.pending.set(edit.targetId, { message, content: edit.replacement?.content ?? null });
				}
			}
		}
		this.session = session;
		this.leaf = leaf;
		return this;
	}

	private inspect(id: string, message: AgentMessage, edited = false): void {
		if (message.role !== "assistant" || !Array.isArray(message.content) || message.content.some((b) => b?.type === "toolCall")) return;
		const text = message.content.flatMap((b) => b?.type === "text" ? [b.text] : []).join("\n");
		if (edited ? text.trimStart().startsWith(LEGACY_DISINFECT_PREFIX) : isHallucinatedSummaryText(text)) {
			this.omissions.add(id);
			this.repairs.set(id, { message, content: null });
		} else if (edited) {
			const stripped = stripSummaryHeader(text);
			if (stripped !== undefined) this.repairs.set(id, { message, content: [{ type: "text", text: stripped }] });
		}
	}

	/** Return undefined on the normal path: no scan, copy or hashing of the request. */
	project(messages: AgentMessage[]): AgentMessage[] | undefined {
		if (!this.repairs.size && !this.pending.size) return;
		const edits = new Map<string, Map<string, unknown>>();
		for (const { message, content } of new Map([...this.repairs, ...this.pending]).values()) {
			const key = identity(message);
			const group = edits.get(key) ?? new Map<string, unknown>();
			group.set(fingerprint(message), content);
			edits.set(key, group);
		}
		const result: AgentMessage[] = [];
		for (const message of messages) {
			const content = edits.get(identity(message))?.get(fingerprint(message));
			if (content === null) continue;
			if (content !== undefined) (message as { content: unknown }).content = content;
			result.push(message);
		}
		return result;
	}
}
