/*
 * SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
 * SPDX-License-Identifier: MIT
 */
/**
 * File-backed and session-scoped settings store for Live Compact's TUI settings
 * pane, following the same interaction and conflict-detection contract as
 * `/codex-settings`.
 *
 * Each setting field maps to a nested path inside `sol-pi.json`'s `liveCompact`
 * object while exposing a flat `SettingValues` record to the TUI menu. Saving
 * acquires a `.settings-lock` file, verifies that edited fields did not change
 * on disk since the baseline was observed, validates the resulting `sol-pi.json`
 * with `parseSolPiConfig`, and writes atomically via a synced temporary file and rename.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout } from "node:timers/promises";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { parseSolPiConfig } from "../../config.ts";
import {
	DEFAULT_LIVE_COMPACT_CONFIG,
	type LiveCompactCallConfig,
	type LiveCompactConfig,
	parseLiveCompactConfig,
} from "../../live-compact-config.mjs";
import {
	describeRoute,
	LIVE_COMPACT_SESSION_SETTINGS_TYPE,
	readSessionLayer,
	resolveRoutes,
	ROUTE_KINDS,
	ROUTES_ENTRY,
	RouteStore,
} from "./routes.ts";

export type SettingValue = string | number | boolean | null;
export type SettingValues = Record<string, SettingValue>;
export type SettingChanges = Record<string, SettingValue | undefined>;
type Document = Record<string, unknown>;
type FileState = {
	readonly text: string | undefined;
	/** Flat map of explicitly configured field ids in this file. */
	readonly data: Document;
	/** Raw parsed JSON document of `sol-pi.json`. */
	readonly raw: Document;
};

export type SettingsSnapshot = {
	file: string;
	values: SettingValues;
	inherited: SettingValues;
	sources: Record<string, string>;
	global: FileState;
	project: FileState;
	observed?: Record<string, [string, string]>;
};

export type SettingsSessionState = {
	changes: SettingChanges;
	baseline?: SettingsSnapshot;
};

export type SettingsField = {
	id: string;
	label: string;
	description: string;
	choices: SettingValue[];
	number?: {
		min: number;
		max: number;
		integer?: boolean;
		exclusiveMin?: boolean;
		exclusiveMax?: boolean;
		unit: string;
	};
	customText?: {
		placeholder: string;
		validate: (raw: string) => { ok: true; value: string } | { ok: false; error: string };
	};
	format?: (value: SettingValue) => string;
};

export { LIVE_COMPACT_SESSION_SETTINGS_TYPE };

