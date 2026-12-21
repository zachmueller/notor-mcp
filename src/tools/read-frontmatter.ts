// read_frontmatter. Name, description and parameters follow Notor
// (src/extensions/builtin-tool-scaffolds/read-frontmatter.ts). A note without
// frontmatter gives `{}`, as there.

import { z } from "zod";
import { existingNote, isResult, ok, type ToolContext, type ToolResult } from "./context.js";

export const name = "read_frontmatter";
export const description = "Read the parsed YAML frontmatter of a note as structured key-value data.";

export const inputSchema = {
	path: z.string().describe("Path to the note relative to vault root."),
};

export async function run(ctx: ToolContext, args: { path: string }): Promise<ToolResult> {
	const note = await existingNote(ctx, args.path);
	if (isResult(note)) return note;
	const properties = await ctx.backend.properties(note.path);
	return ok(JSON.stringify(properties ?? {}, null, 2));
}
