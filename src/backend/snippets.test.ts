import { promises as fs } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { guardEdit, type EditorView } from "./guard.js";
import { APPLY, CREATE, fillSnippet, LINK_SETTING, MOVE, MOVE_STATE } from "./snippets.js";

// The write snippets are code that runs inside Obsidian. These tests run the very same
// strings against a stand-in `app` that has the few methods they call, so their logic
// is checked without Obsidian. What Obsidian itself does with the calls is for the
// smoke test against the real CLI.

const require = createRequire(import.meta.url);

interface MockView extends EditorView {
	path: string;
	viewType?: string;
}

class MockApp {
	files = new Map<string, string>();
	folders = new Set<string>();
	views: MockView[] = [];
	processCalls = 0;
	/** Runs inside `vault.process`, after the file was read and before the callback. */
	duringProcess: (() => void) | null = null;

	private entry(p: string) {
		if (this.files.has(p)) return { path: p };
		if (this.folders.has(p)) return { path: p, children: [] };
		return null;
	}

	readonly vault = {
		getAbstractFileByPath: (p: string) => this.entry(p),
		getAbstractFileByPathInsensitive: (p: string) => {
			const wanted = p.toLowerCase();
			for (const f of [...this.files.keys(), ...this.folders]) if (f.toLowerCase() === wanted) return this.entry(f);
			return null;
		},
		process: async (file: { path: string }, fn: (cur: string) => string) => {
			this.processCalls++;
			this.duringProcess?.();
			const cur = this.files.get(file.path) ?? "";
			const out = fn(cur);
			if (out !== cur) this.files.set(file.path, out);
			return out;
		},
		create: async (p: string, content: string) => {
			if (this.vault.getAbstractFileByPathInsensitive(p)) throw new Error("File already exists.");
			this.files.set(p, content);
		},
		createFolder: async (p: string) => {
			for (let f = p; f !== ""; f = f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : "") this.folders.add(f);
		},
	};

	readonly workspace = {
		iterateAllLeaves: (cb: (leaf: { view: unknown }) => void) => {
			for (const v of this.views) {
				// A live object, as Obsidian's views are: `dirty` is read when the guard runs.
				const view: Record<string, unknown> = {
					file: { path: v.path },
					getViewType: () => v.viewType ?? "markdown",
					getViewData: () => v.buffer,
				};
				if (v.dirty !== undefined) Object.defineProperty(view, "dirty", { get: () => v.dirty, enumerable: true });
				cb({ view });
			}
			cb({ view: { getViewType: () => "empty" } });
		},
	};
}

let dir: string;
beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "notor-mcp-snippet-test-"));
});
afterEach(async () => {
	await fs.rm(dir, { recursive: true, force: true });
});

async function run(snippet: string, app: MockApp, notePath: string, input: unknown) {
	const inputFile = path.join(dir, "in.json");
	const out = path.join(dir, "out.json");
	await fs.writeFile(inputFile, JSON.stringify(input));
	const code = fillSnippet(snippet, { out, input: inputFile, path: notePath });
	const evaluate = new Function("app", "require", "Buffer", `return ${code}`) as (...a: unknown[]) => Promise<unknown>;
	const returned = await evaluate(app, require, Buffer);
	const envelope = JSON.parse(await fs.readFile(out, "utf8")) as Record<string, unknown>;
	const inputLeft = await fs.access(inputFile).then(() => true, () => false);
	return { envelope, returned, inputLeft };
}

const SEED = "line 1\nline 2\nline 3\nline 4\nline 5\n";

