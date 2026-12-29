// The reviews this server process submitted, watched for Confirm or Discard (design
// note, "Claude doesn't poll").
//
// On every tool call the server asks which of them are finished (confirmed or
// discarded) and not yet read with `get_review_result`, and the response then carries a
// one-line notice. The notice repeats until the result is read (decided 2026-12-30), as
// the staged reminder repeats until a submit.
//
// The ids live in memory only: a restarted server watches nothing, and
// `get_review_result` still reads any review by id. A review file holds note text and
// can be several MB, so a check looks at each file's inode and mtime, and reads the file
// again only when they changed. A file that is gone (pruned, or removed by hand) is no longer
// watched; one that can't be read is tried again on the next call.

import { promises as fs } from "node:fs";
import { readReview, reviewFile } from "./store.js";

export type Finished = "confirmed" | "discarded";

interface Watched {
	/** The file's inode and mtime when it was last read, or null before the first read. */
	stamp: string | null;
	finished: Finished | null;
}

export interface FinishedReview {
	id: string;
	status: Finished;
}

export class SubmittedReviews {
	private readonly watched = new Map<string, Watched>();

	/** Watch a review this process has just submitted. */
	add(id: string): void {
		this.watched.set(id, { stamp: null, finished: null });
	}

	/** Stop watching a review: its result has been read, or it is gone. */
	forget(id: string): void {
		this.watched.delete(id);
	}

	get size(): number {
		return this.watched.size;
	}

	/** The watched reviews that are confirmed or discarded, in the order they were submitted. */
	async finished(dir: string): Promise<FinishedReview[]> {
		const out: FinishedReview[] = [];
		for (const [id, w] of this.watched) {
			if (w.finished === null) {
				let stamp: string;
				try {
					// Every save renames a new file into place, so the inode changes too.
					const st = await fs.stat(reviewFile(dir, id));
					stamp = `${st.ino}:${st.mtimeMs}`;
				} catch (e) {
					if ((e as NodeJS.ErrnoException).code === "ENOENT") this.watched.delete(id);
					continue;
				}
				if (stamp === w.stamp) continue;
				try {
					const review = await readReview(dir, id);
					if (review === null) {
						this.watched.delete(id);
						continue;
					}
					w.stamp = stamp;
					w.finished = review.status === "pending" ? null : review.status;
				} catch {
					// Damaged or half written: look again on the next call.
					continue;
				}
			}
			if (w.finished !== null) out.push({ id, status: w.finished });
		}
		return out;
	}
}

/** The one-line notice for finished reviews whose result has not been read. */
export function finishedNotice(items: readonly FinishedReview[]): string {
	const [first] = items;
	if (items.length === 1 && first) return `review ${first.id} ${first.status} — call get_review_result`;
	const same = items.every((r) => r.status === first?.status);
	const list = same ? `${items.map((r) => r.id).join(", ")} ${first?.status}` : items.map((r) => `${r.id} ${r.status}`).join(", ");
	return `reviews ${list} — call get_review_result for each`;
}
