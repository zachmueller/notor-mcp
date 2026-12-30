import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FakeVaultBackend } from "../backend/fake.js";
import { MemoryChangeLog } from "../change-log.js";
import { PathGate } from "../gate.js";
import { REVIEW_RESULT_MAX_CHARS } from "../limits.js";
import { parsePrefix } from "../paths.js";
import { RecordingReviewLauncher } from "../review/launch.js";
import { claimServing, createReview, reviewFile, saveReview, type NoteResult, type Review } from "../review/store.js";
import { newWriteState, runTool, type ToolContext } from "./context.js";
import * as getReviewResult from "./get-review-result.js";

const dirs: string[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

async function setup() {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "notor-mcp-result-test-"));
	dirs.push(dir);
	const backend = new FakeVaultBackend({ files: {} });
	const reviews = new RecordingReviewLauncher(path.join(dir, "reviews"));
	const ctx: ToolContext = {
		backend,
		gate: new PathGate({ autoApprovePaths: [parsePrefix("ai/")], excludePaths: [] }, backend),
		log: () => {},
		writes: newWriteState(new MemoryChangeLog(), async () => {}),
		reviews,
	};
	const submit = (overrides: Partial<Omit<Review, "id">> = {}) =>
		createReview(reviews.dir, {
			version: 1,
			status: "pending",
			createdAt: "2026-12-30T09:00:00.000Z",
			session: "s-other",
			vault: "test-vault",
			notes: [
				{ path: "notes/A.md", baseContent: "a\n", baseHash: "h", proposedContent: "A\n" },
				{ path: "notes/New.md", baseContent: null, baseHash: null, proposedContent: "new\n" },
			],
			result: null,
			...overrides,
		});
	const confirm = (review: Review, notes: NoteResult[]) =>
		saveReview(reviews.dir, { ...review, status: "confirmed", result: { confirmedAt: "2026-12-30T10:00:00.000Z", notes } });
	const get = (review_id: string) => runTool(ctx, getReviewResult.name, () => getReviewResult.run(ctx, { review_id }));
	return { ctx, reviews, submit, confirm, get };
}

const DIFF = "Index: x\n===================================================================\n--- proposed/notes/A.md\n+++ final/notes/A.md\n@@ -1,1 +1,1 @@\n-A\n+A, edited\n";