describe("APPLY", () => {
	it("writes when the base still matches and nothing is open", async () => {
		const app = new MockApp();
		app.files.set("ai/n.md", SEED);
		const r = await run(APPLY, app, "ai/n.md", { base: SEED, next: "new\n" });
		expect(r.envelope).toEqual({ ok: true });
		expect(r.returned).toBe("done");
		expect(app.files.get("ai/n.md")).toBe("new\n");
		expect(r.inputLeft).toBe(false);
	});

	it("leaves the file alone and says stale when the base no longer matches", async () => {
		const app = new MockApp();
		app.files.set("ai/n.md", "changed\n");
		const r = await run(APPLY, app, "ai/n.md", { base: SEED, next: "new\n" });
		expect(r.envelope).toEqual({ ok: false, error: "stale" });
		expect(app.files.get("ai/n.md")).toBe("changed\n");
	});

	it("says not-found for a missing note and for a folder", async () => {
		const app = new MockApp();
		app.folders.add("ai");
		expect((await run(APPLY, app, "ai/n.md", { base: "", next: "x" })).envelope).toEqual({ ok: false, error: "not-found" });
		expect((await run(APPLY, app, "ai", { base: "", next: "x" })).envelope).toEqual({ ok: false, error: "not-found" });
	});

	it("refuses up front, without calling process, when the edit lands on unsaved typing", async () => {
		const app = new MockApp();
		app.files.set("ai/n.md", SEED);
		app.views.push({ path: "ai/n.md", buffer: SEED.replace("line 2", "line 2 TYPED"), dirty: true });
		const r = await run(APPLY, app, "ai/n.md", { base: SEED, next: SEED.replace("line 3", "LINE 3") });
		expect(r.envelope).toEqual({ ok: false, error: "open-and-dirty", reason: "overlap" });
		expect(app.processCalls).toBe(0);
		expect(app.files.get("ai/n.md")).toBe(SEED);
	});

	it("checks again inside the callback: typing that starts after the first check is caught", async () => {
		const app = new MockApp();
		app.files.set("ai/n.md", SEED);
		const view: MockView = { path: "ai/n.md", buffer: SEED, dirty: false };
		app.views.push(view);
		app.duringProcess = () => {
			view.buffer = SEED.replace("line 4", "line 4 TYPED");
			view.dirty = true;
		};
		const r = await run(APPLY, app, "ai/n.md", { base: SEED, next: SEED.replace("line 4", "LINE 4") });
		expect(r.envelope).toEqual({ ok: false, error: "open-and-dirty", reason: "overlap" });
		expect(app.files.get("ai/n.md")).toBe(SEED);
	});

	it("only looks at markdown views of this note", async () => {
		const app = new MockApp();
		app.files.set("ai/n.md", SEED);
		app.views.push({ path: "ai/other.md", buffer: "typed", dirty: true });
		app.views.push({ path: "ai/n.md", buffer: "typed", dirty: true, viewType: "canvas" });
		expect((await run(APPLY, app, "ai/n.md", { base: SEED, next: "new\n" })).envelope).toEqual({ ok: true });
	});

	it("reports a missing dirty flag on every outcome", async () => {
		const app = new MockApp();
		app.files.set("ai/n.md", SEED);
		app.views.push({ path: "ai/n.md", buffer: SEED, dirty: undefined });
		const r = await run(APPLY, app, "ai/n.md", { base: SEED, next: "new\n" });
		expect(r.envelope).toEqual({ ok: true, dirtyFlag: "missing" });
		const stale = await run(APPLY, app, "ai/n.md", { base: SEED, next: "x\n" });
		expect(stale.envelope).toEqual({ ok: false, error: "stale", dirtyFlag: "missing" });
	});

	it("keeps CRLF, BOM and `$&` in the content exactly", async () => {
		const app = new MockApp();
		const base = "\uFEFFa\r\nb";
		const next = "\uFEFFa\r\n$& ${x} b";
		app.files.set("ai/n.md", base);
		expect((await run(APPLY, app, "ai/n.md", { base, next })).envelope).toEqual({ ok: true });
		expect(app.files.get("ai/n.md")).toBe(next);
	});

	// The snippet's guard and guard.ts are two copies of one rule. They must agree.
	const views = (buffer: string, dirty: boolean | undefined, count = 1): MockView[] =>
		Array.from({ length: count }, () => ({ path: "ai/n.md", buffer, dirty }));
	const typedOn = (line: number) => SEED.replace(`line ${line}`, `line ${line} TYPED`);
	const editOn = (line: number) => SEED.replace(`line ${line}`, `LINE ${line}`);
	const crlf = SEED.replace(/\n/g, "\r\n");
	const cases: Array<[string, string, string, MockView[]]> = [
		["typing on line 2, edit on line 4", SEED, editOn(4), views(typedOn(2), true)],
		["typing on line 2, edit on line 3 (touching)", SEED, editOn(3), views(typedOn(2), true)],
		["typing on line 3, edit on line 3", SEED, editOn(3), views(typedOn(3), true)],
		["whole-note overwrite, typing", SEED, "new\n", views(typedOn(5), true)],
		["whole-note overwrite, clean", SEED, "new\n", views(SEED, false)],
		["two lines inserted after line 1, typing on line 4", SEED, SEED.replace("line 1\n", "line 1\nx\ny\n"), views(typedOn(4), true)],
		["typed and deleted again, flag still set, overwrite", SEED, "new\n", views(SEED, true)],
		["flag missing, typing on the edited line", SEED, editOn(3), views(typedOn(3), undefined)],
		["flag missing, nothing unsaved", SEED, editOn(3), views(SEED, undefined)],
		["second of two panes typed in", SEED, editOn(2), [...views(typedOn(2), false), ...views(typedOn(2), true)]],
		["CRLF note, typing far away", crlf, crlf.replace("line 5", "LINE 5"), views(typedOn(1), true)],
		["CRLF note, clean", crlf, crlf.replace("line 5", "LINE 5"), views(SEED, false)],
		["deleting the last line, typing on line 4", SEED, SEED.replace("line 5\n", ""), views(typedOn(4), true)],
	];
	it.each(cases)("agrees with guard.ts: %s", async (_name, base, next, vs) => {
		const app = new MockApp();
		app.files.set("ai/n.md", base);
		app.views = vs;
		const { envelope } = await run(APPLY, app, "ai/n.md", { base, next });
		const expected = guardEdit(base, next, vs);
		expect(envelope["error"] === "open-and-dirty" ? envelope["reason"] : null).toBe(expected.refused);
		expect(envelope["dirtyFlag"] === "missing").toBe(expected.flagMissing);
		expect(app.files.get("ai/n.md")).toBe(expected.refused ? base : next);
	});
});

