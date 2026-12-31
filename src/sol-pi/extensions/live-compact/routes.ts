/*
 * SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
 * SPDX-License-Identifier: MIT
 */
/**
 * Effective summary and verification model routes of the dynamic-ai planner.
 *
 * Precedence, per route kind:
 *   1. the latest session setting from the TUI or `/ambient-compact model`;
 *      `default` clears it, while `working` explicitly follows the working model;
 *   2. the global default in the effective `sol-pi.json`, re-read whenever the file changes, so
 *      a `--global` change made in one session applies to every running session's next cycle;
 *   3. the configuration loaded at startup.
 * An empty route follows the working model.
 */
import { randomUUID } from "node:crypto";
import { closeSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { parseSolPiConfig } from "../../config.ts";
import {
	type LiveCompactCallConfig,
	type LiveCompactConfig,
	type LiveCompactModelRoute,
	parseLiveCompactConfig,
} from "../../live-compact-config.mjs";

export const ROUTES_ENTRY = "sol-pi-live-compact-routes-v1";
export type RouteKind = "summary" | "verification";
export const ROUTE_KINDS: readonly RouteKind[] = ["summary", "verification"];

export const LIVE_COMPACT_SESSION_SETTINGS_TYPE = "sol-pi:live-compact-settings-v1";

/** A missing key leaves the previous override alone; `inherit` cancels it; legacy null means working. */
type RouteOverride = LiveCompactModelRoute | "inherit" | null;
export interface RoutesOverride {
	readonly v: 1;
	readonly sessionId?: string;
	readonly summary?: RouteOverride;
	readonly verification?: RouteOverride;
}

export type RouteSource = "session" | "global" | "startup";

export interface EffectiveRoute {
	readonly call: LiveCompactCallConfig;
	readonly source: RouteSource;
}

export function describeRoute(route: LiveCompactModelRoute): string {
	return route.provider && route.model ? `${route.provider}/${route.model}` : "working model";
}

/** Both keywords omit a provider/model; session writers encode `default` as `inherit`. */
export function parseRouteArgument(text: string): LiveCompactModelRoute | null | undefined {
	const value = text.trim();
	if (value === "default" || value === "working") return null;
	const slash = value.indexOf("/");
	if (slash <= 0 || slash === value.length - 1) return undefined;
	return { provider: value.slice(0, slash), model: value.slice(slash + 1) };
}

/** A TUI entry is a full snapshot; more recent CLI entries patch one route at a time. */
export function readSessionLayer(entries: readonly SessionEntry[], sessionId?: string) {
	const routes: Partial<Record<RouteKind, RouteOverride>> = {};
	for (let index = entries.length - 1; index >= 0; index -= 1) {
		const entry = entries[index]!;
		if (entry.type !== "custom") continue;
		if (entry.customType === ROUTES_ENTRY) {
			const data = entry.data as RoutesOverride | undefined;
			// Forks copy their parent's entries. An unowned legacy route is safe only for unscoped readers.
			if (data?.v !== 1 || (sessionId !== undefined && data.sessionId !== sessionId)) continue;
			for (const kind of ROUTE_KINDS) {
				if (Object.hasOwn(routes, kind)) continue;
				const route = data[kind];
				if (
					route === "inherit" || route === null ||
					(typeof route?.provider === "string" && route.provider.trim() && typeof route.model === "string" && route.model.trim())
				) {
					routes[kind] = route;
				}
			}
		} else if (entry.customType === LIVE_COMPACT_SESSION_SETTINGS_TYPE) {
			const data = entry.data as Record<string, unknown> | undefined;
			if (data?.version !== 1 || (sessionId !== undefined && data.sessionId !== sessionId)) continue;
			if (!data.changes || typeof data.changes !== "object" || Array.isArray(data.changes)) continue;
			for (const kind of ROUTE_KINDS) {
				if (Object.hasOwn(routes, kind)) continue;
				const change = (data.changes as Record<string, unknown>)[`${kind}Route`];
				if (!Array.isArray(change) || change.length !== 1) continue;
				const raw: unknown = change[0];
				if (raw === null) routes[kind] = null;
				else if (typeof raw === "string" && raw.includes("/")) routes[kind] = parseRouteArgument(raw);
			}
			return { routes, settings: data };
		}
	}
	return { routes, settings: undefined };
}

function withRoute(call: LiveCompactCallConfig, route: LiveCompactModelRoute | null): LiveCompactCallConfig {
	const { provider: _provider, model: _model, ...rest } = call;
	return route?.provider && route.model ? { ...rest, provider: route.provider, model: route.model } : rest;
}

export type EffectiveRoutes = Record<RouteKind, EffectiveRoute> & { readonly globalError?: string };

export function resolveRoutes(
	config: LiveCompactConfig,
	overrides: Partial<Record<RouteKind, RouteOverride>>,
	hasGlobal: boolean,
	error?: string,
): EffectiveRoutes {
	const resolve = (kind: RouteKind): EffectiveRoute => {
		const route = overrides[kind];
		if (route !== undefined && route !== "inherit") return { call: withRoute(config[kind], route), source: "session" };
		return { call: config[kind], source: hasGlobal ? "global" : "startup" };
	};
	return { summary: resolve("summary"), verification: resolve("verification"), ...(error ? { globalError: error } : {}) };
}

function readDocument(text: string) {
	let record: unknown;
	try {
		record = JSON.parse(text);
	} catch {
		// JSON.parse diagnostics may echo private file contents into command output.
		throw new Error("Invalid JSON in sol-pi.json.");
	}
	if (!record || typeof record !== "object" || Array.isArray(record)) throw new Error("Expected a JSON object.");
	return record as Record<string, unknown> & { liveCompact?: Record<string, unknown> };
}

type DiskConfig = { readonly config?: LiveCompactConfig; readonly error?: string };

/** Shared by routes and runtime settings. Atomic replacement can preserve size and mtime. */
export class RouteStore {
	private cache: { path: string; stamp: string; result: DiskConfig; fullDocument: boolean } | undefined;
	private readonly startup: LiveCompactConfig;

	constructor(startup: LiveCompactConfig) {
		this.startup = startup;
	}

	global(path: string | undefined): DiskConfig {
		if (!path) return {};
		const previous = this.cache?.path === path ? this.cache : undefined;
		let stamp: string;
		try {
			const file = statSync(path, { bigint: true, throwIfNoEntry: false });
			if (!file) return {};
			stamp = `${file.dev}:${file.ino}:${file.size}:${file.mtimeNs}:${file.ctimeNs}`;
		} catch {
			return { config: previous?.result.config, error: "Cannot inspect sol-pi.json." };
		}
		if (previous?.stamp === stamp) return previous.result;
		let result: DiskConfig;
		let fullDocument = previous?.fullDocument ?? false;
		try {
			const record = readDocument(readFileSync(path, "utf8"));
			// Standalone readers may start with a liveCompact-only fragment. Never
			// downgrade a complete file to a fragment or accept one for writing.
			if (!fullDocument && Object.keys(record).length === 1 && Object.hasOwn(record, "liveCompact")) {
				result = { config: parseLiveCompactConfig(record.liveCompact) };
			} else {
				result = { config: parseSolPiConfig(record).liveCompact };
				fullDocument = true;
			}
		} catch (error) {
			result = {
				config: previous?.result.config,
				error: error instanceof Error ? error.message : String(error),
			};
		}
		this.cache = { path, stamp, result, fullDocument };
		return result;
	}

	effective(entries: readonly SessionEntry[], configPath: string | undefined, sessionId?: string): EffectiveRoutes {
		const global = this.global(configPath);
		return resolveRoutes(global.config ?? this.startup, readSessionLayer(entries, sessionId).routes, !!global.config, global.error);
	}
}

/**
 * Set or clear (`null`) a route in the global configuration file, validating the whole file
 * first and replacing it atomically. Other keys and route options (timeouts, output limits) keep
 * their values.
 */
export function writeGlobalRoute(path: string, kind: RouteKind, route: LiveCompactModelRoute | null): void {
	const lockPath = `${path}.settings-lock`;
	let lock: number;
	try {
		lock = openSync(lockPath, "wx", 0o600);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "EEXIST") {
			throw new Error("Settings are locked by another writer. Retry after it finishes.");
		}
		throw error;
	}
	try {
		writeLockedRoute(path, kind, route);
	} finally {
		closeSync(lock);
		unlinkSync(lockPath);
	}
}

function writeLockedRoute(path: string, kind: RouteKind, route: LiveCompactModelRoute | null): void {
	const text = readFileSync(path, "utf8");
	const record = readDocument(text);
	parseSolPiConfig(record);
	const liveCompact = { ...(record.liveCompact ?? {}) };
	const current = { ...((liveCompact[kind] as Record<string, unknown> | undefined) ?? {}) };
	delete current.provider;
	delete current.model;
	const next = route?.provider && route.model ? { ...current, provider: route.provider, model: route.model } : current;
	if (Object.keys(next).length === 0) delete liveCompact[kind];
	else liveCompact[kind] = next;
	const updated: Record<string, unknown> = { ...record, liveCompact };
	parseSolPiConfig(updated);
	const temporary = `${path}.${randomUUID()}.tmp`;
	const handle = openSync(temporary, "wx", statSync(path).mode & 0o777);
	try {
		try {
			writeFileSync(handle, `${JSON.stringify(updated, null, 2)}\n`, "utf8");
		} finally {
			closeSync(handle);
		}
		if (readFileSync(path, "utf8") !== text) throw new Error("Settings changed while saving. Review them before retrying.");
		renameSync(temporary, path);
	} catch (error) {
		unlinkSync(temporary);
		throw error;
	}
}
