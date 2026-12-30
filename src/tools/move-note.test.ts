import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FakeVaultBackend } from "../backend/fake.js";
import { MemoryChangeLog } from "../change-log.js";
import { PathGate } from "../gate.js";
import { parsePrefix } from "../paths.js";
import { RecordingReviewLauncher } from "../review/launch.js";
import { createReview } from "../review/store.js";
import { newWriteState, runTool, type ToolContext, type ToolResult } from "./context.js";
import * as discardStaged from "./discard-staged.js";
import * as listStaged from "./list-staged.js";
import * as moveNote from "./move-note.js";
import { withAlias } from "./move-note.js";
import * as readNote from "./read-note.js";
import * as replaceInNote from "./replace-in-note.js";
import * as submitForReview from "./submit-for-review.js";
import { readReview } from "../review/store.js";
import * as writeNote from "./write-note.js";
import { SpliceError } from "./yaml-splice.js";

const FILES: Record<string, string> = {
	"ai/Plan.md": "# Plan\n\nThe plan.\n",
	"ai/Index.md": "See [[Plan]] and [[ai/Plan|the plan]].\n",
	"ai/sub/Other.md": "Other.\n",
	"notes/Journal.md": "Today: [[Plan#Steps]].\n",
	"notes/Elsewhere.md": "Not linked.\n",
	"shared/repo/Doc.md": "Linked from a repo: [[Plan]].\n",
	"ai/Aliased.md": "---\naliases: Old one\ntags: [a]\n---\nBody.\n",
	"ai/Listed.md": "---\naliases:\n  - First\n---\nBody.\n",
	"ai/Broken.md": "---\nkey: [unclosed\n---\nBody.\n",
	"ai/Weird.md": "---\naliases:\n  nested: map\n---\nBody.\n",
};

const dirs: string[] = [];
afterEach(async () => {
	for (const d of dirs.splice(0)) await fs.rm(d, { recursive: true, force: true });
});

async function setup(files: Record<string, string> = FILES) {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "notor-mcp-move-test-"));
	dirs.push(dir);
	const backend = new FakeVaultBackend({ files, symlinks: { shared: "/work/shared" } });
	const changeLog = new MemoryChangeLog();
	const log: string[] = [];
	const reviews = new RecordingReviewLauncher(path.join(dir, "reviews"));
	const ctx: ToolContext = {
		backend,
		gate: new PathGate({ autoApprovePaths: [parsePrefix("ai/")], excludePaths: [parsePrefix("shared/")] }, backend),
		log: (m) => log.push(m),
		writes: newWriteState(changeLog, async () => backend.autosave()),
		reviews,
	};
	const content = async (p: string) => (await backend.readNote(p))?.content;
	const call = <A>(tool: { name: string; run: (c: ToolContext, a: A) => Promise<ToolResult> }, args: A) =>
		runTool(ctx, tool.name, () => tool.run(ctx, args));
	const heldBy = (paths: string[]) =>
		createReview(reviews.dir, {
			version: 1, status: "pending", createdAt: "2026-12-30T09:00:00.000Z", session: "s-other", vault: "test-vault", result: null,
			notes: paths.map((p) => ({ path: p, baseContent: "x", baseHash: null, proposedContent: "y" })),
		});
	return { ctx, backend, changeLog, log, content, call, heldBy };
}

const text = (r: ToolResult) => r.blocks.join("\n");

