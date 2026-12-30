// move_note. Name, description and parameters follow Notor
// (src/extensions/builtin-tool-scaffolds/move-note.ts).
//
// The move is Obsidian's own rename, through the fixed `MOVE` snippet (spike 08), so
// every link to the note is rewritten across the vault, including in notes outside
// `autoApprovePaths` and under `excludePaths`: the vault must stay consistent, and
// those rewrites are not gated (design note, "Moves").
//
// Step 7 parts 1 and 2 (decided 2026-12-30):
// - A move applies at once only when the note AND its new path are under
//   `autoApprovePaths` and nothing is staged for the note. Any other move is staged in
//   the note's overlay, with its edits if it has any, and the review page shows it. A
//   second move of a staged note replaces its new path, and a move back to where it is
//   drops it. A staged new note only gets its new path: nothing is on disk to move.
// - Until the user confirms a staged move, the note keeps its old path: a tool call
//   that names the new path is refused with a pointer to the old one.
// - `new_path` is taken literally, like a create: `.md` is appended, and a trailing `/`
//   or an existing folder is refused. There is no folder guessing.
// - A pending review that holds the note or the new path refuses the move. A held or
//   staged note that links to it does not: its links are rewritten on disk, and the
//   result names it.
// - A new path that a staged new note has, or that another staged move goes to, is
//   refused.
// - `add_alias` appends the old name to `aliases` through the line splice, as a second
//   write after the move. The splice is tried on the note first, and a note whose alias
//   could not be written refuses the whole call, so "moved, alias failed" only comes
//   from a race.
// - One change-log line per move; the alias is a line of its own.

import path from "node:path";
import { z } from "zod";
import type { MoveResult } from "../backend/types.js";
import type { GateDecision } from "../gate.js";
import { canonicalise, fold } from "../paths.js";
import {
	fail, fitLines, gateOptionsFor, isResult, notice, reviewHolders, underReviewRefusal, type ToolContext, type ToolResult,
} from "./context.js";
import { editWithRetry, movedHere, resolvedNotice, withNotes } from "./write.js";
import { withAlias } from "./aliases.js";
import { SpliceError } from "./yaml-splice.js";

export { withAlias };

export const name = "move_note";
export const description = "Move and/or rename a note within the vault.";

export const inputSchema = {
	path: z.string().describe("Current path of the note relative to vault root."),
	new_path: z.string().describe("New path for the note relative to vault root."),
	add_alias: z.boolean().default(false).describe("If true, append the old name to the note's frontmatter aliases."),
};

export interface MoveNoteArgs {
	path: string;
	new_path: string;
	add_alias?: boolean | undefined;
}

/** How much of the result the list of rewritten notes may take. */
export const REWRITTEN_LIST_CHARS = 12_000;

const NOTHING = "Nothing was moved.";

/** A note's name: its file name without `.md`, as Obsidian's `basename`. */
const basename = (p: string) => (p.split("/").pop() ?? p).replace(/\.md$/i, "");

const isWithin = (child: string, parent: string) =>
	child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);

type AliasPlan =
	| { kind: "not-needed" }
	| { kind: "already" }
	| { kind: "add"; name: string };

/** Gate the destination. Returns its canonical path and whether it is approved, or the refusal. */
async function destination(ctx: ToolContext, input: string, source: string): Promise<{ path: string; approved: boolean } | ToolResult> {
	const trimmed = input.trim();
	if (trimmed.endsWith("/") || trimmed.endsWith("\\")) {
		return fail(`${NOTHING} "${input}" is a folder path. Give the full new path of the note, such as "${trimmed.replace(/[/\\]+$/, "")}/${basename(source)}.md".`);
	}
	const lexical = canonicalise(input, "note");
	if (lexical.ok && lexical.bare !== lexical.path) {
		const asFolder = await ctx.backend.stat(lexical.bare);
		if (asFolder.kind === "folder") {
			return fail(`${NOTHING} "${asFolder.path}" is a folder. Give the full new path of the note, such as "${asFolder.path}/${basename(source)}.md".`);
		}
	}
	const decision: GateDecision = await ctx.gate.checkNote(input, { resolveNames: false });
	if (decision.decision === "excluded") return fail(`${decision.message} ${NOTHING}`);
	if (decision.decision === "refused") {
		if (decision.reason === "wrong-kind") {
			return fail(`${NOTHING} ${decision.message} Give the full new path of the note, ending in its name.`);
		}
		return fail(`${decision.message} ${NOTHING}`);
	}
	if (decision.exists) {
		const asGiven = lexical.ok ? lexical.path : decision.path;
		if (decision.path === source && asGiven === source) return fail(`${NOTHING} ${source} is already at that path.`);
		if (fold(decision.path) === fold(source)) {
			return fail(
				`${NOTHING} "${asGiven}" differs from ${source} only in case, and Obsidian can't rename a note that way. ` +
					`Move it to another name first, then to the one you want.`,
			);
		}
		return fail(`${NOTHING} ${decision.path} already exists (notor-mcp treats names that differ only in case as the same note).`);
	}
	return { path: decision.path, approved: decision.decision === "approved" };
}

