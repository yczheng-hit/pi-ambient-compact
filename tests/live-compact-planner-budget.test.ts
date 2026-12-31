// SPDX-License-Identifier: MIT
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionContext, ProjectedSessionEntry } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { createAiPlanner, type CompleteFn } from "../src/sol-pi/extensions/live-compact/ai-planner.ts";
import { estimateTextTokens } from "../src/sol-pi/extensions/live-compact/budget.ts";
import type { CompletionResult } from "../src/sol-pi/extensions/live-compact/model-call.ts";
import { createCallBudget } from "../src/sol-pi/extensions/live-compact/planner.ts";
import { indexSegments, segmentEdits, type Segment } from "../src/sol-pi/extensions/live-compact/segments.ts";
import { parseLiveCompactConfig } from "../src/sol-pi/live-compact-config.mjs";

const config = parseLiveCompactConfig({ enabled: true, strategy: "dynamic-ai" });
const model = { provider: "test", id: "summary", contextWindow: 20_000, maxTokens: 64_000 };
const ctx = {
	model,
	modelRegistry: { find: () => ({ ...model, id: "small-verifier", contextWindow: 11_000 }) },
} as unknown as ExtensionContext;

function candidate(id: string, chars: number): Segment {
	const text = "x".repeat(chars);
	const message = { role: "toolResult", toolCallId: id, content: [{ type: "text", text }] } as unknown as AgentMessage;
	return {
		id, kind: "rounds", episodeStart: 0, tokens: estimateTextTokens(text),
		messages: [{ entryId: id, message, edited: false, index: 1 }],
	};
}

const request = {
	candidates: [candidate("a", 8_000)], reclaimTokens: 1_000,
	userTurns: ["Check the build"], signal: new AbortController().signal,
};
const reply = (text: string, stopReason: CompletionResult["stopReason"] = "stop", inputTokens = 10): CompletionResult => ({
	ok: stopReason === "stop", stopReason, text, inputTokens, outputTokens: 5,
	...(stopReason === "error" ? { errorMessage: "429: rate limit" } : {}),
});
const select = (...ids: string[]) => reply(JSON.stringify({ selections: ids.map((segment) => ({ segment, summary: "build checked" })) }));
const approve = (...ids: string[]) => reply(JSON.stringify({ verdicts: ids.map((segment) => ({ segment, ok: true })) }));
const reject = (problems: string[]) => reply(JSON.stringify({ verdicts: [{ segment: "a", ok: false, problems }] }));

function scripted(...results: CompletionResult[]) {
	const requests: Parameters<CompleteFn>[2][] = [];
	const waits: number[] = [];
	const planner = createAiPlanner({
		config,
		sleep: async (ms) => void waits.push(ms),
		complete: async (_ctx, _model, options) => {
			requests.push(options);
			const next = results.shift();
			if (!next) throw new Error("unexpected completion");
			return next;
		},
	});
	return { planner, requests, waits };
}

