import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { pruneReviews, pruneSummary, REVIEW_KEEP_MS } from "./prune.js";
import { claimServing, createReview, readReview, reviewFile, saveReview, servingFile, type Review } from "./store.js";

const dirs: string[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

const NOW = new Date("2026-12-30T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const DAY = 24 * 60 * 60 * 1000;

async function setup() {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "notor-mcp-prune-test-"));
	dirs.push(root);
	const dir = path.join(root, "reviews");
	const draft: Omit<Review, "id"> = {
		version: 1, status: "pending", createdAt: ago(30 * DAY), session: "s-x", vault: "v", result: null,
		notes: [{ path: "a.md", baseContent: "a", baseHash: null, proposedContent: "b" }],
	};
	const confirmed = async (finishedAgo: number) => {
		const r = await createReview(dir, draft);
		await saveReview(dir, { ...r, status: "confirmed", result: { confirmedAt: ago(finishedAgo), notes: [] } });
		return r.id;
	};
	const discarded = async (finishedAgo: number) => {
		const r = await createReview(dir, draft);
		await saveReview(dir, { ...r, status: "discarded", discarded: { at: ago(finishedAgo), by: "page" } });
		return r.id;
	};
	return { dir, draft, confirmed, discarded };
}

const exists = (file: string) => fs.access(file).then(() => true, () => false);

describe("pruneReviews", () => {
	it("removes confirmed and discarded reviews finished more than 14 days ago, counted from when they were finished", async () => {
		const { dir, draft, confirmed, discarded } = await setup();
		const oldConfirmed = await confirmed(15 * DAY);
		const oldDiscarded = await discarded(REVIEW_KEEP_MS + 1000);
		// Submitted 30 days ago, but finished recently: kept.
		const recent = await confirmed(13 * DAY);
		const pending = await createReview(dir, { ...draft, createdAt: ago(400 * DAY) });
		const outcome = await pruneReviews(dir, NOW);
		expect(outcome.reviews.sort()).toEqual([oldConfirmed, oldDiscarded].sort());
		expect(await readReview(dir, oldConfirmed)).toBeNull();
		expect(await readReview(dir, oldDiscarded)).toBeNull();
		expect((await readReview(dir, recent))?.status).toBe("confirmed");
		expect((await readReview(dir, pending.id))?.status).toBe("pending");
	});

	it("never removes a file it cannot read, or one with no finish time", async () => {
		const { dir, draft, confirmed } = await setup();
		const broken = await confirmed(30 * DAY);
		await fs.writeFile(reviewFile(dir, broken), "{");
		const r = await createReview(dir, draft);
		await saveReview(dir, { ...r, status: "confirmed", result: { confirmedAt: "not a date", notes: [] } });
		expect((await pruneReviews(dir, NOW)).reviews).toEqual([]);
		expect(await exists(reviewFile(dir, broken))).toBe(true);
		expect(await exists(reviewFile(dir, r.id))).toBe(true);
	});

	it("removes serving records of processes that are gone, and keeps a live one", async () => {
		const { dir, draft } = await setup();
		const live = await createReview(dir, draft);
		const dead = await createReview(dir, draft);
		await claimServing(dir, live.id, { pid: process.pid, url: "u", startedAt: "s" });
		await fs.writeFile(servingFile(dir, dead.id), JSON.stringify({ pid: 2 ** 30, url: "u", startedAt: "s" }));
		const outcome = await pruneReviews(dir, NOW);
		expect(outcome.serving).toBe(1);
		expect(await exists(servingFile(dir, live.id))).toBe(true);
		expect(await exists(servingFile(dir, dead.id))).toBe(false);
	});

	it("removes temp files older than a day and nothing else in the folder", async () => {
		const { dir, confirmed } = await setup();
		await confirmed(DAY);
		const old = path.join(dir, ".r-abcd.0123456789ab.part");
		const fresh = path.join(dir, ".r-abcd.ba9876543210.part");
		const other = path.join(dir, "notes.txt");
		for (const f of [old, fresh, other]) await fs.writeFile(f, "x");
		const t = new Date(NOW.getTime() - 2 * DAY);
		await fs.utimes(old, t, t);
		await fs.utimes(fresh, NOW, NOW);
		await fs.utimes(other, t, t);
		expect((await pruneReviews(dir, NOW)).parts).toBe(1);
		expect([await exists(old), await exists(fresh), await exists(other)]).toEqual([false, true, true]);
	});

	it("does nothing to a folder that does not exist", async () => {
		const { dir } = await setup();
		expect(await pruneReviews(dir, NOW)).toEqual({ reviews: [], serving: 0, parts: 0 });
	});
});

describe("pruneSummary", () => {
	it("says what was removed, or nothing", () => {
		expect(pruneSummary({ reviews: [], serving: 0, parts: 0 })).toBeNull();
		expect(pruneSummary({ reviews: ["r-aaaa", "r-bbbb"], serving: 1, parts: 2 })).toBe(
			"pruned 2 finished reviews older than 14 days (r-aaaa, r-bbbb), 1 serving record of processes that are gone, 2 left-behind temp files",
		);
	});
});
