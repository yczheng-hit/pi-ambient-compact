// SPDX-License-Identifier: MIT
import { mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { createLiveCompactExtension } from "../src/sol-pi/extensions/live-compact/index.ts";
import { parseRouteArgument, ROUTES_ENTRY, writeGlobalRoute } from "../src/sol-pi/extensions/live-compact/routes.ts";
import { settingsMenu } from "../src/sol-pi/extensions/live-compact/settings-menu.ts";
import { buildLiveCompactSettingFields } from "../src/sol-pi/extensions/live-compact/settings-pane.ts";
import {
	configToSettingValues,
	LIVE_COMPACT_SESSION_SETTINGS_TYPE,
	LiveCompactConfigResolver,
	sessionSettingsEntry,
	SettingsStore,
} from "../src/sol-pi/extensions/live-compact/settings-store.ts";
import { parseLiveCompactConfig } from "../src/sol-pi/live-compact-config.mjs";

const fields = buildLiveCompactSettingFields();
const startup = parseLiveCompactConfig({
	enabled: true,
	strategy: "dynamic-ai",
	summary: { provider: "p", model: "one", timeoutMs: 31_500 },
	verification: { provider: "p", model: "verify", timeoutMs: 79_500 },
});

function fixture(cleanup: (fn: () => void) => void) {
	const dir = mkdtempSync(join(tmpdir(), "lc-runtime-"));
	cleanup(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "sol-pi.json");
	const document = { version: 1, observationPack: true, liveCompact: startup };
	writeFileSync(path, JSON.stringify(document));
	return { path, document, store: new SettingsStore(path, undefined, startup) };
}

function session() {
	const entries: SessionEntry[] = [];
	let leaf: string | null = null;
	let sessionId = "a";
	const getEntries = vi.fn(() => entries.slice());
	const sessionManager = {
		getSessionId: () => sessionId,
		getEntries,
		getBranch: () => entries,
		getLeafId: () => leaf,
		getEntry: (id: string) => entries.find((entry) => entry.id === id),
	};
	return {
		sessionManager,
		append(customType: string, data: unknown) {
			const id = String(entries.length);
			entries.push({ type: "custom", timestamp: "", customType, data, parentId: leaf, id } as SessionEntry);
			leaf = id;
		},
		moveTo(id: string | null) { leaf = id; },
		switchTo(id: string) { sessionId = id; },
	};
}

function mountMenu(factory: ReturnType<typeof settingsMenu>) {
	const bindings: Record<string, string> = {
		"tui.select.confirm": "\r", "tui.input.tab": "\t", "tui.select.up": "\x1b[A", "tui.select.down": "\x1b[B",
	};
	return factory(
		{ requestRender: () => {}, terminal: { rows: 30 } },
		{ fg: (_color: string, value: string) => value, bold: (value: string) => value } as never,
		{ matches: (data: string, id: string) => data === bindings[id], getKeys: () => [] } as never,
		() => {},
	);
}

describe("Ambient Compact runtime settings", () => {
	it("uses the same CLI and TUI overrides, retaining working/null and clearing only the requested kind", async ({ onTestFinished }) => {
		const { path, store } = fixture(onTestFinished);
		const ctx = session();
		const resolver = new LiveCompactConfigResolver(startup, path);
		const resolve = () => resolver.resolve(ctx, path, fields);
		const baseline = await store.load();
		const changes = { summaryRoute: "p/tui", verificationRoute: null, cooldownRequests: 6 };
		const snapshot = sessionSettingsEntry("a", { ...baseline.values, ...changes }, { changes, baseline });
		ctx.append(LIVE_COMPACT_SESSION_SETTINGS_TYPE, {
			...snapshot,
			values: { ...snapshot.values, strategy: "local-tools" },
			changes: { ...snapshot.changes, strategy: ["local-tools"] },
			observed: { ...snapshot.observed, strategy: ["old", "old"] },
		});
		expect(resolve().config).toMatchObject({
			strategy: "dynamic-ai", summary: { model: "tui", timeoutMs: 31_500 },
			verification: { timeoutMs: 79_500 }, maintenance: { cooldownRequests: 6 },
		});
		expect(resolve().session.changes).toEqual(changes);
		ctx.append(ROUTES_ENTRY, { v: 1, summary: { provider: "p", model: "old/cli" } });
		expect(resolve().session.changes.summaryRoute).toBe("p/tui");
		ctx.append(ROUTES_ENTRY, { v: 1, sessionId: "a", summary: { provider: "p", model: "cli" } });
		expect(resolve().session.changes.summaryRoute).toBe("p/cli");
		ctx.append(ROUTES_ENTRY, { v: 1, sessionId: "a", summary: "inherit" });
		ctx.append(ROUTES_ENTRY, { v: 1, sessionId: "b", summary: null });
		ctx.append(LIVE_COMPACT_SESSION_SETTINGS_TYPE, { ...snapshot, sessionId: "b" });
		expect(resolve().routes.summary).toMatchObject({ source: "global", call: { model: "one" } });
		expect(resolve().routes.verification.source).toBe("session");
		expect(resolve().config.verification.model).toBeUndefined();
		expect(resolve().session.changes).toEqual({ verificationRoute: null, cooldownRequests: 6 });
		writeGlobalRoute(path, "summary", { provider: "p", model: "two" });
		expect(resolve().config.summary.model).toBe("two");
		expect(parseRouteArgument("working")).toBeNull();
		ctx.append(ROUTES_ENTRY, { v: 1, summary: null });
		expect(resolve().config.summary.model).toBe("two");
		ctx.append(ROUTES_ENTRY, { v: 1, sessionId: "a", summary: null });
		ctx.append(ROUTES_ENTRY, { v: 1, summary: "inherit" });
		expect(resolve().config.summary.model).toBeUndefined();
		ctx.append(ROUTES_ENTRY, { v: 1, sessionId: "a", summary: "inherit" });
		expect(resolver.resolve(ctx, undefined, fields).routes.summary).toMatchObject({ source: "startup", call: { model: "one" } });
		ctx.append(ROUTES_ENTRY, { v: 1, verification: { provider: "p", model: "legacy" } });
		ctx.switchTo("fork");
		expect(resolve().session.changes).toEqual({});
		expect(resolve().routes.summary).toMatchObject({ source: "global", call: { model: "two" } });
	});

	it("reuses disk and session snapshots across normal appends, but refreshes for edits, branch changes and session switches", ({ onTestFinished }) => {
		const { path, document } = fixture(onTestFinished);
		const ctx = session();
		const resolver = new LiveCompactConfigResolver(startup);
		const resolve = () => resolver.resolve(ctx, path, fields);
		const first = resolve();
		ctx.append("ordinary", {});
		ctx.append("ordinary", {});
		expect(resolve().config).toBe(first.config);
		expect(ctx.sessionManager.getEntries).toHaveBeenCalledTimes(1);
		const { mtime } = statSync(path);
		writeFileSync(`${path}.new`, JSON.stringify(document).replace('"one"', '"two"'));
		utimesSync(`${path}.new`, mtime, mtime);
		renameSync(`${path}.new`, path);
		expect(resolve().config.summary.model).toBe("two");
		writeFileSync(path, "{");
		expect(resolve().diskError).toBeDefined();
		expect(resolve().config.summary.model).toBe("two");
		ctx.append(ROUTES_ENTRY, { v: 1, sessionId: "a", summary: null });
		ctx.append("ordinary", {});
		expect(resolve().config.summary.model).toBeUndefined();
		expect(ctx.sessionManager.getEntries).toHaveBeenCalledTimes(2);
		ctx.moveTo("0");
		resolve();
		expect(ctx.sessionManager.getEntries).toHaveBeenCalledTimes(3);
		ctx.switchTo("b");
		expect(resolve().config.summary.model).toBe("two");
		expect(ctx.sessionManager.getEntries).toHaveBeenCalledTimes(4);
	});

	it("saves non-route settings but shares only models explicitly selected in this menu", async ({ onTestFinished }) => {
		const { path, store } = fixture(onTestFinished);
		const snapshot = await store.load();
		const ctx = session();
		const resolver = new LiveCompactConfigResolver(startup, path);
		const resolve = () => resolver.resolve(ctx, path, fields);
		const changes = { verificationRoute: null, cooldownRequests: 6 };
		ctx.append(LIVE_COMPACT_SESSION_SETTINGS_TYPE, sessionSettingsEntry("a", changes, { changes, baseline: snapshot }));
		ctx.append(ROUTES_ENTRY, { v: 1, sessionId: "a", summary: { provider: "p", model: "private" } });
		const menu = mountMenu(settingsMenu({
			title: "Settings", store, snapshot, current: configToSettingValues(resolve().config), session: resolve().session,
			fields: ["targetPercent", "summaryRoute", "verificationRoute"].map((id) => fields.find((field) => field.id === id)!),
			status: () => "", prepare: async () => {}, guard: () => {},
			apply: (values, next) => ctx.append(LIVE_COMPACT_SESSION_SETTINGS_TYPE, sessionSettingsEntry("a", values, next)),
		}));
		onTestFinished(() => menu.dispose?.());
		const save = async (...keys: string[]) => {
			menu.render(120);
			for (const key of [...keys, "\x13"]) menu.handleInput!(key);
			await vi.waitFor(() => expect(menu.render(120).join("\n")).toContain("Saved and applied."));
			return (await store.load()).values;
		};
		// A concurrent change to an untouched model must neither conflict nor be overwritten.
		writeGlobalRoute(path, "summary", { provider: "p", model: "new" });
		const down = "\x1b[B";
		expect(await save("\r", down, "\r")).toMatchObject({
			targetPercent: 55, cooldownRequests: 6, summaryRoute: "p/new", verificationRoute: "p/verify",
		});
		expect(resolve().session.changes).toEqual({ summaryRoute: "p/private", verificationRoute: null });
		// Re-selecting the displayed session model explicitly promotes just that route.
		expect(await save(down, "\r", "\r")).toMatchObject({ summaryRoute: "p/private", verificationRoute: "p/verify" });
		expect(resolve().session.changes).toEqual({ verificationRoute: null });
		expect((await save(down, "\r", "\r")).verificationRoute).toBeNull();
		expect(resolve().session.changes).toEqual({});
	});

	it("refuses session strategy changes and shows running versus pending until reload", async ({ onTestFinished }) => {
		const { path, store } = fixture(onTestFinished);
		const ctx = session();
		const resolver = new LiveCompactConfigResolver(startup, path);
		const snapshot = await store.load();
		const apply = vi.fn();
		const menu = mountMenu(settingsMenu({
			title: "Settings", store, snapshot, current: configToSettingValues(startup), fields,
			session: { changes: {} }, status: () => "", prepare: async () => {}, guard: () => {}, apply,
		}));
		const render = () => menu.render(120).join("\n");
		render();
		for (const key of ["\r", "\u001b[B", "\r", "\t", "\r"]) menu.handleInput!(key);
		expect(render()).toContain("Strategy cannot be applied to a session");
		expect(apply).not.toHaveBeenCalled();
		expect((await store.load()).values.strategy).toBe("dynamic-ai");
		menu.handleInput!("\x13");
		await vi.waitFor(() => expect(render()).toContain("Running: dynamic-ai · Pending: local-tools (/reload)"));
		expect(apply).toHaveBeenCalledWith(expect.objectContaining({ strategy: "dynamic-ai" }), { changes: {} });
		expect(resolver.resolve(ctx, path, fields)).toMatchObject({ config: { strategy: "dynamic-ai" }, pendingStrategy: "local-tools" });
		const reloaded = parseLiveCompactConfig(JSON.parse(readFileSync(path, "utf8")).liveCompact);
		expect(new LiveCompactConfigResolver(reloaded).resolve(ctx, path, fields).config.strategy).toBe("local-tools");
		menu.dispose?.();
	});

	it("rejects invalid full documents on hot reload and before either writer modifies the file", async ({ onTestFinished }) => {
		const { path, document, store } = fixture(onTestFinished);
		const baseline = await store.load();
		const resolver = new LiveCompactConfigResolver(startup, path);
		const ctx = session();
		const liveCompact = { ...startup, strategy: "local-tools" };
		for (const invalid of [
			{ version: 2 }, { version: undefined }, { unknown: true }, { actionFusion: "false" },
			{ evidencePreservingReducerProvider: " " }, { cacheWriteReadRatio: -1 },
			{ observationPack: false }, { evidencePreservingReducer: true },
		]) {
			const text = JSON.stringify({ ...document, liveCompact, ...invalid });
			writeFileSync(path, text);
			const result = resolver.resolve(ctx, path, fields);
			expect(result.diskError).toBeDefined();
			expect(result.pendingStrategy).toBeUndefined();
			expect(() => writeGlobalRoute(path, "summary", null)).toThrow(/SoL-Pi config/u);
			await expect(store.save(baseline, { cooldownRequests: 6 }, new AbortController().signal, () => {}))
				.rejects.toThrow(/SoL-Pi config/u);
			expect(readFileSync(path, "utf8")).toBe(text);
		}
		writeFileSync(path, JSON.stringify({ liveCompact }));
		expect(resolver.readDisk(path).error).toBeDefined();
		expect(new LiveCompactConfigResolver(startup).readDisk(path).config.strategy).toBe("local-tools");
		expect(() => writeGlobalRoute(path, "summary", null)).toThrow(/version/u);
	});

	it("shares the write lock and detects a CLI edit made while the TUI was open", async ({ onTestFinished }) => {
		const { path, store } = fixture(onTestFinished);
		const baseline = await store.load();
		writeGlobalRoute(path, "summary", { provider: "p", model: "new" });
		await expect(store.save(baseline, { summaryRoute: null }, new AbortController().signal, () => {})).rejects.toThrow(/changed on disk/u);
		writeFileSync(`${path}.settings-lock`, "");
		expect(() => writeGlobalRoute(path, "summary", null)).toThrow(/locked/u);
		expect((await store.load()).values.summaryRoute).toBe("p/new");
	});

	it("warns instead of reporting status for local-tools now and model commands", async () => {
		let command!: Parameters<ExtensionAPI["registerCommand"]>[1];
		const notify = vi.fn();
		await createLiveCompactExtension({ config: parseLiveCompactConfig({ enabled: true }) })({
			on: () => {}, registerCommand: (_name: string, spec: typeof command) => { command = spec; },
		} as unknown as ExtensionAPI);
		for (const args of ["now", "model summary default"]) {
			await command.handler(args, { ui: { notify } } as unknown as ExtensionCommandContext);
			expect(notify).toHaveBeenLastCalledWith(expect.stringMatching(/not supported in local-tools.*dynamic-ai.*reload/u), "warning");
		}
	});
});