describe("cycle-wide planner budget", () => {
	it("charges regeneration and re-verification, and never starts an unfinishable wave", async () => {
		const budget = createCallBudget(5);
		const { planner } = scripted(select("a"), reject(["missing result"]), select("a"), approve("a"));
		const first = await planner({ ...request, budget }, ctx);
		expect(first.selections).toHaveLength(1);
		expect(budget.remaining).toBe(1);
		const next = await planner({ ...request, budget }, ctx);
		expect(next.usage.calls).toBe(0);
		expect(next.failure).toMatch(/budget/u);
		expect(budget.calls).toBe(4);
	});

	it("shares a hard retry cap across 429s, length retries, both JSON repairs and subsequent waves", async () => {
		const budget = createCallBudget(4);
		const { planner, requests, waits } = scripted(
			reply("", "error"), reply("", "length", 9_000), reply("bad generation"), select("a"), reply("bad verdict"), approve("a"),
			select("a"), reply("", "error"),
		);
		const first = await planner({ ...request, budget }, ctx);
		expect(first.selections).toHaveLength(1);
		expect(first.usage.calls).toBe(6);
		expect(budget.remaining).toBe(2);
		expect(requests[2]!.maxTokens).toBe(6_000); // measured input + boosted output fits 75% of 20k
		expect(requests[3]!.prompt).toContain("previous response was not valid JSON");
		expect(requests[5]!.prompt).toContain("previous response was not valid JSON");
		const second = await planner({ ...request, budget }, ctx);
		expect(second.usage.calls).toBe(2);
		expect(second.selections).toEqual([]);
		expect(second.failure).toContain("429");
		expect(waits).toEqual([5_000]);
		expect(requests).toHaveLength(8);
		expect(budget.calls).toBe(8);
		expect(budget.remaining).toBe(0);
	});

	it("charges throws before dispatching the next wave", async () => {
		const budget = createCallBudget(3);
		const failed = createAiPlanner({ config, complete: async () => { throw new Error("disconnected"); } });
		await expect(failed({ ...request, budget }, ctx)).rejects.toThrow("disconnected");
		expect(budget.calls).toBe(1);
		expect(budget.remaining).toBe(2);
		const { planner } = scripted(select("a"), approve("a"));
		expect((await planner({ ...request, budget }, ctx)).selections).toHaveLength(1);
		expect(budget.calls).toBe(3);
	});
});

describe("route input budgets", () => {
	const routes = { summary: config.summary, verification: { ...config.verification, provider: "test", model: "small-verifier" } };

	it("calibrates user turns, without clipping them or treating unfitted candidates as declined", async () => {
		const budget = createCallBudget(4);
		const userTurns = ["用".repeat(14_000)];
		const candidates = [...request.candidates, candidate("b", 2_000)];
		const { planner, requests } = scripted(select());
		const plan = await planner({ ...request, candidates, userTurns, tokenRatio: 2, budget }, ctx);
		expect(plan.notFittedIds).toEqual(["a"]);
		expect(requests[0]!.prompt).toContain(userTurns[0]);
		expect(requests[0]!.prompt).toContain('<segment id="b"');
		expect(requests[0]!.prompt).not.toContain('<segment id="a"');
		const none = await planner({ ...request, candidates, userTurns, tokenRatio: 3, budget }, ctx);
		expect(none.notFittedIds).toEqual(["a", "b"]);
		expect(none.usage.calls).toBe(0);
		expect(budget.remaining).toBe(3);
	});

	it("spends no calls when no original fits the calibrated verifier window with one verdict", async () => {
		const budget = createCallBudget(2);
		const { planner } = scripted();
		const candidates = [candidate("a", 12_000), candidate("b", 13_000)];
		const plan = await planner({ ...request, candidates, routes, tokenRatio: 2, budget }, ctx);
		expect(plan.notFittedIds).toEqual(["a", "b"]);
		expect(plan.usage.calls).toBe(0);
		expect(budget.remaining).toBe(2);
		expect(plan.failure).toBeUndefined();
	});

	it("skips an unverifiable original before it can crowd a smaller candidate out of generation", async () => {
		const { planner, requests } = scripted(select("b"), approve("b"));
		const candidates = [candidate("a", 36_000), candidate("b", 8_000)];
		const plan = await planner({ ...request, candidates, routes }, ctx);
		expect(plan.notFittedIds).toEqual(["a"]);
		expect(plan.selections.map((item) => item.segmentId)).toEqual(["b"]);
		expect(requests[0]!.prompt).not.toContain('<segment id="a"');
		expect(requests[0]!.prompt).toContain('<segment id="b"');
	});

	it("rechecks actual summaries and never accepts a verdict for an omitted original", async () => {
		const { planner, requests } = scripted(reply(JSON.stringify({ selections: [
			{ segment: "a", summary: "x".repeat(2_000) }, { segment: "b", summary: "build checked" },
		] })), approve("a", "b"));
		const candidates = [candidate("a", 21_000), candidate("b", 8_000)];
		const plan = await planner({ ...request, candidates, routes }, ctx);
		expect(requests[0]!.prompt).toContain('<segment id="a"');
		expect(requests[0]!.prompt).toContain('<segment id="b"');
		expect(plan.notFittedIds).toEqual(["a"]);
		expect(plan.selections.map((item) => item.segmentId)).toEqual(["b"]);
		expect(requests[1]!.prompt).not.toContain('<segment id="a"');
	});

	it("avoids regeneration when verifier feedback no longer fits, without undoing a rejection", async () => {
		const { planner } = scripted(select("a"), reject(["x".repeat(16_000)]));
		const plan = await planner({ ...request, routes }, ctx);
		expect(plan.usage.calls).toBe(2);
		expect(plan.notFittedIds).toBeUndefined();
		expect(plan.selections).toEqual([]);
	});

	it("accounts for feedback on regeneration and preserves earlier verified work", async () => {
		const { planner } = scripted(select("a", "b"), reply(JSON.stringify({ verdicts: [
			{ segment: "a", ok: false, problems: ["missing".repeat(10_000)] }, { segment: "b", ok: true },
		] })));
		const plan = await planner({ ...request, candidates: [...request.candidates, candidate("b", 8_000)] }, ctx);
		expect(plan.selections.map((item) => item.segmentId)).toEqual(["b"]);
		expect(plan.usage.calls).toBe(2);
		expect(plan.notFittedIds).toBeUndefined(); // a was actually rejected
	});

	it("bounds retries by the calibrated prompt and respects small explicit output caps", async () => {
		const { planner, requests } = scripted(reply("", "length"), select("a"), approve("a"));
		await planner({
			...request, tokenRatio: 2,
			routes: { summary: config.summary, verification: { ...config.verification, maxOutputTokens: 512 } },
		}, ctx);
		const retry = requests[1]!;
		expect(retry.maxTokens).toBeGreaterThan(requests[0]!.maxTokens);
		expect(retry.maxTokens + 2 * (estimateTextTokens(retry.system) + estimateTextTokens(retry.prompt))).toBeLessThanOrEqual(15_000);
		expect(requests[2]!.maxTokens).toBe(512);
	});
});

