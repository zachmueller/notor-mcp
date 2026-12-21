// read_note. Name, description and parameters follow Notor
// (src/extensions/builtin-tool-scaffolds/read-note.ts), with `offset` and `limit`
// added for line paging. Notor's `backlinks` parameter is not offered; `get_backlinks`
// covers it.
//
// There is no staging overlay yet, so this returns the note as it is on disk.

import { z } from "zod";
import { READ_PAGE_MAX_BYTES } from "../limits.js";
import { canonicalise } from "../paths.js";
import { existingNote, fail, isResult, notice, ok, type ToolContext, type ToolResult } from "./context.js";
import { stripFrontmatter } from "./frontmatter.js";
import { pageLines } from "./paging.js";

export const name = "read_note";
export const description = "Read the contents of a note in the vault.";

export const inputSchema = {
	path: z.string().describe("Path to the note relative to vault root. The '.md' extension is optional."),
	include_frontmatter: z
		.boolean()
		.default(false)
		.describe("Whether to include YAML frontmatter in the returned content."),
	offset: z
		.number()
		.optional()
		.describe(
			"Line number to start reading from (1-based). Use it to continue a note that was returned in parts.",
		),
	limit: z
		.number()
		.optional()
		.describe(
			"Maximum number of lines to return. A long note is returned in parts either way: the result says which lines it holds and the offset of the next part.",
		),
};

export interface ReadNoteArgs {
	path: string;
	include_frontmatter?: boolean | undefined;
	offset?: number | undefined;
	limit?: number | undefined;
}

export async function run(ctx: ToolContext, args: ReadNoteArgs): Promise<ToolResult> {
	const note = await existingNote(ctx, args.path);
	if (isResult(note)) return note;

	const read = await ctx.backend.readNote(note.path);
	if (read === null) return fail(`Note not found: ${note.path}`);
	// What write_note checks an overwrite against: the whole note, whichever part of it
	// this call returns.
	ctx.writes.reads.record(note.path, read.content);

	const text = args.include_frontmatter ? read.content : stripFrontmatter(read.content);
	const offset = Math.max(1, Math.floor(args.offset ?? 1));
	const limit = args.limit === undefined ? undefined : Math.max(1, Math.floor(args.limit));
	const page = pageLines(text, { offset, limit, maxBytes: READ_PAGE_MAX_BYTES });

	if (offset > 1 && page.firstLine === 0) {
		return fail(`offset ${offset} is past the end of ${note.path}, which has ${page.totalLines} lines.`);
	}

	const notes: string[] = [];
	const asGiven = canonicalise(args.path, "note");
	if (asGiven.ok && asGiven.path !== note.path) notes.push(`"${args.path}" is the note ${note.path}.`);
	if (!read.validUtf8) {
		notes.push(
			"This note holds bytes that are not valid UTF-8. They are shown as \uFFFD, and the note cannot be edited through notor-mcp.",
		);
	}
	if (page.totalLines === 0) {
		notes.push(args.include_frontmatter ? "The note is empty." : "The note has no text after its frontmatter.");
	} else if (page.firstLine > 1 || page.nextOffset !== null) {
		const next = page.nextOffset === null ? "This is the end of the note." : `Continue with offset=${page.nextOffset}.`;
		notes.push(`Lines ${page.firstLine} to ${page.lastLine} of ${page.totalLines}. ${next}`);
	}
	if (page.cutLine) {
		notes.push(
			`Line ${page.cutLine.line} is longer than one result can hold: the first ${page.cutLine.shownChars} of its ${page.cutLine.totalChars} characters are shown, and the rest cannot be read with read_note.`,
		);
	}

	// A block with no visible text is left out, and the notice says what is there.
	const blocks: string[] = [];
	if (page.text.trim() !== "") blocks.push(page.text);
	else if (page.totalLines > 0) notes.push(`These lines hold only whitespace (${page.text.length} characters).`);
	if (notes.length > 0) blocks.push(notice(notes));
	return ok(...blocks);
}