export async function run(ctx: ToolContext, args: MoveNoteArgs): Promise<ToolResult> {
	// The note: on disk, or a staged new note.
	const source = await ctx.gate.checkNote(args.path, gateOptionsFor(ctx, args.path));
	if (source.decision === "excluded" || source.decision === "refused") return fail(`${source.message} ${NOTHING}`);
	const overlay = ctx.writes.staging.get(source.path);
	if (!source.exists && !overlay) {
		const moving = movedHere(ctx, source.path);
		return fail(moving ? `${NOTHING} ${moving}` : `Note not found: ${source.path}`);
	}
	const from = overlay?.path ?? source.path;
	const notes = resolvedNotice(args.path, from);

	// Back to where it is: the staged move is dropped.
	const asGiven = canonicalise(args.new_path, "note");
	if (overlay?.move && asGiven.ok && asGiven.path === from) {
		return ctx.writes.staging.exclusive(from, async () => {
			const outcome = ctx.writes.staging.stageMove(from, overlay.baseContent ?? "", from, false);
			const left = outcome.status === "dropped" ? "Nothing is staged for it any more." : "Its staged edits are still staged, NOT applied.";
			return withNotes(`Dropped the staged move of ${from}: it stays at ${from}. ${left} Nothing was written to the vault.`, notes);
		});
	}

	// Its new path.
	const dest = await destination(ctx, args.new_path, from);
	if (isResult(dest)) return dest;
	const to = dest.path;

	// Another staged note in this session that has the new path already.
	const there = ctx.writes.staging.get(to);
	if (there && there !== overlay) return fail(`${NOTHING} A staged new note in this session already has the path ${to}.`);
	const movingThere = ctx.writes.staging.movingTo(to);
	if (movingThere && movingThere !== overlay) return fail(`${NOTHING} A staged move of ${movingThere.path} in this session already goes to ${to}.`);

	// A move applies at once only when both paths are approved and nothing is staged
	// for the note; otherwise it is staged for the user's review.
	const bothApproved = source.decision === "approved" && dest.approved;
	const now = bothApproved && !overlay;

	// Pending reviews that hold either path.
	for (const p of [from, to]) {
		try {
			const holders = await reviewHolders(ctx, p);
			if (holders.length > 0) return underReviewRefusal(ctx, p, holders, now ? NOTHING : "Nothing was staged or moved.");
		} catch (e) {
			return fail(`${NOTHING} notor-mcp could not check whether ${p} is in a pending review: ${(e as Error).message}`);
		}
	}

	if (!now) return stagedMove(ctx, args, from, to, bothApproved ? "staged" : "outside", source.decision !== "approved" ? from : to, notes);

	// The note's text, for the change log, and the alias tried before anything moves.
	const read = await ctx.backend.readNote(from);
	if (read === null) return fail(`Note not found: ${from}`);
	const oldName = basename(from);
	let alias: AliasPlan = { kind: "not-needed" };
	if (args.add_alias && oldName !== basename(to)) {
		if (!read.validUtf8) {
			return fail(`${NOTHING} ${from} holds bytes that are not valid UTF-8, so notor-mcp can't add the alias to it. Move it without add_alias.`);
		}
		try {
			alias = withAlias(read.content, oldName) === null ? { kind: "already" } : { kind: "add", name: oldName };
		} catch (e) {
			if (!(e instanceof SpliceError)) throw e;
			return fail(`${NOTHING} add_alias can't add "${oldName}" to ${from}: ${e.message} Fix the frontmatter, or move it without add_alias.`);
		}
	}

	const moved: MoveResult = await ctx.backend.moveNote(from, to);
	switch (moved.status) {
		case "links-setting-off":
			return fail(
				`${NOTHING} Obsidian's "Automatically update internal links" is off, and a move would then open a dialog in Obsidian and leave the links to the note broken. ` +
					`Ask the user to turn it on in Settings → Files and links → Automatically update internal links.`,
			);
		case "not-found":
			return fail(`Note not found: ${from}`);
		case "same-path":
			return fail(`${NOTHING} ${from} is already at that path.`);
		case "case-only":
			return fail(`${NOTHING} The new path differs from ${from} only in case, and Obsidian can't rename a note that way.`);
		case "exists":
			return fail(`${NOTHING} ${moved.path} already exists (notor-mcp treats names that differ only in case as the same note).`);
		case "moved":
			break;
	}

	ctx.writes.reads.move(from, to);
	const lines: string[] = [`Moved: ${from} → ${to}.`];
	const extra: string[] = [...notes];

	// The rewritten files: visible ones by path, excluded ones counted.
	const rewritten = moved.rewritten;
	const realPaths = rewritten === null ? {} : await outsideTheVault(ctx, rewritten);
	if (rewritten === null) {
		lines.push("Obsidian did not confirm the move, and both paths show that it happened, so which links were rewritten is not known.");
	} else {
		const visible = rewritten.filter((p) => !ctx.gate.isExcluded(p));
		const hidden = rewritten.length - visible.length;
		if (rewritten.length === 0) {
			lines.push("No other note's links had to change.");
		} else {
			const count = visible.length === 1 ? "1 file" : `${visible.length} files`;
			if (visible.length > 0) {
				const items = visible.map((p) => `- ${p}`);
				const shown = fitLines(items, REWRITTEN_LIST_CHARS);
				lines.push(`Obsidian rewrote the links to it in ${count}:`, ...items.slice(0, shown));
				if (shown < items.length) lines.push(`(${items.length - shown} more not shown)`);
			}
			if (hidden > 0) lines.push(`${visible.length > 0 ? "And" : "Obsidian rewrote the links to it"} in ${hidden === 1 ? "1 file" : `${hidden} files`} under excluded folders.`);
		}
		// A canvas is saved again during the rename, so it is usually among the rewritten
		// files already, but it only gets the new path about half a second later (spike 08).
		const canvases = [...rewritten, ...moved.unchanged].filter((p) => p.toLowerCase().endsWith(".canvas") && !ctx.gate.isExcluded(p));
		if (canvases.length > 0) {
			const which = canvases.length === 1 ? "a canvas that shows" : `${canvases.length} canvases that show`;
			extra.push(`Obsidian puts the new path into ${which} the note shortly after the move returns: ${canvases.join(", ")}.`);
		}
		extra.push(...(await rewrittenWarnings(ctx, visible)));
	}

	try {
		await ctx.writes.changeLog.append({
			kind: "move", tool: name, path: from, newPath: to, content: read.validUtf8 ? read.content : null, rewritten, realPaths,
		});
	} catch (e) {
		ctx.log(`the change log entry for ${name} of ${from} could not be written: ${(e as Error).message}`);
		extra.push("The move happened, but its change-log entry could not be written. Details are in the server's log (stderr).");
	}

	// The alias, as a second write.
	if (args.add_alias) lines.push(await addAlias(ctx, to, oldName, alias));
	return extra.length > 0 ? { blocks: [lines.join("\n"), notice(extra)] } : { blocks: [lines.join("\n")] };
}

