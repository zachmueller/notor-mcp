// What the three write tools share: the gate for a write, the guarded apply with its
// bounded retry, what happens after every applied write (change log, read record), and
// staging.
//
// A write under `autoApprovePaths` applies at once. Anywhere else (Option A in the
// design note) the same tool stages it: the edit runs against the note's overlay, the
// vault is not touched, and the result says plainly that nothing was applied.

import type { ApplyResult } from "../backend/types.js";
import type { CheckOptions, GateDecision } from "../gate.js";
import { canonicalise } from "../paths.js";
import type { Overlay } from "../staging.js";
import { fail, gateOptionsFor, notice, reviewHolders, underReviewRefusal, type ToolContext, type ToolResult } from "./context.js";

/**
 * How many times `replace_in_note` and `update_frontmatter` read the note, compute the
 * edit and apply it, before they give up. A `stale` result means an autosave landed
 * between the read and the apply; `open-and-dirty` means the edit would land on unsaved
 * typing, and the next attempt comes after the autosave (design note: "up to 3 times").
 */
export const WRITE_ATTEMPTS = 3;

/** Where a write goes: applied at once, or staged against the note's overlay. */
export type WriteTarget =
	| { decision: "approved"; path: string; exists: boolean }
	| { decision: "gated"; path: string; exists: boolean; overlay: Overlay | undefined };

/**
 * Gate a note for writing. Excluded and refused paths stop here, and so does a note in
 * a pending review, approved or not (a note can be under review and approved when the
 * config changed after the submit).
 */
export async function writableNote(
	ctx: ToolContext,
	input: string,
	options: CheckOptions = {},
): Promise<WriteTarget | ToolResult> {
	const decision: GateDecision = await ctx.gate.checkNote(input, gateOptionsFor(ctx, input, options));
	if (decision.decision === "excluded" || decision.decision === "refused") {
		return fail(`${decision.message} Nothing was written.`);
	}
	// A note with anything staged takes every write into its overlay, even under an
	// approved path: once a move is staged, an edit applied on disk would land under a
	// base the review page doesn't show (decided 2026-12-30).
	const overlay = ctx.writes.staging.get(decision.path);
	const path = overlay?.path ?? decision.path;
	const approved = decision.decision === "approved" && !overlay;
	const nothing = approved ? "Nothing was written." : "Nothing was staged or written.";
	const moving = overlay ? undefined : movedHere(ctx, path);
	if (moving) return fail(`${nothing} ${moving}`);
	try {
		const holders = await reviewHolders(ctx, path);
		if (holders.length > 0) return underReviewRefusal(ctx, path, holders, nothing);
	} catch (e) {
		return fail(`${nothing} notor-mcp could not check whether ${path} is in a pending review: ${(e as Error).message}`);
	}
	if (approved) return { decision: "approved", path, exists: decision.exists };
	return { decision: "gated", path, exists: decision.exists, overlay };
}

/**
 * When `path` is where a staged move in this session goes, the sentence that says to
 * use the note's current path instead; otherwise undefined. Until the user confirms
 * the move, the note keeps its old path (design note, "Moves").
 */
export function movedHere(ctx: ToolContext, path: string): string | undefined {
	const from = ctx.writes.staging.movingTo(path);
	if (!from) return undefined;
	return `${path} is the new path of a staged move of ${from.path}, NOT yet applied: until the user confirms it, the note is at ${from.path}. Use that path for it.`;
}

/**
 * The text a staged edit applies to: the overlay, or else the note on disk. Call it
 * inside `staging.exclusive`, which is why it looks the overlay up again.
 */
export async function stagedCurrent(
	ctx: ToolContext,
	target: Extract<WriteTarget, { decision: "gated" }>,
): Promise<{ current: string; base: string | null } | ToolResult> {
	const overlay = ctx.writes.staging.get(target.path);
	if (overlay) return { current: overlay.proposedContent, base: overlay.baseContent };
	if (!target.exists) return fail(`Note not found: ${target.path}`);
	const read = await ctx.backend.readNote(target.path);
	if (read === null) return fail(`Note not found: ${target.path}`);
	if (!read.validUtf8) {
		return fail(`Nothing was staged. ${target.path} holds bytes that are not valid UTF-8, and notor-mcp does not edit such a note.`);
	}
	return { current: read.content, base: read.content };
}

/**
 * Stage `next` as the note's new version. `current` is the text the edit was computed
 * from, `base` the note on disk (null for a create). `what` says what the call did, for
 * the result ("2 replacements", "a new note").
 */
