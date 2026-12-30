import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FakeVaultBackend } from "../backend/fake.js";
import { MemoryChangeLog } from "../change-log.js";
import { PathGate } from "../gate.js";
import { parsePrefix } from "../paths.js";
import { RecordingReviewLauncher } from "../review/launch.js";
import { claimServing, createReview, readReview, saveReview } from "../review/store.js";
import { newWriteState, runTool, type ToolContext, type ToolResult } from "./context.js";
import * as discardStaged from "./discard-staged.js";
import * as listStaged from "./list-staged.js";
import * as readFrontmatter from "./read-frontmatter.js";
import * as readNote from "./read-note.js";
import * as replaceInNote from "./replace-in-note.js";
import * as submitForReview from "./submit-for-review.js";
import * as updateFrontmatter from "./update-frontmatter.js";
import * as writeNote from "./write-note.js";

// The write tools outside autoApprovePaths: staged against the overlay, nothing written.

const FILES: Record<string, string> = {
	"notes/Journal.md": "---\nstatus: draft\n---\n# Journal\n\nFirst line.\nSecond line.\n",
	"notes/Plain.md": "alpha\nbeta\ngamma\n",
	"notes/Bad.md": "a\uFFFDb\n",
	"ai/sub/Gamma.md": "# Gamma\n",
	"ai/Approved.md": "approved\n",
	"shared/Hidden.md": "hidden\n",
};

const dirs: string[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

async function setup(files: Record<string, string> = FILES) {
	const backend = new FakeVaultBackend({ files, invalidUtf8: ["notes/Bad.md"] });
	const changeLog = new MemoryChangeLog();
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "notor-mcp-staging-test-"));
	dirs.push(dir);
	const reviews = new RecordingReviewLauncher(path.join(dir, "reviews"));
	const log: string[] = [];
	const ctx: ToolContext = {
		backend,
		gate: new PathGate({ autoApprovePaths: [parsePrefix("ai/")], excludePaths: [parsePrefix("shared/")] }, backend),
		log: (m) => log.push(m),
		writes: newWriteState(changeLog, async () => {}),
		reviews,
	};
	const disk = async (p: string) => (await backend.readNote(p))?.content;
	const call = <A>(tool: { name: string; run: (c: ToolContext, a: A) => Promise<ToolResult> }, args: A) =>
		runTool(ctx, tool.name, () => tool.run(ctx, args));
	return { ctx, backend, changeLog, reviews, dir, log, disk, call };
}

const text = (r: ToolResult) => r.blocks.join("\n");
const staged = (ctx: ToolContext, p: string) => ctx.writes.staging.get(p)?.proposedContent;