describe("move_note: an approved move", () => {
	it("renames the note, rewrites the links to it everywhere, lists the visible notes and counts the excluded ones", async () => {
		const { call, backend, content, changeLog } = await setup();
		const r = await call(moveNote, { path: "ai/Plan", new_path: "ai/sub/Roadmap" });
		expect(r.isError).toBeUndefined();
		expect(r.blocks).toEqual([
			"Moved: ai/Plan.md → ai/sub/Roadmap.md.\n" +
				"Obsidian rewrote the links to it in 2 files:\n- ai/Index.md\n- notes/Journal.md\n" +
				"And in 1 file under excluded folders.",
		]);
		expect(backend.moves).toEqual([{ from: "ai/Plan.md", to: "ai/sub/Roadmap.md" }]);
		expect(await content("ai/Plan.md")).toBeUndefined();
		expect(await content("ai/sub/Roadmap.md")).toBe("# Plan\n\nThe plan.\n");
		expect(await content("ai/Index.md")).toBe("See [[Roadmap]] and [[Roadmap|the plan]].\n");
		expect(await content("notes/Journal.md")).toBe("Today: [[Roadmap#Steps]].\n");
		expect(await content("shared/repo/Doc.md")).toBe("Linked from a repo: [[Roadmap]].\n");
		expect(changeLog.entries).toEqual([
			{
				kind: "move", tool: "move_note", path: "ai/Plan.md", newPath: "ai/sub/Roadmap.md", content: "# Plan\n\nThe plan.\n",
				rewritten: ["ai/Index.md", "notes/Journal.md", "shared/repo/Doc.md"],
				realPaths: { "shared/repo/Doc.md": "/work/shared/repo/Doc.md" },
			},
		]);
	});

	it("says so when no other note links to it, and creates a missing folder", async () => {
		const { call, content } = await setup();
		const r = await call(moveNote, { path: "ai/sub/Other.md", new_path: "ai/new/deep/Other.md" });
		expect(r.blocks).toEqual(["Moved: ai/sub/Other.md → ai/new/deep/Other.md.\nNo other note's links had to change."]);
		expect(await content("ai/new/deep/Other.md")).toBe("Other.\n");
	});

	it("takes new_path literally, appending .md, and says which note a name resolved to", async () => {
		const { call, content } = await setup();
		const r = await call(moveNote, { path: "Other", new_path: "ai/Notes v1.2" });
		expect(r.blocks[0]).toMatch(/^Moved: ai\/sub\/Other\.md → ai\/Notes v1\.2\.md\./);
		expect(r.blocks[1]).toBe('[notor-mcp] "Other" is the note ai/sub/Other.md.');
		expect(await content("ai/Notes v1.2.md")).toBe("Other.\n");
	});

	it("moves the read record to the new path, so an overwrite there needs no fresh read", async () => {
		const { call, content } = await setup();
		await call(readNote, { path: "ai/sub/Other.md" });
		await call(moveNote, { path: "ai/sub/Other.md", new_path: "ai/Moved.md" });
		const w = await call(writeNote, { path: "ai/Moved.md", content: "Rewritten.\n" });
		expect(w.blocks[0]).toBe("Note updated: ai/Moved.md (11 characters)");
		expect(await content("ai/Moved.md")).toBe("Rewritten.\n");
	});

	it("says which links are unknown when Obsidian's confirmation was lost", async () => {
		const { call, backend, changeLog } = await setup();
		backend.loseNextMoveResult = true;
		const r = await call(moveNote, { path: "ai/Plan.md", new_path: "ai/Roadmap.md" });
		expect(r.blocks).toEqual([
			"Moved: ai/Plan.md → ai/Roadmap.md.\nObsidian did not confirm the move, and both paths show that it happened, so which links were rewritten is not known.",
		]);
		expect(changeLog.entries[0]).toMatchObject({ kind: "move", rewritten: null, realPaths: {} });
	});

	it("names rewritten notes that are staged in this session or held by a pending review", async () => {
		const { call, heldBy } = await setup();
		await call(replaceInNote, { path: "notes/Journal.md", changes: [{ old_text: "Today", new_text: "Yesterday" }] });
		const review = await heldBy(["ai/Index.md"]);
		const r = await call(moveNote, { path: "ai/Plan.md", new_path: "ai/Roadmap.md" });
		expect(r.isError).toBeUndefined();
		expect(r.blocks[1]).toBe(
			"[notor-mcp] notes/Journal.md has staged edits in this session, computed before the link rewrite; the review merges the two when its page opens.\n" +
				`[notor-mcp] ai/Index.md is in pending review ${review.id}: its page merges the link rewrite when it loads, and a page that is already open fails that note at Confirm (the user reopens it to merge).`,
		);
	});

	it("says that a canvas gets the new path shortly after, whichever list it is in", async () => {
		const { call, backend } = await setup();
		backend.moveNote = async () => ({ status: "moved", rewritten: ["ai/Board.canvas", "ai/Index.md"], unchanged: ["Other.canvas"] });
		const r = await call(moveNote, { path: "ai/Plan.md", new_path: "ai/Roadmap.md" });
		expect(r.blocks[0]).toBe("Moved: ai/Plan.md → ai/Roadmap.md.\nObsidian rewrote the links to it in 2 files:\n- ai/Board.canvas\n- ai/Index.md");
		expect(r.blocks[1]).toBe(
			"[notor-mcp] Obsidian puts the new path into 2 canvases that show the note shortly after the move returns: ai/Board.canvas, Other.canvas.",
		);
	});

	it("says when the change log could not be written, after the move", async () => {
		const { call, changeLog, content } = await setup();
		changeLog.failNext = new Error("disk full");
		const r = await call(moveNote, { path: "ai/sub/Other.md", new_path: "ai/Moved.md" });
		expect(await content("ai/Moved.md")).toBe("Other.\n");
		expect(r.blocks[1]).toMatch(/The move happened, but its change-log entry could not be written/);
	});
});

