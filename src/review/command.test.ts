import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runReviewCommand } from "./command.js";
import { claimServing, createReview, readReview, saveReview, type Review } from "./store.js";

// What `notor-mcp review` refuses before it starts a server, the list with no id, and
// `--discard`. The served path is covered by server.test.ts and, against the real CLI,
// by the smoke test.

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
	const out: string[] = [];
	const run = (...args: string[]) =>
		runReviewCommand(["review", ...args, "--config", config], {}, (m) => log.push(m), (line) => out.push(line));
	const draft: Omit<Review, "id"> = {
		version: 1, status: "pending", createdAt: "now", session: "s-x", vault: "test-vault", result: null,
		notes: [{ path: "a.md", baseContent: "a", baseHash: null, proposedContent: "b" }],
	};
	return { run, log, out, reviewsDir, draft, config };
}

describe("notor-mcp review", () => {
	it("takes at most one review id, and --discard only with one", async () => {
		const { run, log } = await setup();
		expect(await run("r-abcd", "r-efgh")).toBe(2);
		expect(await run("--discard")).toBe(2);
		expect(await run("--discard", "r-abcd", "--discard")).toBe(2);
		expect(await run("../../etc")).toBe(2);
		expect(await run("--discard", "../../etc")).toBe(2);
		expect(log[0]).toMatch(/^usage: notor-mcp review \[<id> \| --discard <id>\]/);
		expect(log[3]).toMatch(/^"\.\.\/\.\.\/etc" is not a review id/);
		expect(log).toHaveLength(5);
	});

	it("with no id, lists the pending reviews of the config's vault on stdout, with the commands", async () => {
		const { run, out, log, reviewsDir, draft, config } = await setup();
		expect(await run()).toBe(0);
		expect(out).toEqual(['No pending reviews for the vault "test-vault".']);
		out.length = 0;

		const a = await createReview(reviewsDir, { ...draft, createdAt: new Date(Date.now() - 3 * 3600_000).toISOString() });
		const b = await createReview(reviewsDir, {
			...draft, createdAt: new Date().toISOString(),
			notes: [...draft.notes, { path: "b.md", baseContent: null, baseHash: null, proposedContent: "b" }],
		});
		const done = await createReview(reviewsDir, draft);
		await saveReview(reviewsDir, { ...done, status: "confirmed", result: { confirmedAt: "now", notes: [] } });
		await createReview(reviewsDir, { ...draft, vault: "other-vault" });
		await claimServing(reviewsDir, b.id, { pid: process.pid, url: "http://127.0.0.1:1/r/x/", startedAt: "now" });

		expect(await run()).toBe(0);
		expect(log).toEqual([]);
		expect(out[0]).toBe('2 pending reviews for the vault "test-vault":');
		expect(out[1]).toBe(`- ${a.id}: submitted ${a.createdAt} (3 h ago), page not open, 1 note\n    a.md`);
		expect(out[2]).toBe(`- ${b.id}: submitted ${b.createdAt} (just now), page open (process ${process.pid}), 2 notes\n    a.md\n    b.md (new note)`);
		expect(out[3]).toBe("");
		expect(out[4]).toMatch(new RegExp(`^To open one: +\\S*node\\S* \\S+index\\.(js|ts) review <id> --config ${config}$`));
		expect(out[5]).toMatch(new RegExp(`^To discard one without opening: \\S*node\\S* \\S+ review --discard <id> --config ${config}$`));
		expect(out[6]).toBe("(1 pending review for other vaults not listed.)");
		expect(out).toHaveLength(7);
	});

	it("--discard marks a pending review discarded by the command, and says which notes it frees", async () => {
		const { run, out, log, reviewsDir, draft } = await setup();
		const review = await createReview(reviewsDir, draft);
		expect(await run("--discard", review.id)).toBe(0);
		expect(log).toEqual([]);
		expect(out).toEqual([`Discarded review ${review.id} (1 note). Nothing was written, and its notes can be edited again:`, "    a.md"]);
		expect(await readReview(reviewsDir, review.id)).toMatchObject({ status: "discarded", discarded: { by: "command" } });

		expect(await run("--discard", review.id)).toBe(1);
		expect(log).toEqual([`review ${review.id} is discarded already; there is nothing to do`]);
	});

	it("--discard refuses a review whose page is open, a missing one, and one for another vault", async () => {
		const { run, log, reviewsDir, draft } = await setup();
		const open = await createReview(reviewsDir, draft);
		await claimServing(reviewsDir, open.id, { pid: process.pid, url: "http://127.0.0.1:1/r/x/", startedAt: "now" });
		expect(await run("--discard", open.id)).toBe(1);
		expect(await run("--discard", "r-none")).toBe(1);
		const other = await createReview(reviewsDir, { ...draft, vault: "other-vault" });
		expect(await run("--discard", other.id)).toBe(1);
		expect(log).toEqual([
			`review ${open.id} is open in process ${process.pid}; discard it with the Discard button on its page. Nothing was discarded.`,
			`there is no review r-none in ${reviewsDir}`,
			`review ${other.id} is for the vault "other-vault", and this config is for "test-vault"`,
		]);
		expect((await readReview(reviewsDir, open.id))?.status).toBe("pending");
		expect((await readReview(reviewsDir, other.id))?.status).toBe("pending");
	});

	it("does not serve a discarded review", async () => {
		const { run, log, reviewsDir, draft } = await setup();
		const review = await createReview(reviewsDir, draft);
		await run("--discard", review.id);
		expect(await run(review.id)).toBe(1);
		expect(log).toEqual([`review ${review.id} is discarded already; there is nothing to do`]);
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
