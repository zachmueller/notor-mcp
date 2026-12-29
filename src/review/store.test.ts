import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	claimServing, createReview, discardReview, listReviews, newReviewId, readReview, readServing, releaseServing, reviewFile,
	ReviewFileError, saveReview, servingFile, type Review,
} from "./store.js";

const dirs: string[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});
async function tempDir() {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "notor-mcp-store-test-"));
	dirs.push(dir);
	return path.join(dir, "reviews");
}

const draft: Omit<Review, "id"> = {
	version: 1,
	status: "pending",
	createdAt: "2026-12-21T12:00:00.000Z",
	session: "s-1234abcd",
	vault: "my-vault",
	notes: [{ path: "notes/A.md", baseContent: "a\n", baseHash: "h", proposedContent: "b\n" }],
	result: null,
};

describe("review ids", () => {
	it("look like r-7k2f", () => {
		for (let i = 0; i < 200; i++) expect(newReviewId()).toMatch(/^r-[0-9a-z]{4}$/);
	});

	it("skip random bytes that would make some characters likelier", () => {
		const bytes = [255, 252, 0, 253, 35, 36, 254, 71];
		expect(newReviewId(() => Buffer.from(bytes))).toBe("r-0z0z");
	});

	it("are checked before they become a file name", () => {
		expect(() => reviewFile("/r", "../etc/passwd")).toThrow(ReviewFileError);
		expect(() => reviewFile("/r", "r-AB12")).toThrow(/not a review id/);
		expect(reviewFile("/r", "r-ab12")).toBe("/r/r-ab12.json");
	});
});

describe("review files", () => {
	it("are created under a fresh id, 0600 in a 0700 folder, and read back", async () => {
		const dir = await tempDir();
		const review = await createReview(dir, draft);
		expect(review.id).toMatch(/^r-[0-9a-z]{4}$/);
		const file = reviewFile(dir, review.id);
		expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
		expect((await fs.stat(dir)).mode & 0o777).toBe(0o700);
		expect(await readReview(dir, review.id)).toEqual(review);
		// No temp file is left behind.
		expect(await fs.readdir(dir)).toEqual([`${review.id}.json`]);
	});

	it("never reuse a taken id, from this process or any other", async () => {
		const dir = await tempDir();
		const ids = ["r-aaaa", "r-aaaa", "r-bbbb"];
		const first = await createReview(dir, draft, () => ids.shift() as string);
		const second = await createReview(dir, { ...draft, session: "s-other" }, () => ids.shift() as string);
		expect([first.id, second.id]).toEqual(["r-aaaa", "r-bbbb"]);
		expect((await readReview(dir, "r-aaaa"))?.session).toBe("s-1234abcd");
	});

	it("are replaced whole by saveReview", async () => {
		const dir = await tempDir();
		const review = await createReview(dir, draft);
		const confirmed: Review = { ...review, status: "confirmed", result: { confirmedAt: "now", notes: [{ path: "notes/A.md", status: "applied" }] } };
		await saveReview(dir, confirmed);
		expect(await readReview(dir, review.id)).toEqual(confirmed);
		expect((await fs.stat(reviewFile(dir, review.id))).mode & 0o777).toBe(0o600);
		expect(await fs.readdir(dir)).toEqual([`${review.id}.json`]);
	});

	it("that are missing read as null, and damaged ones are refused", async () => {
		const dir = await tempDir();
		expect(await readReview(dir, "r-none")).toBeNull();
		const review = await createReview(dir, draft);
		const file = reviewFile(dir, review.id);
		await fs.writeFile(file, "{");
		await expect(readReview(dir, review.id)).rejects.toThrow(/is not valid JSON/);
		await fs.writeFile(file, JSON.stringify({ ...review, version: 2 }));
		await expect(readReview(dir, review.id)).rejects.toThrow(/version 2, expected 1/);
		await fs.writeFile(file, JSON.stringify({ ...review, id: "r-zzzz" }));
		await expect(readReview(dir, review.id)).rejects.toThrow(/its id is r-zzzz/);
		await fs.writeFile(file, JSON.stringify({ ...review, notes: [{ path: "x" }] }));
		await expect(readReview(dir, review.id)).rejects.toThrow(/note 1 is incomplete/);
	});
});

