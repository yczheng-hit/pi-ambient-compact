// SPDX-License-Identifier: MIT
import type { FileHandle } from "node:fs/promises";

export const MAX_QUERY_BYTES = 1024;
const WINDOW_BYTES = 64 * 1024;
const CONTEXT_BYTES = 96;
// Leave room for both recall tools' headers, including the continuation cursor.
const PAGE_BYTES = 15 * 1024 - 512;
const PAGE_LINES = 390 - 2;

export interface RecallSearchPage {
	readonly text: string;
	readonly nextOffset: number;
	readonly eof: boolean;
	readonly matches: number;
}

export function encodeQuery(query: string): Buffer {
	if (typeof query !== "string" || !query.length || Buffer.byteLength(query) > MAX_QUERY_BYTES) {
		throw new Error(`Recall query must be non-empty and at most ${MAX_QUERY_BYTES} UTF-8 bytes`);
	}
	const needle = Buffer.from(query);
	if (needle.toString() !== query) throw new Error("Recall query must be valid Unicode");
	return needle;
}

/** Include nearby text on the same line, never a partial UTF-8 character at either edge. */
function snippet(buffer: Buffer, at: number, length: number): string {
	let start = Math.max(0, at - CONTEXT_BYTES);
	start += buffer.subarray(start, at).lastIndexOf(0x0a) + 1;
	while (start < at && ((buffer[start] ?? 0) & 0xc0) === 0x80) start++;
	const after = at + length;
	let end = Math.min(buffer.length, after + CONTEXT_BYTES);
	const newline = buffer.subarray(after, end).indexOf(0x0a);
	if (newline >= 0) end = after + newline;
	while (end > after && ((buffer[end] ?? 0) & 0xc0) === 0x80) end--;
	// A literal query may itself contain newlines or other control characters.
	return JSON.stringify(buffer.toString("utf8", start, end));
}

/** Search by match start, including overlaps. Only the caller opens and closes the archive. */
export async function searchRecallFile(
	handle: FileHandle,
	size: number,
	needle: Buffer,
	offset: number,
	signal?: AbortSignal,
): Promise<RecallSearchPage> {
	signal?.throwIfAborted();
	const lines: string[] = [];
	let bytes = 0;
	const buffer = Buffer.allocUnsafe(WINDOW_BYTES + needle.length + 2 * CONTEXT_BYTES);
	for (let start = offset; start < size; start += WINDOW_BYTES) {
		// Each window owns starts in [start, stop). Read past it for crossing matches,
		// context, and one extra byte to detect a split final UTF-8 character.
		const stop = Math.min(size, start + WINDOW_BYTES);
		const base = Math.max(0, start - CONTEXT_BYTES);
		const end = Math.min(size, stop + needle.length + CONTEXT_BYTES);
		const window = buffer.subarray(0, end - base);
		let filled = 0;
		while (filled < window.length) {
			const { bytesRead } = await handle.read(window, filled, window.length - filled, base + filled);
			signal?.throwIfAborted();
			if (!bytesRead) throw new Error("Archive was truncated during recall search");
			filled += bytesRead;
		}
		let at = window.indexOf(needle, start - base);
		while (at >= 0 && base + at < stop) {
			const line = `[offset=${base + at}] ${snippet(window, at, needle.length)}`;
			const cost = Buffer.byteLength(line) + (lines.length ? 1 : 0);
			if (lines.length >= PAGE_LINES || bytes + cost > PAGE_BYTES) {
				return { text: lines.join("\n"), nextOffset: base + at, eof: false, matches: lines.length };
			}
			lines.push(line);
			bytes += cost;
			at = window.indexOf(needle, at + 1);
		}
	}
	return {
		text: lines.join("\n") || `No matches at or after byte offset ${offset}.`,
		nextOffset: size,
		eof: true,
		matches: lines.length,
	};
}
