// SPDX-License-Identifier: MIT
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { SessionManager, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { contextArchiveId, contextArchivePath } from "../src/sol-pi/extensions/live-compact/archive.ts";
import { findIncompleteBatches } from "../src/sol-pi/extensions/live-compact/commit.ts";
import { createDynamicCompactExtension, type CycleReport } from "../src/sol-pi/extensions/live-compact/dynamic.ts";
import { deterministicPlanner, renderSegment, type Planner } from "../src/sol-pi/extensions/live-compact/planner.ts";
import { parseLiveCompactConfig } from "../src/sol-pi/live-compact-config.mjs";
import { runtimeRoot } from "../src/sol-pi/runtime-paths.ts";
import { plainTheme } from "./helpers.ts";

async function exercise(mode: "cancel" | "archive_failure" | "budget") {
	const root = await mkdtemp(join(tmpdir(), "sol-commit-"));
	try {
		const manager = SessionManager.inMemory(root);
		vi.spyOn(manager, "getSessionDir").mockReturnValue(root);
		for (let i = 0; i < 16; i++) {
			const id = `dump-${i}`;
			manager.appendMessage({ role: "user", content: `task ${i}`, timestamp: i });
			manager.appendMessage(fauxAssistantMessage(fauxToolCall("dump", {}, { id }), { stopReason: "toolUse" }));
			manager.appendMessage({ role: "toolResult", toolName: "dump", toolCallId: id, timestamp: i, isError: false,
				content: [{ type: "text", text: "evidence".repeat(1024) }] });
			manager.appendMessage(fauxAssistantMessage("done"));
		}
		const config = parseLiveCompactConfig({ enabled: true, strategy: "dynamic-ai", protection: { keepRecentToolRounds: 1 },
			thresholds: { targetRatio: 0.1 }, maintenance: { maxCallsPerCycle: mode === "budget" ? 2 : 4 } });
		let command!: Parameters<ExtensionAPI["registerCommand"]>[1];
		const reports: CycleReport[] = [];
		const notices: string[] = [];
		let loader!: { handleInput(data: string): void };
		let finished = false;
		const ctx = {
			mode: "tui", hasUI: true, sessionManager: manager,
			model: { contextWindow: 60_000, maxTokens: 1024 },
			ui: {
				custom: (factory: (...args: unknown[]) => typeof loader) => new Promise((resolve) => {
					loader = factory({ requestRender: () => {} }, plainTheme, {}, (value: unknown) => { finished = true; resolve(value); });
				}),
				notify: (message: string) => notices.push(message),
			},
		} as unknown as ExtensionCommandContext;
		const base = deterministicPlanner();
		let waves = 0;
		let premature = false;
		const planner: Planner = async (request, context) => {
			waves++;
			request.budget!.tryTake("step");
			request.budget!.tryTake("step");
			if (waves === 2) {
				if (mode === "cancel") {
					loader.handleInput("\x1b");
					premature = finished;
				} else if (mode === "archive_failure") {
					const id = contextArchiveId(renderSegment(request.candidates[0]!));
					await mkdir(contextArchivePath(runtimeRoot(ctx), id), { recursive: true });
				}
			}
			return base(request, context);
		};
		createDynamicCompactExtension({ config, planner, configPath: () => undefined, onReport: (report) => reports.push(report) })({
			on: () => {}, registerTool: () => {},
			registerCommand: (_name: string, spec: typeof command) => { command = spec; },
			appendEntry: (kind: string, data: unknown) => manager.appendCustomEntry(kind, data),
		} as unknown as ExtensionAPI);
		await command.handler("now", ctx);
		return { reports, notices, premature, waves, batches: findIncompleteBatches(manager.getBranch()) };
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

it("waits for cancellation acknowledgement and discards the previously verified wave on Esc", async () => {
	const result = await exercise("cancel");
	expect(result.waves).toBe(2);
	expect(result.premature).toBe(false);
	expect(result.batches).toHaveLength(0);
	expect(result.notices).toHaveLength(1);
	expect(result.notices[0]).toContain("cancelled");
});

it("never credits speculative savings after a later archive fails", async () => {
	const result = await exercise("archive_failure");
	expect(result.waves).toBe(2);
	expect(result.batches).toHaveLength(0);
	expect(result.reports[0]).toMatchObject({ outcome: "failed", selected: 0, after: result.reports[0]?.projected });
});

it("shares one budget across waves and activates only verified work when the budget runs out", async () => {
	const result = await exercise("budget");
	expect(result.waves).toBe(1);
	expect(result.batches).toHaveLength(1);
	expect(result.reports[0]).toMatchObject({ outcome: "committed", usage: { calls: 2 } });
	expect(result.reports[0]?.reason).toContain("budget reached");
});
