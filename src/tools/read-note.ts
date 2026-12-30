// read_note. Name, description and parameters follow Notor
// (src/extensions/builtin-tool-scaffolds/read-note.ts), with `offset` and `limit`
// added for line paging. Notor's `backlinks` parameter is not offered; `get_backlinks`
// covers it.
//
// A note with staged edits is returned as the edits leave it (its overlay), so a later
// edit builds on them. A separate block, never the note's text, says that the text
// holds edits that are NOT applied, so the warning cannot be copied into a later
// replace_in_note. `raw=true` returns the note on disk. Paging works the same on both.

import { z } from "zod";
import { READ_PAGE_MAX_BYTES } from "../limits.js";
import { canonicalise } from "../paths.js";
import type { Overlay } from "../staging.js";
import { fail, isResult, notice, ok, readableNote, type ToolContext, type ToolResult } from "./context.js";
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
	raw: z
		.boolean()
		.default(false)
		.describe(
			"Return the note as it is on disk. By default a note with staged edits (NOT yet applied) is returned as those edits leave it.",
		),
};

export interface ReadNoteArgs {
	path: string;
	include_frontmatter?: boolean | undefined;
	offset?: number | undefined;
	limit?: number | undefined;
	raw?: boolean | undefined;
}

/** The separate warning block for a note read through its overlay. */
async function stagedWarning(ctx: ToolContext, overlay: Overlay): Promise<string> {
	const edits = overlay.edits === 1 ? "1 staged edit" : `${overlay.edits} staged edits`;
	if (overlay.baseContent === null) {
		return `⚠ ${overlay.path} is a new note with ${edits} NOT yet applied: it does not exist on disk. This text is the staged version. Call submit_for_review to send it to the user.`;
	}
	const disk = await ctx.backend.readNote(overlay.path);
	const differs = disk?.content !== overlay.baseContent ? " The note on disk has changed since the edits were staged." : "";
	const move = overlay.move ? ` It also has a staged move to ${overlay.move.to}, NOT yet applied: until the user confirms it, the note is at ${overlay.path}.` : "";
	if (overlay.edits === 0 && overlay.move) {
		return `⚠ ${overlay.path} has a staged move to ${overlay.move.to}, NOT yet applied: until the user confirms it, the note is at ${overlay.path}. Its text has no staged edits.${differs}`;
	}
	return `⚠ This text includes ${edits} NOT yet applied: it is the staged version of ${overlay.path}, not the file on disk.${differs}${move} read_note with raw=true returns the file on disk.`;
}

export async function run(ctx: ToolContext, args: ReadNoteArgs): Promise<ToolResult> {
	const note = await readableNote(ctx, args.path);
	if (isResult(note)) return note;
	const staged = note.overlay !== undefined && args.raw !== true ? note.overlay : undefined;

	let content: string;
	let validUtf8 = true;
	const warnings: string[] = note.underReview ? [note.underReview] : [];
	if (staged) {
		content = staged.proposedContent;
		warnings.push(await stagedWarning(ctx, staged));
	} else {
		if (!note.exists) {
			return fail(`Note not found on disk: ${note.path}. It exists only as a staged new note, NOT yet applied; read_note without raw shows it.`);
		}
		const read = await ctx.backend.readNote(note.path);
		if (read === null) return fail(`Note not found: ${note.path}`);
		content = read.content;
		validUtf8 = read.validUtf8;
		if (note.overlay) {
			warnings.push(
				note.overlay.edits === 0 && note.overlay.move
					? `⚠ This is the file on disk. ${note.path} also has a staged move to ${note.overlay.move.to}, NOT yet applied.`
					: `⚠ This is the file on disk. ${note.path} also has staged edits NOT yet applied; read_note without raw shows them.`,
			);
		}
	}
	// What write_note checks an overwrite against: the whole text returned (the staged
	// version, or the disk), whichever part of it this call returns.
	ctx.writes.reads.record(note.path, content);

	const text = args.include_frontmatter ? content : stripFrontmatter(content);
	const offset = Math.max(1, Math.floor(args.offset ?? 1));
	const limit = args.limit === undefined ? undefined : Math.max(1, Math.floor(args.limit));
	const page = pageLines(text, { offset, limit, maxBytes: READ_PAGE_MAX_BYTES });

	if (offset > 1 && page.firstLine === 0) {
		return fail(`offset ${offset} is past the end of ${note.path}, which has ${page.totalLines} lines.`);
	}

	const notes: string[] = [];
	const asGiven = canonicalise(args.path, "note");
	if (asGiven.ok && asGiven.path !== note.path) notes.push(`"${args.path}" is the note ${note.path}.`);
	if (!validUtf8) {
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
	const blocks: string[] = warnings.map((w) => notice([w]));
	if (page.text.trim() !== "") blocks.push(page.text);
	else if (page.totalLines > 0) notes.push(`These lines hold only whitespace (${page.text.length} characters).`);
	if (notes.length > 0) blocks.push(notice(notes));
	return ok(...blocks);
}
