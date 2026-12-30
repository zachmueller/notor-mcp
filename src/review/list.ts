// The pending reviews on disk, as `list_staged` and `notor-mcp review` (with no id)
// show them (design note: "Pending reviews are never pruned automatically ... so
// abandoned reviews have to be easy to find and release").
//
// Pending reviews of the config's vault, from every session, oldest first: id, when it
// was submitted and how long ago, its notes, whether this session submitted it, and
// whether a live process serves its page. A file that can't be read is listed by id
// with the reason, so it can be found.

import { listReviews, readServing, type Review, type Serving, type UnreadableReview } from "./store.js";

export interface PendingReview {
	review: Review;
	/** The live process serving its page, or null. */
	serving: Serving | null;
}

export async function pendingReviews(
	dir: string,
	vault: string,
): Promise<{ pending: PendingReview[]; unreadable: UnreadableReview[]; otherVaults: number }> {
	const { reviews, unreadable } = await listReviews(dir);
	const pending: PendingReview[] = [];
	let otherVaults = 0;
	for (const review of reviews) {
		if (review.status !== "pending") continue;
		if (review.vault !== vault) {
			otherVaults++;
			continue;
		}
		pending.push({ review, serving: await readServing(dir, review.id) });
	}
	return { pending, unreadable, otherVaults };
}

/** "just now", "12 min ago", "3 h ago", "2 days ago". */
export function age(createdAt: string, now: Date): string {
	const ms = now.getTime() - new Date(createdAt).getTime();
	if (!Number.isFinite(ms)) return "at an unknown time";
	const min = Math.floor(ms / 60_000);
	if (min < 1) return "just now";
	if (min < 60) return `${min} min ago`;
	const h = Math.floor(min / 60);
	if (h < 48) return `${h} h ago`;
	return `${Math.floor(h / 24)} days ago`;
}

export interface DescribeOptions {
	now: Date;
	/** This server's session, to mark the reviews it submitted. */
	session?: string;
}

/** One entry per review: a header line, then its notes indented. */
export function describePending(items: readonly PendingReview[], options: DescribeOptions): string[] {
	return items.map(({ review, serving }) => {
		const marks = [
			`submitted ${review.createdAt} (${age(review.createdAt, options.now)})`,
			...(options.session !== undefined && review.session === options.session ? ["by this session"] : []),
			serving ? `page open (process ${serving.pid})` : "page not open",
			`${review.notes.length} note${review.notes.length === 1 ? "" : "s"}`,
		];
		const notes = review.notes.map((n) => `    ${n.path}${n.baseContent === null ? " (new note)" : ""}${n.move ? ` (move to ${n.move.to})` : ""}`);
		return [`- ${review.id}: ${marks.join(", ")}`, ...notes].join("\n");
	});
}

export function describeUnreadable(items: readonly UnreadableReview[]): string[] {
	return items.map((u) => `- ${u.id}: could not be read (${u.error})`);
}
