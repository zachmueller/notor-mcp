import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PendingNotes } from "./held.js";
import { createReview, discardReview, reviewFile, saveReview, type Review } from "./store.js";

const dirs: string[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

async function setup() {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "notor-mcp-held-test-"));
	dirs.push(root);
	const dir = path.join(root, "reviews");
	const submit = (paths: string[], overrides: Partial<Omit<Review, "id">> = {}) =>
		createReview(dir, {
			version: 1, status: "pending", createdAt: "2026-12-30T09:00:00.000Z", session: "s-x", vault: "v", result: null,
			notes: paths.map((p) => ({ path: p, baseContent: "a", baseHash: null, proposedContent: "b" })),
			...overrides,
		});
	const log: string[] = [];
	return { dir, submit, log, held: new PendingNotes() };
}

describe("PendingNotes", () => {
	it("names the pending reviews of the vault that hold a note, matched without regard to case or Unicode form", async () => {
		const { dir, submit, held } = await setup();
		const a = await submit(["notes/Café.md", "notes/B.md"]);
		const b = await submit(["NOTES/café.md"]);
		await submit(["notes/Café.md"], { vault: "other" });
		const nfd = "notes/Cafe\u0301.md";
		const holders = await held.holders(dir, "v", nfd);
		expect(holders.map((h) => h.id).sort()).toEqual([a.id, b.id].sort());
		expect(holders.find((h) => h.id === a.id)?.path).toBe("notes/Café.md");
		expect(await held.holders(dir, "v", "notes/b.MD")).toEqual([{ id: a.id, path: "notes/B.md" }]);
		expect(await held.holders(dir, "v", "notes/C.md")).toEqual([]);
	});

	it("lets go of a note once its review is confirmed or discarded, or its file is gone", async () => {
		const { dir, submit, held } = await setup();
		const a = await submit(["notes/A.md"]);
		const b = await submit(["notes/B.md"]);
		const c = await submit(["notes/C.md"]);
		expect((await held.pending(dir, "v")).size).toBe(3);
		await saveReview(dir, { ...a, status: "confirmed", result: { confirmedAt: "x", notes: [] } });
		await discardReview(dir, b.id, "page");
		await fs.rm(reviewFile(dir, c.id));
		expect(await held.pending(dir, "v")).toEqual(new Map());
	});

	it("does not parse a file again while its inode, mtime and size are unchanged", async () => {
		const { dir, submit, held } = await setup();
		const a = await submit(["notes/A.md"]);
		const file = reviewFile(dir, a.id);
		const t = new Date("2026-12-30T09:30:00Z");
		await fs.utimes(file, t, t);
		expect((await held.holders(dir, "v", "notes/A.md")).length).toBe(1);
		// Same length, same inode, same mtime: the cached paths still count.
		const text = (await fs.readFile(file, "utf8")).replace("notes/A.md", "notes/Z.md");
		await fs.writeFile(file, text);
		await fs.utimes(file, t, t);
		expect((await held.holders(dir, "v", "notes/A.md")).length).toBe(1);
		await fs.utimes(file, new Date(), new Date());
		expect(await held.holders(dir, "v", "notes/A.md")).toEqual([]);
		expect((await held.holders(dir, "v", "notes/Z.md")).length).toBe(1);
	});

	it("skips a file it cannot read, and logs it once per version of the file", async () => {
		const { dir, submit, held, log } = await setup();
		const a = await submit(["notes/A.md"]);
		const broken = await submit(["notes/B.md"]);
		await fs.writeFile(reviewFile(dir, broken.id), "{");
		const logger = (m: string) => log.push(m);
		expect((await held.pending(dir, "v", logger)).size).toBe(1);
		expect((await held.pending(dir, "v", logger)).has(a.id)).toBe(true);
		expect(log).toHaveLength(1);
		expect(log[0]).toMatch(new RegExp(`^review ${broken.id} could not be read, so the notes it holds are not known: .*not valid JSON`));
	});

	it("holds nothing when the folder does not exist, and throws when it can't be listed", async () => {
		const { dir, held } = await setup();
		expect(await held.pending(dir, "v")).toEqual(new Map());
		await fs.mkdir(path.dirname(dir), { recursive: true });
		await fs.writeFile(dir, "");
		await expect(held.pending(dir, "v")).rejects.toThrow(/ENOTDIR/);
	});
});