/** Rewritten files whose real location is outside the vault, with that location. */
async function outsideTheVault(ctx: ToolContext, files: readonly string[]): Promise<Record<string, string>> {
	const out: Record<string, string> = {};
	try {
		const root = await ctx.backend.realpath("");
		for (const file of files) {
			const real = await ctx.backend.realpath(file);
			if (!isWithin(real, root)) out[file] = real;
		}
	} catch (e) {
		ctx.log(`the real locations of the rewritten files could not be found: ${(e as Error).message}`);
	}
	return out;
}

/** Notices for rewritten notes that are staged in this session or held by a pending review. */
async function rewrittenWarnings(ctx: ToolContext, files: readonly string[]): Promise<string[]> {
	const out: string[] = [];
	const staged = files.filter((p) => ctx.writes.staging.get(p));
	if (staged.length > 0) {
		out.push(
			`${staged.join(", ")} ${staged.length === 1 ? "has" : "have"} staged edits in this session, computed before the link rewrite; the review merges the two when its page opens.`,
		);
	}
	try {
		const pending = await ctx.writes.held.pending(ctx.reviews.dir, ctx.reviews.vault, ctx.log);
		for (const [id, paths] of pending) {
			const folded = new Set(paths.map(fold));
			const hit = files.filter((p) => folded.has(fold(p)));
			if (hit.length === 0) continue;
			out.push(
				`${hit.join(", ")} ${hit.length === 1 ? "is" : "are"} in pending review ${id}: its page merges the link rewrite when it loads, and a page that is already open fails ${hit.length === 1 ? "that note" : "those notes"} at Confirm (the user reopens it to merge).`,
			);
		}
	} catch (e) {
		ctx.log(`could not check whether the rewritten notes are in a pending review: ${(e as Error).message}`);
	}
	return out;
}

