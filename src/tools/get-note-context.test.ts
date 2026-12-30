import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeVaultBackend } from "../backend/fake.js";
import { MemoryChangeLog } from "../change-log.js";
import { loadConfig } from "../config.js";
import { PathGate } from "../gate.js";
import { parsePrefix } from "../paths.js";
import { findRepoRoot, matchRepoKey } from "../repo.js";
import { RecordingReviewLauncher } from "../review/launch.js";
import { newWriteState, runTool, type ToolContext } from "./context.js";
import * as getNoteContext from "./get-note-context.js";

// A main checkout with a `.git` folder, a linked worktree (a `.git` file pointing at
// `.git/worktrees/wt`, whose `commondir` points back), a submodule-like `.git` file
// with no `commondir`, and a plain folder, all in a real temp folder.
let base: string;
beforeEach(async () => {
	base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "notor-mcp-context-test-")));
	const w = (p: string, text: string) => fs.mkdir(path.dirname(path.join(base, p)), { recursive: true }).then(() => fs.writeFile(path.join(base, p), text));
	await fs.mkdir(path.join(base, "work/app/.git/worktrees/wt"), { recursive: true });
	await fs.mkdir(path.join(base, "work/app/src/deep"), { recursive: true });
	await w("work/app/.git/worktrees/wt/commondir", "../..\n");
	await w("work/app-wt/.git", `gitdir: ${path.join(base, "work/app/.git/worktrees/wt")}\n`);
	await fs.mkdir(path.join(base, "work/app-wt/src"), { recursive: true });
	await fs.mkdir(path.join(base, "work/mods/.git/modules/sub"), { recursive: true });
	await w("work/mods/sub/.git", "gitdir: ../.git/modules/sub\n");
	await fs.mkdir(path.join(base, "work/other/.git"), { recursive: true });
	await fs.mkdir(path.join(base, "plain/folder"), { recursive: true });
	await fs.symlink(path.join(base, "work"), path.join(base, "work-link"));
});
afterEach(async () => {
	await fs.rm(base, { recursive: true, force: true });
});

describe("findRepoRoot", () => {
	it("finds the main root from a subfolder, from a linked worktree, and from a submodule; a plain folder is itself", async () => {
		expect(await findRepoRoot(path.join(base, "work/app/src/deep"))).toEqual({ root: path.join(base, "work/app"), worktree: null, inGit: true });
		expect(await findRepoRoot(path.join(base, "work/app-wt/src"))).toEqual({ root: path.join(base, "work/app"), worktree: path.join(base, "work/app-wt"), inGit: true });
		// No commondir: the gitdir is the common dir, and it is not named .git.
		expect(await findRepoRoot(path.join(base, "work/mods/sub"))).toEqual({ root: path.join(base, "work/mods/sub"), worktree: null, inGit: true });
		expect(await findRepoRoot(path.join(base, "plain/folder"))).toEqual({ root: path.join(base, "plain/folder"), worktree: null, inGit: false });
	});
});

describe("matchRepoKey", () => {
	it("matches the root or an ancestor by whole segments, through symlinks, and the longest wins", async () => {
		const real = (p: string) => fs.realpath(p).catch(() => p);
		const root = path.join(base, "work/app");
		expect(await matchRepoKey(root, [path.join(base, "work"), path.join(base, "work-link/app")], real)).toBe(path.join(base, "work-link/app"));
		expect(await matchRepoKey(root, [path.join(base, "work/ap"), path.join(base, "nothing")], real)).toBeNull();
		expect(await matchRepoKey(path.join(base, "work/other"), [path.join(base, "work")], real)).toBe(path.join(base, "work"));
	});
});

function context(repoNotes: Record<string, string[]>, cwd = path.join(base, "plain/folder")) {
	const backend = new FakeVaultBackend({
		files: {
			"ai/app/Design.md": "d", "ai/app/Old.md": "o", "ai/app/pic.png": "p", "ai/app/sub/Deep.md": "x",
			"ai/App note.md": "n", "notes/Journal.md": "j", "shared/repo/Doc.md": "s",
		},
		mtimes: { "ai/app/Design.md": Date.UTC(2026, 11, 30), "ai/app/Old.md": Date.UTC(2025, 0, 1), "ai/app/sub/Deep.md": Date.UTC(2026, 5, 1) },
	});
	const ctx: ToolContext = {
		backend,
		gate: new PathGate({ autoApprovePaths: [parsePrefix("ai/")], excludePaths: [parsePrefix("shared/")] }, backend),
		log: () => {},
		writes: newWriteState(new MemoryChangeLog(), async () => {}),
		reviews: new RecordingReviewLauncher(),
		repoNotes,
		cwd: () => cwd,
	};
	return (args: getNoteContext.Args) => runTool(ctx, getNoteContext.name, () => getNoteContext.run(ctx, args));
}

