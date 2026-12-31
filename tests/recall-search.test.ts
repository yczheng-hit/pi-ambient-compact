// SPDX-License-Identifier: MIT
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createObservationPackExtension } from "../src/sol-pi/extensions/observation-pack/index.ts";
import { createLedger } from "../src/sol-pi/extensions/observation-pack/ledger.ts";
import {
	completeLineExcerpt,
	containsReducerReceipt,
	createObservation,
	searchRecall,
} from "../src/sol-pi/extensions/observation-pack/observation.ts";
import { runtimeRoot } from "../src/sol-pi/runtime-paths.ts";
import { FakePi, FakeSessionManager, fakeToolContext } from "./helpers.ts";

let dir: string;
let path: string;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "recall-search-"));
	path = join(dir, "archive.txt");
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

function offsets(text: string): number[] {
	return Array.from(text.matchAll(/^\[offset=(\d+)\] /gmu), (match) => Number(match[1]));
}

function fork(text: string) {
	const manager = new FakeSessionManager([], "fork", dir);
	const ctx = fakeToolContext(manager);
	const message: ToolResultMessage = {
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "bash",
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 1,
	};
	manager.appendMessage(message);
	const root = runtimeRoot(ctx);
	const { id, filePath } = createObservation(message, root, 0)!;
	const pi = new FakePi();
	createObservationPackExtension({ legacyProjection: false })(pi.asExtensionApi());
	const tool = pi.tool("obs_recall");
	const recall = (params: { query?: string; offset?: number }, signal?: AbortSignal) =>
		tool.execute("recall", { id, ...params }, signal, undefined, ctx);
	return { id, filePath, root, tool, recall };
}