describe("the serving record", () => {
	it("is claimed by one process at a time and released", async () => {
		const dir = await tempDir();
		const me = { pid: process.pid, url: "http://127.0.0.1:1/r/t/", startedAt: "now" };
		expect(await claimServing(dir, "r-abcd", me)).toBe(true);
		expect(await claimServing(dir, "r-abcd", { ...me, url: "other" })).toBe(false);
		expect(await readServing(dir, "r-abcd")).toEqual(me);
		expect((await fs.stat(servingFile(dir, "r-abcd"))).mode & 0o777).toBe(0o600);
		await releaseServing(dir, "r-abcd");
		expect(await readServing(dir, "r-abcd")).toBeNull();
	});

	it("left by a process that is gone is removed and can be claimed again", async () => {
		const dir = await tempDir();
		await fs.mkdir(dir, { recursive: true });
		await fs.writeFile(servingFile(dir, "r-abcd"), JSON.stringify({ pid: 1, url: "old", startedAt: "then" }));
		expect(await readServing(dir, "r-abcd", () => false)).toBeNull();
		await fs.writeFile(servingFile(dir, "r-abcd"), JSON.stringify({ pid: 999_999_999, url: "old", startedAt: "then" }));
		expect(await claimServing(dir, "r-abcd", { pid: process.pid, url: "new", startedAt: "now" })).toBe(true);
		expect((await readServing(dir, "r-abcd"))?.url).toBe("new");
	});
});

describe("discarding a review", () => {
	it("marks a pending review discarded, with when and how, and keeps its notes", async () => {
		const dir = await tempDir();
		const review = await createReview(dir, draft);
		const outcome = await discardReview(dir, review.id, "command", new Date("2026-12-30T10:00:00Z"));
		expect(outcome.status).toBe("discarded");
		expect(await readReview(dir, review.id)).toEqual({
			...review, status: "discarded", discarded: { at: "2026-12-30T10:00:00.000Z", by: "command" },
		});
	});

	it("does nothing to a review that is missing or not pending", async () => {
		const dir = await tempDir();
		expect(await discardReview(dir, "r-none", "page")).toEqual({ status: "missing" });
		const review = await createReview(dir, draft);
		await discardReview(dir, review.id, "page");
		const again = await discardReview(dir, review.id, "command");
		expect(again.status).toBe("not-pending");
		expect((await readReview(dir, review.id))?.discarded?.by).toBe("page");
	});

	it("refuses a discarded file that does not say when or how", async () => {
		const dir = await tempDir();
		const review = await createReview(dir, draft);
		await saveReview(dir, { ...review, status: "discarded" });
		await expect(readReview(dir, review.id)).rejects.toThrow(/discarded, but does not say when or how/);
	});
});

describe("listing reviews", () => {
	it("lists every review oldest first, and names the files it cannot read", async () => {
		const dir = await tempDir();
		const late = await createReview(dir, { ...draft, createdAt: "2026-12-30T10:00:00.000Z" });
		const early = await createReview(dir, { ...draft, createdAt: "2026-12-29T10:00:00.000Z" });
		const broken = await createReview(dir, draft);
		await fs.writeFile(reviewFile(dir, broken.id), "{");
		await claimServing(dir, late.id, { pid: process.pid, url: "u", startedAt: "s" });
		await fs.writeFile(path.join(dir, "notes.txt"), "not a review");
		const { reviews, unreadable } = await listReviews(dir);
		expect(reviews.map((r) => r.id)).toEqual([early.id, late.id]);
		expect(unreadable.map((u) => u.id)).toEqual([broken.id]);
		expect(unreadable[0]?.error).toMatch(/not valid JSON/);
	});

	it("finds none in a folder that does not exist", async () => {
		expect(await listReviews(path.join(await tempDir(), "nope"))).toEqual({ reviews: [], unreadable: [] });
	});
});
