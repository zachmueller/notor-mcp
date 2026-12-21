// write_note. Name, description and parameters follow Notor
// (src/extensions/builtin-tool-scaffolds/write-note.ts).
//
// Create: the path is taken literally, with no name resolution (design note, "Path
// normalisation": `write_note path="Plan"` must not land on an existing `journal/Plan.md`).
// The create snippet refuses a path that exists in another case.
//
// Overwrite: through the guarded compare-and-swap, once. It is never retried, because a
// retry would replace text the model has not seen (design note). For the same reason
// (as built in step 4, to confirm) the note must have been read in this session and must
// still be exactly what was read: the base of the compare-and-swap is that text.
// `open-and-dirty` goes back to the model at once (spike 09: a retry always ends `stale`).
//
// As in Notor, an overwrite whose content has no frontmatter keeps the note's existing
// frontmatter. notor-mcp keeps exactly what `read_note` leaves out (the block and the
// one line break after it), so a note read without its frontmatter and written back
// comes out byte for byte the same.
//
// Unlike Notor, the note is not opened in Obsidian afterwards.
//
// Outside `autoApprovePaths` the write is staged. A create stages a new note. An
// overwrite follows the same rule as above, against the text `read_note` returns for
// the note: the overlay when it has staged edits (decided 2026-12-21), the disk
// otherwise.

import { z } from "zod";
import { fail, isResult, type ToolContext, type ToolResult } from "./context.js";
import { stripFrontmatter } from "./frontmatter.js";
import { afterApply, noteFlag, openAndDirtyMessage, resolvedNotice, stagedCurrent, stageEdit, withNotes, writableNote } from "./write.js";

export const name = "write_note";
export const description =
	"Create a new note or overwrite an existing note's entire content. For very large content (roughly 1,000+ words), first write a skeleton with placeholder markers, then fill each section with follow-up replace_in_note edits.";

export const inputSchema = {
	path: z.string().describe("Path to the note relative to vault root."),
	content: z.string().describe("Complete content to write to the note."),
};

export interface WriteNoteArgs {
	path: string;
	content: string;
}

/** The part of a note that `read_note` leaves out by default: its frontmatter block. */
const frontmatterPrefix = (text: string) => text.slice(0, text.length - stripFrontmatter(text).length);

const notReadMessage = (path: string) =>
	`Nothing was written. write_note replaces the whole of ${path}, and it has not been read in this session. ` +
	`Read it with read_note first, or change part of it with replace_in_note.`;

const staleMessage = (path: string) =>
	`Nothing was written. ${path} has changed since it was last read in this session. ` +
	`Read it again with read_note, then retry with content based on what it says now.`;

/** The new content, with the note's frontmatter kept when the content has none. */
function withKeptFrontmatter(base: string, content: string, notes: string[]): string {
	const keep = frontmatterPrefix(base);
	if (keep !== "" && frontmatterPrefix(content) === "") {
		notes.push("The new content had no frontmatter, so the note's existing frontmatter was kept.");
		return keep + content;
	}
	return content;
}

export async function run(ctx: ToolContext, args: WriteNoteArgs): Promise<ToolResult> {
	const note = await writableNote(ctx, args.path, { resolveNames: false });
	if (isResult(note)) return note;
	const notes = resolvedNotice(args.path, note.path);

	if (note.decision === "gated") {
		return ctx.writes.staging.exclusive(note.path, async () => {
			const overlay = ctx.writes.staging.get(note.path);
			if (!note.exists && !overlay) {
				return stageEdit(ctx, note.path, null, null, args.content, `a new note (${args.content.length} characters)`, notes);
			}
			const from = await stagedCurrent(ctx, note);
			if (isResult(from)) return from;
			const seen = ctx.writes.reads.get(note.path);
			if (seen === undefined) return fail(notReadMessage(note.path));
			if (seen !== from.current) return fail(staleMessage(note.path));
			const next = withKeptFrontmatter(from.current, args.content, notes);
			if (next === from.current) {
				return withNotes(`No change: ${note.path} already has this content${overlay ? " in its staged version" : ""}. Nothing was staged or written.`, notes);
			}
			return stageEdit(ctx, note.path, from.current, from.base, next, `a new version (${next.length} characters)`, notes);
		});
	}

	if (!note.exists) {
		const created = await ctx.backend.createNote(note.path, args.content);
		if (created.status === "exists") {
			return fail(
				`Nothing was written. ${created.path} already exists (notor-mcp treats names that differ only in case as the same note). ` +
					`Read it with read_note, then overwrite it with write_note or change it with replace_in_note.`,
			);
		}
		notes.push(...(await afterApply(ctx, name, note.path, null, args.content)));
		return withNotes(`Note created: ${note.path} (${args.content.length} characters)`, notes);
	}

	const seen = ctx.writes.reads.get(note.path);
	if (seen === undefined) return fail(notReadMessage(note.path));
	const current = await ctx.backend.readNote(note.path);
	if (current === null) return fail(`Note not found: ${note.path}`);
	if (!current.validUtf8) {
		return fail(`Nothing was written. ${note.path} holds bytes that are not valid UTF-8, and notor-mcp does not edit such a note.`);
	}
	if (current.content !== seen) return fail(staleMessage(note.path));

	const base = current.content;
	const next = withKeptFrontmatter(base, args.content, notes);
	if (next === base) return withNotes(`No change: ${note.path} already has this content. Nothing was written.`, notes);

	const result = await ctx.backend.applyNote(note.path, base, next);
	noteFlag(ctx, result);
	switch (result.status) {
		case "applied":
			notes.push(...(await afterApply(ctx, name, note.path, base, next, result)));
			return withNotes(`Note updated: ${note.path} (${next.length} characters)`, notes);
		case "stale":
			return fail(staleMessage(note.path));
		case "open-and-dirty":
			return fail(
				`${openAndDirtyMessage(note.path, result)} write_note replaces the whole note, so it would drop that typing. ` +
					`Read the note again in a moment, or change part of it with replace_in_note.`,
			);
		case "not-found":
			return fail(`Note not found: ${note.path}`);
	}
}
