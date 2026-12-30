// Pruning the reviews folder (design note: "Confirmed and discarded reviews are pruned
// after 14 days"; "Note text outside the vault").
//
// Runs at MCP server start, in the background after the handshake, and after each
// submit (decided 2026-12-30). It removes:
// - confirmed and discarded reviews finished more than `REVIEW_KEEP_MS` ago, counted
//   from `confirmedAt` or `discarded.at`, not from the submit
// - serving records whose process is gone
// - temp files (`.<id>.<hex>.part`) left by a write that died, older than a day
// Never a pending review, and never a file that can't be read: its status is unknown,
// and `list_staged` and `notor-mcp review` name it.

import { promises as fs } from "node:fs";
import path from "node:path";
import { readReview, readServing, REVIEW_ID, servingFile } from "./store.js";

/** How long a confirmed or discarded review is kept, counted from when it was finished. */
export const REVIEW_KEEP_MS = 14 * 24 * 60 * 60 * 1000;
/** How old a temp file must be before it counts as left behind. */
export const PART_KEEP_MS = 24 * 60 * 60 * 1000;

export interface PruneOutcome {
	reviews: string[];
	serving: number;
	parts: number;
}

export async function pruneReviews(dir: string, now: Date = new Date()): Promise<PruneOutcome> {
	const out: PruneOutcome = { reviews: [], serving: 0, parts: 0 };
	let names: string[];
	try {
		names = await fs.readdir(dir);
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return out;
		throw e;
	}
	for (const name of names.sort()) {
		const review = /^(r-[0-9a-z]+)\.json$/.exec(name)?.[1];
		const serving = /^(r-[0-9a-z]+)\.serving\.json$/.exec(name)?.[1];
		if (review !== undefined && REVIEW_ID.test(review)) {
			if (await pruneOne(dir, review, now)) out.reviews.push(review);
		} else if (serving !== undefined && REVIEW_ID.test(serving)) {
			// `readServing` removes a record whose process is gone.
			const exists = () => fs.access(servingFile(dir, serving)).then(() => true, () => false);
			if ((await readServing(dir, serving)) === null && !(await exists())) out.serving++;
		} else if (/^\.r-[0-9a-z]+\.[0-9a-f]+\.part$/.test(name)) {
			const file = path.join(dir, name);
			const st = await fs.stat(file).catch(() => null);
			if (st && now.getTime() - st.mtimeMs > PART_KEEP_MS) {
				await fs.rm(file, { force: true });
				out.parts++;
			}
		}
	}
	return out;
}

/** Remove one review if it is finished and old enough. */
async function pruneOne(dir: string, id: string, now: Date): Promise<boolean> {
	let finishedAt: string | undefined;
	try {
		const review = await readReview(dir, id);
		if (review === null || review.status === "pending") return false;
		finishedAt = review.status === "confirmed" ? review.result?.confirmedAt : review.discarded?.at;
	} catch {
		return false;
	}
	const t = finishedAt === undefined ? Number.NaN : Date.parse(finishedAt);
	if (!Number.isFinite(t) || now.getTime() - t <= REVIEW_KEEP_MS) return false;
	await fs.rm(path.join(dir, `${id}.json`), { force: true });
	await fs.rm(servingFile(dir, id), { force: true });
	return true;
}

/** One log line for what a prune removed, or null when it removed nothing. */
export function pruneSummary(outcome: PruneOutcome): string | null {
	const parts: string[] = [];
	if (outcome.reviews.length > 0) parts.push(`${outcome.reviews.length} finished review${outcome.reviews.length === 1 ? "" : "s"} older than 14 days (${outcome.reviews.join(", ")})`);
	if (outcome.serving > 0) parts.push(`${outcome.serving} serving record${outcome.serving === 1 ? "" : "s"} of processes that are gone`);
	if (outcome.parts > 0) parts.push(`${outcome.parts} left-behind temp file${outcome.parts === 1 ? "" : "s"}`);
	return parts.length > 0 ? `pruned ${parts.join(", ")}` : null;
}
