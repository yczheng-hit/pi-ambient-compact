/*
 * SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
 * SPDX-License-Identifier: MIT
 */
/**
 * Interactive TUI settings menu for Live Compact, matching the interaction
 * contract of `/codex-settings` and `/anthropic-settings`.
 */
import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	decodeKittyPrintable,
	type Focusable,
	Input,
	Key,
	matchesKey,
	ScrollView,
	type SelectItem,
	SelectList,
	Text,
	type TUI,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import {
	type SettingChanges,
	type SettingsField,
	type SettingsSessionState,
	type SettingsSnapshot,
	SettingsStore,
	type SettingValue,
	type SettingValues,
	sessionBaseline,
} from "./settings-store.ts";

type MenuFocus = "search" | "results" | "actions";

function isSearchText(data: string): boolean {
	if (decodeKittyPrintable(data) !== undefined || data.includes("\u001b[200~")) return true;
	for (let index = 0; index < data.length; index += 1) {
		const code = data.charCodeAt(index);
		if (code < 32 || code === 127 || (code >= 128 && code <= 159)) return false;
	}
	return data.length > 0;
}

export type SettingsMenuOptions = {
	title: string;
	store: SettingsStore;
	snapshot: SettingsSnapshot;
	current: SettingValues;
	session: SettingsSessionState;
	fields: SettingsField[];
	status: (values: SettingValues) => string;
	extraDetails?: () => readonly string[];
	runNow?: (signal: AbortSignal) => Promise<string>;
	prepare: (signal: AbortSignal) => Promise<void>;
	guard: (values: SettingValues) => void;
	apply: (values: SettingValues, session: SettingsSessionState) => void;
	onReloadRequired?: (message: string) => void;
};

export type SettingsMenuFactory<T> = (
	tui: Pick<TUI, "requestRender"> & { terminal?: { rows: number } },
	theme: Pick<Theme, "fg" | "bold">,
	keys: Pick<KeybindingsManager, "matches" | "getKeys">,
	done: (value: T) => void,
) => Component & { dispose?: () => void };

