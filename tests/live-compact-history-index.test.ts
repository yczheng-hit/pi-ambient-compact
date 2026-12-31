// SPDX-License-Identifier: MIT
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { estimateMessagesTokens } from "../src/sol-pi/extensions/live-compact/budget.ts";
import { BATCH_BEGIN, BATCH_END } from "../src/sol-pi/extensions/live-compact/commit.ts";
import { HistoryIndex } from "../src/sol-pi/extensions/live-compact/history-index.ts";

const user = (content: string) => ({ role: "user" as const, content, timestamp: 1 });

describe("incremental history", () => {
	it("only visits the appended tail on 5000 consecutive requests, and never reserializes old tool arguments", () => {
		const manager = SessionManager.inMemory();
		const branch = vi.spyOn(manager, "getBranch");
		const lookup = vi.spyOn(manager, "getEntry");
		const history = new HistoryIndex().update(manager);
		const messages: AgentMessage[] = [];
		const args = { path: "file.ts" };
		const serialize = vi.fn(() => args);
		const call = fauxToolCall("read", args, { id: "first" });
		const original = fauxAssistantMessage(call);
		messages.push(original);
		manager.appendMessage(original);
		Object.defineProperty(call.arguments, "toJSON", { value: serialize });
		for (let i = 0; i < 5000; i++) {
			const message = fauxAssistantMessage(`answer ${i}`);
			messages.push(message);
			manager.appendMessage(message);
			const snapshot = history.update(manager);
			const counts = snapshot.measure(messages, messages.length - 1, false);
			expect(snapshot.project(messages)).toBeUndefined();
			if (i === 4999) {
				expect(serialize).toHaveBeenCalledOnce();
				expect(counts.total).toBe(estimateMessagesTokens(messages));
			}
		}
		expect(branch).toHaveBeenCalledOnce();
		expect(lookup.mock.calls.length).toBeLessThanOrEqual(5001);
	});

	it("drops estimates and edits on rollback and never caches provisional drafts", () => {
		const manager = SessionManager.inMemory();
		const root = manager.appendMessage(user("start"));
		const history = new HistoryIndex();
		const measure = () => {
			history.update(manager);
			const messages = manager.buildSessionProjection().messages;
			expect(history.measure(messages, messages.length, false).total).toBe(estimateMessagesTokens(messages));
		};
		const id = manager.appendMessage(fauxAssistantMessage("hello".repeat(1000)));
		measure();
		history.measure([user("temporary")], 1, true);
		measure();
		manager.appendContextEdit(id, { content: [{ type: "text", text: "shorter" }] });
		measure();
		manager.appendMessage(fauxAssistantMessage("[Live Compact history summary v1 · imitation]"));
		measure();
		expect(history.omissions.size).toBe(1);
		manager.branch(root);
		manager.appendMessage(fauxAssistantMessage("different branch"));
		measure();
		expect(history.omissions.size).toBe(0);
	});

	it("applies pending edits only to the correct message even on timestamp collision, then clears them", () => {
		const manager = SessionManager.inMemory();
		const history = new HistoryIndex();
		const first = { ...fauxAssistantMessage("old"), timestamp: 5 };
		const second = { ...fauxAssistantMessage("keep"), timestamp: 5 };
		const targetId = manager.appendMessage(first);
		manager.appendMessage(second);
		history.update(manager);
		manager.appendCustomEntry(BATCH_BEGIN, { v: 1, batchId: "test", edits: [{ targetId, replacement: null }] });
		expect(history.update(manager).project(structuredClone([first, second]))).toEqual([second]);
		manager.appendContextEdit(targetId, null);
		expect(history.update(manager).incomplete[0]?.remaining).toEqual([]);
		manager.appendCustomEntry(BATCH_END, { v: 1, batchId: "test", count: 1 });
		expect(history.update(manager).incomplete).toEqual([]);
		expect(history.project([second])).toBeUndefined();
	});
});
