// update_frontmatter. Name, description and parameters follow Notor
// (src/extensions/builtin-tool-scaffolds/update-frontmatter.ts).
//
// Notor calls `processFrontMatter`, which rewrites the whole block. notor-mcp splices
// only the lines of the keys it was asked to change (`yaml-splice.ts`, spike 05) and
// applies the result with the guarded compare-and-swap, retrying like replace_in_note.
//
// A key named in both `set` and `remove` is refused (as built in step 4, to confirm):
// Notor sets it and then removes it, the spike's splice kept it set, and either way one
// half of the request is silently dropped.
//
// Outside `autoApprovePaths` the same splice runs on the note's overlay and is staged.

import { z } from "zod";
import { fail, isResult, type ToolContext, type ToolResult } from "./context.js";
import { editWithRetry, resolvedNotice, stagedCurrent, stageEdit, withNotes, writableNote } from "./write.js";
import { SpliceError, yamlSplice } from "./yaml-splice.js";

export const name = "update_frontmatter";
export const description = "Add, modify, or remove specific frontmatter properties.";

export const inputSchema = {
	path: z.string().describe("Path to the note relative to vault root."),
	set: z
		.record(z.string(), z.unknown())
		.nullable()
		.default(null)
		.describe("Key-value pairs to add or update in the frontmatter."),
	remove: z.array(z.string()).nullable().default(null).describe("List of frontmatter keys to remove."),
};

export interface UpdateFrontmatterArgs {
	path: string;
	set?: Record<string, unknown> | null | undefined;
	remove?: string[] | null | undefined;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export async function run(ctx: ToolContext, args: UpdateFrontmatterArgs): Promise<ToolResult> {
	const set = args.set ?? null;
	const remove = args.remove ?? null;
	if (!set && !remove) return fail("At least one of 'set' or 'remove' must be provided");
	const both = (remove ?? []).filter((key) => set !== null && Object.hasOwn(set, key));
	if (both.length > 0) {
		return fail(`Nothing was written. ${both.map((k) => `"${k}"`).join(", ")} is in both 'set' and 'remove'. Name each key in only one of them.`);
	}

	const note = await writableNote(ctx, args.path);
	if (isResult(note)) return note;
	const notes = resolvedNotice(args.path, note.path);

	const op = { set: set ?? {}, remove: remove ?? [] };
	const splice = (base: string, nothing: string) => {
		try {
			return { next: yamlSplice(base, op) };
		} catch (e) {
			if (e instanceof SpliceError) return fail(`${nothing} ${e.message}`);
			throw e;
		}
	};
	const parts: string[] = [];
	if (Object.keys(op.set).length > 0) parts.push(`set ${plural(Object.keys(op.set).length, "property", "properties")}`);
	if (op.remove.length > 0) parts.push(`removed ${plural(op.remove.length, "property", "properties")}`);

	if (note.decision === "gated") {
		return ctx.writes.staging.exclusive(note.path, async () => {
			const from = await stagedCurrent(ctx, note);
			if (isResult(from)) return from;
			const spliced = splice(from.current, `Nothing was staged for ${note.path}.`);
			if (isResult(spliced)) return spliced;
			if (spliced.next === from.current) {
				return withNotes(`No change: the frontmatter of ${note.path} already says that. Nothing was staged or written.`, notes);
			}
			return stageEdit(ctx, note.path, from.current, from.base, spliced.next, `a frontmatter change (${parts.join(", ")})`, notes);
		});
	}

	if (!note.exists) return fail(`Note not found: ${note.path}`);
	const outcome = await editWithRetry(ctx, name, note.path, (base) => splice(base, `Nothing was written to ${note.path}.`));
	if (isResult(outcome)) return outcome;
	if (outcome.status === "unchanged") {
		return withNotes(`No change: the frontmatter of ${note.path} already says that. Nothing was written.`, [...notes, ...outcome.notes]);
	}
	return withNotes(`Updated frontmatter on ${note.path}: ${parts.join(", ")}`, [...notes, ...outcome.notes]);
}
