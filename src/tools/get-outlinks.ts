// get_outlinks. Name, description, parameters and the two-section result follow Notor
// (src/extensions/builtin-tool-scaffolds/get-outlinks.ts).
//
// A link into an excluded folder is still listed, marked `(excluded: true)`: the link
// text is in the note anyway. Nothing more is said about its target.
//
// Each section shows at most `OUTLINKS_MAX` entries and half of `LIST_MAX_CHARS`, and
// says how many it left out. There is no paging here.

import { z } from "zod";
import { LIST_MAX_CHARS, OUTLINKS_MAX } from "../limits.js";
import { fold } from "../paths.js";
import { existingNote, fitLines, isResult, ok, type ToolContext, type ToolResult } from "./context.js";

export const name = "get_outlinks";
export const description = "Returns all notes that the specified note links TO.";

export const inputSchema = {
	path: z.string().describe("Path to the note relative to vault root."),
};

const section = (entries: string[]): string => {
	if (entries.length === 0) return "(none)";
	const upToMax = entries.slice(0, OUTLINKS_MAX);
	const shown = upToMax.slice(0, fitLines(upToMax, LIST_MAX_CHARS / 2));
	const rest = entries.length - shown.length;
	return shown.join("\n") + (rest > 0 ? `\n(${rest} more not shown)` : "");
};

export async function run(ctx: ToolContext, args: { path: string }): Promise<ToolResult> {
	const note = await existingNote(ctx, args.path);
	if (isResult(note)) return note;

	const links = await ctx.backend.outlinks(note.path);
	const byName = (a: string, b: string) => (fold(a) < fold(b) ? -1 : 1);
	const resolved = links.resolved
		.filter((target) => target !== note.path)
		.sort(byName)
		.map((target) => (ctx.gate.isExcluded(target) ? `${target} (excluded: true)` : target));
	const unresolved = [...links.unresolved].sort(byName);
	return ok(`Resolved:\n${section(resolved)}\n\nUnresolved:\n${section(unresolved)}`);
}