describe("move_note: refusals (nothing is moved)", () => {
	const refused = async (args: moveNote.MoveNoteArgs, message: string | RegExp, prepare?: (s: Awaited<ReturnType<typeof setup>>) => Promise<void> | void) => {
		const s = await setup();
		await prepare?.(s);
		const r = await s.call(moveNote, args);
		expect(r.isError).toBe(true);
		if (typeof message === "string") expect(text(r)).toBe(message);
		else expect(text(r)).toMatch(message);
		expect(s.backend.moves).toEqual([]);
		expect(s.changeLog.entries).toEqual([]);
	};

	it("a folder as the new path", async () => {
		await refused({ path: "ai/Plan.md", new_path: "ai/sub/" }, 'Nothing was moved. "ai/sub/" is a folder path. Give the full new path of the note, such as "ai/sub/Plan.md".');
		await refused({ path: "ai/Plan.md", new_path: "ai/sub" }, 'Nothing was moved. "ai/sub" is a folder. Give the full new path of the note, such as "ai/sub/Plan.md".');
	});

	it("a new path that exists, in any case, and the same path", async () => {
		await refused({ path: "ai/Plan.md", new_path: "AI/sub/other" }, /^Nothing was moved\. ai\/sub\/Other\.md already exists/);
		await refused({ path: "ai/Plan.md", new_path: "ai/Plan" }, "Nothing was moved. ai/Plan.md is already at that path.");
		await refused({ path: "ai/Plan.md", new_path: "ai/plan.md" }, /^Nothing was moved\. "ai\/plan\.md" differs from ai\/Plan\.md only in case/);
	});

	it("excluded and refused paths", async () => {
		await refused({ path: "ai/Plan.md", new_path: "shared/Plan.md" }, /^"shared\/Plan\.md" is under "shared\/".*Nothing was moved\.$/);
		await refused({ path: "shared/repo/Doc.md", new_path: "ai/Doc.md" }, /^"shared\/repo\/Doc\.md" is under "shared\/".*Nothing was moved\.$/);
		await refused({ path: "ai/Plan.md", new_path: "../Plan.md" }, /Nothing was moved\.$/);
		await refused({ path: "ai/Missing.md", new_path: "ai/Found.md" }, "Note not found: ai/Missing.md");
	});

	it("a note or a new path held by a pending review", async () => {
		await refused({ path: "ai/Plan.md", new_path: "ai/Roadmap.md" }, /^Nothing was moved\. Note ai\/Plan\.md is under review r-/, async (s) => {
			await s.heldBy(["ai/Plan.md"]);
		});
		await refused({ path: "ai/Plan.md", new_path: "ai/Roadmap.md" }, /^Nothing was moved\. Note ai\/Roadmap\.md is under review r-/, async (s) => {
			await s.heldBy(["ai/roadmap.md"]);
		});
	});

	it("a new path that a staged new note has, or that another staged move goes to", async () => {
		await refused({ path: "ai/Plan.md", new_path: "ai/Roadmap.md" }, "Nothing was moved. A staged new note in this session already has the path ai/Roadmap.md.", (s) => {
			s.ctx.writes.staging.stage("ai/Roadmap.md", null, "new\n");
		});
		await refused({ path: "ai/Plan.md", new_path: "ai/Roadmap.md" }, "Nothing was moved. A staged move of notes/Journal.md in this session already goes to ai/Roadmap.md.", async (s) => {
			await s.call(moveNote, { path: "notes/Journal.md", new_path: "ai/Roadmap.md" });
		});
	});

	it("the link setting off, with where to turn it on", async () => {
		await refused(
			{ path: "ai/Plan.md", new_path: "ai/Roadmap.md" },
			/^Nothing was moved\. Obsidian's "Automatically update internal links" is off.*Settings → Files and links → Automatically update internal links\.$/,
			(s) => { s.backend.linkUpdates = false; },
		);
	});

	it("add_alias on a note whose alias can't be written", async () => {
		await refused({ path: "ai/Broken.md", new_path: "ai/Fixed.md", add_alias: true }, /^Nothing was moved\. add_alias can't add "Broken" to ai\/Broken\.md: The note's frontmatter is not valid YAML/);
		await refused({ path: "ai/Weird.md", new_path: "ai/Normal.md", add_alias: true }, /^Nothing was moved\. add_alias can't add "Weird" to ai\/Weird\.md: The note's "aliases" property is neither a list nor a text/);
	});
});

