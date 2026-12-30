// What every tool gets, what every tool returns, and the checks they share.

import { BackendError, type VaultBackend } from "../backend/types.js";
import type { ChangeLog } from "../change-log.js";
import type { CheckOptions, GateDecision, PathGate } from "../gate.js";
import { canonicalise } from "../paths.js";
import type { Logger } from "../log.js";
import { PendingNotes, type Holder } from "../review/held.js";
import type { ReviewLauncher } from "../review/launch.js";
import { readServing } from "../review/store.js";
import { SubmittedReviews } from "../review/watch.js";
import { StagingArea, type Overlay } from "../staging.js";
import { ReadTracker } from "./read-tracker.js";

/** What the write tools share for the life of the server. */
export interface WriteState {
	changeLog: ChangeLog;
	/** What this session has read of each note. */
	reads: ReadTracker;
	/** Gated writes that are staged and not yet submitted. */
	staging: StagingArea;
	/** The reviews this session submitted whose result it has not read yet. */
	submitted: SubmittedReviews;
	/** Which notes the pending reviews on disk hold, from any session. */
	held: PendingNotes;
	/** Wait for Obsidian's next autosave, after a write was refused for unsaved typing. */
	waitForAutosave: () => Promise<void>;
	/** Whether a missing `view.dirty` has been logged yet (once per session). */
	flagMissingLogged: boolean;
}

/**
 * Obsidian saves within 2 s of the first unsaved keystroke, and every 2 s while the
 * typing goes on (spike 09). Half a second more covers the save itself.
 */
export const AUTOSAVE_WAIT_MS = 2_500;

export function newWriteState(
	changeLog: ChangeLog,
	waitForAutosave: () => Promise<void> = () => new Promise((resolve) => setTimeout(resolve, AUTOSAVE_WAIT_MS)),
): WriteState {
	return {
		changeLog,
		reads: new ReadTracker(),
		staging: new StagingArea(),
		submitted: new SubmittedReviews(),
		held: new PendingNotes(),
		waitForAutosave,
		flagMissingLogged: false,
	};
}

export interface ToolContext {
	backend: VaultBackend;
	gate: PathGate;
	log: Logger;
	writes: WriteState;
	/** Saves submitted batches and starts the review process. */
	reviews: ReviewLauncher;
	/** Repo path → vault notes and folders (`repoNotes` in the config), for get_note_context. */
	repoNotes?: Readonly<Record<string, readonly string[]>>;
	/** The working directory get_note_context uses when it is given none. */
	cwd?: () => string;
}

/**
 * A tool's answer: one or more text blocks. Notes about the answer (a page was cut, a
 * name was resolved) go in a block of their own, never into a note's text, so the
 * model cannot copy them into a later edit.
 */
export interface ToolResult {
	blocks: string[];
	isError?: boolean;
}

export const ok = (...blocks: string[]): ToolResult => ({ blocks });
export const fail = (message: string): ToolResult => ({ blocks: [message], isError: true });

/** Marks a block as coming from the server, not from the vault. */
export const notice = (lines: string[]): string => lines.map((line) => `[notor-mcp] ${line}`).join("\n");

/** Clamp a number parameter to a whole number in a range, as Notor's tools do. */
export function clamp(value: number | undefined, fallback: number, min: number, max: number): number {
	const n = value === undefined || Number.isNaN(value) ? fallback : Math.floor(value);
	return Math.max(min, Math.min(max, n));
}

/**
 * How many of `lines`, from the first, fit in `maxChars` when joined with newlines.
 * At least one, so that a call always makes progress.
 */
export function fitLines(lines: readonly string[], maxChars: number): number {
	let size = 0;
	let count = 0;
	for (const line of lines) {
		const added = line.length + (count > 0 ? 1 : 0);
		if (count > 0 && size + added > maxChars) break;
		size += added;
		count++;
	}
	return count;
}

type Passed = Extract<GateDecision, { decision: "approved" | "gated" }>;

/**
 * Gate a note path for reading: the note must exist and must not be excluded or
 * refused. Returns the decision, or the error result to hand back.
 */
export async function existingNote(ctx: ToolContext, input: string): Promise<Passed | ToolResult> {
	const decision = await ctx.gate.checkNote(input);
	if (decision.decision === "excluded" || decision.decision === "refused") return fail(decision.message);
	if (!decision.exists) return fail(`Note not found: ${decision.path}`);
	return decision;
}

/**
 * A path that names a staged note as written is not tried as a name: otherwise a
 * staged create (not on disk, so not in the index) could resolve to an existing note
 * of the same name elsewhere.
 */
export function gateOptionsFor(ctx: ToolContext, input: string, options: CheckOptions = {}): CheckOptions {
	const lexical = canonicalise(input, "note");
	return lexical.ok && ctx.writes.staging.get(lexical.path) ? { ...options, resolveNames: false } : options;
}