/** Add the old name to the moved note's aliases. Returns the result line. */
async function addAlias(ctx: ToolContext, to: string, oldName: string, plan: AliasPlan): Promise<string> {
	if (plan.kind === "not-needed") return "Alias: not needed (the name did not change).";
	if (plan.kind === "already") return `Alias: already there ("${oldName}" is in its aliases).`;
	const outcome = await editWithRetry(ctx, name, to, (base) => {
		try {
			return { next: withAlias(base, oldName) ?? base };
		} catch (e) {
			if (e instanceof SpliceError) return fail(e.message);
			throw e;
		}
	});
	if (isResult(outcome)) return `Alias: failed: ${outcome.blocks[0] ?? "unknown"} The note was moved; add the alias with update_frontmatter if it is still wanted.`;
	if (outcome.status === "unchanged") return `Alias: already there ("${oldName}" is in its aliases).`;
	return `Alias: added "${oldName}" to its aliases.`;
}

/**
 * Stage a move instead of making it (step 7 part 2): the note's overlay gets the move,
 * and the review page shows it. A staged new note only gets its new path: nothing is on
 * disk to move.
 */
async function stagedMove(
	ctx: ToolContext,
	args: MoveNoteArgs,
	from: string,
	to: string,
	why: "outside" | "staged",
	outside: string,
	notes: string[],
): Promise<ToolResult> {
	return ctx.writes.staging.exclusive(from, async () => {
		const overlay = ctx.writes.staging.get(from);
		if (overlay?.baseContent === null) {
			ctx.writes.staging.relocate(from, to);
			ctx.writes.reads.move(from, to);
			if (args.add_alias) notes.push("add_alias does nothing for a new note: it has no old name anyone links to.");
			return withNotes(
				`NOT applied — call submit_for_review. The staged new note ${from} is now staged at ${to} instead. Nothing was written to the vault.`,
				notes,
			);
		}

		// The text the note will have when the move runs: its staged version, or the disk.
		let base: string;
		let current: string;
		if (overlay) {
			base = overlay.baseContent;
			current = overlay.proposedContent;
		} else {
			const read = await ctx.backend.readNote(from);
			if (read === null) return fail(`Note not found: ${from}`);
			if (!read.validUtf8 && args.add_alias) {
				return fail(`Nothing was staged. ${from} holds bytes that are not valid UTF-8, so notor-mcp can't add the alias to it. Move it without add_alias.`);
			}
			base = read.content;
			current = read.content;
		}
		const oldName = basename(from);
		const addAlias = args.add_alias === true && oldName !== basename(to);
		if (addAlias) {
			try {
				withAlias(current, oldName);
			} catch (e) {
				if (!(e instanceof SpliceError)) throw e;
				return fail(`Nothing was staged. add_alias can't add "${oldName}" to ${from}: ${e.message} Fix the frontmatter, or move it without add_alias.`);
			}
		}
		const outcome = ctx.writes.staging.stageMove(from, base, to, addAlias);
		const staged = outcome.status === "staged" ? outcome.overlay : undefined;
		const edits = staged && staged.edits > 0 ? ` It also has ${staged.edits === 1 ? "1 staged edit" : `${staged.edits} staged edits`}.` : "";
		const reason =
			why === "outside"
				? `${outside} is outside the folders where moves apply at once (autoApprovePaths), so the user reviews it first`
				: staged && staged.edits > 0
					? `${from} has staged edits, so its move waits for the user's review with them`
					: `${from} already had a staged move, so the new one waits for the user's review too`;
		const alias = addAlias ? `, adding "${oldName}" to its aliases` : "";
		return withNotes(
			`NOT applied — call submit_for_review. Staged a move of ${from} to ${to}${alias}.${edits} ` +
				`Nothing was moved: ${reason}. Until the user confirms it, the note stays at ${from}: use that path for it.`,
			notes,
		);
	});
}