describe("move_note: add_alias", () => {
	it("adds the old name to a note without frontmatter, as a second change-log line", async () => {
		const { call, content, changeLog } = await setup();
		const r = await call(moveNote, { path: "ai/sub/Other.md", new_path: "ai/Renamed.md", add_alias: true });
		expect(r.blocks[0]).toBe("Moved: ai/sub/Other.md → ai/Renamed.md.\nNo other note's links had to change.\nAlias: added \"Other\" to its aliases.");
		expect(await content("ai/Renamed.md")).toBe("---\naliases:\n  - Other\n---\nOther.\n");
		expect(changeLog.entries.map((e) => ("kind" in e ? "move" : e.tool))).toEqual(["move", "move_note"]);
	});

	it("turns a text alias into a list and leaves the other properties alone", async () => {
		const { call, content } = await setup();
		await call(moveNote, { path: "ai/Aliased.md", new_path: "ai/New name.md", add_alias: true });
		expect(await content("ai/New name.md")).toBe("---\naliases:\n  - Old one\n  - Aliased\ntags: [a]\n---\nBody.\n");
	});

	it("says when it is already there, and when the name did not change", async () => {
		const { call, content } = await setup({ ...FILES, "ai/First.md": "---\naliases:\n  - First\n---\nBody.\n" });
		const r1 = await call(moveNote, { path: "ai/First.md", new_path: "ai/Second.md", add_alias: true });
		expect(r1.blocks[0]).toMatch(/\nAlias: already there \("First" is in its aliases\)\.$/);
		expect(await content("ai/Second.md")).toBe("---\naliases:\n  - First\n---\nBody.\n");
		const r2 = await call(moveNote, { path: "ai/Listed.md", new_path: "ai/sub/Listed.md", add_alias: true });
		expect(r2.blocks[0]).toMatch(/\nAlias: not needed \(the name did not change\)\.$/);
	});

	it("reports a failed alias separately when the note changed after the move", async () => {
		const { call, backend, content } = await setup();
		backend.beforeApply = (p) => backend.write(p, "---\nbad: [\n---\n");
		const r = await call(moveNote, { path: "ai/sub/Other.md", new_path: "ai/Renamed.md", add_alias: true });
		expect(r.isError).toBeUndefined();
		expect(r.blocks[0]).toMatch(/^Moved: ai\/sub\/Other\.md → ai\/Renamed\.md\.\n.*\nAlias: failed: .*The note was moved; add the alias with update_frontmatter if it is still wanted\.$/s);
		expect(await content("ai/sub/Other.md")).toBeUndefined();
	});
});