/**
 * The same for a tool that reads a note's staged version: a note that exists only as a
 * staged create passes too. Returns the decision and the note's overlay, if any.
 */
export async function readableNote(
	ctx: ToolContext,
	input: string,
): Promise<{ path: string; exists: boolean; overlay: Overlay | undefined; underReview: string | null } | ToolResult> {
	const decision = await ctx.gate.checkNote(input, gateOptionsFor(ctx, input));
	if (decision.decision === "excluded" || decision.decision === "refused") return fail(decision.message);
	const overlay = ctx.writes.staging.get(decision.path);
	if (!decision.exists && !overlay) {
		const from = ctx.writes.staging.movingTo(decision.path);
		if (from) {
			return fail(`Note not found: ${decision.path} is the new path of a staged move of ${from.path}, NOT yet applied. Until the user confirms it, the note is at ${from.path}: read it there.`);
		}
		return fail(`Note not found: ${decision.path}`);
	}
	const path = overlay?.path ?? decision.path;
	return { path, exists: decision.exists, overlay, underReview: await reviewWarning(ctx, path) };
}

// ── Notes in a pending review ─────────────────────────────────────────────────────
//
// A note in a pending review on disk, from any session, can't be edited until the user
// confirms or discards that review (design note, "Submit freezes a batch"). Writes are
// refused, approved ones too, and so is a submit that includes such a note; reads only
// warn (all decided 2026-12-30).

/** The pending reviews that hold a note. Throws when the reviews folder can't be read. */
export const reviewHolders = (ctx: ToolContext, path: string): Promise<Holder[]> =>
	ctx.writes.held.holders(ctx.reviews.dir, ctx.reviews.vault, path, ctx.log);

const reviewIds = (holders: readonly Holder[]) => holders.map((h) => h.id).join(", ");

/** Whether each review's page is open, and the commands for the user, as notice lines. */
async function reviewCommands(ctx: ToolContext, holders: readonly Holder[]): Promise<string[]> {
	const lines: string[] = [];
	for (const { id } of holders) {
		const serving = await readServing(ctx.reviews.dir, id);
		lines.push(
			serving ? `Review ${id}'s page is open in the user's browser (review process ${serving.pid}).` : `Review ${id}'s page is not open.`,
			`To open it, the user runs: ${ctx.reviews.command(id)}`,
			`To discard it, the user runs: ${ctx.reviews.discardCommand(id)}`,
		);
	}
	lines.push("Only the user opens, confirms or discards a review: do not run these commands yourself.");
	return lines;
}

/** The refusal for a write to a note in a pending review. */
export async function underReviewRefusal(
	ctx: ToolContext,
	path: string,
	holders: readonly Holder[],
	nothing: string,
): Promise<ToolResult> {
	const which = holders.length === 1 ? "that review is" : "those reviews are";
	return {
		blocks: [
			`${nothing} Note ${path} is under review ${reviewIds(holders)} — ask the user to finish or discard it. ` +
				`Edits to it are refused, from any session, until ${which} confirmed or discarded.`,
			notice(await reviewCommands(ctx, holders)),
		],
		isError: true,
	};
}

/** The warning a read of a note in a pending review carries, or null. */
async function reviewWarning(ctx: ToolContext, path: string): Promise<string | null> {
	let holders: Holder[];
	try {
		holders = await reviewHolders(ctx, path);
	} catch (e) {
		ctx.log(`could not check whether ${path} is in a pending review: ${(e as Error).message}`);
		return null;
	}
	if (holders.length === 0) return null;
	const which = holders.length === 1 ? "that review" : "those reviews";
	return `⚠ ${path} is in pending review ${reviewIds(holders)}: edits to it are refused until the user confirms or discards ${which}. list_staged shows it.`;
}

/** The same for a folder. */
export async function existingFolder(ctx: ToolContext, input: string): Promise<Passed | ToolResult> {
	const decision = await ctx.gate.checkFolder(input);
	if (decision.decision === "excluded" || decision.decision === "refused") return fail(decision.message);
	if (!decision.exists) return fail(`Folder not found: ${decision.path}`);
	return decision;
}

export const isResult = <T extends object>(value: T | ToolResult): value is ToolResult => "blocks" in value;

/**
 * Run a tool and turn a failure into an error result. A `BackendError` already says
 * what is wrong in words meant for the reader. Anything else is a bug: it is logged,
 * and the result says only that.
 */
export async function runTool(ctx: ToolContext, name: string, body: () => Promise<ToolResult>): Promise<ToolResult> {
	try {
		return await body();
	} catch (e) {
		if (e instanceof BackendError) {
			return fail(e.kind === "not-found" ? `Not found in the vault: ${e.message}` : e.message);
		}
		ctx.log(`${name} failed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
		return fail(`notor-mcp hit an internal error in ${name}. Details are in the server's log (stderr).`);
	}
}