function isDocument(value: unknown): value is Document {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function roundPercent(ratio: number): number {
	return Number((ratio * 100).toFixed(4));
}

function routeString(call: LiveCompactCallConfig | undefined): string | null {
	return call?.provider && call?.model ? `${call.provider}/${call.model}` : null;
}

/** Convert a validated `LiveCompactConfig` into flat `SettingValues` for the menu. */
export function configToSettingValues(config: LiveCompactConfig): SettingValues {
	return {
		strategy: config.strategy,
		summaryRoute: routeString(config.summary),
		verificationRoute: routeString(config.verification),
		startPercent: roundPercent(config.thresholds.startRatio),
		targetPercent: roundPercent(config.thresholds.targetRatio),
		keepRecentToolRounds: config.protection.keepRecentToolRounds,
		minFullRequests: config.protection.minFullRequests,
		minSavingsPercent: roundPercent(config.maintenance.minSavingsRatio),
		cooldownRequests: config.maintenance.cooldownRequests,
		retryGrowthPercent: roundPercent(config.maintenance.retryGrowthRatio),
		maxCallsPerCycle: config.maintenance.maxCallsPerCycle,
		cycleTimeoutSeconds: Math.round(config.maintenance.timeoutMs / 1_000),
		callTimeoutSeconds: Math.round(config.summary.timeoutMs / 1_000),
		observationMinBytes: config.observation.minBytes,
		excerptTargetBytes: config.observation.excerptTargetBytes,
	};
}

/** Extract only the flat setting keys that are explicitly present in a raw `sol-pi.json` document. */
export function extractExplicitFlatSettings(raw: Document): Document {
	const lc = isDocument(raw.liveCompact) ? raw.liveCompact : {};
	const out: Document = {};
	if (typeof lc.strategy === "string") out.strategy = lc.strategy;
	if (isDocument(lc.summary) && typeof lc.summary.provider === "string" && typeof lc.summary.model === "string") {
		out.summaryRoute = `${lc.summary.provider}/${lc.summary.model}`;
	}
	if (
		isDocument(lc.verification) &&
		typeof lc.verification.provider === "string" &&
		typeof lc.verification.model === "string"
	) {
		out.verificationRoute = `${lc.verification.provider}/${lc.verification.model}`;
	}
	if (isDocument(lc.thresholds)) {
		if (typeof lc.thresholds.startRatio === "number") out.startPercent = roundPercent(lc.thresholds.startRatio);
		if (typeof lc.thresholds.targetRatio === "number") out.targetPercent = roundPercent(lc.thresholds.targetRatio);
	}
	if (isDocument(lc.protection)) {
		if (typeof lc.protection.keepRecentToolRounds === "number") {
			out.keepRecentToolRounds = lc.protection.keepRecentToolRounds;
		}
		if (typeof lc.protection.minFullRequests === "number") {
			out.minFullRequests = lc.protection.minFullRequests;
		}
	}
	if (isDocument(lc.maintenance)) {
		if (typeof lc.maintenance.minSavingsRatio === "number") {
			out.minSavingsPercent = roundPercent(lc.maintenance.minSavingsRatio);
		}
		if (typeof lc.maintenance.cooldownRequests === "number") {
			out.cooldownRequests = lc.maintenance.cooldownRequests;
		}
		if (typeof lc.maintenance.retryGrowthRatio === "number") {
			out.retryGrowthPercent = roundPercent(lc.maintenance.retryGrowthRatio);
		}
		if (typeof lc.maintenance.maxCallsPerCycle === "number") {
			out.maxCallsPerCycle = lc.maintenance.maxCallsPerCycle;
		}
		if (typeof lc.maintenance.timeoutMs === "number") {
			out.cycleTimeoutSeconds = Math.round(lc.maintenance.timeoutMs / 1_000);
		}
	}
	if (isDocument(lc.summary) && typeof lc.summary.timeoutMs === "number") {
		out.callTimeoutSeconds = Math.round(lc.summary.timeoutMs / 1_000);
	} else if (isDocument(lc.verification) && typeof lc.verification.timeoutMs === "number") {
		out.callTimeoutSeconds = Math.round(lc.verification.timeoutMs / 1_000);
	}
	if (isDocument(lc.observation)) {
		if (typeof lc.observation.minBytes === "number") out.observationMinBytes = lc.observation.minBytes;
		if (typeof lc.observation.excerptTargetBytes === "number") {
			out.excerptTargetBytes = lc.observation.excerptTargetBytes;
		}
	}
	return out;
}

function setNestedRoute(lc: Document, key: "summary" | "verification", value: SettingValue | undefined): void {
	const group = isDocument(lc[key]) ? { ...lc[key] } : {};
	if (typeof value === "string" && value.includes("/")) {
		const slash = value.indexOf("/");
		group.provider = value.slice(0, slash);
		group.model = value.slice(slash + 1);
	} else {
		delete group.provider;
		delete group.model;
	}
	if (Object.keys(group).length === 0) delete lc[key];
	else lc[key] = group;
}

function setNestedField(lc: Document, groupKey: string, fieldKey: string, value: unknown): void {
	const group = isDocument(lc[groupKey]) ? { ...lc[groupKey] } : {};
	if (value === undefined) delete group[fieldKey];
	else group[fieldKey] = value;
	if (Object.keys(group).length === 0) delete lc[groupKey];
	else lc[groupKey] = group;
}

/** Apply flat `SettingChanges` onto a raw `sol-pi.json` document without losing other keys. */
export function applyFlatChangesToDocument(raw: Document, changes: SettingChanges): Document {
	// Only bootstrap a missing file. Omitted switches in an existing document mean disabled.
	const creating = Object.keys(raw).length === 0;
	const next: Document = creating ? { version: 1, observationPack: true } : { ...raw };
	const lc: Document = isDocument(raw.liveCompact) ? { ...raw.liveCompact } : creating ? { enabled: true } : {};

	for (const [id, value] of Object.entries(changes)) {
		switch (id) {
			case "strategy":
				if (value === undefined) delete lc.strategy;
				else lc.strategy = value;
				break;
			case "summaryRoute":
				setNestedRoute(lc, "summary", value);
				break;
			case "verificationRoute":
				setNestedRoute(lc, "verification", value);
				break;
			case "startPercent":
				setNestedField(lc, "thresholds", "startRatio", typeof value === "number" ? value / 100 : undefined);
				break;
			case "targetPercent":
				setNestedField(lc, "thresholds", "targetRatio", typeof value === "number" ? value / 100 : undefined);
				break;
			case "ceilingPercent":
				setNestedField(lc, "thresholds", "ceilingRatio", typeof value === "number" ? value / 100 : undefined);
				break;
			case "keepRecentToolRounds":
				setNestedField(lc, "protection", "keepRecentToolRounds", value);
				break;
			case "minFullRequests":
				setNestedField(lc, "protection", "minFullRequests", value);
				break;
			case "minSavingsPercent":
				setNestedField(lc, "maintenance", "minSavingsRatio", typeof value === "number" ? value / 100 : undefined);
				break;
			case "cooldownRequests":
				setNestedField(lc, "maintenance", "cooldownRequests", value);
				break;
			case "retryGrowthPercent":
				setNestedField(lc, "maintenance", "retryGrowthRatio", typeof value === "number" ? value / 100 : undefined);
				break;
			case "maxCallsPerCycle":
				setNestedField(lc, "maintenance", "maxCallsPerCycle", value);
				break;
			case "cycleTimeoutSeconds":
				setNestedField(lc, "maintenance", "timeoutMs", typeof value === "number" ? Math.round(value * 1_000) : undefined);
				break;
			case "callTimeoutSeconds": {
				const ms = typeof value === "number" ? Math.round(value * 1_000) : undefined;
				setNestedField(lc, "summary", "timeoutMs", ms);
				setNestedField(lc, "verification", "timeoutMs", ms);
				break;
			}
			case "observationMinBytes":
				setNestedField(lc, "observation", "minBytes", value);
				break;
			case "excerptTargetBytes":
				setNestedField(lc, "observation", "excerptTargetBytes", value);
				break;
		}
	}
	if (isDocument(lc.thresholds) && Object.hasOwn(changes, "startPercent") && !Object.hasOwn(changes, "ceilingPercent")) {
		// Clean up any legacy `ceilingRatio` (urgent) when saving two-threshold (target + trigger) settings;
		// `parseLiveCompactConfig` automatically derives the internal emergency ceiling above `startRatio`.
		setNestedField(lc, "thresholds", "ceilingRatio", undefined);
	}
	next.liveCompact = lc;
	return next;
}

/** Build and validate a `LiveCompactConfig` from flat `SettingValues` on top of `baseConfig`. */
export function settingValuesToConfig(values: SettingValues, baseConfig: LiveCompactConfig = DEFAULT_LIVE_COMPACT_CONFIG): LiveCompactConfig {
	const rawBase: Document = {
		version: 1,
		observationPack: true,
		liveCompact: {
			enabled: baseConfig.enabled,
			strategy: baseConfig.strategy,
			thresholds: { ...baseConfig.thresholds },
			protection: { ...baseConfig.protection },
			observation: { ...baseConfig.observation },
			summary: { ...baseConfig.summary },
			verification: { ...baseConfig.verification },
			background: { ...baseConfig.background },
			limits: { ...baseConfig.limits },
			budget: { ...baseConfig.budget },
			maintenance: { ...baseConfig.maintenance },
		},
	};
	const updated = applyFlatChangesToDocument(rawBase, values);
	return parseLiveCompactConfig(updated.liveCompact);
}

export function observedSetting(snapshot: SettingsSnapshot, id: string): [string, string] {
	return (
		snapshot.observed?.[id] ?? [
			createHash("sha256")
				.update(JSON.stringify(snapshot.global.data[id]) ?? "undefined")
				.digest("hex"),
			createHash("sha256")
				.update(JSON.stringify(snapshot.project.data[id]) ?? "undefined")
				.digest("hex"),
		]
	);
}

/** Retain conflict evidence for session overrides across menu reopenings. */
export function sessionBaseline(snapshot: SettingsSnapshot, session: SettingsSessionState): SettingsSnapshot {
	const baseline = session.baseline;
	if (!baseline) return snapshot;
	return {
		...snapshot,
		file: baseline.file,
		observed: Object.fromEntries(Object.keys(session.changes).map((id) => [
			id,
			baseline.observed?.[id] ?? observedSetting(baseline.observed ? snapshot : baseline, id),
		])),
	};
}

async function read(file: string): Promise<FileState> {
	let text: string;
	try {
		text = await readFile(file, "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") {
			return { text: undefined, data: {}, raw: {} };
		}
		throw new Error(`Cannot read ${file}. Check file permissions.`, { cause: error });
	}
	try {
		const raw: unknown = JSON.parse(text);
		if (!isDocument(raw)) throw new Error("Expected an object.");
		return { text, data: extractExplicitFlatSettings(raw), raw };
	} catch (error) {
		throw new Error(`Invalid settings in ${file}. Fix the JSON object and reopen the menu.`, {
			cause: error,
		});
	}
}

export class SettingsStore {
	readonly globalFile: string;
	readonly projectFile: string | undefined;
	readonly locked: Record<string, string> = {};
	private readonly startup: LiveCompactConfig;

	constructor(globalFile: string, projectFile: string | undefined, startup: LiveCompactConfig) {
		this.globalFile = globalFile;
		this.projectFile = projectFile;
		this.startup = startup;
	}

	/** In SoL-Pi, a project file replaces the global file when present. */
	async load(): Promise<SettingsSnapshot> {
		const global = await read(this.globalFile);
		const project = this.projectFile ? await read(this.projectFile) : { text: undefined, data: {}, raw: {} };
		const isProject = this.projectFile !== undefined && project.text !== undefined;
		const effective = isProject ? project : global;
		const values = configToSettingValues(effective.text === undefined ? this.startup : parseSolPiConfig(effective.raw).liveCompact);
		// Resetting a project field uses schema defaults, never the shadowed global file.
		const inherited = configToSettingValues(DEFAULT_LIVE_COMPACT_CONFIG);
		const sources: Record<string, string> = {};
		for (const id of Object.keys(values)) {
			sources[id] = Object.hasOwn(effective.data, id)
				? isProject ? "project" : "global"
				: "default";
		}
		return {
			file: isProject && this.projectFile ? this.projectFile : this.globalFile,
			values,
			inherited,
			sources,
			global,
			project,
		};
	}

	async save(
		baseline: SettingsSnapshot,
		changes: SettingChanges,
		signal: AbortSignal,
		guard: (values: SettingValues) => void,
	): Promise<SettingsSnapshot> {
		const keys = Object.keys(changes);
		if (keys.length === 0) return baseline;
		if (baseline.file !== this.globalFile && baseline.file !== this.projectFile) {
			throw new Error("The settings scope changed. Review the configuration before saving.");
		}
		await mkdir(dirname(baseline.file), { recursive: true });
		const lockPath = `${baseline.file}.settings-lock`;
		let lock;
		for (let attempt = 0; attempt < 40; attempt += 1) {
			signal.throwIfAborted();
			try {
				lock = await open(lockPath, "wx", 0o600);
				break;
			} catch (error) {
				if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") throw error;
				await setTimeout(50, undefined, { signal });
			}
		}
		if (!lock) {
			throw new Error(`Settings are locked at ${lockPath}. Wait for the other writer or review the stale lock.`);
		}
		const temporary = `${baseline.file}.${randomUUID()}.tmp`;
		let temporaryCreated = false;
		try {
			const current = await this.load();
			if (current.file !== baseline.file) {
				throw new Error("The settings scope changed. Reopen the menu to review the save target.");
			}
			for (const id of keys) {
				if (JSON.stringify(observedSetting(current, id)) !== JSON.stringify(observedSetting(baseline, id))) {
					throw new Error(`Setting ${id} changed on disk. Reopen the menu to review it.`);
				}
			}
			const isProject = current.file !== this.globalFile;
			const target = isProject ? current.project : current.global;
			const nextRaw = applyFlatChangesToDocument(target.raw, changes);
			const values = configToSettingValues(parseSolPiConfig(nextRaw).liveCompact);
			guard(values);
			signal.throwIfAborted();
			const mode = await stat(current.file).then(
				(metadata) => metadata.mode & 0o777,
				(error: unknown) => {
					if (error instanceof Error && "code" in error && error.code === "ENOENT") return 0o600;
					throw error;
				},
			);
			const serialized = `${JSON.stringify(nextRaw, null, 2)}\n`;
			await open(temporary, "wx", mode).then(async (handle) => {
				temporaryCreated = true;
				try {
					await handle.writeFile(serialized);
					await handle.sync();
				} finally {
					await handle.close();
				}
			});
			const verified = await this.load();
			if (
				verified.file !== current.file ||
				verified.global.text !== current.global.text ||
				verified.project.text !== current.project.text
			) {
				throw new Error("Settings changed while saving. Reopen the menu to review them.");
			}
			signal.throwIfAborted();
			guard(values);
			await rename(temporary, current.file);
			temporaryCreated = false;
			const savedData = extractExplicitFlatSettings(nextRaw);
			const saved: FileState = { text: serialized, data: savedData, raw: nextRaw };
			return {
				...current,
				values,
				sources: {
					...current.sources,
					...Object.fromEntries(
						keys.map((id) => [
							id,
							Object.hasOwn(savedData, id) ? (isProject ? "project" : "global") : "default",
						]),
					),
				},
				global: isProject ? current.global : saved,
				project: isProject ? saved : current.project,
			};
		} finally {
			if (temporaryCreated) await unlink(temporary);
			await lock.close();
			await unlink(lockPath);
		}
	}
}

export type SettingsSessionContext = {
	sessionManager: Pick<ExtensionContext["sessionManager"], "getSessionId" | "getEntries" | "getBranch"> &
		Partial<Pick<ExtensionContext["sessionManager"], "getLeafId" | "getEntry">>;
};

function valid(field: SettingsField, value: unknown): value is SettingValue {
	if (field.choices.some((choice) => choice === value)) return true;
	if (field.customText && typeof value === "string") return field.customText.validate(value).ok;
	const rule = field.number;
	return Boolean(
		rule &&
			typeof value === "number" &&
			Number.isFinite(value) &&
			(!rule.integer || Number.isInteger(value)) &&
			(rule.exclusiveMin ? value > rule.min : value >= rule.min) &&
			(rule.exclusiveMax ? value < rule.max : value <= rule.max),
	);
}

/** Session-wide preferences keyed by sessionId so a new session or fork starts from configuration files. */
export function readSessionSettings(
	ctx: SettingsSessionContext,
	fields: SettingsField[],
) {
	return decodeSessionSettings(currentSessionLayer(ctx), fields);
}

function currentSessionLayer({ sessionManager: manager }: SettingsSessionContext) {
	return readSessionLayer(manager.getEntries?.() ?? manager.getBranch(), manager.getSessionId?.() ?? "default");
}

type SessionLayer = ReturnType<typeof readSessionLayer>;

function decodeSessionSettings({ routes, settings: data }: SessionLayer, fields: SettingsField[]) {
	const values: SettingValues = {};
	const session: SettingsSessionState = { changes: {} };
	const observed: Record<string, [string, string]> = {};
	if (data && isDocument(data.values) && isDocument(data.changes) && isDocument(data.observed)) {
		for (const [id, change] of Object.entries(data.changes)) {
			// Strategy is fixed when registering the extension, even for older snapshots.
			if (id === "strategy" || !Array.isArray(change) || change.length > 1) continue;
			const hashes = data.observed[id];
			if (!Array.isArray(hashes) || hashes.length !== 2) continue;
			const [globalHash, projectHash] = hashes;
			if (typeof globalHash !== "string" || typeof projectHash !== "string") continue;
			observed[id] = [globalHash, projectHash];
			if (id === "summaryRoute" || id === "verificationRoute") continue;
			const field = fields.find((candidate) => candidate.id === id);
			const value: unknown = change.length ? change[0] : data.values[id];
			if (!field || !valid(field, value)) continue;
			values[id] = value;
			session.changes[id] = change.length ? value : undefined;
		}
	}
	for (const kind of ROUTE_KINDS) {
		const route = routes[kind];
		if (route === undefined || route === "inherit") continue;
		const id = `${kind}Route`;
		values[id] = session.changes[id] = route === null ? null : describeRoute(route);
	}
	if (typeof data?.file === "string" && Object.keys(session.changes).some((id) => Object.hasOwn(observed, id))) {
		session.baseline = {
			file: data.file,
			observed,
			values: {},
			inherited: {},
			sources: {},
			global: { text: undefined, data: {}, raw: {} },
			project: { text: undefined, data: {}, raw: {} },
		};
	}
	return { values, session, routes };
}

export function sessionSettingsEntry(
	sessionId: string,
	values: SettingValues,
	session: SettingsSessionState,
) {
	const changes = Object.entries(session.changes).filter(([id]) => id !== "strategy");
	return {
		version: 1,
		sessionId,
		values: Object.fromEntries(changes.map(([id]) => [id, values[id]])),
		changes: Object.fromEntries(changes.map(([id, value]) => [id, value === undefined ? [] : [value]])),
		file: session.baseline?.file,
		observed: Object.fromEntries(
			changes.map(([id]) => {
				if (!session.baseline) throw new Error("Missing session settings conflict baseline.");
				return [id, observedSetting(session.baseline, id)];
			}),
		),
	};
}

/** One disk snapshot and one session layer feed the planner, command status and settings pane. */
export class LiveCompactConfigResolver {
	private readonly store: RouteStore;
	private readonly startup: LiveCompactConfig;
	private sessionCache?: {
		manager: SettingsSessionContext["sessionManager"];
		sessionId: string;
		leaf: string | null;
		layer: SessionLayer;
	};

	constructor(startup: LiveCompactConfig, initialPath?: string) {
		this.startup = startup;
		this.store = new RouteStore(startup);
		if (initialPath) this.prime(initialPath);
	}

	prime(path: string | undefined): void {
		// A tree navigation can return to the same leaf after edits on another branch.
		this.sessionCache = undefined;
		this.store.global(path);
	}

	readDisk(path: string | undefined) {
		const disk = this.store.global(path);
		return { config: disk.config ?? this.startup, error: disk.error, hasGlobal: !!disk.config };
	}

	/** getEntries copies the entire session. Reuse the last layer only for proven appends. */
	private sessionLayer(ctx: SettingsSessionContext): SessionLayer {
		const manager = ctx.sessionManager;
		const leaf = manager.getLeafId?.();
		if (leaf === undefined || !manager.getEntry) {
			this.sessionCache = undefined;
			return currentSessionLayer(ctx);
		}
		const sessionId = manager.getSessionId?.() ?? "default";
		const cached = this.sessionCache;
		if (cached?.manager === manager && cached.sessionId === sessionId) {
			let cursor = leaf;
			// Bound the walk for branch changes, large imports or malformed parent links.
			for (let steps = 0; steps < 128; steps += 1) {
				if (cursor === cached.leaf) {
					cached.leaf = leaf;
					return cached.layer;
				}
				if (cursor === null) break;
				const entry = manager.getEntry(cursor);
				if (!entry) break;
				if (entry.type === "custom" && (entry.customType === ROUTES_ENTRY || entry.customType === LIVE_COMPACT_SESSION_SETTINGS_TYPE)) {
					break;
				}
				cursor = entry.parentId;
			}
		}
		const layer = currentSessionLayer(ctx);
		this.sessionCache = { manager, sessionId, leaf, layer };
		return layer;
	}

	resolve(ctx: SettingsSessionContext, configPath: string | undefined, fields: SettingsField[]) {
		const disk = this.readDisk(configPath);
		const saved = decodeSessionSettings(this.sessionLayer(ctx), fields);
		const running = this.startup.strategy;
		const pendingStrategy = disk.config.strategy !== running ? disk.config.strategy : undefined;
		let config = pendingStrategy ? { ...disk.config, strategy: running } : disk.config;
		// Apply only explicit changes: round-tripping the entire menu would replace
		// independent per-call timeouts and unrelated, higher precision settings.
		const { summaryRoute: _summary, verificationRoute: _verification, ...changes } = saved.values;
		if (Object.keys(changes).length) {
			try {
				config = settingValuesToConfig(changes, config);
			} catch {
				// A disk edit may invalidate a session threshold pair. Still honor the routes.
			}
		}
		const routes = resolveRoutes(config, saved.routes, disk.hasGlobal, disk.error);
		if (routes.summary.call !== config.summary || routes.verification.call !== config.verification) {
			config = { ...config, summary: routes.summary.call, verification: routes.verification.call };
		}
		return { config, session: saved.session, routes, pendingStrategy, diskError: disk.error };
	}
}
