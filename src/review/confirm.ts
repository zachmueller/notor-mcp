// What the review process does with a review: load each note as the page will show
// it, and at Confirm write what the reviewer kept.
//
// Confirm writes exactly what each editor shows (design note, "At Confirm, undecided
// means accepted"). The status per note comes from comparing texts, with no chunk
// bookkeeping: `applied` if the final text is the proposal the page showed, `rejected`
// if it is the text the page compared against (the note on disk, or nothing for a new
// note), otherwise `modified`.
//
// A note that changed on disk after its edits were staged is merged when the page loads
// (design note, "Stale staged edits are merged when the review is opened"; merge.ts):
// the page compares against the disk as it is now, and shows the merge as the
// proposal, `rebased`. Where changes overlap, the proposal holds conflict markers, and
// the note can't be confirmed until they are gone (or the note is rejected). Each load
// merges again against the disk of that moment.
//
// Every write goes through the same guarded compare-and-swap as an immediate write,
// with the disk content the page loaded as its base. A write that is refused at Confirm
// (the note changed after the page loaded, or has unsaved typing where the edit lands)
// is `failed`, and is not retried: reopening the review merges again.

import { createTwoFilesPatch } from "diff";
import { BackendError, type VaultBackend } from "../backend/types.js";
import type { ChangeLog } from "../change-log.js";
import type { PathGate } from "../gate.js";
import type { Logger } from "../log.js";
import { hasConflictMarkers, mergeNote } from "./merge.js";
import type { NoteResult, Review, ReviewNote } from "./store.js";

/** A note of the review as the page shows it. */
export interface LoadedNote {
	note: ReviewNote;
	/** The note on disk when the page loaded, or null when there is none. */
	disk: string | null;
	/** What the editor compares against: the disk when the page loaded, or "" for a new note. */
	original: string;
	/** What the editor starts with: the staged version, or its merge with the disk. */
	proposed: string;
	/** Set when the disk changed after staging and the proposal was merged with it. */
	rebased: { conflicts: number } | null;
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

/** Read every note of a review from disk, merge where it changed, and say which can be written. */
export async function loadNotes(backend: VaultBackend, review: Review): Promise<LoadedNote[]> {
	const loaded: LoadedNote[] = [];
	for (const note of review.notes) {
		const read = await backend.readNote(note.path);
		const disk = read?.content ?? null;
		const unchanged = { note, disk, original: note.baseContent ?? "", proposed: note.proposedContent, rebased: null };
		const cannot = (problem: string): LoadedNote => ({ ...unchanged, problem });
		if (note.baseContent === null) {
			loaded.push(read === null ? { ...unchanged, problem: null } : cannot("A note at this path was created after the edits were staged, so this new note will not be written."));
		} else if (read === null) {
			loaded.push(cannot("The note is gone from the vault (deleted or moved), so the edits will not be written."));
		} else if (!read.validUtf8) {
			loaded.push(cannot("The note now holds bytes that are not valid UTF-8, so the edits will not be written."));
		} else if (read.content === note.baseContent) {
			loaded.push({ ...unchanged, problem: null });
		} else {
			const merged = mergeNote(note.baseContent, read.content, note.proposedContent);
			loaded.push({
				note,
				disk,
				original: read.content,
				proposed: merged.text,
				rebased: { conflicts: merged.status === "conflict" ? merged.conflicts : 0 },
				problem: null,
			});
		}
	}
	return loaded;
}

/** What a final text means for a note, before anything is written. */
export function statusOf(loaded: LoadedNote, final: string): "applied" | "modified" | "rejected" {
	const conflicted = (loaded.rebased?.conflicts ?? 0) > 0;
	if (final === loaded.proposed && !conflicted) return "applied";
	if (final === loaded.original) return "rejected";
	return "modified";
}

/** The notes whose final text still holds conflict markers: Confirm refuses them. */
export function unresolved(loaded: readonly LoadedNote[], finals: readonly string[]): string[] {
	return loaded.filter((_, i) => hasConflictMarkers(finals[i] ?? "")).map((l) => l.note.path);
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
	for (const [i, one] of loaded.entries()) {
		const { note, problem } = one;
		const final = finals[i] ?? one.proposed;
		const status = statusOf(one, final);
		const rebased = one.rebased ? { rebased: true } : {};
		const failed = (reason: string): NoteResult => ({ path: note.path, status: "failed", reason, ...rebased });
		if (problem !== null) {
			results.push(status === "rejected" ? { path: note.path, status } : failed(problem));
			continue;
		}
		if (status === "rejected" || (one.rebased && final === one.original)) {
			// Nothing to write. A rebased note whose merge left the disk as it was already
			// has every proposed change.
			results.push(
				status === "rejected" && final !== one.proposed
					? { path: note.path, status, ...rebased }
					: { path: note.path, status: "applied", unchanged: true, ...rebased },
			);
			continue;
		}
		try {
			results.push(await writeOne(deps, review.id, one, final, status));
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
	loaded: LoadedNote,
	final: string,
	status: "applied" | "modified",
): Promise<NoteResult> {
	const { note, disk } = loaded;
	const rebased = loaded.rebased ? { rebased: true } : {};
	const failed = (reason: string): NoteResult => ({ path: note.path, status: "failed", reason, ...rebased });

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

	const result: NoteResult = { path: note.path, status, ...rebased };
	// From Claude's proposal to what was written: for a rebased note it shows the disk's
	// changes too.
	if (status === "modified" || loaded.rebased) {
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
