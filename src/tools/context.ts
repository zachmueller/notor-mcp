// What every tool gets, what every tool returns, and the checks they share.

import { BackendError, type VaultBackend } from "../backend/types.js";
import type { ChangeLog } from "../change-log.js";
import type { GateDecision, PathGate } from "../gate.js";
import type { Logger } from "../log.js";
import { ReadTracker } from "./read-tracker.js";

/** What the write tools share for the life of the server. */
export interface WriteState {
	changeLog: ChangeLog;
	/** What this session has read of each note. */
	reads: ReadTracker;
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
	return { changeLog, reads: new ReadTracker(), waitForAutosave, flagMissingLogged: false };
}

export interface ToolContext {
	backend: VaultBackend;
	gate: PathGate;
	log: Logger;
	writes: WriteState;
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
