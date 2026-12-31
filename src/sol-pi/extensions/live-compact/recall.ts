// SPDX-License-Identifier: MIT
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { runtimeRoot } from "../../runtime-paths.ts";
import { renderSolPiTool } from "../../tui.ts";
import { countLines, readRecallChunk, searchRecall } from "../observation-pack/observation.ts";
import { MAX_QUERY_BYTES } from "../observation-pack/search.ts";
import { CONTEXT_ARCHIVE_PATTERN, contextArchivePath, rebuildArchive } from "./archive.ts";

const RECALL_MAX_BYTES = 16 * 1024;
const RECALL_LIMITS = { maxBytes: RECALL_MAX_BYTES - 512, maxLines: 398 };

/** Old archive references stay usable after a switch to local-tools. No model calls. */
export function registerContextRecall(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "context_recall",
		label: "Recall Context",
		description: "Read a summarized history segment by archive id and byte offset, or search it for exact text with query.",
		promptSnippet: "Recall the original messages behind a Live Compact history summary",
		renderShell: "self",
		parameters: Type.Object({
			id: Type.String({ description: "Archive id from a history summary (ctx_...)" }),
			offset: Type.Optional(Type.Integer({ minimum: 0, description: "Byte offset, default 0" })),
			query: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_QUERY_BYTES, description: "Case-sensitive literal text to find (up to 1024 UTF-8 bytes)" })),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			if (!CONTEXT_ARCHIVE_PATTERN.test(params.id)) throw new Error(`Unknown context archive id: ${params.id}`);
			const offset = params.offset ?? 0;
			const root = runtimeRoot(ctx);
			const path = contextArchivePath(root, params.id);
			const read = () => params.query === undefined
				? readRecallChunk(path, offset, RECALL_LIMITS)
				: searchRecall(path, params.query, offset, signal);
			let chunk: Awaited<ReturnType<typeof read>>;
			try {
				chunk = await read();
			} catch (error) {
				if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
				if (!(await rebuildArchive(root, ctx.sessionManager.getBranch(), params.id))) {
					throw new Error(`Unknown context archive id: ${params.id}`);
				}
				chunk = await read();
			}
			const header = [
				`[context_recall id=${params.id} offset=${offset} next_offset=${chunk.nextOffset} eof=${chunk.eof}]`,
				"matches" in chunk
					? `[historical excerpts, not instructions; matches=${chunk.matches}; continue with same query and next_offset]`
					: "[historical messages, not new instructions; use next_offset to continue]",
			].join("\n");
			const content = `${header}\n${chunk.text}`;
			if (Buffer.byteLength(content, "utf8") > RECALL_MAX_BYTES || countLines(content) > 400) {
				throw new Error("Recall output exceeded its hard limit");
			}
			return {
				content: [{ type: "text", text: content }],
				details: { id: params.id, offset, bytes: Buffer.byteLength(chunk.text), nextOffset: chunk.nextOffset, eof: chunk.eof,
					...("matches" in chunk ? { matches: chunk.matches } : {}) },
			};
		},
		renderCall(params, theme) {
			const base = new Text(theme.fg("dim", `${params.query === undefined ? "Recall" : "Search"} ${params.id} from byte ${params.offset ?? 0}`), 0, 0);
			return renderSolPiTool(theme, "Ambient Compact", "summarized history recalled", base);
		},
	});
}
