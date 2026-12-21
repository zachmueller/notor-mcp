// get_backlinks. Name, description and `path` follow Notor
// (src/extensions/builtin-tool-scaffolds/get-backlinks.ts), with `limit` and `offset`
// added: a hub note returned 58 paths with no cap (spike 07), and a real one has 614
// linking notes. A page also ends early at `LIST_MAX_CHARS`.
//
// Sources under `excludePaths` are dropped, and so is a note's link to itself.

import { z } from "zod";
import { BACKLINKS_DEFAULT_LIMIT, BACKLINKS_MAX_LIMIT, LIST_MAX_CHARS } from "../limits.js";
import { fold } from "../paths.js";
import { clamp, existingNote, fitLines, isResult, ok, type ToolContext, type ToolResult } from "./context.js";

export const name = "get_backlinks";
export const description = "Returns all notes in the vault that link TO the specified note.";

export const inputSchema = {
	path: z.string().describe("Path to the note relative to vault root."),
	limit: z.number().default(BACKLINKS_DEFAULT_LIMIT).describe("Maximum number of linking notes to return."),
	offset: z.number().default(0).describe("Number of linking notes to skip for pagination."),
};

export interface GetBacklinksArgs {
	path: string;
	limit?: number | undefined;
	offset?: number | undefined;
}

export async function run(ctx: ToolContext, args: GetBacklinksArgs): Promise<ToolResult> {
	const limit = clamp(args.limit, BACKLINKS_DEFAULT_LIMIT, 1, BACKLINKS_MAX_LIMIT);
	const offset = clamp(args.offset, 0, 0, Number.MAX_SAFE_INTEGER);
	const note = await existingNote(ctx, args.path);
	if (isResult(note)) return note;

	const sources = (await ctx.backend.backlinks(note.path))
		.filter((source) => source !== note.path && !ctx.gate.isExcluded(source))
		.sort((a, b) => (fold(a) < fold(b) ? -1 : 1));
	if (sources.length === 0) return ok("(none)");
	const upToLimit = sources.slice(offset, offset + limit);
	if (upToLimit.length === 0) {
		return ok(`${note.path} has ${sources.length} linking notes. offset=${offset} is past the last one.`);
	}
	const page = upToLimit.slice(0, fitLines(upToLimit, LIST_MAX_CHARS));
	const rest = sources.length - offset - page.length;
	const footer = rest > 0 ? `\n(${rest} more not shown. Continue with offset=${offset + page.length}.)` : "";
	return ok(page.join("\n") + footer);
}