describe("withAlias", () => {
	it("appends to a list, makes a list of a text, and leaves a name that is there", () => {
		expect(withAlias("---\naliases: [a, b]\n---\n", "c")).toBe("---\naliases:\n  - a\n  - b\n  - c\n---\n");
		expect(withAlias("---\naliases: a\n---\n", "c")).toBe("---\naliases:\n  - a\n  - c\n---\n");
		expect(withAlias("---\naliases:\n---\n", "c")).toBe("---\naliases:\n  - c\n---\n");
		expect(withAlias("---\naliases: [a, c]\n---\n", "c")).toBeNull();
	});

	it("refuses a BOM, a broken block, and an alias value that is neither", () => {
		expect(() => withAlias("\uFEFF---\nx: 1\n---\n", "c")).toThrow(SpliceError);
		expect(() => withAlias("---\nx: [\n---\n", "c")).toThrow(SpliceError);
		expect(() => withAlias("---\naliases: 3\n---\n", "c")).toThrow(/neither a list nor a text/);
	});
});

describe("move_note: staged moves", () => {
	it("stages a move of a note outside autoApprovePaths: nothing moves, and the note keeps its old path", async () => {
		const { call, backend, changeLog } = await setup();
		const r = await call(moveNote, { path: "notes/Journal.md", new_path: "notes/2026/Journal.md" });
		expect(r.isError).toBeUndefined();
		expect(r.blocks).toEqual([
			"NOT applied — call submit_for_review. Staged a move of notes/Journal.md to notes/2026/Journal.md. " +
				"Nothing was moved: notes/Journal.md is outside the folders where moves apply at once (autoApprovePaths), so the user reviews it first. " +
				"Until the user confirms it, the note stays at notes/Journal.md: use that path for it.",
		]);
		expect(backend.moves).toEqual([]);
		expect(changeLog.entries).toEqual([]);
		expect((await call(listStaged, {})).blocks[0]).toBe(
			"Staged in this session, NOT applied and not submitted: 1 note\n- notes/Journal.md (move to notes/2026/Journal.md)",
		);
		const read = await call(readNote, { path: "notes/Journal.md" });
		expect(read.blocks[0]).toBe(
			"[notor-mcp] ⚠ notes/Journal.md has a staged move to notes/2026/Journal.md, NOT yet applied: until the user confirms it, the note is at notes/Journal.md. Its text has no staged edits.",
		);
		expect(read.blocks[1]).toBe("Today: [[Plan#Steps]].\n");
	});

	it("refuses a read or a write that names the new path, and points at the old one", async () => {
		const { call } = await setup();
		await call(moveNote, { path: "notes/Journal.md", new_path: "notes/Moved.md" });
		const read = await call(readNote, { path: "notes/Moved.md" });
		expect(read).toEqual({
			isError: true,
			blocks: ["Note not found: notes/Moved.md is the new path of a staged move of notes/Journal.md, NOT yet applied. Until the user confirms it, the note is at notes/Journal.md: read it there."],
		});
		const write = await call(writeNote, { path: "notes/Moved.md", content: "x" });
		expect(write.blocks[0]).toBe(
			"Nothing was staged or written. notes/Moved.md is the new path of a staged move of notes/Journal.md, NOT yet applied: until the user confirms it, the note is at notes/Journal.md. Use that path for it.",
		);
	});

	it("stages a move out of an approved folder, and says which path is outside", async () => {
		const { call, backend } = await setup();
		const r = await call(moveNote, { path: "ai/Plan.md", new_path: "notes/Plan.md", add_alias: true });
		expect(r.blocks[0]).toMatch(/^NOT applied — call submit_for_review\. Staged a move of ai\/Plan\.md to notes\/Plan\.md\. Nothing was moved: notes\/Plan\.md is outside/);
		expect(backend.moves).toEqual([]);
		// The same name: no alias to add.
		expect(text(r)).not.toMatch(/aliases/);
	});

	it("stages an approved move of a note with staged edits, together with them, and stages later edits to it", async () => {
		const { call, ctx, backend, content } = await setup();
		ctx.writes.staging.stage("ai/Plan.md", "# Plan\n\nThe plan.\n", "# Plan\n\nA better plan.\n");
		const r = await call(moveNote, { path: "ai/Plan.md", new_path: "ai/Roadmap.md", add_alias: true });
		expect(r.blocks[0]).toBe(
			'NOT applied — call submit_for_review. Staged a move of ai/Plan.md to ai/Roadmap.md, adding "Plan" to its aliases. It also has 1 staged edit. ' +
				"Nothing was moved: ai/Plan.md has staged edits, so its move waits for the user's review with them. Until the user confirms it, the note stays at ai/Plan.md: use that path for it.",
		);
		const edit = await call(replaceInNote, { path: "ai/Plan.md", changes: [{ old_text: "A better plan.", new_text: "The best plan." }] });
		expect(edit.blocks[0]).toMatch(/^NOT applied — call submit_for_review\. Staged 1 replacement for ai\/Plan\.md \(2 staged edits in all, and a staged move to ai\/Roadmap\.md\)\. Nothing was written to the vault: ai\/Plan\.md has a staged move, so every edit to it waits for the user's review too\./);
		expect(await content("ai/Plan.md")).toBe("# Plan\n\nThe plan.\n");
		expect(backend.moves).toEqual([]);
		expect(ctx.writes.staging.get("ai/Plan.md")).toMatchObject({ proposedContent: "# Plan\n\nThe best plan.\n", move: { to: "ai/Roadmap.md", addAlias: true } });
	});

	it("replaces the new path on a second move, and drops the move on a move back", async () => {
		const { call, ctx } = await setup();
		await call(moveNote, { path: "ai/sub/Other.md", new_path: "notes/Other.md" });
		const again = await call(moveNote, { path: "ai/sub/Other.md", new_path: "ai/Other.md" });
		expect(again.blocks[0]).toMatch(/Nothing was moved: ai\/sub\/Other\.md already had a staged move, so the new one waits for the user's review too\./);
		await call(moveNote, { path: "ai/sub/Other.md", new_path: "ai/sub/Other.md" });
		await call(moveNote, { path: "notes/Elsewhere.md", new_path: "notes/Gone.md" });
		expect((await call(discardStaged, { paths: ["notes/Elsewhere.md"] })).blocks[0]).toMatch(/\n- notes\/Elsewhere\.md \(and its staged move to notes\/Gone\.md\)$/);
		await call(moveNote, { path: "notes/Journal.md", new_path: "notes/A.md" });
		await call(moveNote, { path: "notes/Journal.md", new_path: "notes/B.md" });
		expect(ctx.writes.staging.get("notes/Journal.md")?.move).toEqual({ to: "notes/B.md", addAlias: false });
		const back = await call(moveNote, { path: "notes/Journal.md", new_path: "notes/Journal.md" });
		expect(back.blocks[0]).toBe("Dropped the staged move of notes/Journal.md: it stays at notes/Journal.md. Nothing is staged for it any more. Nothing was written to the vault.");
		expect(ctx.writes.staging.size).toBe(0);

		await call(replaceInNote, { path: "notes/Journal.md", changes: [{ old_text: "Today", new_text: "Yesterday" }] });
		await call(moveNote, { path: "notes/Journal.md", new_path: "notes/C.md" });
		const back2 = await call(moveNote, { path: "notes/Journal.md", new_path: "notes/Journal" });
		expect(back2.blocks[0]).toMatch(/Its staged edits are still staged, NOT applied\./);
		expect(ctx.writes.staging.get("notes/Journal.md")).toMatchObject({ proposedContent: "Yesterday: [[Plan#Steps]].\n" });
		expect(ctx.writes.staging.get("notes/Journal.md")?.move).toBeUndefined();
	});

	it("gives a staged new note its new path instead of moving anything", async () => {
		const { call, ctx, backend } = await setup();
		await call(writeNote, { path: "notes/Draft.md", content: "draft\n" });
		const r = await call(moveNote, { path: "notes/Draft.md", new_path: "notes/Final.md", add_alias: true });
		expect(r.blocks).toEqual([
			"NOT applied — call submit_for_review. The staged new note notes/Draft.md is now staged at notes/Final.md instead. Nothing was written to the vault.",
			"[notor-mcp] add_alias does nothing for a new note: it has no old name anyone links to.",
		]);
		expect(ctx.writes.staging.get("notes/Final.md")).toMatchObject({ baseContent: null, proposedContent: "draft\n" });
		expect(ctx.writes.staging.get("notes/Draft.md")).toBeUndefined();
		expect(backend.moves).toEqual([]);
	});

	it("refuses a staged move whose alias could not be written, staging nothing", async () => {
		const { call, ctx } = await setup({ ...FILES, "notes/Broken.md": "---\nx: [\n---\n" });
		const r = await call(moveNote, { path: "notes/Broken.md", new_path: "notes/Fixed.md", add_alias: true });
		expect(r.isError).toBe(true);
		expect(text(r)).toMatch(/^Nothing was staged\. add_alias can't add "Broken" to notes\/Broken\.md/);
		expect(ctx.writes.staging.size).toBe(0);
	});

	it("refuses a staged move whose note or new path a pending review holds", async () => {
		const { call, heldBy, ctx } = await setup();
		await heldBy(["notes/Taken.md"]);
		const r = await call(moveNote, { path: "notes/Journal.md", new_path: "notes/Taken.md" });
		expect(text(r)).toMatch(/^Nothing was staged or moved\. Note notes\/Taken\.md is under review r-/);
		expect(ctx.writes.staging.size).toBe(0);
	});

	it("submits the move in the review file; the pending review then holds both paths", async () => {
		const { call, ctx } = await setup();
		await call(moveNote, { path: "notes/Journal.md", new_path: "notes/2026/Journal.md", add_alias: true });
		const r = await call(submitForReview, {});
		const id = /as (r-[0-9a-z]+)/.exec(r.blocks[0] ?? "")?.[1] ?? "";
		expect(r.blocks[0]).toMatch(/\n- notes\/Journal\.md \(move to notes\/2026\/Journal\.md\)$/);
		const review = await readReview(ctx.reviews.dir, id);
		expect(review?.notes).toEqual([
			{ path: "notes/Journal.md", baseContent: "Today: [[Plan#Steps]].\n", baseHash: expect.any(String), proposedContent: "Today: [[Plan#Steps]].\n", move: { to: "notes/2026/Journal.md", addAlias: false } },
		]);
		const create = await call(writeNote, { path: "notes/2026/Journal.md", content: "x" });
		expect(text(create)).toMatch(/^Nothing was staged or written\. Note notes\/2026\/Journal\.md is under review r-/);
	});
});
