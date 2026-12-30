// read_frontmatter. Name, description and parameters follow Notor
// (src/extensions/builtin-tool-scaffolds/read-frontmatter.ts). A note without
// frontmatter gives `{}`, as there.
//
// A note with staged edits gives the frontmatter of its staged version, parsed here
// with the `yaml` package (Obsidian's index only knows the file on disk), and a separate
// block says that it is NOT applied. There is no `raw` parameter: `read_note raw=true
// include_frontmatter=true` shows the block on disk.

import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { fail, isResult, notice, ok, readableNote, type ToolContext, type ToolResult } from "./context.js";
import { splitFrontmatter } from "./yaml-splice.js";

export const name = "read_frontmatter";
export const description = "Read the parsed YAML frontmatter of a note as structured key-value data.";

export const inputSchema = {
	path: z.string().describe("Path to the note relative to vault root."),
};

/** The frontmatter of a note's text as data. Throws when the block is not valid YAML. */
export function frontmatterData(text: string): Record<string, unknown> {
	const fm = splitFrontmatter(text);
	if (!fm) return {};
	const data: unknown = parseYaml(text.slice(fm.yamlStart, fm.yamlEnd));
	return typeof data === "object" && data !== null && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
}

export async function run(ctx: ToolContext, args: { path: string }): Promise<ToolResult> {
	const note = await readableNote(ctx, args.path);
	if (isResult(note)) return note;
	const review = note.underReview ? [notice([note.underReview])] : [];
	if (note.overlay) {
		let data: Record<string, unknown>;
		try {
			data = frontmatterData(note.overlay.proposedContent);
		} catch (e) {
			return fail(`The staged version of ${note.path} has frontmatter that is not valid YAML: ${(e as Error).message}`);
		}
		return ok(
			...review,
			notice([`⚠ These are the properties of the staged version of ${note.path}, with edits NOT yet applied.`]),
			JSON.stringify(data, null, 2),
		);
	}
	const properties = await ctx.backend.properties(note.path);
	return ok(...review, JSON.stringify(properties ?? {}, null, 2));
}
