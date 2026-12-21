import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runReviewCommand } from "./command.js";
import { claimServing, createReview, saveReview, type Review } from "./store.js";

// What `notor-mcp review` refuses before it starts a server. The served path is covered
// by server.test.ts and, against the real CLI, by the smoke test.

const dirs: string[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

async function setup() {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "notor-mcp-command-test-"));
	dirs.push(root);
	const reviewsDir = path.join(root, "reviews");
	const config = path.join(root, "config.json");
	await fs.writeFile(config, JSON.stringify({
		vault: "test-vault", obsidianBin: path.join(root, "no-cli"), reviewsDir, changeLog: path.join(root, "changes.jsonl"),
		review: { openBrowser: false },
	}));
	const log: string[] = [];
	const run = (...args: string[]) => runReviewCommand(["review", ...args, "--config", config], {}, (m) => log.push(m));
	const draft: Omit<Review, "id"> = {
		version: 1, status: "pending", createdAt: "now", session: "s-x", vault: "test-vault", result: null,
		notes: [{ path: "a.md", baseContent: "a", baseHash: null, proposedContent: "b" }],
	};
	return { run, log, reviewsDir, draft };
}

describe("notor-mcp review", () => {
	it("needs exactly one review id", async () => {
		const { run, log } = await setup();
		expect(await run()).toBe(2);
		expect(await run("r-abcd", "r-efgh")).toBe(2);
		expect(await run("../../etc")).toBe(2);
		expect(log[0]).toMatch(/^usage: notor-mcp review <id>/);
		expect(log[2]).toMatch(/^"\.\.\/\.\.\/etc" is not a review id/);
	});

	it("refuses a review that does not exist, is confirmed, or is for another vault", async () => {
		const { run, log, reviewsDir, draft } = await setup();
		expect(await run("r-none")).toBe(1);
		const done = await createReview(reviewsDir, draft);
		await saveReview(reviewsDir, { ...done, status: "confirmed", result: { confirmedAt: "now", notes: [] } });
		expect(await run(done.id)).toBe(1);
		const other = await createReview(reviewsDir, { ...draft, vault: "other-vault" });
		expect(await run(other.id)).toBe(1);
		expect(log).toEqual([
			`there is no review r-none in ${reviewsDir}`,
			`review ${done.id} is confirmed already; there is nothing to do`,
			`review ${other.id} is for the vault "other-vault", and this config is for "test-vault"`,
		]);
	});

	it("does not serve a review that another live process serves", async () => {
		const { run, log, reviewsDir, draft } = await setup();
		const review = await createReview(reviewsDir, draft);
		await claimServing(reviewsDir, review.id, { pid: process.pid, url: "http://127.0.0.1:1/r/x/", startedAt: "now" });
		expect(await run(review.id)).toBe(0);
		expect(log).toEqual([`review ${review.id} is already open (process ${process.pid})`]);
	});
});
