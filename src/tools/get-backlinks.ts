// get_backlinks. Name, description and `path` follow Notor
// (src/extensions/builtin-tool-scaffolds/get-backlinks.ts), with `limit` added: a hub
// note returned 58 paths with no cap (spike 07).
//
// Sources under `excludePaths` are dropped, and so is a note's link to itself.

import { z } from "zod";
import { BACKLINKS_DEFAULT_LIMIT, BACKLINKS_MAX_LIMIT } from "../limits.js";
import { fold } from "../paths.js";
import { clamp, existingNote, isResult, ok, type ToolContext, type ToolResult } from "./context.js";

export const name = "get_backlinks";
export const description = "Returns all notes in the vault that link TO the specified note.";

export const inputSchema = {
	path: z.string().describe("Path to the note relative to vault root."),
	limit: z.number().default(BACKLINKS_DEFAULT_LIMIT).describe("Maximum number of linking notes to return."),
};

export async function run(ctx: ToolContext, args: { path: string; limit?: number | undefined }): Promise<ToolResult> {
	const limit = clamp(args.limit, BACKLINKS_DEFAULT_LIMIT, 1, BACKLINKS_MAX_LIMIT);
	const note = await existingNote(ctx, args.path);
	if (isResult(note)) return note;

	const sources = (await ctx.backend.backlinks(note.path))
		.filter((source) => source !== note.path && !ctx.gate.isExcluded(source))
		.sort((a, b) => (fold(a) < fold(b) ? -1 : 1));
	if (sources.length === 0) return ok("(none)");
	const rest = sources.length - limit;
	return ok(sources.slice(0, limit).join("\n") + (rest > 0 ? `\n(${rest} more not shown)` : ""));
}
