// replace_in_note. Name, description and parameters follow Notor
// (src/extensions/builtin-tool-scaffolds/replace-in-note.ts), and so do the checks on
// `changes`, the order the edits are applied in, the skipped no-op edits, and the
// messages for an edit that matches nothing or more than one place.
//
// The edits are computed in the MCP with Notor's lenient matcher (`matcher.ts`) and
// applied with the guarded compare-and-swap. After `stale` or `open-and-dirty` the
// note is read again and the edits are matched again (`editWithRetry`), so a change in
// the meantime that took away the targeted text ends in a normal "did not match".
//
// Differences from Notor:
// - A failed match does not return the whole note (Notor's default setting). The
//   message says to read the note again. (As built in step 4, to confirm.)
// - No check against what was last read: the matcher runs on the note as it is on
//   disk, as the design note decides for immediate edits.
// - The note is not opened in Obsidian afterwards.
//
// Outside `autoApprovePaths` the edits are staged instead: they are matched against the
// note's overlay (or the note on disk, for its first staged edit), so a chain of edits
// builds on itself, and nothing is written.

import { z } from "zod";
import { fail, isResult, type ToolContext, type ToolResult } from "./context.js";
import { resilientIndexOf } from "./matcher.js";
import { editWithRetry, resolvedNotice, stagedCurrent, stageEdit, withNotes, writableNote } from "./write.js";

export const name = "replace_in_note";
export const description =
	"Make targeted find/replace edits within a note. Ideal for filling in a skeleton section by section: target one placeholder marker per edit.";

export const inputSchema = {
	path: z.string().describe("Path to the note relative to vault root."),
	changes: z
		.array(
			z.object({
				old_text: z
					.string()
					.describe(
						"Text to find in the note. Leading/trailing and interior whitespace differences are tolerated, but it must match a UNIQUE location — include 2–4 lines of surrounding context if the text appears multiple times.",
					),
				new_text: z.string().describe("Replacement text. Use an empty string to delete the matched text."),
			}),
		)
		.describe(
			"Array of find/replace edits to apply in sequence. Each edit's old_text must match exactly one location in the note (add surrounding context to disambiguate if it appears more than once).",
		),
};

export interface Change {
	old_text: string;
	new_text: string;
}

export interface ReplaceInNoteArgs {
	path: string;
	changes: Change[];
}

export type ApplyChanges =
	| { ok: true; text: string; noOps: number[] }
	| { ok: false; edit: number; reason: "not_found" | "not_unique"; count: number; oldText: string };

/** Apply the edits in order, each to the result of the one before. Pure. */
export function applyChanges(text: string, changes: readonly Change[]): ApplyChanges {
	let modified = text;
	const noOps: number[] = [];
	for (let i = 0; i < changes.length; i++) {
		const change = changes[i] as Change;
		// A no-op edit changes nothing: skipped before matching, so it can never make
		// the other edits fail.
		if (change.old_text === change.new_text) {
			noOps.push(i + 1);
			continue;
		}
		const found = resilientIndexOf(modified, change.old_text);
		if (!found.ok) return { ok: false, edit: i + 1, reason: found.reason, count: found.count ?? 0, oldText: change.old_text };
		const { index, length } = found.match;
		modified = modified.slice(0, index) + change.new_text + modified.slice(index + length);
	}
	return { ok: true, text: modified, noOps };
}

export async function run(ctx: ToolContext, args: ReplaceInNoteArgs): Promise<ToolResult> {
	if (!Array.isArray(args.changes) || args.changes.length === 0) {
		return fail("Missing or empty required parameter: changes");
	}
	for (let i = 0; i < args.changes.length; i++) {
		if (args.changes[i]?.old_text === "") {
			return fail(`Edit ${i + 1} has an empty old_text string. The text to find must be non-empty.`);
		}
	}

	const note = await writableNote(ctx, args.path);
	if (isResult(note)) return note;
	const notes = resolvedNotice(args.path, note.path);
	const mismatch = (result: Extract<ApplyChanges, { ok: false }>, nothing: string) => {
		const preview = result.oldText.length > 80 ? `${result.oldText.slice(0, 80)}...` : result.oldText;
		return fail(
			result.reason === "not_unique"
				? `Edit ${result.edit} matched ${result.count} locations in ${note.path}. Add surrounding context (2–4 lines) so it matches exactly one place. ${nothing} The text to find was: "${preview}"`
				: `Edit ${result.edit} did not match any text in ${note.path}. ${nothing} Read the note again with read_note to see its current text. The text to find was: "${preview}"`,
		);
	};
	const noOpWarning = (noOps: number[]) =>
		noOps.length > 0
			? ` ⚠️ Edit(s) ${noOps.join(", ")} were no-ops (the find and replacement text were identical) — those edits did NOT change the note.`
			: "";
	const count = (noOps: number[]) => {
		const n = args.changes.length - noOps.length;
		return `${n} replacement${n === 1 ? "" : "s"}`;
	};

	if (note.decision === "gated") {
		return ctx.writes.staging.exclusive(note.path, async () => {
			const from = await stagedCurrent(ctx, note);
			if (isResult(from)) return from;
			const result = applyChanges(from.current, args.changes);
			if (!result.ok) return mismatch(result, "No changes were staged.");
			if (result.text === from.current) {
				return withNotes(`No change: the edits leave ${note.path} as it is. Nothing was staged or written.${noOpWarning(result.noOps)}`, notes);
			}
			const staged = stageEdit(ctx, note.path, from.current, from.base, result.text, count(result.noOps), notes);
			return { ...staged, blocks: [`${staged.blocks[0]}${noOpWarning(result.noOps)}`, ...staged.blocks.slice(1)] };
		});
	}

	if (!note.exists) return fail(`Note not found: ${note.path}`);
	let noOps: number[] = [];
	const outcome = await editWithRetry(ctx, name, note.path, (base) => {
		const result = applyChanges(base, args.changes);
		if (!result.ok) return mismatch(result, "No changes were applied.");
		noOps = result.noOps;
		return { next: result.text };
	});
	if (isResult(outcome)) return outcome;

	if (outcome.status === "unchanged") {
		return withNotes(`No change: the edits leave ${note.path} as it is. Nothing was written.${noOpWarning(noOps)}`, [...notes, ...outcome.notes]);
	}
	return withNotes(`Applied ${count(noOps)} to ${note.path}${noOpWarning(noOps)}`, [...notes, ...outcome.notes]);
}
