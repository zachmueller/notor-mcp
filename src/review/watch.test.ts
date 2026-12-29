import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createReview, reviewFile, saveReview, type Review } from "./store.js";
import { finishedNotice, SubmittedReviews } from "./watch.js";

const dirs: string[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

async function setup() {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "notor-mcp-watch-test-"));
	dirs.push(dir);
	const submit = () =>
		createReview(dir, {
			version: 1,
			status: "pending",
			createdAt: "2026-12-30T09:00:00.000Z",
			session: "s-test",
			vault: "test-vault",
			notes: [{ path: "notes/A.md", baseContent: "a\n", baseHash: "h", proposedContent: "A\n" }],
			result: null,
		});
	const confirm = (review: Review) =>
		saveReview(dir, { ...review, status: "confirmed", result: { confirmedAt: "2026-12-30T10:00:00.000Z", notes: [] } });
	const discard = (review: Review) =>
		saveReview(dir, { ...review, status: "discarded", discarded: { at: "2026-12-30T10:00:00.000Z", by: "page" } });
	const watched = new SubmittedReviews();
	/** The ids of the finished reviews. */
	const finished = async () => (await watched.finished(dir)).map((f) => f.id);
	return { dir, submit, confirm, discard, watched, finished };
}

describe("SubmittedReviews", () => {
	it("reports a watched review once it is confirmed, until it is forgotten", async () => {
		const { submit, confirm, watched, finished } = await setup();
		const a = await submit();
		const b = await submit();
		watched.add(a.id);
		watched.add(b.id);
		expect(await finished()).toEqual([]);
		await confirm(b);
		expect(await finished()).toEqual([b.id]);
		await confirm(a);
		expect(await finished()).toEqual([a.id, b.id]);
		expect(await finished()).toEqual([a.id, b.id]);
		watched.forget(a.id);
		expect(await finished()).toEqual([b.id]);
	});

	it("reports a discarded review too, with its status", async () => {
		const { dir, submit, confirm, discard, watched } = await setup();
		const a = await submit();
		const b = await submit();
		watched.add(a.id);
		watched.add(b.id);
		await discard(a);
		await confirm(b);
		expect(await watched.finished(dir)).toEqual([{ id: a.id, status: "discarded" }, { id: b.id, status: "confirmed" }]);
	});

	it("ignores reviews it was not told about", async () => {
		const { submit, confirm, finished } = await setup();
		await confirm(await submit());
		expect(await finished()).toEqual([]);
	});

	it("does not read a file again while its inode and mtime are unchanged", async () => {
		const { dir, submit, watched, finished } = await setup();
		const a = await submit();
		watched.add(a.id);
		const file = reviewFile(dir, a.id);
		const t = new Date("2026-12-30T09:30:00Z");
		await fs.utimes(file, t, t);
		expect(await finished()).toEqual([]);
		// Rewritten in place (same inode) with the same mtime: not looked at again.
		const text = (await fs.readFile(file, "utf8")).replace('"status": "pending"', '"status": "confirmed"');
		await fs.writeFile(file, text);
		await fs.utimes(file, t, t);
		expect(await finished()).toEqual([]);
		await fs.utimes(file, new Date(), new Date());
		expect(await finished()).toEqual([a.id]);
	});

	it("stops watching a review whose file is gone, and tries a damaged one again", async () => {
		const { dir, submit, confirm, watched, finished } = await setup();
		const a = await submit();
		const b = await submit();
		watched.add(a.id);
		watched.add(b.id);
		await fs.rm(reviewFile(dir, a.id));
		await fs.writeFile(reviewFile(dir, b.id), "{ half");
		expect(await finished()).toEqual([]);
		expect(watched.size).toBe(1);
		await confirm(b);
		expect(await finished()).toEqual([b.id]);
	});

	it("watches nothing in a folder that does not exist", async () => {
		const watched = new SubmittedReviews();
		watched.add("r-abcd");
		expect(await watched.finished("/nonexistent/notor-mcp-test")).toEqual([]);
		expect(watched.size).toBe(0);
	});
});

describe("finishedNotice", () => {
	it("is one line for one review or several, with each status", () => {
		expect(finishedNotice([{ id: "r-7k2f", status: "confirmed" }])).toBe("review r-7k2f confirmed — call get_review_result");
		expect(finishedNotice([{ id: "r-7k2f", status: "discarded" }])).toBe("review r-7k2f discarded — call get_review_result");
		expect(finishedNotice([{ id: "r-7k2f", status: "confirmed" }, { id: "r-aaaa", status: "confirmed" }])).toBe(
			"reviews r-7k2f, r-aaaa confirmed — call get_review_result for each",
		);
		expect(finishedNotice([{ id: "r-7k2f", status: "confirmed" }, { id: "r-aaaa", status: "discarded" }])).toBe(
			"reviews r-7k2f confirmed, r-aaaa discarded — call get_review_result for each",
		);
	});
});