describe("staging a create", () => {
	it("stages a new note outside autoApprovePaths and writes nothing", async () => {
		const { call, ctx, backend, changeLog } = await setup();
		const r = await call(writeNote, { path: "notes/New", content: "# New\n" });
		expect(r).toEqual({
			blocks: [
				"NOT applied — call submit_for_review. Staged a new note (6 characters) for notes/New.md (a new note, 1 staged edit in all). " +
					"Nothing was written to the vault: notes/New.md is outside the folders where writes apply at once (autoApprovePaths), so the user reviews it first. " +
					"read_note shows the staged version.",
			],
		});
		expect(await backend.readNote("notes/New.md")).toBeNull();
		expect(backend.writes).toEqual([]);
		expect(changeLog.entries).toEqual([]);
		expect(ctx.writes.staging.get("notes/New.md")).toMatchObject({ baseContent: null, baseHash: null, proposedContent: "# New\n" });
	});

	it("reads the staged create back, with the warning in a block of its own before the text", async () => {
		const { call } = await setup();
		await call(writeNote, { path: "notes/New", content: "---\nkind: idea\n---\n# New\n" });
		const r = await call(readNote, { path: "notes/new" });
		expect(r.blocks).toHaveLength(3);
		expect(r.blocks[0]).toMatch(/^\[notor-mcp\] ⚠ notes\/New\.md is a new note with 1 staged edit NOT yet applied: it does not exist on disk/);
		expect(r.blocks[1]).toBe("# New\n");
		expect(r.blocks[2]).toBe('[notor-mcp] "notes/new" is the note notes/New.md.');
		const raw = await call(readNote, { path: "notes/New", raw: true });
		expect(raw.isError).toBe(true);
		expect(text(raw)).toMatch(/^Note not found on disk: notes\/New\.md\. It exists only as a staged new note, NOT yet applied/);
		const fm = await call(readFrontmatter, { path: "notes/New" });
		expect(fm.blocks[0]).toMatch(/^\[notor-mcp\] ⚠ These are the properties of the staged version of notes\/New\.md/);
		expect(JSON.parse(fm.blocks[1] ?? "")).toEqual({ kind: "idea" });
	});

	it("chains edits on a staged create: replace and frontmatter work on it although it is not on disk", async () => {
		const { call, ctx } = await setup();
		await call(writeNote, { path: "notes/New", content: "# New\n\nTODO\n" });
		const r = await call(replaceInNote, { path: "notes/New", changes: [{ old_text: "TODO", new_text: "Done." }] });
		expect(text(r)).toMatch(/^NOT applied — call submit_for_review\. Staged 1 replacement for notes\/New\.md \(a new note, 2 staged edits in all\)/);
		await call(updateFrontmatter, { path: "notes/New", set: { status: "new" } });
		expect(staged(ctx, "notes/New.md")).toBe("---\nstatus: new\n---\n# New\n\nDone.\n");
	});

	it("does not let name resolution swap a staged create for an existing note of the same name", async () => {
		const { call, ctx, disk } = await setup();
		// "sub/Gamma" would resolve by name to ai/sub/Gamma.md if it were not staged.
		await call(writeNote, { path: "sub/Gamma", content: "staged gamma\n" });
		expect((await call(readNote, { path: "sub/Gamma" })).blocks[1]).toBe("staged gamma\n");
		await call(replaceInNote, { path: "sub/Gamma", changes: [{ old_text: "staged", new_text: "edited" }] });
		expect(staged(ctx, "sub/Gamma.md")).toBe("edited gamma\n");
		expect(await disk("ai/sub/Gamma.md")).toBe("# Gamma\n");
	});

	it("overwrites a staged create without a read, because the session wrote it", async () => {
		const { call, ctx } = await setup();
		await call(writeNote, { path: "notes/New", content: "one\n" });
		const r = await call(writeNote, { path: "notes/New", content: "two\n" });
		expect(text(r)).toMatch(/^NOT applied — call submit_for_review\. Staged a new version \(4 characters\) for notes\/New\.md \(a new note, 2 staged edits/);
		expect(staged(ctx, "notes/New.md")).toBe("two\n");
	});
});

describe("staging edits to an existing note", () => {
	it("chains replace_in_note calls on the overlay, leaving the disk alone", async () => {
		const { call, ctx, disk, backend } = await setup();
		await call(replaceInNote, { path: "notes/Plain", changes: [{ old_text: "alpha", new_text: "ALPHA" }] });
		const second = await call(replaceInNote, { path: "notes/Plain", changes: [{ old_text: "ALPHA\nbeta", new_text: "ALPHA\nBETA" }] });
		expect(text(second)).toMatch(/^NOT applied — call submit_for_review\. Staged 1 replacement for notes\/Plain\.md \(2 staged edits in all\)/);
		expect(staged(ctx, "notes/Plain.md")).toBe("ALPHA\nBETA\ngamma\n");
		expect(ctx.writes.staging.get("notes/Plain.md")?.baseContent).toBe("alpha\nbeta\ngamma\n");
		expect(await disk("notes/Plain.md")).toBe("alpha\nbeta\ngamma\n");
		expect(backend.writes).toEqual([]);
	});

	it("keeps every edit when several are made in parallel on one note", async () => {
		const { call, ctx } = await setup();
		const results = await Promise.all([
			call(replaceInNote, { path: "notes/Plain", changes: [{ old_text: "alpha", new_text: "ALPHA" }] }),
			call(replaceInNote, { path: "notes/Plain", changes: [{ old_text: "beta", new_text: "BETA" }] }),
			call(updateFrontmatter, { path: "notes/Plain", set: { done: true } }),
			call(replaceInNote, { path: "notes/Plain", changes: [{ old_text: "gamma", new_text: "GAMMA" }] }),
		]);
		expect(results.every((r) => /^NOT applied/.test(r.blocks[0] ?? ""))).toBe(true);
		expect(staged(ctx, "notes/Plain.md")).toBe("---\ndone: true\n---\nALPHA\nBETA\nGAMMA\n");
		expect(ctx.writes.staging.get("notes/Plain.md")?.edits).toBe(4);
	});

	it("matches against the overlay, so text that is only on disk no longer matches", async () => {
		const { call } = await setup();
		await call(replaceInNote, { path: "notes/Plain", changes: [{ old_text: "alpha", new_text: "ALPHA" }] });
		const r = await call(replaceInNote, { path: "notes/Plain", changes: [{ old_text: "alpha", new_text: "x" }] });
		expect(r.isError).toBe(true);
		expect(text(r)).toMatch(/^Edit 1 did not match any text in notes\/Plain\.md\. No changes were staged\. Read the note again/);
	});

	it("applies update_frontmatter's splice to the overlay", async () => {
		const { call, ctx } = await setup();
		await call(replaceInNote, { path: "notes/Journal", changes: [{ old_text: "First line.", new_text: "First line, edited." }] });
		const r = await call(updateFrontmatter, { path: "notes/Journal", set: { status: "final" }, remove: [] });
		expect(text(r)).toMatch(/^NOT applied — call submit_for_review\. Staged a frontmatter change \(set 1 property\) for notes\/Journal\.md \(2 staged edits/);
		expect(staged(ctx, "notes/Journal.md")).toBe("---\nstatus: final\n---\n# Journal\n\nFirst line, edited.\nSecond line.\n");
		const fm = await call(readFrontmatter, { path: "notes/Journal" });
		expect(JSON.parse(fm.blocks[1] ?? "")).toEqual({ status: "final" });
	});

	it("says when a staged edit changes nothing, and stages nothing", async () => {
		const { call, ctx } = await setup();
		const r = await call(updateFrontmatter, { path: "notes/Journal", set: { status: "draft" } });
		expect(text(r)).toBe("No change: the frontmatter of notes/Journal.md already says that. Nothing was staged or written.");
		const same = await call(replaceInNote, { path: "notes/Plain", changes: [{ old_text: "alpha", new_text: "alpha" }] });
		expect(text(same)).toMatch(/^No change: the edits leave notes\/Plain\.md as it is\. Nothing was staged or written\. ⚠️ Edit\(s\) 1 were no-ops/);
		expect(ctx.writes.staging.size).toBe(0);
	});

	it("drops the overlay when the staged edits come back to the note on disk", async () => {
		const { call, ctx } = await setup();
		await call(replaceInNote, { path: "notes/Plain", changes: [{ old_text: "alpha", new_text: "ALPHA" }] });
		const back = await call(replaceInNote, { path: "notes/Plain", changes: [{ old_text: "ALPHA", new_text: "alpha" }] });
		expect(text(back)).toMatch(/^NOT applied, and nothing is staged for notes\/Plain\.md any more/);
		expect(ctx.writes.staging.size).toBe(0);
	});

	it("refuses to stage a note that is not valid UTF-8", async () => {
		const { call, ctx } = await setup();
		const r = await call(replaceInNote, { path: "notes/Bad", changes: [{ old_text: "a", new_text: "b" }] });
		expect(r.isError).toBe(true);
		expect(text(r)).toMatch(/^Nothing was staged\. notes\/Bad\.md holds bytes that are not valid UTF-8/);
		expect(ctx.writes.staging.size).toBe(0);
	});

	it("still refuses an excluded path first, and a missing note", async () => {
		const { call, ctx } = await setup();
		const excluded = await call(writeNote, { path: "shared/Hidden", content: "x" });
		expect(text(excluded)).toMatch(/excludePaths.*Nothing was written\.$/);
		const missing = await call(replaceInNote, { path: "notes/Nope", changes: [{ old_text: "a", new_text: "b" }] });
		expect(text(missing)).toBe("Note not found: notes/Nope.md");
		expect(ctx.writes.staging.size).toBe(0);
	});

	it("never stages under autoApprovePaths: those writes apply at once", async () => {
		const { call, ctx, disk } = await setup();
		await call(replaceInNote, { path: "ai/Approved", changes: [{ old_text: "approved", new_text: "applied" }] });
		expect(await disk("ai/Approved.md")).toBe("applied\n");
		expect(ctx.writes.staging.size).toBe(0);
	});
});

describe("write_note over a staged note", () => {
	it("needs a read first, and compares against the overlay that read_note returned", async () => {
		const { call, ctx } = await setup();
		const unread = await call(writeNote, { path: "notes/Plain", content: "new\n" });
		expect(text(unread)).toMatch(/has not been read in this session/);

		await call(readNote, { path: "notes/Plain" });
		await call(replaceInNote, { path: "notes/Plain", changes: [{ old_text: "alpha", new_text: "ALPHA" }] });
		// The session staged that edit itself, so it knows the overlay.
		const r = await call(writeNote, { path: "notes/Plain", content: "whole new text\n" });
		expect(text(r)).toMatch(/^NOT applied — call submit_for_review\. Staged a new version/);
		expect(staged(ctx, "notes/Plain.md")).toBe("whole new text\n");
	});

	it("refuses after a raw read: the session has seen the disk, not the staged version", async () => {
		const { call } = await setup();
		await call(readNote, { path: "notes/Plain" });
		await call(replaceInNote, { path: "notes/Plain", changes: [{ old_text: "alpha", new_text: "ALPHA" }] });
		const raw = await call(readNote, { path: "notes/Plain", raw: true });
		expect(raw.blocks[0]).toMatch(/^\[notor-mcp\] ⚠ This is the file on disk\. notes\/Plain\.md also has staged edits NOT yet applied/);
		expect(raw.blocks[1]).toBe("alpha\nbeta\ngamma\n");
		const r = await call(writeNote, { path: "notes/Plain", content: "x\n" });
		expect(text(r)).toMatch(/has changed since it was last read/);
		// Reading the staged version again makes the overwrite possible.
		await call(readNote, { path: "notes/Plain" });
		expect(text(await call(writeNote, { path: "notes/Plain", content: "x\n" }))).toMatch(/^NOT applied/);
	});

	it("compares an unstaged note against the disk, and stages the overwrite with the disk as base", async () => {
		const { call, ctx, backend } = await setup();
		await call(readNote, { path: "notes/Plain" });
		backend.write("notes/Plain.md", "changed by the user\n");
		expect(text(await call(writeNote, { path: "notes/Plain", content: "x\n" }))).toMatch(/has changed since it was last read/);
		await call(readNote, { path: "notes/Plain" });
		await call(writeNote, { path: "notes/Plain", content: "x\n" });
		expect(ctx.writes.staging.get("notes/Plain.md")).toMatchObject({ baseContent: "changed by the user\n", proposedContent: "x\n" });
	});

	it("keeps the staged frontmatter when the new content has none", async () => {
		const { call, ctx } = await setup();
		await call(updateFrontmatter, { path: "notes/Journal", set: { status: "final" } });
		await call(readNote, { path: "notes/Journal" });
		const r = await call(writeNote, { path: "notes/Journal", content: "# Rewritten\n" });
		expect(r.blocks[1]).toBe("[notor-mcp] The new content had no frontmatter, so the note's existing frontmatter was kept.");
		expect(staged(ctx, "notes/Journal.md")).toBe("---\nstatus: final\n---\n# Rewritten\n");
	});
});

describe("read_note on a staged note", () => {
	it("returns the overlay with the warning as its own block, and raw=true returns the disk", async () => {
		const { call, backend } = await setup();
		await call(replaceInNote, { path: "notes/Plain", changes: [{ old_text: "beta", new_text: "BETA" }] });
		await call(replaceInNote, { path: "notes/Plain", changes: [{ old_text: "gamma", new_text: "GAMMA" }] });
		const r = await call(readNote, { path: "notes/Plain" });
		expect(r.blocks).toEqual([
			"[notor-mcp] ⚠ This text includes 2 staged edits NOT yet applied: it is the staged version of notes/Plain.md, not the file on disk. read_note with raw=true returns the file on disk.",
			"alpha\nBETA\nGAMMA\n",
		]);
		backend.write("notes/Plain.md", "changed on disk\n");
		const after = await call(readNote, { path: "notes/Plain" });
		expect(after.blocks[0]).toContain("The note on disk has changed since the edits were staged.");
		expect(after.blocks[1]).toBe("alpha\nBETA\nGAMMA\n");
		expect((await call(readNote, { path: "notes/Plain", raw: true })).blocks[1]).toBe("changed on disk\n");
	});

	it("pages the overlay the same way, with the warning on every page", async () => {
		const { call } = await setup({ "notes/Big.md": Array.from({ length: 3000 }, (_, i) => `line ${i + 1} ${"x".repeat(20)}\n`).join("") });
		await call(replaceInNote, { path: "notes/Big", changes: [{ old_text: "line 2999 ", new_text: "LINE 2999 " }] });
		let offset: number | undefined;
		let joined = "";
		for (let pages = 0; pages < 10; pages++) {
			const page = await call(readNote, { path: "notes/Big", ...(offset ? { offset } : {}) });
			expect(page.blocks[0]).toMatch(/^\[notor-mcp\] ⚠ This text includes 1 staged edit NOT yet applied/);
			joined += page.blocks[1];
			const next = /Continue with offset=(\d+)\./.exec(page.blocks[2] ?? "");
			if (!next) break;
			offset = Number(next[1]);
		}
		expect(offset).toBeGreaterThan(1);
		expect(joined).toContain("LINE 2999 ");
		expect(joined.split("\n")).toHaveLength(3001);
	});

	it("leaves the frontmatter out of the overlay unless asked, as for the disk", async () => {
		const { call } = await setup();
		await call(replaceInNote, { path: "notes/Journal", changes: [{ old_text: "Second line.", new_text: "Second." }] });
		expect((await call(readNote, { path: "notes/Journal" })).blocks[1]).toBe("# Journal\n\nFirst line.\nSecond.\n");
		expect((await call(readNote, { path: "notes/Journal", include_frontmatter: true })).blocks[1]).toBe(
			"---\nstatus: draft\n---\n# Journal\n\nFirst line.\nSecond.\n",
		);
	});

	it("reports frontmatter in a staged version that is not valid YAML", async () => {
		const { call } = await setup();
		await call(writeNote, { path: "notes/Broken", content: "---\nkey: [unclosed\n---\nbody\n" });
		const r = await call(readFrontmatter, { path: "notes/Broken" });
		expect(r.isError).toBe(true);
		expect(text(r)).toMatch(/^The staged version of notes\/Broken\.md has frontmatter that is not valid YAML/);
	});
});

describe("submit_for_review", () => {
	it("with nothing staged, says so explicitly and is an error", async () => {
		const { call, reviews } = await setup();
		const r = await call(submitForReview, {});
		expect(r.isError).toBe(true);
		expect(text(r)).toMatch(/^Nothing staged — overlays are lost when the MCP restarts; re-stage the edits\./);
		expect(reviews.launched).toEqual([]);
	});

	it("saves the batch, empties staging, starts the review process and returns the id", async () => {
		const { call, ctx, reviews } = await setup();
		await call(replaceInNote, { path: "notes/Plain", changes: [{ old_text: "alpha", new_text: "ALPHA" }] });
		await call(writeNote, { path: "notes/New", content: "new\n" });
		const r = await call(submitForReview, {});
		const id = /^Submitted for review as (r-[0-9a-z]{4}): 2 notes\. NOT applied yet/.exec(r.blocks[0] ?? "")?.[1];
		expect(id).toBeDefined();
		expect(r.blocks[0]).toContain("\n- notes/Plain.md\n- notes/New.md (new note)");
		expect(r.blocks[1]).toMatch(/The review page is open in the user's browser\..*do not try to open or confirm it yourself/);
		expect(r.blocks.join("")).not.toMatch(/http:/);
		expect(r.blocks[1]).toContain(
			`When the user confirms the review, a later notor-mcp response says so: then call get_review_result with review_id ${id}. Do not poll it in the meantime.`,
		);
		expect(r.blocks.join("")).not.toMatch(/ask the user how it went/);
		expect(reviews.launched).toEqual([id]);
		expect(reviews.pruned).toBe(1);
		expect(ctx.writes.staging.size).toBe(0);
		expect(ctx.writes.submitted.size).toBe(1);

		const review = await readReview(reviews.dir, id as string);
		expect(review).toMatchObject({
			version: 1,
			id,
			status: "pending",
			session: "s-test",
			vault: "test-vault",
			result: null,
			notes: [
				{ path: "notes/Plain.md", baseContent: "alpha\nbeta\ngamma\n", proposedContent: "ALPHA\nbeta\ngamma\n" },
				{ path: "notes/New.md", baseContent: null, baseHash: null, proposedContent: "new\n" },
			],
		});

		// After submit, read_note shows the disk again (with the review's warning), and a new edit starts a new batch.
		expect((await call(readNote, { path: "notes/Plain" })).blocks).toEqual([
			`[notor-mcp] ⚠ notes/Plain.md is in pending review ${id}: edits to it are refused until the user confirms or discards that review. list_staged shows it.`,
			"alpha\nbeta\ngamma\n",
		]);
		expect(text(await call(submitForReview, {}))).toMatch(/^Nothing staged/);
	});

	it("tells Claude how the user can open the review when its page did not start", async () => {
		const { call, reviews, ctx } = await setup();
		reviews.outcome = { status: "failed", error: "the review process ended (exit code 1) without serving the page" };
		await call(writeNote, { path: "notes/New", content: "x" });
		const r = await call(submitForReview, {});
		expect(r.isError).toBeUndefined();
		expect(r.blocks[1]).toMatch(/The review is saved, but its page did not start: the review process ended \(exit code 1\)/);
		expect(r.blocks[1]).toMatch(/Ask the user to open it by running: notor-mcp review r-[0-9a-z]{4}/);
		expect(r.blocks[1]).toMatch(/then call get_review_result with review_id r-[0-9a-z]{4}/);
		expect(ctx.writes.staging.size).toBe(0);
		expect(ctx.writes.submitted.size).toBe(1);
	});

	it("keeps everything staged when the review cannot be saved", async () => {
		const { call, ctx, reviews } = await setup();
		// A reviews folder that can be listed but not written to.
		await fs.mkdir(reviews.dir, { recursive: true });
		await fs.chmod(reviews.dir, 0o500);
		try {
			await call(writeNote, { path: "notes/New", content: "x" });
			const r = await call(submitForReview, {});
			expect(r.isError).toBe(true);
			expect(text(r)).toMatch(/^Nothing was submitted: the review could not be saved .* The edits are still staged, NOT applied\./);
			expect(staged(ctx, "notes/New.md")).toBe("x");
			expect(ctx.writes.submitted.size).toBe(0);
		} finally {
			await fs.chmod(reviews.dir, 0o700);
		}
	});

	it("refuses a write when the pending reviews cannot be checked, and stages nothing", async () => {
		const { call, ctx, dir, backend } = await setup();
		// A file where the reviews folder should be: it can't be listed.
		const blocked = path.join(dir, "blocked");
		await fs.writeFile(blocked, "");
		ctx.reviews = new RecordingReviewLauncher(path.join(blocked, "reviews"));
		const r = await call(writeNote, { path: "notes/New", content: "x" });
		expect(r.isError).toBe(true);
		expect(text(r)).toMatch(/^Nothing was staged or written\. notor-mcp could not check whether notes\/New\.md is in a pending review: ENOTDIR/);
		const a = await call(replaceInNote, { path: "ai/Approved", changes: [{ old_text: "approved", new_text: "x" }] });
		expect(text(a)).toMatch(/^Nothing was written\. notor-mcp could not check/);
		expect(ctx.writes.staging.size).toBe(0);
		expect(backend.writes).toEqual([]);
	});

	it("says where the page is when no browser is opened", async () => {
		const { call, reviews } = await setup();
		reviews.opensBrowser = false;
		await call(writeNote, { path: "notes/New", content: "x" });
		const r = await call(submitForReview, {});
		expect(r.blocks[1]).toMatch(/no browser was opened \(review\.openBrowser is false in the config\): its address is in .*\/reviews\/r-[0-9a-z]{4}\.serving\.json/);
	});
});

describe("list_staged", () => {
	it("says when nothing is staged and no review is waiting", async () => {
		const { call } = await setup();
		expect(await call(listStaged, {})).toEqual({
			blocks: ["Nothing is staged in this session.", "No submitted review is waiting for the user."],
		});
	});

	it("lists this session's overlays and every pending review of this vault, with the commands for the user", async () => {
		const { call, reviews } = await setup();
		await call(replaceInNote, { path: "notes/Plain", changes: [{ old_text: "alpha", new_text: "ALPHA" }] });
		await call(replaceInNote, { path: "notes/Plain", changes: [{ old_text: "beta", new_text: "BETA" }] });
		await call(writeNote, { path: "notes/New", content: "new\n" });
		const mine = /as (r-[0-9a-z]{4})/.exec((await call(submitForReview, {})).blocks[0] ?? "")?.[1] ?? "";
		await call(writeNote, { path: "notes/Later", content: "later\n" });
		await call(updateFrontmatter, { path: "notes/Journal", set: { status: "done" } });

		const draft = {
			version: 1 as const, status: "pending" as const, session: "s-other", vault: "test-vault", result: null,
			notes: [{ path: "notes/Other.md", baseContent: "x", baseHash: null, proposedContent: "y" }],
		};
		const theirs = await createReview(reviews.dir, { ...draft, createdAt: new Date(Date.now() - 2 * 86_400_000).toISOString() });
		const done = await createReview(reviews.dir, { ...draft, createdAt: new Date().toISOString() });
		await saveReview(reviews.dir, { ...done, status: "discarded", discarded: { at: "x", by: "page" } });
		await createReview(reviews.dir, { ...draft, createdAt: new Date().toISOString(), vault: "other-vault" });
		await claimServing(reviews.dir, theirs.id, { pid: process.pid, url: "http://127.0.0.1:1/r/secret/", startedAt: "x" });

		const r = await call(listStaged, {});
		expect(r.isError).toBeUndefined();
		expect(r.blocks[0]).toBe(
			"Staged in this session, NOT applied and not submitted: 2 notes\n- notes/Later.md (new note, 1 staged edit)\n- notes/Journal.md (1 staged edit)",
		);
		const mineReview = await readReview(reviews.dir, mine);
		expect(r.blocks[1]).toBe(
			"Submitted reviews waiting for the user (pending), from any session: 2 reviews. Their notes can't be edited until each is confirmed or discarded.\n" +
				`- ${theirs.id}: submitted ${theirs.createdAt} (2 days ago), page open (process ${process.pid}), 1 note\n    notes/Other.md\n` +
				`- ${mine}: submitted ${mineReview?.createdAt} (just now), by this session, page not open, 2 notes\n    notes/Plain.md\n    notes/New.md (new note)`,
		);
		expect(r.blocks[2]?.split("\n")).toEqual([
			"[notor-mcp] Staged edits are lost when the MCP restarts. Call submit_for_review to send them, or discard_staged to drop them.",
			"[notor-mcp] To open a review, the user runs: notor-mcp review <id>",
			"[notor-mcp] To discard one without opening it, the user runs: notor-mcp review --discard <id>",
			"[notor-mcp] Only the user opens, confirms or discards a review: do not run these commands yourself.",
			"[notor-mcp] 1 pending review for other vaults is not listed.",
		]);
		expect(r.blocks.join("\n")).not.toContain("secret");
	});

	it("names a review file it cannot read", async () => {
		const { call, reviews } = await setup();
		await fs.mkdir(reviews.dir, { recursive: true });
		await fs.writeFile(path.join(reviews.dir, "r-dead.json"), "{");
		const r = await call(listStaged, {});
		expect(r.blocks[1]).toMatch(/^Submitted reviews waiting for the user \(pending\), from any session: 0 reviews\..*\n- r-dead: could not be read \(.*not valid JSON/s);
	});
});

describe("discard_staged", () => {
	it("with nothing staged, says so", async () => {
		const { call } = await setup();
		const r = await call(discardStaged, {});
		expect(r).toEqual({ blocks: ["Nothing is staged in this session, so nothing was discarded. (Staged edits are also lost when the MCP restarts.)"] });
	});

	it("drops every overlay, writes nothing, and leaves submitted reviews alone", async () => {
		const { call, ctx, backend, reviews } = await setup();
		await call(writeNote, { path: "notes/Old", content: "old\n" });
		const id = /as (r-[0-9a-z]{4})/.exec((await call(submitForReview, {})).blocks[0] ?? "")?.[1] ?? "";
		await call(replaceInNote, { path: "notes/Plain", changes: [{ old_text: "alpha", new_text: "ALPHA" }] });
		await call(writeNote, { path: "notes/New", content: "new\n" });
		const r = await call(discardStaged, {});
		expect(r.blocks).toEqual([
			"Discarded the staged edits of 2 notes. They were never applied, and nothing in the vault changed.\n- notes/Plain.md\n- notes/New.md (new note)",
			"[notor-mcp] Read a note again before overwriting it with write_note.",
		]);
		expect(ctx.writes.staging.size).toBe(0);
		expect(backend.writes).toEqual([]);
		expect((await readReview(reviews.dir, id))?.status).toBe("pending");
		expect((await call(readNote, { path: "notes/Plain" })).blocks).toEqual(["alpha\nbeta\ngamma\n"]);
	});

	it("drops only the notes named, by path as written or in another case, and says which had nothing staged", async () => {
		const { call, ctx } = await setup();
		await call(replaceInNote, { path: "notes/Plain", changes: [{ old_text: "alpha", new_text: "ALPHA" }] });
		await call(writeNote, { path: "notes/New", content: "new\n" });
		await call(updateFrontmatter, { path: "notes/Journal", set: { status: "done" } });
		const r = await call(discardStaged, { paths: ["notes/plain", "notes/New.md", "notes/Nothing", "../x"] });
		expect(r.isError).toBeUndefined();
		expect(r.blocks[0]).toBe("Discarded the staged edits of 2 notes. They were never applied, and nothing in the vault changed.\n- notes/Plain.md\n- notes/New.md (new note)");
		expect(r.blocks[1]).toMatch(/^\[notor-mcp\] Not discarded: notes\/Nothing: nothing is staged for it\.\n\[notor-mcp\] Not discarded: \.\.\/x: .*\n\[notor-mcp\] Read a note again/);
		expect(ctx.writes.staging.list().map((o) => o.path)).toEqual(["notes/Journal.md"]);
	});

	it("is an error when none of the paths named had anything staged, or paths is empty", async () => {
		const { call, ctx } = await setup();
		await call(writeNote, { path: "notes/New", content: "new\n" });
		const r = await call(discardStaged, { paths: ["notes/Other"] });
		expect(r).toEqual({ blocks: ["Nothing was discarded.", "[notor-mcp] Not discarded: notes/Other: nothing is staged for it."], isError: true });
		expect((await call(discardStaged, { paths: [] })).isError).toBe(true);
		expect(ctx.writes.staging.size).toBe(1);
	});

	it("makes an overwrite need a fresh read, since the session last saw the staged text", async () => {
		const { call, disk } = await setup();
		await call(readNote, { path: "notes/Plain" });
		await call(replaceInNote, { path: "notes/Plain", changes: [{ old_text: "alpha", new_text: "ALPHA" }] });
		await call(discardStaged, {});
		const w = await call(writeNote, { path: "notes/Plain", content: "whole new\n" });
		expect(w.isError).toBe(true);
		expect(text(w)).toMatch(/read it/i);
		expect(await disk("notes/Plain.md")).toBe("alpha\nbeta\ngamma\n");
	});
});

describe("a note in a pending review", () => {
	/** A pending review from another session that holds these notes. */
	async function heldBy(reviewsDir: string, paths: string[]) {
		return createReview(reviewsDir, {
			version: 1, status: "pending", createdAt: "2026-12-30T09:00:00.000Z", session: "s-other", vault: "test-vault", result: null,
			notes: paths.map((p) => ({ path: p, baseContent: "x", baseHash: null, proposedContent: "y" })),
		});
	}

	it("refuses every write tool, from any session, with the reopen and discard commands, and stages nothing", async () => {
		const { call, ctx, reviews, backend } = await setup();
		const review = await heldBy(reviews.dir, ["notes/Plain.md", "notes/Journal.md", "notes/New.md"]);
		const attempts = [
			await call(replaceInNote, { path: "notes/plain", changes: [{ old_text: "alpha", new_text: "ALPHA" }] }),
			await call(updateFrontmatter, { path: "notes/Journal", set: { status: "done" } }),
			await call(writeNote, { path: "notes/new", content: "new\n" }),
		];
		for (const [r, p] of attempts.map((r, i) => [r, ["notes/Plain.md", "notes/Journal.md", "notes/new.md"][i]] as const)) {
			expect(r.isError).toBe(true);
			expect(r.blocks[0]).toBe(
				`Nothing was staged or written. Note ${p} is under review ${review.id} — ask the user to finish or discard it. ` +
					"Edits to it are refused, from any session, until that review is confirmed or discarded.",
			);
			expect(r.blocks[1]?.split("\n")).toEqual([
				`[notor-mcp] Review ${review.id}'s page is not open.`,
				`[notor-mcp] To open it, the user runs: notor-mcp review ${review.id}`,
				`[notor-mcp] To discard it, the user runs: notor-mcp review --discard ${review.id}`,
				"[notor-mcp] Only the user opens, confirms or discards a review: do not run these commands yourself.",
			]);
		}
		expect(ctx.writes.staging.size).toBe(0);
		expect(backend.writes).toEqual([]);
	});

	it("refuses an approved write too, says when the page is open, and lets go once the review is discarded", async () => {
		const { call, reviews, disk } = await setup();
		const review = await heldBy(reviews.dir, ["ai/Approved.md"]);
		await claimServing(reviews.dir, review.id, { pid: process.pid, url: "http://127.0.0.1:1/r/secret/", startedAt: "x" });
		const r = await call(replaceInNote, { path: "ai/Approved", changes: [{ old_text: "approved", new_text: "changed" }] });
		expect(r.isError).toBe(true);
		expect(r.blocks[0]).toMatch(new RegExp(`^Nothing was written\\. Note ai/Approved\\.md is under review ${review.id}`));
		expect(r.blocks[1]).toContain(`Review ${review.id}'s page is open in the user's browser (review process ${process.pid}).`);
		expect(r.blocks.join("\n")).not.toContain("secret");
		expect(await disk("ai/Approved.md")).toBe("approved\n");

		await saveReview(reviews.dir, { ...review, status: "discarded", discarded: { at: "x", by: "command" } });
		const again = await call(replaceInNote, { path: "ai/Approved", changes: [{ old_text: "approved", new_text: "changed" }] });
		expect(again.isError).toBeUndefined();
		expect(await disk("ai/Approved.md")).toBe("changed\n");
	});

	it("refuses edits in the session that submitted the review", async () => {
		const { call } = await setup();
		await call(replaceInNote, { path: "notes/Plain", changes: [{ old_text: "alpha", new_text: "ALPHA" }] });
		const id = /as (r-[0-9a-z]{4})/.exec((await call(submitForReview, {})).blocks[0] ?? "")?.[1] ?? "";
		const r = await call(replaceInNote, { path: "notes/Plain", changes: [{ old_text: "beta", new_text: "BETA" }] });
		expect(r.isError).toBe(true);
		expect(r.blocks[0]).toContain(`is under review ${id}`);
	});

	it("names every review that holds the note", async () => {
		const { call, reviews } = await setup();
		const a = await heldBy(reviews.dir, ["notes/Plain.md"]);
		const b = await heldBy(reviews.dir, ["notes/plain.md"]);
		const r = await call(writeNote, { path: "notes/Plain", content: "x" });
		const ids = [a.id, b.id].sort().join(", ");
		expect(r.blocks[0]).toContain(`is under review ${ids} — ask the user to finish or discard it. Edits to it are refused, from any session, until those reviews are confirmed or discarded.`);
		expect(r.blocks[1]?.match(/To discard it/g)).toHaveLength(2);
	});

	it("warns on read_note (staged or raw) and read_frontmatter, in a block of its own before the text", async () => {
		const { call, reviews } = await setup();
		const review = await heldBy(reviews.dir, ["notes/Journal.md"]);
		const warning = `[notor-mcp] ⚠ notes/Journal.md is in pending review ${review.id}: edits to it are refused until the user confirms or discards that review. list_staged shows it.`;
		expect((await call(readNote, { path: "notes/Journal" })).blocks).toEqual([warning, "# Journal\n\nFirst line.\nSecond line.\n"]);
		expect((await call(readNote, { path: "notes/Journal", raw: true })).blocks[0]).toBe(warning);
		const fm = await call(readFrontmatter, { path: "notes/Journal" });
		expect(fm.blocks[0]).toBe(warning);
		expect(JSON.parse(fm.blocks[1] ?? "")).toEqual({ status: "draft" });
		expect((await call(readNote, { path: "notes/Plain" })).blocks).toEqual(["alpha\nbeta\ngamma\n"]);
	});

	it("refuses to submit a batch with a note another review holds, and keeps everything staged", async () => {
		const { call, ctx, reviews } = await setup();
		await call(replaceInNote, { path: "notes/Plain", changes: [{ old_text: "alpha", new_text: "ALPHA" }] });
		await call(writeNote, { path: "notes/New", content: "new\n" });
		// Another session submits Plain after this one staged it.
		const other = await heldBy(reviews.dir, ["notes/Plain.md"]);
		const r = await call(submitForReview, {});
		expect(r.isError).toBe(true);
		expect(r.blocks[0]).toBe(
			`Nothing was submitted: a note in this batch is under review already, and a note can be in only one pending review.\n- notes/Plain.md: under review ${other.id}`,
		);
		expect(r.blocks[1]).toMatch(/Everything is still staged, NOT applied\. Either drop the staged edits of these notes with discard_staged/);
		expect(ctx.writes.staging.size).toBe(2);
		expect(reviews.launched).toEqual([]);

		await call(discardStaged, { paths: ["notes/Plain"] });
		const ok = await call(submitForReview, {});
		expect(ok.blocks[0]).toMatch(/^Submitted for review as r-[0-9a-z]{4}: 1 note\./);
	});
});
