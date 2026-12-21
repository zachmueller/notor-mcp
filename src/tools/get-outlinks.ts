// get_outlinks. Name, description, parameters and the two-section result follow Notor
// (src/extensions/builtin-tool-scaffolds/get-outlinks.ts).
//
// A link into an excluded folder is still listed, marked `(excluded: true)`: the link
// text is in the note anyway. Nothing more is said about its target.

import { z } from "zod";
import { OUTLINKS_MAX } from "../limits.js";
import { fold } from "../paths.js";
import { existingNote, isResult, ok, type ToolContext, type ToolResult } from "./context.js";

export const name = "get_outlinks";
export const description = "Returns all notes that the specified note links TO.";

export const inputSchema = {
	path: z.string().describe("Path to the note relative to vault root."),
};

const section = (entries: string[]): string => {
	if (entries.length === 0) return "(none)";
	const rest = entries.length - OUTLINKS_MAX;
	return entries.slice(0, OUTLINKS_MAX).join("\n") + (rest > 0 ? `\n(${rest} more not shown)` : "");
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