describe("CREATE", () => {
	it("creates a note and its missing folders", async () => {
		const app = new MockApp();
		const r = await run(CREATE, app, "ai/new/deep/Note.md", { content: "hello" });
		expect(r.envelope).toEqual({ ok: true });
		expect(app.files.get("ai/new/deep/Note.md")).toBe("hello");
		expect(app.folders.has("ai/new/deep")).toBe(true);
		expect(r.inputLeft).toBe(false);
	});

	it("refuses a path that exists, also in another case, and names the existing one", async () => {
		const app = new MockApp();
		app.files.set("ai/Plan.md", "old");
		expect((await run(CREATE, app, "ai/Plan.md", { content: "x" })).envelope).toEqual({ ok: false, error: "exists", path: "ai/Plan.md" });
		expect((await run(CREATE, app, "AI/plan.md", { content: "x" })).envelope).toEqual({ ok: false, error: "exists", path: "ai/Plan.md" });
		expect(app.files.get("ai/Plan.md")).toBe("old");
	});

	it("refuses when the parent is a file", async () => {
		const app = new MockApp();
		app.files.set("ai/Plan.md", "old");
		expect((await run(CREATE, app, "ai/Plan.md/x.md", { content: "x" })).envelope).toEqual({ ok: false, error: "exists", path: "ai/Plan.md" });
	});

	it("reports an exception from Obsidian in the envelope", async () => {
		const app = new MockApp();
		app.vault.create = async () => {
			throw new Error("disk full");
		};
		expect((await run(CREATE, app, "ai/x.md", { content: "x" })).envelope).toEqual({ ok: false, error: "exception", message: "disk full" });
	});
});