describe("literal recall search", () => {
	it("finds multiline literals crossing a read boundary once, with intact UTF-8 context and byte offsets", async () => {
		const query = "界.*[Ab]\n  🎯";
		const prefix = "x".repeat(64 * 1024 - 3 * 100 - 2) + "中".repeat(100) + "!";
		const middle = `!${"中".repeat(100)}\n${query.toLowerCase()}\n`;
		const text = prefix + query + middle + query;
		await writeFile(path, text);
		const result = await searchRecall(path, query, 0);
		const second = Buffer.byteLength(prefix + query + middle);
		expect(result).toMatchObject({ eof: true, nextOffset: Buffer.byteLength(text), matches: 2 });
		expect(offsets(result.text)).toEqual([65_535, second]);
		expect(result.text.split("\n")).toHaveLength(2);
		expect(result.text).toContain("界.*[Ab]\\n  🎯");
		expect(result.text).not.toContain("�");
		expect(result.text.length).toBeLessThan(512);
		expect(offsets((await searchRecall(path, query, 65_536)).text)).toEqual([second]);
	});

	it("pages overlapping occurrences on a huge single line without duplicates, gaps or clipped characters", async () => {
		const text = "🌙".repeat(100_000) + "界".repeat(250);
		await writeFile(path, text);
		let offset = 0;
		const found: number[] = [];
		for (let page = 0; page < 250; page++) {
			const result = await searchRecall(path, "界界", offset);
			expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(15 * 1024);
			expect(result.text).not.toContain("�");
			const hits = offsets(result.text);
			expect(hits).toHaveLength(result.matches);
			if (page > 0) expect(hits[0]).toBe(offset);
			found.push(...hits);
			expect(result.nextOffset).toBeGreaterThan(offset);
			offset = result.nextOffset;
			if (result.eof) break;
		}
		expect(found).toEqual(Array.from({ length: 249 }, (_, index) => 400_000 + index * 3));
		expect(offset).toBe(Buffer.byteLength(text));
	});

	it("reports no matches and EOF even for empty input or an offset at the end", async () => {
		for (const text of ["", "字\naaa"]) {
			await writeFile(path, text);
			const size = Buffer.byteLength(text);
			for (const offset of [0, size]) {
				const result = await searchRecall(path, "a+", offset);
				expect(result).toMatchObject({ matches: 0, nextOffset: size, eof: true });
				expect(result.text).toMatch(/no matches/i);
			}
		}
	});

	it("rejects invalid byte offsets and empty or oversized queries, but preserves literal whitespace", async () => {
		await writeFile(path, " a  ");
		for (const offset of [-1, 1.5, 5, Number.MAX_SAFE_INTEGER + 1]) {
			await expect(searchRecall(path, "a", offset)).rejects.toThrow(/offset/i);
		}
		for (const query of ["", "字".repeat(342), "\ud800"]) {
			await expect(searchRecall(path, query, 0)).rejects.toThrow(/query/i);
		}
		expect(offsets((await searchRecall(path, "  ", 0)).text)).toEqual([2]);
	});

	it("honors cancellation before rebuilding an archive and during an asynchronous search", async () => {
		const { recall, filePath } = fork("large text");
		await expect(recall({ query: "text" }, AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
		await expect(readFile(filePath)).rejects.toMatchObject({ code: "ENOENT" });
		await writeFile(path, "x".repeat(256 * 1024));
		const controller = new AbortController();
		const pending = searchRecall(path, "missing", 0, controller.signal);
		controller.abort();
		await expect(pending).rejects.toMatchObject({ name: "AbortError" });
	});

	it.skipIf(process.platform === "win32")("refuses symlink objects and archive directories rather than rebuilding over them", async () => {
		const { recall, filePath, root } = fork("real text");
		const objects = join(root, "observation-pack", "objects");
		await mkdir(objects, { recursive: true });
		await writeFile(path, "outside");
		await symlink(path, filePath);
		await expect(recall({ query: "outside" })).rejects.toMatchObject({ code: "ELOOP" });
		const link = join(dir, "link");
		await symlink(dir, link, "dir");
		await expect(searchRecall(join(link, "archive.txt"), "outside", 0)).rejects.toThrow(/directory/i);
	});
});

describe("obs_recall", () => {
	it("rebuilds from the current branch, keeps queries out of the ledger, and preserves raw reads", async () => {
		const query = "literal [x].*";
		const text = `🌙\n${query}\n`;
		const { tool, id, recall, root, filePath } = fork(text);
		expect(tool.parameters).toMatchObject({ properties: { query: { type: "string" } } });
		const found = await recall({ query });
		expect(found.details).toMatchObject({ id, offset: 0, matches: 1, eof: true });
		expect(found.content[0]).toMatchObject({ text: expect.stringContaining(`[offset=5] "${query}"`) });
		expect(await readFile(filePath, "utf8")).toBe(text);
		const raw = await recall({ offset: 5 });
		expect(raw.details).not.toHaveProperty("matches");
		expect(raw.content[0]).toMatchObject({ text: expect.stringContaining(`use next_offset to continue]\n${query}\n`) });
		const ledger = await readFile(join(root, "observation-pack", "ledger.jsonl"), "utf8");
		expect(ledger).not.toContain(query);
		expect(ledger).toContain('"matches":1');
	});

	it("reserves header space under the line cap and resumes with the same query", async () => {
		const { recall } = fork("x\n".repeat(500));
		const first = await recall({ query: "x" });
		const { nextOffset, matches } = first.details as { nextOffset: number; matches: number };
		expect(first.details).toMatchObject({ eof: false, nextOffset: matches * 2 });
		const output = (first.content[0] as { text: string }).text;
		expect(output).toContain(`next_offset=${nextOffset}`);
		expect(output.split("\n").length).toBeLessThanOrEqual(390);
		expect(Buffer.byteLength(output)).toBeLessThanOrEqual(15 * 1024);
		const second = await recall({ query: "x", offset: nextOffset });
		expect(second.details).toMatchObject({ eof: true, matches: 500 - matches, nextOffset: 1000 });
	});
});

describe("observation projection fast paths", () => {
	it("keeps the whole-line receipt and excerpt rules at both edges", () => {
		const marker = "sol_pi_evidence_receipt_v1";
		expect(containsReducerReceipt(`${marker}x\n ${marker}\n${marker}\r\n`)).toBe(false);
		expect(containsReducerReceipt(`x${marker}\n${marker}`)).toBe(true);
		const text = `字\n${"x".repeat(100_000)}\n🌙`;
		for (const fromEnd of [false, true]) {
			expect(completeLineExcerpt(text, 3, fromEnd)).toBe("");
			expect(completeLineExcerpt(text, 4, fromEnd)).toBe(fromEnd ? "🌙" : "字\n");
			expect(completeLineExcerpt(text, 1024, fromEnd)).toBe(fromEnd ? "🌙" : "字\n");
		}
	});

	it("recovers a removed ledger directory and propagates unrelated write failures", async () => {
		const directory = join(dir, "ledger");
		const file = join(directory, "events.jsonl");
		const append = createLedger(file);
		await append({ event: "first" });
		await rm(directory, { recursive: true });
		await append({ event: "second" });
		expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ event: "second" });
		await expect(createLedger(directory)({ event: "error" })).rejects.toThrow();
	});
});
