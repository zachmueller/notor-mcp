// What the review process does with a review: load each note as the page will show
// it, and at Confirm write what the reviewer kept.
//
// Confirm writes exactly what each editor shows (design note, "At Confirm, undecided
// means accepted"). The status per note comes from comparing texts, with no chunk
// bookkeeping: `applied` if the final text is the proposal, `rejected` if it is the
// text the page compared against (the note on disk, or nothing for a new note),
// otherwise `modified`.
//
// Every write goes through the same guarded compare-and-swap as an immediate write,
// with the disk content the page loaded as its base. Step 5 has no 3-way merge yet, so
// a note that changed on disk after its edits were staged is not written: it is
// `failed`, and the page says so before Confirm. A write that is refused at Confirm
// (the note changed after the page loaded, or has unsaved typing where the edit lands)
// is `failed` too, and is not retried (as built in step 5, to confirm).

import { createTwoFilesPatch } from "diff";
import { BackendError, type VaultBackend } from "../backend/types.js";
import type { ChangeLog } from "../change-log.js";
import type { PathGate } from "../gate.js";
import type { Logger } from "../log.js";
import type { NoteResult, Review, ReviewNote } from "./store.js";

/** A note of the review as the page shows it. */
export interface LoadedNote {
	note: ReviewNote;
	/** The note on disk when the page loaded, or null when there is none. */
	disk: string | null;
	/**
	 * Why Confirm will not write this note whatever the reviewer does, or null. Shown on
	 * the page before Confirm.
	 */
	problem: string | null;
}

export interface ConfirmDeps {
	backend: VaultBackend;
	gate: PathGate;
	changeLog: ChangeLog;
	log: Logger;
}

/** Read every note of a review from disk and say which can be written. */
export async function loadNotes(backend: VaultBackend, review: Review): Promise<LoadedNote[]> {
	const loaded: LoadedNote[] = [];
	for (const note of review.notes) {
		const read = await backend.readNote(note.path);
		let problem: string | null = null;
		if (note.baseContent === null) {
			if (read !== null) problem = "A note at this path was created after the edits were staged, so this new note will not be written.";
		} else if (read === null) {
			problem = "The note is gone from the vault (deleted or moved), so the edits will not be written.";
		} else if (!read.validUtf8) {
			problem = "The note now holds bytes that are not valid UTF-8, so the edits will not be written.";
		} else if (read.content !== note.baseContent) {
			problem = "The note changed on disk after the edits were staged, so the edits will not be written. Ask Claude to stage them again.";
		}
		loaded.push({ note, disk: read?.content ?? null, problem });
	}
	return loaded;
}

/** The text the page's editor compares against: the disk, or nothing for a new note. */
export const originalOf = (note: ReviewNote): string => note.baseContent ?? "";

/** What a final text means for a note, before anything is written. */
export function statusOf(note: ReviewNote, final: string): "applied" | "modified" | "rejected" {
	if (final === note.proposedContent) return "applied";
	if (final === originalOf(note)) return "rejected";
	return "modified";
}

/**
 * Write each note's final text, in order, and say what happened to each. `finals[i]`
 * is the editor's text for `loaded[i]`.
 */
export async function confirmNotes(
	deps: ConfirmDeps,
	review: Review,
	loaded: readonly LoadedNote[],
	finals: readonly string[],
): Promise<NoteResult[]> {
	const results: NoteResult[] = [];
	for (const [i, { note, disk, problem }] of loaded.entries()) {
		const final = finals[i] ?? note.proposedContent;
		const status = statusOf(note, final);
		const failed = (reason: string): NoteResult => ({ path: note.path, status: "failed", reason });
		if (status === "rejected") {
			results.push({ path: note.path, status });
			continue;
		}
		if (problem !== null) {
			results.push(failed(problem));
			continue;
		}
		try {
			results.push(await writeOne(deps, review.id, note, disk, final, status));
		} catch (e) {
			// One note's failure never stops the batch: the notes before it are written,
			// and the result must say so for every note.
			if (e instanceof BackendError) {
				results.push(failed(e.message));
			} else {
				deps.log(`review ${review.id}, ${note.path}: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
				results.push(failed("notor-mcp hit an internal error on this note; details are in the review process's log. Whether it was written is not known: read it to check."));
			}
		}
	}
	return results;
}

async function writeOne(
	deps: ConfirmDeps,
	reviewId: string,
	note: ReviewNote,
	disk: string | null,
	final: string,
	status: "applied" | "modified",
): Promise<NoteResult> {
	const failed = (reason: string): NoteResult => ({ path: note.path, status: "failed", reason });

	// The config may have changed since the edits were staged: an exclusion still wins.
	const decision = await deps.gate.checkNote(note.path, { resolveNames: false });
	if (decision.decision === "excluded" || decision.decision === "refused") return failed(decision.message);

	if (note.baseContent === null) {
		const created = await deps.backend.createNote(note.path, final);
		if (created.status === "exists") return failed(`${created.path} exists now, so the new note was not created.`);
	} else {
		const base = disk ?? note.baseContent;
		const applied = await deps.backend.applyNote(note.path, base, final);
		switch (applied.status) {
			case "applied":
				break;
			case "stale":
				return failed("The note changed on disk after the review page was opened, so nothing was written.");
			case "open-and-dirty":
				return failed(
					applied.reason === "crlf"
						? "The note is open in Obsidian with unsaved typing and has Windows (CRLF) line endings, so nothing was written."
						: "The note is open in Obsidian with unsaved typing where the edit lands, so nothing was written.",
				);
			case "not-found":
				return failed("The note is gone from the vault, so nothing was written.");
		}
	}

	const result: NoteResult = { path: note.path, status };
	if (status === "modified") {
		result.diff = createTwoFilesPatch(`proposed/${note.path}`, `final/${note.path}`, note.proposedContent, final, undefined, undefined, { context: 3 });
	}
	try {
		await deps.changeLog.append({ tool: "review", path: note.path, before: note.baseContent === null ? null : disk, after: final, reviewId });
	} catch (e) {
		deps.log(`the change log entry for review ${reviewId} on ${note.path} could not be written: ${(e as Error).message}`);
		result.warning = "Written, but its change-log entry could not be.";
	}
	return result;
}