describe("guardEdit", () => {
	it("lets an edit through when no view has unsaved typing", () => {
		expect(guardEdit(SEED, "x", [])).toEqual({ refused: null, flagMissing: false });
	});

	it("judges a view without the flag by its buffer, line endings normalised", () => {
		const crlf = SEED.replace(/\n/g, "\r\n");
		expect(guardEdit(crlf, crlf.replace("line 1", "LINE 1"), [{ buffer: SEED, dirty: undefined }])).toEqual({
			refused: null, flagMissing: true,
		});
	});
});

// ── MOVE ───────────────────────────────────────────────────────────────────────────

/** A stand-in for what `MOVE` touches: the index, the link cache, the rename, the modify events. */
class MoveApp {
	files = new Map<string, string>();
	folders = new Set<string>();
	alwaysUpdateLinks: unknown = true;
	/** Source → targets, as `metadataCache.resolvedLinks`. */
	links: Record<string, Record<string, number>> = {};
	/** What the rename does to the other files, by path. */
	rewrites: Record<string, string> = {};
	renameError: Error | null = null;
	renames: Array<[string, string]> = [];
	private listeners: Array<(f: { path: string }) => void> = [];

	private entry(p: string) {
		if (this.files.has(p)) return { path: p };
		if (this.folders.has(p)) return { path: p, children: [] };
		return null;
	}

	readonly vault = {
		getConfig: (key: string) => (key === "alwaysUpdateLinks" ? this.alwaysUpdateLinks : undefined),
		getAbstractFileByPath: (p: string) => this.entry(p),
		getAbstractFileByPathInsensitive: (p: string) => {
			const wanted = p.toLowerCase();
			for (const f of [...this.files.keys(), ...this.folders]) if (f.toLowerCase() === wanted) return this.entry(f);
			return null;
		},
		createFolder: async (p: string) => {
			this.folders.add(p);
		},
		on: (_event: string, fn: (f: { path: string }) => void) => {
			this.listeners.push(fn);
			return fn;
		},
		offref: (ref: (f: { path: string }) => void) => {
			this.listeners = this.listeners.filter((l) => l !== ref);
		},
		adapter: {
			read: async (p: string) => {
				const text = this.files.get(p);
				if (text === undefined) throw new Error("ENOENT");
				return text;
			},
		},
	};

	readonly metadataCache = { resolvedLinks: this.links };

	readonly fileManager = {
		renameFile: async (file: { path: string }, to: string) => {
			if (this.renameError) throw this.renameError;
			const text = this.files.get(file.path) ?? "";
			this.files.delete(file.path);
			this.files.set(to, text);
			this.renames.push([file.path, to]);
			for (const [p, next] of Object.entries(this.rewrites)) {
				this.files.set(p, next);
				for (const l of this.listeners) l({ path: p });
			}
		},
	};
}

async function runMove(snippet: string, app: MoveApp, from: string, to: string) {
	const out = path.join(dir, "out.json");
	const code = fillSnippet(snippet, { out, from, to });
	const evaluate = new Function("app", "require", "Buffer", `return ${code}`) as (...a: unknown[]) => Promise<unknown>;
	const returned = await evaluate(app, require, Buffer);
	return { envelope: JSON.parse(await fs.readFile(out, "utf8")) as Record<string, unknown>, returned };
}

