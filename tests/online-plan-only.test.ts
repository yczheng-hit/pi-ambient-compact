// SPDX-License-Identifier: MIT
import { describe, expect, it, vi } from "vitest";
import { createOnlineContextCompactExtension } from "../src/sol-pi/extensions/online-context-compact/extension.ts";
import { appendOnlineState, initialOnlineState, restoreOnlineState } from "../src/sol-pi/extensions/online-context-compact/state.ts";
import { FakePi, fakeToolContext } from "./helpers.ts";

const OPEN = [{ id: "work", goal: "Do work", status: "in_progress" }] as const;
const DONE = [{ ...OPEN[0], status: "completed" }] as const;
const PROGRESS = { files_changed: ["work.ts"], verification: ["offline"], decisions: [] };

describe("Online Context Compact with Live Compact", () => {
	it("counts real requests for plan boundaries without observing messages, sampling tokens or saving each request", async () => {
		const pi = new FakePi();
		createOnlineContextCompactExtension({ economicCompaction: false })(pi.asExtensionApi());
		// Even an empty context handler costs Pi a full message filter and snapshot.
		expect(pi.handlers.has("context")).toBe(false);
		const ctx = fakeToolContext(pi.sessionManager, {
			getSystemPrompt: vi.fn(() => "prompt"),
			getContextUsage: vi.fn(() => ({ tokens: 195_000, contextWindow: 200_000, percent: 97.5 })),
			abort: vi.fn(),
			compact: vi.fn(),
		});
		const tool = pi.tool("update_plan");
		await tool.execute("open", { steps: OPEN }, undefined, undefined, ctx);
		// A cache-warming replay, then a failed build followed by another replay.
		await pi.emit("before_provider_request", {}, ctx);
		await pi.emit("turn_start", { turnIndex: 0 }, ctx);
		await pi.emit("message_end", { message: { role: "assistant", stopReason: "error" } }, ctx);
		await pi.emit("before_provider_request", {}, ctx);
		for (let turnIndex = 0; turnIndex < 3; turnIndex++) {
			await pi.emit("turn_start", { turnIndex }, ctx);
			await pi.emit("before_provider_request", {}, ctx);
			await pi.emit("message_end", { message: { role: "assistant" } }, ctx);
		}
		expect(pi.sessionManager.customEntryData()).toHaveLength(1);
		expect(restoreOnlineState(pi.sessionManager.entries).requestCount).toBe(0);

		const result = await tool.execute("done", { steps: DONE, progress: PROGRESS }, undefined, undefined, ctx);
		expect(result.details).toMatchObject({ boundary: true, completed_step_ids: ["work"], progress_recorded: true });
		await pi.emit("turn_end", {
			message: { role: "assistant", stopReason: "toolUse" },
			toolResults: [{ toolName: "update_plan", toolCallId: "done", isError: false }],
		}, ctx);
		await pi.emit("agent_settled", {}, ctx);
		expect(restoreOnlineState(pi.sessionManager.entries)).toMatchObject({
			plan: DONE, requestCount: 3, lastBoundaryRequestCount: 3, completedBoundaryRequestCounts: [3],
			pendingProgress: [{ stepId: "work", verification: PROGRESS.verification }],
			lastContextTokens: null, positiveContextDeltaTotal: 0, positiveContextDeltaCount: 0,
		});
		expect(ctx.getSystemPrompt).not.toHaveBeenCalled();
		expect(ctx.getContextUsage).not.toHaveBeenCalled();
		expect(ctx.abort).not.toHaveBeenCalled();
		expect(ctx.compact).not.toHaveBeenCalled();
		expect(pi.sentMessages).toHaveLength(0);
	});

	it("restores the active branch and persists external compaction, handoff and correction", async () => {
		const pi = new FakePi();
		const ctx = fakeToolContext(pi.sessionManager);
		const state = () => restoreOnlineState(pi.sessionManager.entries);
		appendOnlineState(pi.asExtensionApi(), { ...initialOnlineState(), plan: OPEN, requestCount: 5 });
		const branch = pi.sessionManager.entries.slice();
		createOnlineContextCompactExtension({ economicCompaction: false })(pi.asExtensionApi());
		await pi.emit("session_start", {}, ctx);
		await pi.emit("session_compact", { fromExtension: true }, ctx);
		expect(state()).toMatchObject({ plan: OPEN, epoch: 1, lastCompactionRequestCount: 5 });
		await pi.tool("update_plan").execute("done", { steps: DONE, progress: PROGRESS }, undefined, undefined, ctx);
		expect(state()).toMatchObject({ plan: DONE, completedBoundaryRequestCounts: [5] });
		await pi.emit("input", { text: "Next task" }, ctx);
		expect(state()).toMatchObject({ plan: [], epoch: 2, pendingProgress: [], completedBoundaryRequestCounts: [] });

		vi.spyOn(pi.sessionManager, "getBranch").mockReturnValueOnce(branch);
		await pi.emit("session_tree", {}, ctx);
		await pi.emit("input", { text: "CORRECTION: use a different approach" }, ctx);
		expect(state()).toMatchObject({ plan: [], epoch: 1, requestCount: 5, lastBoundaryRequestCount: 5 });
	});

	it("still samples and persists each provider request in default economic mode", async () => {
		const pi = new FakePi();
		createOnlineContextCompactExtension()(pi.asExtensionApi());
		const ctx = fakeToolContext(pi.sessionManager, {
			getSystemPrompt: vi.fn(() => "prompt"),
			getContextUsage: vi.fn(() => ({ tokens: 100, contextWindow: 1_000, percent: 10 })),
		});
		await pi.emitContext([{ role: "user", content: "hello", timestamp: 1 }], ctx);
		await pi.emit("before_provider_request", {}, ctx);
		expect(ctx.getSystemPrompt).toHaveBeenCalledOnce();
		expect(ctx.getContextUsage).toHaveBeenCalledOnce();
		expect(restoreOnlineState(pi.sessionManager.entries)).toMatchObject({ requestCount: 1, lastContextTokens: 100 });
	});
});