describe("get_review_result", () => {
	it("gives every note's status, the reason for a failed one, the diff of a modified one, and a hint per status", async () => {
		const { submit, confirm, get } = await setup();
		const review = await submit();
		await confirm(review, [
			{ path: "notes/A.md", status: "modified", diff: DIFF },
			{ path: "notes/B.md", status: "applied", warning: "Written, but its change-log entry could not be." },
			{ path: "notes/C.md", status: "rejected" },
			{ path: "notes/D.md", status: "failed", reason: "The note changed on disk after the review page was opened, so nothing was written." },
		]);
		const r = await get(review.id);
		expect(r.isError).toBeUndefined();
		expect(r.blocks[0]).toBe(
			`Review ${review.id} was confirmed by the user at 2026-12-30T10:00:00.000Z. 4 notes:\n` +
				"- notes/A.md: modified by the user (diff below)\n" +
				"- notes/B.md: applied as proposed (Written, but its change-log entry could not be.)\n" +
				"- notes/C.md: rejected, nothing written\n" +
				"- notes/D.md: failed, nothing written: The note changed on disk after the review page was opened, so nothing was written.",
		);
		expect(r.blocks[1]).toBe(`Diff for notes/A.md, from the proposed text to what was written:\n${DIFF.trimEnd()}`);
		expect(r.blocks[2]?.split("\n")).toEqual([
			"[notor-mcp] applied: written exactly as proposed.",
			"[notor-mcp] modified: the diff shows what the user changed in the proposed text before it was written. Keep the user's version; do not put the proposed text back.",
			"[notor-mcp] rejected: the user did not want the change. Do not propose it again unless the user asks.",
			"[notor-mcp] failed: nothing was written for that note. Read it again with read_note, and ask the user whether to stage the edits again.",
		]);
		expect(r.blocks).toHaveLength(3);
	});

	it("gives only the hints for the statuses that occur", async () => {
		const { submit, confirm, get } = await setup();
		const review = await submit();
		await confirm(review, [{ path: "notes/A.md", status: "applied" }, { path: "notes/New.md", status: "applied" }]);
		const r = await get(review.id);
		expect(r.blocks).toEqual([
			`Review ${review.id} was confirmed by the user at 2026-12-30T10:00:00.000Z. 2 notes:\n- notes/A.md: applied as proposed\n- notes/New.md: applied as proposed`,
			"[notor-mcp] applied: written exactly as proposed.",
		]);
	});

	it("cuts a diff that does not fit at a line, says so, and leaves out a diff with no room", async () => {
		const { submit, confirm, get } = await setup();
		const review = await submit();
		const line = `+${"x".repeat(99)}`;
		const big = `--- proposed\n+++ final\n@@ -1,1 +1,400 @@\n${Array.from({ length: 400 }, () => line).join("\n")}\n`;
		await confirm(review, [
			{ path: "notes/A.md", status: "modified", diff: big },
			{ path: "notes/New.md", status: "modified", diff: big },
		]);
		const r = await get(review.id);
		expect(r.blocks.join("\n").length).toBeLessThanOrEqual(REVIEW_RESULT_MAX_CHARS);
		expect(r.blocks[1]).toMatch(/^Diff for notes\/A\.md, from the proposed text to what was written:\n--- proposed\n/);
		const shown = (r.blocks[1] ?? "").split("\n").length - 1;
		expect(shown).toBeLessThan(403);
		const last = r.blocks.at(-1) ?? "";
		expect(last).toContain(`[notor-mcp] The diff for notes/A.md was cut after ${shown} of 403 lines. read_note shows the note as written.`);
		expect(last).toContain("[notor-mcp] The diff for notes/New.md is not shown (the result would be too long). read_note shows the note as written.");
		expect(r.blocks).toHaveLength(3);
	});

	it("does not show a diff whose first line alone is too long", async () => {
		const { submit, confirm, get } = await setup();
		const review = await submit();
		await confirm(review, [{ path: "notes/A.md", status: "modified", diff: `${"y".repeat(REVIEW_RESULT_MAX_CHARS)}\n+b\n` }]);
		const r = await get(review.id);
		expect(r.blocks.join("\n").length).toBeLessThanOrEqual(REVIEW_RESULT_MAX_CHARS);
		expect(r.blocks.at(-1)).toContain("The diff for notes/A.md is not shown");
	});

	it("says a discarded review was discarded, when and how, and that nothing was written", async () => {
		const { ctx, submit, get, reviews } = await setup();
		const review = await submit();
		ctx.writes.submitted.add(review.id);
		await saveReview(reviews.dir, { ...review, status: "discarded", discarded: { at: "2026-12-30T11:00:00.000Z", by: "command" } });
		const r = await get(review.id);
		expect(r).toEqual({
			blocks: [
				`Review ${review.id} was discarded by the user at 2026-12-30T11:00:00.000Z, from the command line. Nothing in it was written. 2 notes:\n- notes/A.md\n- notes/New.md (new note)`,
				"[notor-mcp] discarded: the user dropped the whole review. Do not stage these edits again unless the user asks.",
			],
		});
		expect(ctx.writes.submitted.size).toBe(0);
		await saveReview(reviews.dir, { ...review, status: "discarded", discarded: { at: "2026-12-30T11:00:00.000Z", by: "page" } });
		expect((await get(review.id)).blocks[0]).toContain(", on the review page. Nothing in it was written.");
	});

	it("says a pending review is pending, that its page is not open, how to open it, and not to poll", async () => {
		const { submit, get } = await setup();
		const review = await submit();
		const r = await get(review.id);
		expect(r.isError).toBeUndefined();
		expect(r.blocks[0]).toBe(
			`Review ${review.id} is pending: the user has not confirmed it yet, and nothing in it has been written. ` +
				"Submitted 2026-12-30T09:00:00.000Z, 2 notes:\n- notes/A.md\n- notes/New.md (new note)",
		);
		expect(r.blocks[1]?.split("\n")).toEqual([
			"[notor-mcp] Its page is not open. The review stays pending until the user opens and confirms it, or discards it.",
			`[notor-mcp] To open it, the user runs: notor-mcp review ${review.id}`,
			"[notor-mcp] Do not call get_review_result again until a notor-mcp response says the review is confirmed, or the user says it is done. Do not open or confirm the page yourself.",
		]);
	});

	it("says when a pending review's page is open, without its address", async () => {
		const { submit, get, reviews } = await setup();
		const review = await submit();
		await claimServing(reviews.dir, review.id, { pid: process.pid, url: "http://127.0.0.1:1/r/secret/", startedAt: "x" });
		const r = await get(review.id);
		expect(r.blocks[1]).toContain(`[notor-mcp] Its page is open in the user's browser (review process ${process.pid}).`);
		expect(r.blocks.join("\n")).not.toContain("secret");
	});

	it("reads a review another session submitted, and ends this session's notice only for a confirmed one", async () => {
		const { ctx, submit, confirm, get } = await setup();
		const review = await submit();
		ctx.writes.submitted.add(review.id);
		await get(review.id);
		expect(ctx.writes.submitted.size).toBe(1);
		await confirm(review, [{ path: "notes/A.md", status: "applied" }]);
		await get(review.id);
		expect(ctx.writes.submitted.size).toBe(0);
	});

	it("refuses an id that is not one, a review that is not there, one for another vault, and a damaged file", async () => {
		const { submit, get, reviews } = await setup();
		expect(await get("../x")).toEqual({ blocks: ['"../x" is not a review id. Review ids look like r-7k2f.'], isError: true });
		expect(await get("r-zzzz")).toEqual({
			blocks: [`There is no review r-zzzz in ${reviews.dir}. Confirmed and discarded reviews are removed 14 days after they were finished.`],
			isError: true,
		});
		const other = await submit({ vault: "other-vault" });
		expect(await get(other.id)).toEqual({
			blocks: [`Review ${other.id} is for the vault "other-vault", and this server serves "test-vault".`],
			isError: true,
		});
		const damaged = await submit();
		await fs.writeFile(reviewFile(reviews.dir, damaged.id), "{");
		const r = await get(damaged.id);
		expect(r.isError).toBe(true);
		expect(r.blocks[0]).toMatch(new RegExp(`^Review ${damaged.id} could not be read: .* is not valid JSON`));
	});

	it("accepts an id with spaces around it", async () => {
		const { submit, get } = await setup();
		const review = await submit();
		expect((await get(` ${review.id} `)).blocks[0]).toMatch(/is pending/);
	});
});