describe("get_note_context", () => {
	it("maps a worktree like its main checkout and describes each entry: a folder with its newest notes, notes, an excluded path, a missing note", async () => {
		const call = context({
			[path.join(base, "work/app")]: ["ai/app/", "ai/App note.md", "notes/Journal", "shared/repo/", "ai/New idea.md"],
		});
		const r = await call({ cwd: path.join(base, "work/app-wt/src") });
		expect(r.isError).toBeUndefined();
		expect(r.blocks).toEqual([
			`${path.join(base, "work/app-wt")} (a worktree of ${path.join(base, "work/app")}) maps to these vault notes, through "${path.join(base, "work/app")}" in repoNotes:\n` +
				"- ai/app/ (folder): writes apply at once. Its notes, most recently modified first:\n" +
				"  - ai/app/Design.md (modified 2026-12-30)\n  - ai/app/sub/Deep.md (modified 2026-06-01)\n  - ai/app/Old.md (modified 2025-01-01)\n" +
				"- ai/App note.md (note): writes apply at once\n" +
				"- notes/Journal.md (note): writes are staged for the user's review\n" +
				"- shared/repo/ (folder): excluded (excludePaths), notor-mcp leaves it alone\n" +
				"- ai/New idea.md (note, does not exist yet): writes apply at once",
		]);
	});

	it("takes a folder named without a slash as a folder, and a workspace key covers the repos inside it", async () => {
		const call = context({ [path.join(base, "work")]: ["ai/app"] });
		const r = await call({ cwd: path.join(base, "work/other") });
		expect(r.blocks[0]).toMatch(/through ".*\/work" in repoNotes:\n- ai\/app\/ \(folder\): writes apply at once\. Its notes/);
	});

	it("says there is no mapping, and not to guess or edit the config", async () => {
		const call = context({ [path.join(base, "work/other")]: ["ai/x.md"] });
		const r = await call({ cwd: path.join(base, "work/app") });
		expect(r.blocks).toEqual([
			`No mapping for ${path.join(base, "work/app")}: no note is mapped to this repository. Ask the user which note to update; don't guess.`,
			`[notor-mcp] The mapping is "repoNotes" in the notor-mcp config. Don't edit the config yourself: ask the user.`,
		]);
	});

	it("uses the server's working directory when no cwd is given, and says so", async () => {
		const call = context({ [path.join(base, "plain")]: ["notes/Journal.md"] });
		const r = await call({});
		expect(r.blocks[0]).toMatch(/plain\/folder \(not in a git repository\) maps to these vault notes/);
		expect(r.blocks[1]).toMatch(/^\[notor-mcp\] No cwd was given, so the notor-mcp server's working directory was used: .*plain\/folder\. Pass yours as cwd\.$/);
	});

	it("refuses a relative or missing cwd", async () => {
		const call = context({});
		expect((await call({ cwd: "src" })).isError).toBe(true);
		expect((await call({ cwd: path.join(base, "nope") })).blocks[0]).toBe(`The folder ${path.join(base, "nope")} does not exist.`);
	});

	it("caps the folders' note lists and points at list_vault", async () => {
		const many: Record<string, string> = {};
		for (let i = 0; i < 400; i++) many[`ai/big/Note ${String(i).padStart(3, "0")} with a fairly long name to fill the list.md`] = "x";
		const backend = new FakeVaultBackend({ files: many });
		const ctx: ToolContext = {
			backend, gate: new PathGate({ autoApprovePaths: [parsePrefix("ai/")], excludePaths: [] }, backend), log: () => {},
			writes: newWriteState(new MemoryChangeLog(), async () => {}), reviews: new RecordingReviewLauncher(),
			repoNotes: { [path.join(base, "plain")]: ["ai/big/"] },
		};
		const r = await runTool(ctx, getNoteContext.name, () => getNoteContext.run(ctx, { cwd: path.join(base, "plain") }));
		expect((r.blocks[0] ?? "").length).toBeLessThan(getNoteContext.CONTEXT_LIST_CHARS + 500);
		expect(r.blocks[0]).toMatch(/\n {2}\(\d+ more: list_vault with path "ai\/big" and recursive true lists them\)$/);
	});
});

describe("repoNotes in the config", () => {
	it("refuses a mapped path that the gate would refuse", async () => {
		const file = path.join(base, "config.json");
		await fs.writeFile(file, JSON.stringify({ vault: "v", repoNotes: { "/srv/x": ["ai/ok.md", "../outside.md"] } }));
		await expect(loadConfig(file)).rejects.toThrow(/"repoNotes\["\/srv\/x"\]\[1\]": .*\.\./);
		await fs.writeFile(file, JSON.stringify({ vault: "v", repoNotes: { "/srv/x": [".obsidian/app.json"] } }));
		await expect(loadConfig(file)).rejects.toThrow(/repoNotes/);
		await fs.writeFile(file, JSON.stringify({ vault: "v", repoNotes: { "/srv/x": ["ai/app/", "ai/Note.md"] } }));
		expect((await loadConfig(file)).repoNotes).toEqual({ "/srv/x": ["ai/app/", "ai/Note.md"] });
	});
});