export function settingsMenu(options: SettingsMenuOptions): SettingsMenuFactory<undefined> {
	return (tui, theme, keys, done) => {
		let baseline = sessionBaseline(options.snapshot, options.session);
		const running = options.current.strategy ?? "local-tools";
		const strategyStatus = () => baseline.values.strategy === running
			? `Running: ${running}`
			: `Running: ${running} · Pending: ${baseline.values.strategy} (/reload)${running === "dynamic-ai" ? " · AI paused" : ""}`;
		// The strategy field edits the file, not the registered runtime.
		let active: SettingValues = { ...options.current, strategy: baseline.values.strategy ?? running };
		let draft = { ...active };
		let changes: SettingChanges = { ...options.session.changes };
		const isRoute = (id: string) => id === "summaryRoute" || id === "verificationRoute";
		// Only model choices made in this menu can be shared. Keep them eligible for
		// Ctrl+S after Apply, but never promote an earlier TUI/CLI override implicitly.
		const sessionOnlyRoutes: SettingValues = {};
		for (const [id, value] of Object.entries(changes)) {
			if (isRoute(id) && value !== undefined) sessionOnlyRoutes[id] = value;
		}
		const inheritedValue = (id: string) => isRoute(id) ? baseline.values[id] : baseline.inherited[id];
		let notice = Object.keys(changes).length
			? "Session settings shown. Not saved to configuration files."
			: "Draft changes apply only when applied or saved.";
		let failed = false;
		let pendingApply = false;
		let disposed = false;
		let busy = false;
		let operation: "apply" | "save" | "run" = "save";
		let saveAbort: AbortController | undefined;
		let focused = false;
		let focus: MenuFocus = "results";
		let selectedId = options.fields[0]?.id;
		let child:
			| {
					field: SettingsField;
					list?: SelectList;
					input?: Input;
					inputKind?: "number" | "text";
					choices?: SelectItem[];
					visible?: number;
			  }
			| undefined;
		const search = new Input({
			placeholder: "Search settings",
			placeholderStyle: (text) => theme.fg("muted", text),
		});
		const listTheme = {
			selectedPrefix: (text: string) => theme.fg("accent", text),
			selectedText: (text: string) => theme.fg("accent", text),
			description: (text: string) => theme.fg("muted", text),
			scrollInfo: (text: string) => theme.fg("dim", text),
			noMatch: (text: string) => theme.fg("dim", text),
		};
		const focusTheme = (area: MenuFocus) => ({
			...listTheme,
			selectedPrefix: (text: string) => theme.fg(child || focus === area ? "accent" : "dim", text),
			selectedText: (text: string) => theme.fg(child || focus === area ? "accent" : "text", text),
		});
		let list = new SelectList([], 1, focusTheme("results"));
		let listSignature = "";
		let details: ScrollView | undefined;
		const actionItems: SelectItem[] = [
			{ value: "apply", label: "Apply to session" },
			{ value: "save", label: "Save and close" },
			...(options.runNow ? [{ value: "run", label: "Run maintenance now (dynamic-ai)" }] : []),
			{ value: "inherit", label: "Use inherited value for selected setting" },
			{ value: "details", label: "Details, errors, and save target" },
		];
		const actions = new SelectList(actionItems, actionItems.length, focusTheme("actions"));
		let zones: { component: Component; top: number; height: number; focus: MenuFocus }[] = [];

		const draftChanged = (id: string) =>
			draft[id] !== active[id] ||
			Object.hasOwn(changes, id) !== Object.hasOwn(options.session.changes, id) ||
			changes[id] !== options.session.changes[id];
		const dirty = () => options.fields.filter((field) => draftChanged(field.id)).length;
		const source = (id: string) =>
			options.store.locked[id]
				? baseline.sources[id]
				: draftChanged(id)
					? "draft"
					: Object.hasOwn(options.session.changes, id) || draft[id] !== baseline.values[id]
						? "session"
						: baseline.sources[id];
		const fieldValue = (field: SettingsField, value: SettingValue | undefined): string =>
			value === undefined
				? ""
				: (field.format?.(value) ?? (typeof value === "boolean" ? (value ? "on" : "off") : String(value)));
		const keyName = (id: Parameters<typeof keys.getKeys>[0], compact = false) => {
			const bindings = keys.getKeys(id);
			return (compact ? bindings[0] : bindings.join("/")) || "unbound";
		};
		const updateFocus = () => {
			search.focused = focused && focus === "search" && !child && !details;
			if (child?.input) child.input.focused = focused;
		};
		const close = () => {
			if (disposed) return;
			disposed = true;
			saveAbort?.abort();
			done(undefined);
		};
		const change = (field: SettingsField, value: SettingValue | undefined) => {
			if (options.store.locked[field.id]) return;
			if (isRoute(field.id)) delete sessionOnlyRoutes[field.id];
			const target = baseline.file === options.store.globalFile ? baseline.global : baseline.project;
			if (value === undefined) {
				if (!isRoute(field.id) && Object.hasOwn(target.data, field.id)) changes[field.id] = undefined;
				else delete changes[field.id];
				const inherited = inheritedValue(field.id);
				if (inherited !== undefined) draft[field.id] = inherited;
			} else {
				draft[field.id] = value;
				if (isRoute(field.id)) {
					// An explicit working model stays pinned even if disk also follows it today.
					changes[field.id] = value;
				} else if (value === active[field.id]) {
					if (Object.hasOwn(options.session.changes, field.id)) {
						changes[field.id] = options.session.changes[field.id];
					} else {
						delete changes[field.id];
					}
				} else if (value === baseline.values[field.id]) {
					delete changes[field.id];
				} else {
					changes[field.id] = value;
				}
			}
			failed = false;
			notice = dirty()
				? `${dirty()} draft change(s). Not applied.`
				: isRoute(field.id) && value !== undefined
					? "Model selected for saving. Ctrl+S writes it to the configuration file."
					: Object.keys(changes).length
						? "No draft changes. Session settings are not saved to configuration files."
						: "No unsaved changes.";
			child = undefined;
			updateFocus();
		};
		const activate = (field: SettingsField) => {
			if (options.store.locked[field.id]) {
				notice = `Locked by ${options.store.locked[field.id]}.`;
				return;
			}
			const current = draft[field.id];
			if (current === undefined) return;
			if (typeof current === "boolean") {
				change(field, !current);
				return;
			}
			const choiceList = [...field.choices];
			if (current !== null && !choiceList.includes(current)) {
				choiceList.splice(choiceList[0] === null ? 1 : 0, 0, current);
			}
			const choices: SelectItem[] = choiceList.map((value, index) => ({
				value: String(index),
				label: fieldValue(field, value),
			}));
			if (field.number) choices.push({ value: "custom-number", label: "Custom value…" });
			if (field.customText) choices.push({ value: "custom-text", label: `Custom (${field.customText.placeholder})…` });
			choices.push({
				value: "inherit",
				label: `Use inherited value (${fieldValue(field, inheritedValue(field.id))})`,
			});
			const picker = new SelectList(choices, 8, listTheme);
			const index = choiceList.indexOf(current);
			picker.setSelectedIndex(index < 0 ? choiceList.length : index);
			picker.onSelect = (item) => {
				if (item.value === "custom-number") {
					const input = new Input();
					input.handleInput(`\u001b[200~${current === null ? "" : String(current)}\u001b[201~`);
					child = { field, input, inputKind: "number" };
					updateFocus();
				} else if (item.value === "custom-text") {
					const input = new Input({
						placeholder: field.customText?.placeholder,
						placeholderStyle: (text) => theme.fg("muted", text),
					});
					if (typeof current === "string" && current.length > 0) {
						input.handleInput(`\u001b[200~${current}\u001b[201~`);
					}
					child = { field, input, inputKind: "text" };
					updateFocus();
				} else {
					change(field, item.value === "inherit" ? undefined : choiceList[Number(item.value)]);
				}
			};
			child = { field, list: picker, choices };
			notice = "Choose a value. Changes remain a draft.";
			updateFocus();
		};
		const commit = async (mode: "apply" | "save", closeAfter = false) => {
			if (busy || disposed) return;
			if (mode === "apply" && Object.hasOwn(changes, "strategy")) {
				failed = true;
				notice = `Strategy cannot be applied to a session. Save to disk, then /reload. Still running: ${running}.`;
				return;
			}
			const diskChanges = { ...changes };
			for (const id of Object.keys(sessionOnlyRoutes)) delete diskChanges[id];
			if (!dirty() && !pendingApply && (mode === "apply" || !Object.keys(diskChanges).length)) {
				notice = mode === "apply" ? "No draft changes to apply." : "No changes to save.";
				if (closeAfter) close();
				return;
			}
			busy = true;
			operation = mode;
			failed = false;
			saveAbort = new AbortController();
			const { signal } = saveAbort;
			notice = mode === "save" ? "Waiting for idle, then saving…" : "Waiting for idle, then applying…";
			tui.requestRender();
			try {
				await options.prepare(signal);
				signal.throwIfAborted();
				options.guard(draft);
				if (mode === "save") {
					baseline = await options.store.save(baseline, diskChanges, signal, options.guard);
					draft = { ...baseline.values, ...sessionOnlyRoutes };
					changes = { ...sessionOnlyRoutes };
					pendingApply = true;
				}
				signal.throwIfAborted();
				options.guard(draft);
				options.apply(
					{ ...draft, strategy: running },
					{
						changes: { ...changes },
						...(Object.keys(changes).length ? { baseline } : {}),
					},
				);
				active = { ...draft };
				options.session.changes = { ...changes };
				if (Object.keys(changes).length) options.session.baseline = baseline;
				else delete options.session.baseline;
				pendingApply = false;
				if (mode === "save" && baseline.values.strategy !== running) {
					notice = `Saved to disk. ${strategyStatus()}. Run /reload to switch strategies.`;
					options.onReloadRequired?.(notice);
				} else {
					notice = mode === "save" ? "Saved and applied." : "Applied to session. Configuration files unchanged.";
				}
				if (closeAfter) close();
			} catch (error) {
				failed = true;
				notice = pendingApply
					? "Saved to disk; session application failed. Ctrl+S retries; reopen to review."
					: signal.aborted
						? `${mode === "save" ? "Save" : "Application"} cancelled. Draft retained.`
						: error instanceof Error
							? error.message
							: "Could not update settings.";
			} finally {
				busy = false;
				if (!disposed) tui.requestRender();
			}
		};
		const runMaintenanceNow = async () => {
			if (!options.runNow || busy || disposed) return;
			busy = true;
			operation = "run";
			failed = false;
			saveAbort = new AbortController();
			const { signal } = saveAbort;
			notice = "Running Ambient Compact maintenance cycle…";
			tui.requestRender();
			try {
				notice = await options.runNow(signal);
			} catch (error) {
				failed = true;
				notice = signal.aborted
					? "Maintenance cancelled."
					: error instanceof Error
						? error.message
						: "Maintenance failed.";
			} finally {
				busy = false;
				if (!disposed) tui.requestRender();
			}
		};
		const saveFailed = (error: unknown) => {
			busy = false;
			failed = true;
			notice = error instanceof Error ? error.message : "Could not finish saving.";
			if (!disposed) tui.requestRender();
		};
		const showDetails = () => {
			const field = options.fields.find((entry) => entry.id === selectedId);
			const extra = options.extraDetails?.() ?? [];
			const content = [
				notice,
				`Save target: ${baseline.file}`,
				strategyStatus(),
				options.status({ ...draft, strategy: running }),
				...(extra.length > 0 ? [extra.join("\n")] : []),
				...(field
					? [
							`${field.label}: ${fieldValue(field, draft[field.id])}`,
							`Source: ${source(field.id)}`,
							...(draft[field.id] !== baseline.values[field.id]
								? [`Saved value: ${fieldValue(field, baseline.values[field.id])}`]
								: []),
							field.description,
						]
					: []),
			];
			details = new ScrollView(new Text(content.join("\n\n"), 0, 0), { scrollbar: "hidden" });
			search.focused = false;
		};
		actions.onSelect = (item) => {
			if (item.value === "apply") commit("apply").catch(saveFailed);
			else if (item.value === "save") commit("save", true).catch(saveFailed);
			else if (item.value === "run") runMaintenanceNow().catch(saveFailed);
			else if (item.value === "details") showDetails();
			else {
				const field = options.fields.find((entry) => entry.id === selectedId);
				if (field) change(field, undefined);
			}
		};
		const selectedField = () => options.fields.find((field) => field.id === selectedId);
		const confirmInput = () => {
			if (!child?.input) return;
			const raw = child.input.getValue().trim();
			if (child.inputKind === "text" && child.field.customText) {
				const checked = child.field.customText.validate(raw);
				if (!checked.ok) {
					failed = true;
					notice = checked.error;
					return;
				}
				change(child.field, checked.value);
				return;
			}
			if (!child.field.number) return;
			const value = Number(raw);
			const rule = child.field.number;
			if (
				!/^\d+(?:\.\d+)?$/u.test(raw) ||
				!Number.isFinite(value) ||
				(rule.integer && !Number.isInteger(value)) ||
				(rule.exclusiveMin ? value <= rule.min : value < rule.min) ||
				(rule.exclusiveMax ? value >= rule.max : value > rule.max)
			) {
				failed = true;
				const minCmp = rule.exclusiveMin ? ">" : "≥";
				const maxCmp = rule.exclusiveMax ? "<" : "≤";
				notice = `Enter ${rule.integer ? "an integer" : "a number"} ${minCmp} ${rule.min} and ${maxCmp} ${rule.max} ${rule.unit}.`;
				return;
			}
			change(child.field, value);
		};
		const component: Component & Focusable & { dispose: () => void } = {
			get focused() {
				return focused;
			},
			set focused(value) {
				focused = value;
				updateFocus();
			},
			dispose() {
				disposed = true;
				saveAbort?.abort();
			},
			invalidate() {
				search.invalidate();
				list.invalidate();
				child?.input?.invalidate();
				child?.list?.invalidate();
			},
			render(width) {
				zones = [];
				const lines: string[] = [];
				const height = Math.max(9, (tui.terminal?.rows ?? 24) - 3);
				const text = (value: string, color: "accent" | "dim" | "error" | "muted" = "dim") =>
					lines.push(truncateToWidth(theme.fg(color, value), width));
				const zone = (part: Component, target: typeof focus) => {
					const rendered = part.render(width);
					zones.push({
						component: part,
						top: lines.length,
						height: rendered.length,
						focus: target,
					});
					lines.push(...rendered);
				};
				text(options.title, "accent");
				if (details) {
					const content = details.render(width);
					details.updateLayout(content.length, height - 2, () => tui.requestRender());
					lines.push(...content.slice(details.scrollTop, details.scrollTop + height - 2));
					text(`${keyName("tui.select.up")}/${keyName("tui.select.down")} scroll · ${keyName("tui.select.cancel")} back`);
					return lines.map((line) => truncateToWidth(line, width));
				}
				text(`${strategyStatus()}${draftChanged("strategy") ? ` · Draft: ${draft.strategy} (save + /reload)` : ""}`, "accent");
				if (height > 11) text(`Save to: ${baseline.file}`);
				const statusLines = new Text(notice, 0, 0).render(width);
				const statusBudget = Math.max(1, Math.min(statusLines.length, height - 9));
				for (const line of statusLines.slice(0, statusBudget)) text(line, failed ? "error" : "dim");
				if (child) {
					text(`${child.field.label}: ${fieldValue(child.field, draft[child.field.id])}`, "accent");
					if (child.inputKind === "number" && child.field.number) {
						const rule = child.field.number;
						text(
							`${rule.exclusiveMin ? ">" : "≥"} ${rule.min} to ${rule.exclusiveMax ? "<" : "≤"} ${rule.max} ${rule.unit}${rule.integer ? "; whole numbers" : ""}`,
						);
					} else if (child.inputKind === "text" && child.field.customText) {
						text(`Enter ${child.field.customText.placeholder}`);
					}
					const visible = Math.max(1, height - lines.length - 2);
					if (child.list && child.choices && child.visible !== visible) {
						const previous = child.list;
						const selected = previous.getSelectedItem()?.value;
						child.list = new SelectList(child.choices, visible, listTheme);
						child.list.setSelectedIndex(
							Math.max(
								0,
								child.choices.findIndex((item) => item.value === selected),
							),
						);
						if (previous.onSelect) child.list.onSelect = previous.onSelect;
						child.visible = visible;
					}
					const editor = child.input ?? child.list;
					if (editor) zone(editor, "results");
					text(`${keyName("tui.select.confirm")} select · ${keyName("tui.select.cancel")} back`);
				} else {
					const hint = `${keyName("tui.select.confirm")} ${focus === "actions" ? "select" : "change"} · Space ${focus === "search" ? "search" : "select"} · ${keyName("tui.input.tab")} focus · Ctrl+S save · ${keyName("tui.select.cancel")} discard · F1 details`;
					const hints = busy
						? [`${keyName("tui.select.cancel", true)} cancel ${operation}`]
						: visibleWidth(hint) <= width
							? [hint]
							: width >= 40
								? [
										`${keyName("tui.select.confirm", true)} ${focus === "actions" ? "select" : "change"} · ${keyName("tui.input.tab", true)} focus`,
										`Ctrl+S save · ${keyName("tui.select.cancel", true)} discard`,
									]
								: ["Ctrl+S save", `${keyName("tui.select.cancel", true)} discard`];
					const footerRows = actionItems.length + hints.length;
					const minimumContentRows = 1 + Math.min(3, options.fields.length) + 1 + 2;
					const gap = height - lines.length - footerRows - minimumContentRows >= 5 ? 1 : 0;
					if (gap) lines.push("");
					zone(search, "search");
					if (gap) lines.push("");
					const query = search.getValue().toLocaleLowerCase().trim().split(/\s+/u);
					const fields = options.fields.filter((field) => {
						const content = `${field.label} ${field.id} ${field.description}`.toLocaleLowerCase();
						return query.every((word) => content.includes(word));
					});
					const contentWidth = Math.max(1, width - 4);
					const widestLabel = Math.max(...options.fields.map((field) => visibleWidth(field.label)));
					const widestValue = Math.max(
						...options.fields.map((field) => {
							const values = [
								...field.choices,
								draft[field.id] ?? null,
								...(field.number ? [field.number.min, field.number.max] : []),
							];
							return (
								Math.max(...values.map((value) => visibleWidth(fieldValue(field, value)))) +
								(options.store.locked[field.id] ? 6 : 2)
							);
						}),
					);
					const labelWidth = Math.min(
						widestLabel,
						Math.max(1, contentWidth - 2 - Math.min(widestValue, Math.floor(contentWidth / 2))),
					);
					const items = fields.map((field) => {
						const label = truncateToWidth(field.label, labelWidth);
						const value = `${fieldValue(field, draft[field.id])}${draftChanged(field.id) ? " *" : source(field.id) === "session" ? " ~" : ""}${options.store.locked[field.id] ? " (env)" : ""}`;
						return {
							value: field.id,
							label: `${label}${" ".repeat(labelWidth - visibleWidth(label) + 2)}${truncateToWidth(value, Math.max(1, contentWidth - labelWidth - 2))}`,
						};
					});
					const activeId = list.getSelectedItem()?.value ?? selectedId;
					const visible = Math.max(1, height - lines.length - footerRows - 2 - 3 * gap);
					const signature = JSON.stringify([items, visible]);
					if (signature !== listSignature) {
						listSignature = signature;
						list = new SelectList(items, visible, focusTheme("results"), {
							maxPrimaryColumnWidth: 1_000,
						});
						list.setSelectedIndex(
							Math.max(
								0,
								items.findIndex((item) => item.value === activeId),
							),
						);
					}
					selectedId = list.getSelectedItem()?.value;
					list.onSelect = (item) => {
						const field = options.fields.find((entry) => entry.id === item.value);
						if (field) activate(field);
					};
					list.onSelectionChange = (item) => {
						selectedId = item.value;
					};
					zone(list, "results");
					if (gap) lines.push("");
					const field = selectedField();
					if (height - lines.length > footerRows + 2 * gap) {
						text(field ? `${source(field.id)} · ${field.description}` : "No matching settings.", "muted");
					}
					if (height - lines.length > footerRows + 2 * gap) text(options.status({ ...draft, strategy: running }), "muted");
					if (gap) lines.push("");
					zone(actions, "actions");
					if (gap) lines.push("");
					for (const line of hints) text(line);
				}
				return lines.map((line) => truncateToWidth(line, width));
			},
			handleInput(data) {
				if (disposed) return;
				if (busy) {
					if (keys.matches(data, "tui.select.cancel")) saveAbort?.abort();
					return;
				}
				if (details) {
					if (keys.matches(data, "tui.select.cancel")) {
						details = undefined;
						updateFocus();
					} else if (keys.matches(data, "tui.select.up")) details.scrollBy(-1);
					else if (keys.matches(data, "tui.select.down")) details.scrollBy(1);
					else if (keys.matches(data, "tui.select.pageUp")) details.scrollBy(-details.viewportHeight);
					else if (keys.matches(data, "tui.select.pageDown")) details.scrollBy(details.viewportHeight);
					tui.requestRender();
					return;
				}
				if (!child && matchesKey(data, "f1")) {
					showDetails();
					tui.requestRender();
					return;
				}
				if (keys.matches(data, "tui.select.cancel")) {
					if (child) {
						child = undefined;
						failed = false;
						notice = "Field edit cancelled.";
						updateFocus();
					} else close();
				} else if (child) {
					if (matchesKey(data, Key.ctrl("s"))) return;
					if (keys.matches(data, "tui.select.confirm")) {
						if (child.input) confirmInput();
						else {
							const item = child.list?.getSelectedItem();
							if (item) child.list?.onSelect?.(item);
						}
					} else if (child.input) child.input.handleInput(data);
					else if (matchesKey(data, Key.space)) {
						const item = child.list?.getSelectedItem();
						if (item) child.list?.onSelect?.(item);
					} else child.list?.handleInput(data);
				} else if (matchesKey(data, Key.ctrl("s"))) {
					commit("save").catch(saveFailed);
				} else if (keys.matches(data, "tui.input.tab") || matchesKey(data, Key.shift("tab"))) {
					const order = ["search", "results", "actions"] as const;
					focus = order[(order.indexOf(focus) + (matchesKey(data, Key.shift("tab")) ? 2 : 1)) % 3] ?? "results";
					updateFocus();
				} else if (
					keys.matches(data, "tui.select.confirm") ||
					(focus !== "search" && matchesKey(data, Key.space))
				) {
					const target = focus === "actions" ? actions : list;
					const item = target.getSelectedItem();
					if (item) target.onSelect?.(item);
				} else if (
					keys.matches(data, "tui.select.up") ||
					keys.matches(data, "tui.select.down") ||
					keys.matches(data, "tui.select.pageUp") ||
					keys.matches(data, "tui.select.pageDown")
				) {
					if (focus === "search") focus = "results";
					else (focus === "actions" ? actions : list).handleInput(data);
					updateFocus();
				} else {
					const printable = isSearchText(data);
					if (focus === "search" || printable || keys.matches(data, "tui.editor.deleteCharBackward")) {
						focus = "search";
						updateFocus();
						search.handleInput(data);
					}
				}
				if (!disposed) tui.requestRender();
			},
			handleMouse(event) {
				if (disposed || busy) return undefined;
				if (details) {
					if (event.type !== "wheel" || !event.wheelDelta) return undefined;
					details.scrollBy(event.wheelDelta);
					tui.requestRender();
					return { handled: true };
				}
				const target = zones.find((entry) => event.y >= entry.top && event.y < entry.top + entry.height);
				if (!target) return undefined;
				focus = target.focus;
				updateFocus();
				const result = target.component.handleMouse?.({
					...event,
					y: event.y - target.top,
					height: target.height,
				});
				if (result) tui.requestRender();
				return result ? { ...result, focus: true } : undefined;
			},
		};
		return component;
	};
}

/** Waiting never allows a disposed menu to apply changes to a replacement session. */
export async function waitForSettingsIdle(wait: () => Promise<void>, signal: AbortSignal): Promise<void> {
	signal.throwIfAborted();
	await new Promise<void>((resolve, reject) => {
		const abort = () => reject(new Error("Settings update cancelled."));
		signal.addEventListener("abort", abort, { once: true });
		void wait()
			.then(resolve, reject)
			.finally(() => signal.removeEventListener("abort", abort));
	});
	signal.throwIfAborted();
}