describe("get_review_result for rebased notes", () => {
	it("says which notes were rebased, shows a rebased note's diff even when applied, and adds the rebase hint", async () => {
		const { submit, confirm, get } = await setup();
		const review = await submit();
		await confirm(review, [
			{ path: "notes/A.md", status: "applied", rebased: true, diff: DIFF },
			{ path: "notes/B.md", status: "applied", rebased: true, unchanged: true },
			{ path: "notes/C.md", status: "failed", rebased: true, reason: "The note changed on disk after the review page was opened, so nothing was written." },
			{ path: "notes/D.md", status: "applied" },
		]);
		const r = await get(review.id);
		expect(r.blocks[0]?.split("\n").slice(1)).toEqual([
			"- notes/A.md: applied as proposed, rebased onto changes made on disk after staging (diff below)",
			"- notes/B.md: applied, rebased onto changes made on disk after staging; nothing written, the note on disk already had every proposed change",
			"- notes/C.md: failed, rebased onto changes made on disk after staging, nothing written: The note changed on disk after the review page was opened, so nothing was written.",
			"- notes/D.md: applied as proposed",
		]);
		expect(r.blocks[1]).toMatch(/^Diff for notes\/A\.md, from the proposed text to what was written:\n/);
		expect(r.blocks.at(-1)).toContain("[notor-mcp] rebased: the note had changed on disk after the edits were staged");
		expect(r.blocks).toHaveLength(3);
	});
});