describe("completed episode limits", () => {
	function entry(id: string, role: string, content: unknown, toolCallId?: string): ProjectedSessionEntry {
		const message = { role, content, toolCallId };
		return { sourceEntry: { type: "message", id, message }, messages: [message] } as unknown as ProjectedSessionEntry;
	}
	const call = (id: string) => ({ type: "toolCall", name: "read", arguments: {}, id });
	const result = (id: string) => entry(id, "toolResult", [{ type: "text", text: "x".repeat(400) }], id);
	const entries = [
		entry("task", "user", "task"),
		entry("first", "assistant", [call("a"), call("b")]), result("a"), result("b"),
		entry("second", "assistant", [call("c")]), result("c"),
		entry("final", "assistant", [{ type: "text", text: "important result".repeat(100) }]),
		entry("next", "user", "continue"),
	];
	const options = { keepRecentToolRounds: 0, minSegmentTokens: 1 };

	it.each([{ maxRoundsPerSegment: 1 }, { maxSegmentTokens: 300 }])("splits only between complete tool rounds (%j)", (caps) => {
		const { segments } = indexSegments(entries, { ...options, ...caps });
		expect(segments.map((part) => part.kind)).toEqual(["rounds", "rounds"]);
		expect(segments.map((part) => part.messages.map((item) => item.entryId))).toEqual([["first", "a", "b"], ["second", "c"]]);
		expect(segments.flatMap((part) => segmentEdits(part, "summary").map((edit) => edit.targetId))).not.toContain("final");
	});

	it("counts the final answer when fitting a whole episode and never abbreviates it in edits", () => {
		const whole = indexSegments(entries, options).segments[0]!;
		expect(whole.kind).toBe("episode");
		expect(segmentEdits(whole, "summary").map((edit) => edit.targetId)).not.toContain("final");
		const split = indexSegments(entries, { ...options, maxSegmentTokens: 500 }).segments;
		expect(split.map((part) => part.kind)).toEqual(["rounds"]);
		expect(split[0]!.messages.at(-1)!.entryId).toBe("c");
	});
});