function vaultWithLinks() {
	const app = new MoveApp();
	app.files.set("ai/Plan.md", "plan");
	app.files.set("ai/Index.md", "[[Plan]]");
	app.files.set("notes/Same.md", "[[Plan]]");
	app.files.set("board.canvas", "{}");
	app.files.set("ai/Other.md", "other");
	app.folders.add("ai");
	app.folders.add("notes");
	app.links["ai/Index.md"] = { "ai/Plan.md": 1 };
	app.links["notes/Same.md"] = { "ai/Plan.md": 1 };
	app.links["board.canvas"] = { "ai/Plan.md": 1 };
	app.links["ai/Plan.md"] = { "ai/Plan.md": 1 };
	app.rewrites = { "ai/Index.md": "[[Roadmap]]", "elsewhere.md": "touched" };
	return app;
}

describe("MOVE", () => {
	it("renames, and reports which linking files changed and which did not", async () => {
		const app = vaultWithLinks();
		const r = await runMove(MOVE, app, "ai/Plan.md", "ai/new/Roadmap.md");
		expect(r.returned).toBe("done");
		expect(r.envelope).toEqual({
			ok: true, rewritten: ["ai/Index.md"], unchanged: ["notes/Same.md", "board.canvas"], alsoModified: ["elsewhere.md"],
		});
		expect(app.renames).toEqual([["ai/Plan.md", "ai/new/Roadmap.md"]]);
		expect(app.folders.has("ai/new")).toBe(true);
	});

	it("checks the link setting before anything else", async () => {
		const app = vaultWithLinks();
		app.alwaysUpdateLinks = undefined;
		expect((await runMove(MOVE, app, "ai/Plan.md", "ai/Roadmap.md")).envelope).toEqual({ ok: false, error: "links-setting-off" });
		expect(app.renames).toEqual([]);
	});

	it("refuses a missing note, the same path, a case-only rename, and a destination in any case", async () => {
		const app = vaultWithLinks();
		expect((await runMove(MOVE, app, "ai/Gone.md", "ai/X.md")).envelope).toEqual({ ok: false, error: "not-found" });
		expect((await runMove(MOVE, app, "ai", "ai/X.md")).envelope).toEqual({ ok: false, error: "not-found" });
		expect((await runMove(MOVE, app, "ai/Plan.md", "ai/Plan.md")).envelope).toEqual({ ok: false, error: "same-path" });
		expect((await runMove(MOVE, app, "ai/Plan.md", "AI/plan.md")).envelope).toEqual({ ok: false, error: "case-only" });
		expect((await runMove(MOVE, app, "ai/Plan.md", "AI/other.md")).envelope).toEqual({ ok: false, error: "exists", path: "ai/Other.md" });
		expect((await runMove(MOVE, app, "ai/Plan.md", "ai/Other.md/x.md")).envelope).toEqual({ ok: false, error: "exists", path: "ai/Other.md" });
		expect(app.renames).toEqual([]);
	});

	it("reports where the note is when the rename itself fails", async () => {
		const app = vaultWithLinks();
		app.renameError = new Error("EACCES");
		expect((await runMove(MOVE, app, "ai/Plan.md", "ai/Roadmap.md")).envelope).toEqual({
			ok: false, error: "rename-failed", message: "EACCES", fromExists: true, toExists: false,
		});
	});
});

describe("MOVE_STATE and LINK_SETTING", () => {
	it("say whether a note is at each path, and whether links are updated", async () => {
		const app = vaultWithLinks();
		expect((await runMove(MOVE_STATE, app, "ai/Plan.md", "ai/Roadmap.md")).envelope).toEqual({ ok: true, value: { fromExists: true, toExists: false } });
		expect((await runMove(MOVE_STATE, app, "ai", "ai/Other.md")).envelope).toEqual({ ok: true, value: { fromExists: false, toExists: true } });
		expect((await runMove(LINK_SETTING, app, "", "")).envelope).toEqual({ ok: true, value: true });
		app.alwaysUpdateLinks = "yes";
		expect((await runMove(LINK_SETTING, app, "", "")).envelope).toEqual({ ok: true, value: false });
	});
});
