// What the three write tools share: the gate for a write, the guarded apply with its
// bounded retry, and what happens after every applied write (change log, read record).
//
// Step 4 applies writes under `autoApprovePaths` only. A write anywhere else is refused
// and nothing is written: staging it for review is step 5.

import type { ApplyResult } from "../backend/types.js";
import type { CheckOptions, GateDecision } from "../gate.js";
import { canonicalise } from "../paths.js";
import { fail, notice, type ToolContext, type ToolResult } from "./context.js";

/**
 * How many times `replace_in_note` and `update_frontmatter` read the note, compute the
 * edit and apply it, before they give up. A `stale` result means an autosave landed
 * between the read and the apply; `open-and-dirty` means the edit would land on unsaved
 * typing, and the next attempt comes after the autosave (design note: "up to 3 times").
 */
export const WRITE_ATTEMPTS = 3;

type Approved = Extract<GateDecision, { decision: "approved" | "gated" }> & { decision: "approved" };

/** Gate a note for writing. Only `approved` passes. */
export async function approvedNote(
	ctx: ToolContext,
	input: string,
	options: CheckOptions = {},
): Promise<Approved | ToolResult> {
	const decision = await ctx.gate.checkNote(input, options);
	if (decision.decision === "excluded" || decision.decision === "refused") {
		return fail(`${decision.message} Nothing was written.`);
	}
	if (decision.decision === "gated") {
		return fail(
			`Nothing was written. "${decision.path}" is outside the folders where notor-mcp applies writes at once ` +
				`(autoApprovePaths). Writes anywhere else are to be staged for the user's review, and staging is not built yet, ` +
				`so notor-mcp cannot change this note.`,
		);
	}
	return { ...decision, decision: "approved" };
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