export function stageEdit(
	ctx: ToolContext,
	path: string,
	current: string | null,
	base: string | null,
	next: string,
	what: string,
	notes: string[],
): ToolResult {
	const outcome = ctx.writes.staging.stage(path, base, next);
	// The session now knows the staged text, as it would know an applied write's.
	ctx.writes.reads.afterWrite(path, current, next);
	if (outcome.status === "dropped") {
		return withNotes(
			`NOT applied, and nothing is staged for ${path} any more: with this edit the staged changes leave the note exactly as it is on disk. Nothing was written to the vault.`,
			notes,
		);
	}
	const { overlay } = outcome;
	const edits = overlay.edits === 1 ? "1 staged edit" : `${overlay.edits} staged edits`;
	const move = overlay.move ? `, and a staged move to ${overlay.move.to}` : "";
	const why = overlay.move
		? `${path} has a staged move, so every edit to it waits for the user's review too`
		: `${path} is outside the folders where writes apply at once (autoApprovePaths), so the user reviews it first`;
	return withNotes(
		`NOT applied — call submit_for_review. Staged ${what} for ${path} (${overlay.baseContent === null ? "a new note, " : ""}${edits} in all${move}). ` +
			`Nothing was written to the vault: ${why}. read_note shows the staged version.`,
		notes,
	);
}

/** A note on which note a path resolved to, when it is not the path as given. */
export function resolvedNotice(input: string, resolved: string): string[] {
	const asGiven = canonicalise(input, "note");
	return asGiven.ok && asGiven.path !== resolved ? [`"${input}" is the note ${resolved}.`] : [];
}

/** After every applied write: the change log, the read record, and a log line for a missing flag. */
export async function afterApply(
	ctx: ToolContext,
	tool: string,
	path: string,
	before: string | null,
	after: string,
	result: object = {},
): Promise<string[]> {
	ctx.writes.reads.afterWrite(path, before, after);
	noteFlag(ctx, result);
	try {
		await ctx.writes.changeLog.append({ tool, path, before, after });
		return [];
	} catch (e) {
		ctx.log(`the change log entry for ${tool} on ${path} could not be written: ${(e as Error).message}`);
		return ["The change was written, but its change-log entry could not be. Details are in the server's log (stderr)."];
	}
}

/** Log once per session that `view.dirty` is gone, so the guard is using the buffer. */
export function noteFlag(ctx: ToolContext, result: object): void {
	if (!("dirtyFlagMissing" in result) || result.dirtyFlagMissing !== true || ctx.writes.flagMissingLogged) return;
	ctx.writes.flagMissingLogged = true;
	ctx.log(
		"an open note's view has no boolean `dirty` field (Obsidian may have changed it); the unsaved-typing guard compares the editor's buffer with the file instead",
	);
}

export const openAndDirtyMessage = (path: string, result: Extract<ApplyResult, { status: "open-and-dirty" }>) =>
	result.reason === "crlf"
		? `Nothing was written. ${path} is open in Obsidian with unsaved typing, and it has Windows (CRLF) line endings: Obsidian would save over any change made now.`
		: `Nothing was written. ${path} is open in Obsidian, and the edit would land on or next to lines with unsaved typing.`;

export type Computed = { next: string; notes?: string[] } | ToolResult;
const isResult = (c: Computed): c is ToolResult => "blocks" in c;

export type EditOutcome =
	| { status: "applied"; base: string; next: string; notes: string[] }
	| { status: "unchanged"; notes: string[] }
	| ToolResult;

/**
 * Read the note, compute the edit, apply it with the guarded compare-and-swap, and
 * repeat after `stale` or `open-and-dirty`, at most `WRITE_ATTEMPTS` times. Each
 * attempt computes the edit again from what is on disk, so a change that took away
 * the text an edit targets ends in that edit's own "not found".
 */
export async function editWithRetry(
	ctx: ToolContext,
	tool: string,
	path: string,
	compute: (base: string) => Computed,
): Promise<EditOutcome> {
	let last: ApplyResult | null = null;
	for (let attempt = 1; attempt <= WRITE_ATTEMPTS; attempt++) {
		if (last?.status === "open-and-dirty") await ctx.writes.waitForAutosave();
		const read = await ctx.backend.readNote(path);
		if (read === null) return fail(`Note not found: ${path}`);
		if (!read.validUtf8) {
			return fail(`Nothing was written. ${path} holds bytes that are not valid UTF-8, and notor-mcp does not edit such a note.`);
		}
		const computed = compute(read.content);
		if (isResult(computed)) return computed;
		if (computed.next === read.content) return { status: "unchanged", notes: computed.notes ?? [] };

		const result = await ctx.backend.applyNote(path, read.content, computed.next);
		noteFlag(ctx, result);
		if (result.status === "applied") {
			const notes = [...(computed.notes ?? [])];
			notes.push(...(await afterApply(ctx, tool, path, read.content, computed.next, result)));
			return { status: "applied", base: read.content, next: computed.next, notes };
		}
		if (result.status === "not-found") return fail(`Note not found: ${path}`);
		last = result;
	}
	if (last?.status === "open-and-dirty") {
		return fail(`${openAndDirtyMessage(path, last)} It was tried ${WRITE_ATTEMPTS} times, waiting for Obsidian's autosave in between. Try again in a moment.`);
	}
	return fail(`Nothing was written. ${path} changed on disk each of the ${WRITE_ATTEMPTS} times the edit was about to be applied. Read it again, then retry.`);
}

export const withNotes = (message: string, notes: string[]): ToolResult => ({
	blocks: notes.length > 0 ? [message, notice(notes)] : [message],
});