describe("get_review_result: moves", () => {
	it("gives each move's outcome under its note, and one hint per move status", async () => {
		const { submit, confirm, get } = await setup();
		const review = await submit({
			notes: [
				{ path: "notes/A.md", baseContent: "a\n", baseHash: "h", proposedContent: "a\n", move: { to: "notes/B.md", addAlias: true } },
				{ path: "notes/C.md", baseContent: "c\n", baseHash: "h", proposedContent: "C\n", move: { to: "notes/D.md", addAlias: false } },
				{ path: "notes/E.md", baseContent: "e\n", baseHash: "h", proposedContent: "e\n", move: { to: "notes/F.md", addAlias: false } },
			],
		});
		expect((await get(review.id)).blocks[0]).toMatch(/\n- notes\/A\.md \(move to notes\/B\.md\)\n- notes\/C\.md \(edits and move to notes\/D\.md\)\n/);
		await confirm(review, [
			{ path: "notes/A.md", status: "applied", moveOnly: true, move: { to: "notes/B.md", status: "applied", rewritten: 3, alias: 'added "A"' } },
			{ path: "notes/C.md", status: "applied", move: { to: "notes/D.md", status: "rejected" } },
			{ path: "notes/E.md", status: "applied", moveOnly: true, move: { to: "notes/F.md", status: "failed", reason: "notes/F.md exists now, so the note was not moved." } },
		]);
		const r = await get(review.id);
		expect(r.blocks[0]).toBe(
			`Review ${review.id} was confirmed by the user at 2026-12-30T10:00:00.000Z. 3 notes:\n` +
				"- notes/A.md: no content changes\n    move to notes/B.md: moved (links rewritten in 3 files; alias: added \"A\")\n" +
				"- notes/C.md: applied as proposed\n    move to notes/D.md: rejected, not moved\n" +
				"- notes/E.md: no content changes\n    move to notes/F.md: failed, not moved: notes/F.md exists now, so the note was not moved.",
		);
		expect(r.blocks.at(-1)).toBe(
			"[notor-mcp] applied: written exactly as proposed.\n" +
				"[notor-mcp] moved: the note is at its new path now; use that path for it.\n" +
				"[notor-mcp] move rejected: the user did not want the note moved. Do not propose the move again unless the user asks.\n" +
				"[notor-mcp] move failed: the note is still at its old path. Check both paths with read_note, and ask the user whether to stage the move again.",
		);
	});
});

describe("get_review_result: comments", () => {
	it("gives the review's comment first and each note's under its line, quoted, with one hint", async () => {
		const { submit, get, reviews } = await setup();
		const review = await submit();
		await saveReview(reviews.dir, {
			...review, status: "confirmed",
			result: {
				confirmedAt: "2026-12-30T10:00:00.000Z", comment: "Good overall.\n- not a note line",
				notes: [
					{ path: "notes/A.md", status: "rejected", comment: "Wrong section." },
					{ path: "notes/New.md", status: "applied" },
				],
			},
		});
		const r = await get(review.id);
		expect(r.blocks[0]).toBe(
			`Review ${review.id} was confirmed by the user at 2026-12-30T10:00:00.000Z.\n` +
				"The user's comment on the whole review:\n> Good overall.\n> - not a note line\n" +
				"2 notes:\n- notes/A.md: rejected, nothing written\n    The user's comment on this note:\n    > Wrong section.\n- notes/New.md: applied as proposed",
		);
		expect(r.blocks.at(-1)).toMatch(/\[notor-mcp\] comments: these are the user's own words on this review\. Follow what they ask for\.$/);
	});

	it("keeps every comment when the diffs don't fit: the diffs give way", async () => {
		const { submit, get, reviews } = await setup();
		const review = await submit();
		const long = "c".repeat(2000);
		const diff = Array.from({ length: 3000 }, (_, i) => `+line ${i}`).join("\n");
		await saveReview(reviews.dir, {
			...review, status: "confirmed",
			result: { confirmedAt: "t", comment: "r".repeat(4000), notes: [{ path: "notes/A.md", status: "modified", diff, comment: long }, { path: "notes/New.md", status: "applied", comment: long }] },
		});
		const r = await get(review.id);
		expect(r.blocks[0]).toContain(`> ${"r".repeat(4000)}`);
		expect((r.blocks[0] ?? "").split(`> ${long}`).length).toBe(3);
		expect(r.blocks.join("\n").length).toBeLessThan(REVIEW_RESULT_MAX_CHARS + 1000);
		expect(r.blocks.at(-1)).toMatch(/The diff for notes\/A\.md was cut after/);
	});

	it("gives the comment of a discarded review", async () => {
		const { submit, get, reviews } = await setup();
		const review = await submit();
		await saveReview(reviews.dir, { ...review, status: "discarded", discarded: { at: "2026-12-30T11:00:00.000Z", by: "page", comment: "Not now." } });
		const r = await get(review.id);
		expect(r.blocks[0]).toBe(
			`Review ${review.id} was discarded by the user at 2026-12-30T11:00:00.000Z, on the review page. Nothing in it was written.\n` +
				"The user's comment on the review:\n> Not now.\n2 notes:\n- notes/A.md\n- notes/New.md (new note)",
		);
		expect(r.blocks.at(-1)).toMatch(/comments: these are the user's own words/);
	});
});
