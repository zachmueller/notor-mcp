import { RecordingReviewLauncher } from "../review/launch.js";
import { describe, expect, it } from "vitest";
import { FakeVaultBackend } from "../backend/fake.js";
import { BackendError } from "../backend/types.js";
import { PathGate } from "../gate.js";
import {
	CLAUDE_CODE_MAX_RESULT_CHARS, LIST_MAX_CHARS, LIST_MAX_LIMIT, OUTLINKS_MAX, READ_PAGE_MAX_BYTES,
	SEARCH_LINE_MAX_CHARS, SEARCH_MAX_CHARS,
} from "../limits.js";
import { parsePrefix } from "../paths.js";
import { MemoryChangeLog } from "../change-log.js";
import { fitLines, newWriteState, runTool, type ToolContext, type ToolResult } from "./context.js";
import { stripFrontmatter } from "./frontmatter.js";
import * as getBacklinks from "./get-backlinks.js";
import * as getOutlinks from "./get-outlinks.js";
import * as listVault from "./list-vault.js";
import * as readFrontmatter from "./read-frontmatter.js";
import * as readNote from "./read-note.js";
import * as searchVault from "./search-vault.js";

const paragraph = (word: string) => `${"lorem ipsum dolor sit amet ".repeat(30)}${word}${" consectetur adipiscing elit".repeat(30)}`;

const FILES: Record<string, string> = {
	"ai/Alpha.md": "---\ntitle: Alpha note\ntags: [one, two]\n---\n\n# Alpha\n\nLinks to [[Beta]], [[vault-tools]] and [[Missing Note]]. needle here\n",
	"ai/Beta.md": "# Beta\n\nBack to [[Alpha]]. needle in beta, needle twice, no final newline",
	"ai/sub/Gamma.md": "[[Alpha]] again\n",
	"ai/Self.md": "I link to [[Self]] and to [[Alpha]].\n",
	"notes/Journal.md": "Thinking about [[Alpha]] today.\n",
	"notes/Long.md": `${paragraph("NEEDLE")}\nsecond line\n`,
	"notes/img/pic.png": "png",
	"shared/notor/docs/vault-tools.md": "Tool docs. needle in an excluded file. See [[Alpha]].\n",
	"shared/carp/Readme.md": "needle needle needle needle needle\n",
	"Root.md": "root note\n",
};

function setup(files: Record<string, string> = FILES, exclude: string[] = ["shared/"]) {
	const backend = new FakeVaultBackend({
		root: "/vault",
		files,
		folders: ["ai/empty"],
		symlinks: { "shared/notor": "/repos/notor", linked: "/elsewhere/linked" },
	});
	const log: string[] = [];
	const ctx: ToolContext = {
		backend,
		gate: new PathGate({ autoApprovePaths: [parsePrefix("ai/")], excludePaths: exclude.map(parsePrefix) }, backend),
		log: (m) => log.push(m),
		writes: newWriteState(new MemoryChangeLog()),
		reviews: new RecordingReviewLauncher(),
	};
	return { ctx, backend, log };
}

const text = (result: ToolResult) => result.blocks.join("\n---block---\n");

describe("read_note", () => {
	it("returns the note without its frontmatter by default, exactly as it is on disk", async () => {
		const { ctx } = setup();
		const result = await readNote.run(ctx, { path: "ai/Alpha.md" });
		expect(result.isError).toBeUndefined();
		expect(result.blocks).toEqual(["# Alpha\n\nLinks to [[Beta]], [[vault-tools]] and [[Missing Note]]. needle here\n"]);
	});

	it("includes the frontmatter when asked", async () => {
		const { ctx } = setup();
		const result = await readNote.run(ctx, { path: "ai/Alpha.md", include_frontmatter: true });
		expect(result.blocks).toEqual([FILES["ai/Alpha.md"]]);
	});

	it("does not add a final newline to a note that has none", async () => {
		const { ctx } = setup();
		const result = await readNote.run(ctx, { path: "ai/Beta" });
		expect(result.blocks).toEqual([FILES["ai/Beta.md"]]);
	});

	it("resolves a name and another case, and says which note it read in a separate block", async () => {
		const { ctx } = setup();
		const byName = await readNote.run(ctx, { path: "Journal" });
		expect(byName.blocks).toEqual([FILES["notes/Journal.md"], '[notor-mcp] "Journal" is the note notes/Journal.md.']);
		const byCase = await readNote.run(ctx, { path: "AI/BETA.md" });
		expect(byCase.blocks[0]).toBe(FILES["ai/Beta.md"]);
		expect(byCase.blocks[1]).toContain("ai/Beta.md");
	});

	it("refuses an excluded note and gives its real location", async () => {
		const { ctx, backend } = setup();
		const result = await readNote.run(ctx, { path: "shared/notor/docs/vault-tools.md" });
		expect(result.isError).toBe(true);
		expect(text(result)).toContain("/repos/notor/docs/vault-tools.md");
		expect(text(result)).not.toContain("Tool docs");
		expect(backend.calls.some((c) => c.startsWith("readNote"))).toBe(false);
	});

	it("refuses an excluded note that was asked for by name", async () => {
		const { ctx } = setup();
		const result = await readNote.run(ctx, { path: "vault-tools" });
		expect(result.isError).toBe(true);
		expect(text(result)).toContain("excludePaths");
	});

	it("refuses paths the gate refuses, and files that are not notes", async () => {
		const { ctx } = setup();
		for (const path of ["../outside", "/vault/ai/Alpha.md", ".obsidian/app.json", "notes/img/pic.png", "linked/Outside"]) {
			const result = await readNote.run(ctx, { path });
			expect(result.isError, path).toBe(true);
		}
	});

	it("says when a note does not exist", async () => {
		const { ctx } = setup();
		const result = await readNote.run(ctx, { path: "ai/Nope" });
		expect(result).toEqual({ blocks: ["Note not found: ai/Nope.md"], isError: true });
	});

	it("returns a large note in pages that stay under the limit and join back to the note", async () => {
		const big = Array.from({ length: 3000 }, (_, i) => `Line ${i + 1}: ${"text ".repeat(8)}\n`).join("");
		const { ctx } = setup({ "ai/Big.md": big });

		let offset: number | undefined;
		let joined = "";
		let pages = 0;
		for (;;) {
			const result = await readNote.run(ctx, { path: "ai/Big.md", offset });
			expect(result.isError).toBeUndefined();
			expect(result.blocks).toHaveLength(2);
			const [body, note] = result.blocks as [string, string];
			expect(Buffer.byteLength(body)).toBeLessThanOrEqual(READ_PAGE_MAX_BYTES);
			expect(text(result).length).toBeLessThan(CLAUDE_CODE_MAX_RESULT_CHARS / 2);
			joined += body;
			pages++;
			const next = /Continue with offset=(\d+)\./.exec(note);
			if (!next) {
				expect(note).toContain("of 3000");
				expect(note).toContain("This is the end of the note.");
				break;
			}
			expect(note).toMatch(/^\[notor-mcp\] Lines \d+ to \d+ of 3000\./);
			offset = Number(next[1]);
		}
		expect(joined).toBe(big);
		expect(pages).toBeGreaterThan(3);
	});

	it("keeps the paging note out of the note's text", async () => {
		const big = "x\n".repeat(20_000);
		const { ctx } = setup({ "ai/Big.md": big });
		const result = await readNote.run(ctx, { path: "ai/Big.md" });
		expect(result.blocks[0]).toMatch(/^(x\n)+$/);
		expect(result.blocks[1]).toMatch(/^\[notor-mcp\] /);
	});

	it("honours offset and limit and reports the lines it returned", async () => {
		const { ctx } = setup({ "ai/Ten.md": Array.from({ length: 10 }, (_, i) => `line ${i + 1}\n`).join("") });
		const result = await readNote.run(ctx, { path: "ai/Ten.md", offset: 4, limit: 3 });
		expect(result.blocks).toEqual(["line 4\nline 5\nline 6\n", "[notor-mcp] Lines 4 to 6 of 10. Continue with offset=7."]);
	});

	it("rejects an offset past the end", async () => {
		const { ctx } = setup();
		const result = await readNote.run(ctx, { path: "Root.md", offset: 50 });
		expect(result.isError).toBe(true);
		expect(text(result)).toContain("has 1 lines");
	});

	it("returns only a note for an empty note or one that is all whitespace", async () => {
		const { ctx } = setup({ "ai/Empty.md": "", "ai/Blank.md": "\n\n  \n", "ai/OnlyFm.md": "---\na: 1\n---\n" });
		expect((await readNote.run(ctx, { path: "ai/Empty.md" })).blocks).toEqual(["[notor-mcp] The note has no text after its frontmatter."]);
		expect((await readNote.run(ctx, { path: "ai/Empty.md", include_frontmatter: true })).blocks).toEqual(["[notor-mcp] The note is empty."]);
		expect((await readNote.run(ctx, { path: "ai/OnlyFm.md" })).blocks).toEqual(["[notor-mcp] The note has no text after its frontmatter."]);
		const blank = await readNote.run(ctx, { path: "ai/Blank.md" });
		expect(blank.blocks).toEqual(["[notor-mcp] These lines hold only whitespace (5 characters)."]);
	});

	it("warns about a note that is not valid UTF-8", async () => {
		const backend = new FakeVaultBackend({ files: { "ai/Bad.md": "a\uFFFDb\n" }, invalidUtf8: ["ai/Bad.md"] });
		const ctx: ToolContext = { backend, gate: new PathGate({ autoApprovePaths: [], excludePaths: [] }, backend), log: () => {}, writes: newWriteState(new MemoryChangeLog()), reviews: new RecordingReviewLauncher() };
		const result = await readNote.run(ctx, { path: "ai/Bad.md" });
		expect(result.blocks[0]).toBe("a\uFFFDb\n");
		expect(result.blocks[1]).toContain("not valid UTF-8");
	});
});

describe("stripFrontmatter", () => {
	it("removes the block and the one line break after it", () => {
		expect(stripFrontmatter("---\na: 1\n---\nbody\n")).toBe("body\n");
		expect(stripFrontmatter("---\na: 1\n---\n\nbody\n")).toBe("body\n");
		expect(stripFrontmatter("---\na: 1\n---\n\n\nbody")).toBe("\nbody");
		expect(stripFrontmatter("---\r\na: 1\r\n---\r\nbody\r\n")).toBe("body\r\n");
		expect(stripFrontmatter("---\n---\nbody")).toBe("body");
		expect(stripFrontmatter("---\na: 1\n---")).toBe("");
	});

	it("leaves a note without frontmatter alone", () => {
		for (const note of ["body\n", "\n---\na: 1\n---\n", "--- not frontmatter\nbody", "---\nnever closed\nbody\n", "text\n---\nrule\n---\n"]) {
			expect(stripFrontmatter(note)).toBe(note);
		}
	});
});

describe("search_vault", () => {
	it("lists each matching line once, with files ordered by match count", async () => {
		const { ctx } = setup();
		const result = await searchVault.run(ctx, { query: "needle" });
		expect(result.isError).toBeUndefined();
		const out = text(result);
		expect(out.split("\n")[0]).toBe("4 matches in 3 files.");
		expect(out.indexOf("ai/Beta.md (2 matches)")).toBeLessThan(out.indexOf("ai/Alpha.md (1 match)"));
		// Beta's line has two matches and appears once.
		expect(out.match(/Back to \[\[Alpha\]\]/g)).toHaveLength(1);
		expect(out).toContain("  3: Back to [[Alpha]]. needle in beta, needle twice, no final newline");
	});

	it("leaves out files under excluded paths, and their matches from the totals", async () => {
		const { ctx } = setup();
		const out = text(await searchVault.run(ctx, { query: "needle" }));
		expect(out).not.toContain("shared/");
		expect(out).not.toContain("excluded file");
		// Without the exclusion the same search finds them.
		const open = text(await searchVault.run(setup(FILES, []).ctx, { query: "needle" }));
		expect(open).toContain("shared/carp/Readme.md (5 matches)");
		expect(open.split("\n")[0]).toBe("10 matches in 5 files.");
	});

	it("applies the limit after the excluded files are gone", async () => {
		const { ctx } = setup();
		// shared/carp has the most matches and would fill a page of one.
		const out = text(await searchVault.run(ctx, { query: "needle", limit: 1 }));
		expect(out).toContain("ai/Beta.md");
		expect(out).toContain("(2 more files not shown. Continue with offset=1.)");
		const next = text(await searchVault.run(ctx, { query: "needle", limit: 1, offset: 1 }));
		expect(next).toContain("ai/Alpha.md");
		expect(next).toContain("(1 more file not shown. Continue with offset=2.)");
	});

	it("cuts a long line to a window around the match", async () => {
		const { ctx } = setup();
		const out = text(await searchVault.run(ctx, { query: "needle", path: "notes" }));
		const line = out.split("\n").find((l) => l.includes("NEEDLE")) ?? "";
		expect(line.length).toBeLessThanOrEqual(SEARCH_LINE_MAX_CHARS + 10);
		expect(line).toMatch(/^ {2}1: ….*NEEDLE.*…$/);
		expect(FILES["notes/Long.md"]?.split("\n")[0]?.length).toBeGreaterThan(1000);
	});

	it("searches inside a folder, and refuses an excluded or missing one", async () => {
		const { ctx } = setup();
		const inAi = text(await searchVault.run(ctx, { query: "needle", path: "AI/" }));
		expect(inAi).toContain("ai/Alpha.md");
		expect(inAi).not.toContain("notes/");
		const excluded = await searchVault.run(ctx, { query: "needle", path: "shared/carp" });
		expect(excluded.isError).toBe(true);
		expect(text(excluded)).toContain("excludePaths");
		expect(await searchVault.run(ctx, { query: "needle", path: "ai/nope" })).toEqual({
			blocks: ["Folder not found: ai/nope"], isError: true,
		});
	});

	it("treats the query as a regular expression, ignoring case", async () => {
		const { ctx } = setup();
		const out = text(await searchVault.run(ctx, { query: "back to \\[\\[al.ha\\]\\]" }));
		expect(out).toContain("ai/Beta.md");
		expect(out.split("\n")[0]).toBe("1 match in 1 file.");
	});

	it("says so when nothing matches, also when every match was excluded", async () => {
		const { ctx } = setup();
		expect((await searchVault.run(ctx, { query: "zzzqqq" })).blocks).toEqual(["No matches found."]);
		expect((await searchVault.run(ctx, { query: "excluded file" })).blocks).toEqual(["No matches found."]);
	});

	it("reports an invalid pattern and an empty query as errors", async () => {
		const { ctx } = setup();
		const bad = await runTool(ctx, "search_vault", () => searchVault.run(ctx, { query: "fo(" }));
		expect(bad.isError).toBe(true);
		expect(text(bad)).toContain("Invalid search pattern");
		expect((await searchVault.run(ctx, { query: "  " })).isError).toBe(true);
	});

	it("orders by modified time when asked, and shows each file's time", async () => {
		const { ctx, backend } = setup();
		// ai/Alpha 00:00, ai/Beta 00:01, notes/Long 00:05.
		const out = text(await searchVault.run(ctx, { query: "needle", sort_by: "modified" }));
		const order = ["notes/Long.md", "ai/Beta.md", "ai/Alpha.md"].map((file) => out.indexOf(`${file} (`));
		expect(order.every((at) => at >= 0)).toBe(true);
		expect([...order].sort((a, b) => a - b)).toEqual(order);
		expect(out).toContain("ai/Beta.md (2 matches, modified 2026-01-01T00:01:00Z)");
		expect(backend.calls.filter((c) => c.startsWith("list"))).toHaveLength(1);
	});

	it("filters by modified time, and counts only what is left", async () => {
		const { ctx } = setup();
		const out = text(await searchVault.run(ctx, { query: "needle", modified_after: "2026-01-01T00:01:00Z" }));
		expect(out.split("\n")[0]).toBe("3 matches in 2 files.");
		expect(out).not.toContain("ai/Alpha.md");
		const none = await searchVault.run(ctx, { query: "needle", modified_before: "2025-01-01" });
		expect(none.blocks).toEqual(["No matches found."]);
		const bad = await searchVault.run(ctx, { query: "needle", modified_after: "soon" });
		expect(bad.isError).toBe(true);
	});

	it("does not list the folder when no date is asked for", async () => {
		const { ctx, backend } = setup();
		const out = text(await searchVault.run(ctx, { query: "needle" }));
		expect(out).not.toContain("modified");
		expect(backend.calls.some((c) => c.startsWith("list"))).toBe(false);
	});

	it("keeps the whole result under its size limit and says how to continue", async () => {
		const files: Record<string, string> = {};
		for (let i = 0; i < 150; i++) {
			files[`ai/n${String(i).padStart(3, "0")}.md`] = Array.from({ length: 12 }, () => paragraph("needle")).join("\n");
		}
		const { ctx } = setup(files);
		const out = text(await searchVault.run(ctx, { query: "needle", limit: 200 }));
		expect(out.length).toBeLessThan(SEARCH_MAX_CHARS + 3000);
		expect(out).toContain("(2 more matching lines in this file)");
		const next = /\((\d+) more files not shown\. Continue with offset=(\d+)\.\)/.exec(out);
		expect(next).not.toBeNull();
		expect(Number(next?.[1]) + Number(next?.[2])).toBe(150);
	});
});

/** The paths of a listing, without each file's date and size. */
const paths = (result: ToolResult) => text(result).split("\n").map((line) => line.replace(/ {2}\(.*\)$/, ""));

describe("list_vault", () => {
	it("lists direct children, newest file first and folders last, with each file's date and size", async () => {
		const { ctx } = setup();
		// The fake gives each file a time one minute after the one before it.
		expect((await listVault.run(ctx, { path: "ai" })).blocks).toEqual([
			[
				`ai/Self.md  (2026-01-01T00:03:00Z, ${Buffer.byteLength(FILES["ai/Self.md"] ?? "")} bytes)`,
				`ai/Beta.md  (2026-01-01T00:01:00Z, ${Buffer.byteLength(FILES["ai/Beta.md"] ?? "")} bytes)`,
				`ai/Alpha.md  (2026-01-01T00:00:00Z, ${Buffer.byteLength(FILES["ai/Alpha.md"] ?? "")} bytes)`,
				"ai/empty/",
				"ai/sub/",
			].join("\n"),
		]);
	});

	it("lists alphabetically, folders first, when asked", async () => {
		const { ctx } = setup();
		expect(paths(await listVault.run(ctx, { path: "ai", sort_by: "alphabetical" }))).toEqual([
			"ai/empty/", "ai/sub/", "ai/Alpha.md", "ai/Beta.md", "ai/Self.md",
		]);
	});

	it("lists the vault root without the excluded folder", async () => {
		const { ctx } = setup();
		expect(paths(await listVault.run(ctx, { sort_by: "alphabetical" }))).toEqual(["ai/", "notes/", "Root.md"]);
		expect(text(await listVault.run(setup(FILES, []).ctx, {}))).toContain("shared/");
	});

	it("lists everything below a folder when recursive, still without excluded paths", async () => {
		const { ctx } = setup();
		expect(paths(await listVault.run(ctx, { recursive: true, limit: 500, sort_by: "alphabetical" }))).toEqual([
			"ai/", "ai/empty/", "ai/sub/", "notes/", "notes/img/",
			"ai/Alpha.md", "ai/Beta.md", "ai/Self.md", "ai/sub/Gamma.md", "notes/img/pic.png", "notes/Journal.md",
			"notes/Long.md", "Root.md",
		]);
		// Newest first across the whole tree: the order the files were made in, reversed.
		expect(paths(await listVault.run(ctx, { recursive: true, limit: 4 }))).toEqual([
			"Root.md", "notes/img/pic.png", "notes/Long.md", "notes/Journal.md",
			"(9 more not shown. Continue with offset=4.)",
		]);
	});

	it("hides only the excluded part of a folder that is partly excluded", async () => {
		const { ctx } = setup(FILES, ["shared/notor/"]);
		expect(paths(await listVault.run(ctx, { path: "shared" }))).toEqual(["shared/carp/"]);
		expect(paths(await listVault.run(ctx, { path: "shared", recursive: true }))).toEqual([
			"shared/carp/Readme.md", "shared/carp/",
		]);
	});

	it("refuses an excluded folder with its real location, and a folder outside the vault", async () => {
		const { ctx } = setup();
		const excluded = await listVault.run(ctx, { path: "shared/notor" });
		expect(excluded.isError).toBe(true);
		expect(text(excluded)).toContain("/repos/notor");
		expect((await listVault.run(ctx, { path: "linked" })).isError).toBe(true);
	});

	it("pages with limit and offset and says how many are left", async () => {
		const { ctx } = setup();
		const alphabetical = { path: "ai", sort_by: "alphabetical" as const };
		expect(paths(await listVault.run(ctx, { ...alphabetical, limit: 2 }))).toEqual([
			"ai/empty/", "ai/sub/", "(3 more not shown. Continue with offset=2.)",
		]);
		expect(paths(await listVault.run(ctx, { ...alphabetical, limit: 2, offset: 4 }))).toEqual(["ai/Self.md"]);
		expect(text(await listVault.run(ctx, { path: "ai", offset: 9 }))).toContain("past the last one");
	});

	it("ends a page early at the character cap, whatever the limit, and continues from there", async () => {
		// In a real vault, 500 recently modified files came to 50,703 characters, about
		// 100 per line, and Claude Code saved the result to a file. These lines are 153.
		const files: Record<string, string> = {};
		for (let i = 0; i < 600; i++) files[`archive/${"long note name ".repeat(7)}${String(i).padStart(4, "0")}.md`] = "text\n";
		const { ctx } = setup(files);

		const seen: string[] = [];
		let offset = 0;
		let pages = 0;
		for (;;) {
			const result = await listVault.run(ctx, { recursive: true, limit: LIST_MAX_LIMIT, offset });
			const lines = text(result).split("\n");
			const next = /^\(\d+ more not shown\. Continue with offset=(\d+)\.\)$/.exec(lines.at(-1) ?? "");
			const items = next ? lines.slice(0, -1) : lines;
			expect(items.join("\n").length).toBeLessThanOrEqual(LIST_MAX_CHARS);
			expect(text(result).length).toBeLessThan(CLAUDE_CODE_MAX_RESULT_CHARS / 2);
			seen.push(...items);
			pages++;
			if (!next) break;
			// The offset in the footer is the number of items returned so far.
			expect(Number(next[1])).toBe(seen.length);
			offset = Number(next[1]);
		}
		// 153 characters and a newline per line: 155 lines fit, not the 500 asked for.
		expect(pages).toBe(4);
		expect(seen).toHaveLength(603);
		expect(new Set(seen).size).toBe(603);
		expect(seen.slice(-3)).toEqual(["ai/", "ai/empty/", "archive/"]);
	});

	it("filters files by modified time, with an ISO time or a duration counted back from now", async () => {
		const { ctx } = setup();
		// ai/Alpha 00:00, ai/Beta 00:01, ai/sub/Gamma 00:02, ai/Self 00:03.
		const after = await listVault.run(ctx, { path: "ai", recursive: true, modified_after: "2026-01-01T00:02:00Z" });
		expect(paths(after)).toEqual(["ai/Self.md", "ai/sub/Gamma.md"]);
		const before = await listVault.run(ctx, { path: "ai", recursive: true, modified_before: "2026-01-01T00:01:00Z" });
		expect(paths(before)).toEqual(["ai/Beta.md", "ai/Alpha.md"]);
		const both = await listVault.run(ctx, {
			path: "ai", recursive: true, modified_after: "2026-01-01T00:01:00Z", modified_before: "2026-01-01T00:02:00Z",
		});
		expect(paths(both)).toEqual(["ai/sub/Gamma.md", "ai/Beta.md"]);

		// "90s ago" as a duration: two minutes back from 00:03:30 is 00:01:30.
		const now = Date.UTC(2026, 0, 1, 0, 3, 30);
		const recent = await listVault.run(ctx, { path: "ai", recursive: true, modified_after: "2m" }, now);
		expect(paths(recent)).toEqual(["ai/Self.md", "ai/sub/Gamma.md"]);
	});

	it("keeps the folders in a date-filtered listing of direct children, and drops them when recursive", async () => {
		const { ctx } = setup();
		const filter = { path: "ai", modified_after: "2026-01-01T00:02:00Z" };
		// Not recursive: the subfolders show where to look further.
		expect(paths(await listVault.run(ctx, filter))).toEqual(["ai/Self.md", "ai/empty/", "ai/sub/"]);
		expect(paths(await listVault.run(ctx, { ...filter, sort_by: "alphabetical" }))).toEqual([
			"ai/empty/", "ai/sub/", "ai/Self.md",
		]);
		// Recursive: files only, in either order, so no folder comes before a match.
		expect(paths(await listVault.run(ctx, { ...filter, recursive: true, sort_by: "alphabetical" }))).toEqual([
			"ai/Self.md", "ai/sub/Gamma.md",
		]);
		// And with no match there is nothing to list, where the folders used to be.
		expect((await listVault.run(ctx, { path: "ai", recursive: true, modified_after: "2030-01-01" })).blocks).toEqual([
			"ai/ has nothing modified in that time.",
		]);
	});

	it("says so when nothing was modified in that time, and rejects a bad time", async () => {
		const { ctx } = setup();
		expect((await listVault.run(ctx, { path: "notes/img", modified_after: "2030-01-01" })).blocks).toEqual([
			"notes/img/ has nothing modified in that time.",
		]);
		const bad = await listVault.run(ctx, { path: "ai", modified_after: "last week" });
		expect(bad.isError).toBe(true);
		expect(text(bad)).toContain('Invalid time filter value: "last week"');
	});

	it("tells an empty folder from a missing one", async () => {
		const { ctx } = setup();
		expect((await listVault.run(ctx, { path: "ai/empty" })).blocks).toEqual(["ai/empty/ is empty."]);
		expect(await listVault.run(ctx, { path: "ai/nope" })).toEqual({ blocks: ["Folder not found: ai/nope"], isError: true });
	});
});

describe("read_frontmatter", () => {
	it("returns the frontmatter as JSON, and {} when there is none", async () => {
		const { ctx } = setup();
		expect(JSON.parse(text(await readFrontmatter.run(ctx, { path: "ai/Alpha" })))).toEqual({
			title: "Alpha note", tags: ["one", "two"],
		});
		expect((await readFrontmatter.run(ctx, { path: "ai/Beta.md" })).blocks).toEqual(["{}"]);
	});

	it("refuses an excluded note and reports a missing one", async () => {
		const { ctx, backend } = setup();
		const excluded = await readFrontmatter.run(ctx, { path: "shared/carp/Readme.md" });
		expect(excluded.isError).toBe(true);
		expect(backend.calls.some((c) => c.startsWith("properties"))).toBe(false);
		expect((await readFrontmatter.run(ctx, { path: "ai/Nope.md" })).isError).toBe(true);
	});
});

describe("get_backlinks", () => {
	it("lists the linking notes, without excluded sources and without the note itself", async () => {
		const { ctx } = setup();
		expect((await getBacklinks.run(ctx, { path: "ai/Alpha.md" })).blocks).toEqual([
			"ai/Beta.md\nai/Self.md\nai/sub/Gamma.md\nnotes/Journal.md",
		]);
		const open = text(await getBacklinks.run(setup(FILES, []).ctx, { path: "ai/Alpha.md" }));
		expect(open).toContain("shared/notor/docs/vault-tools.md");
		expect((await getBacklinks.run(ctx, { path: "ai/Self.md" })).blocks).toEqual(["(none)"]);
	});

	it("caps the list and says how many are left out", async () => {
		const { ctx } = setup();
		expect((await getBacklinks.run(ctx, { path: "ai/Alpha.md", limit: 2 })).blocks).toEqual([
			"ai/Beta.md\nai/Self.md\n(2 more not shown. Continue with offset=2.)",
		]);
	});

	it("pages with offset, and says when the offset is past the last linking note", async () => {
		const { ctx } = setup();
		expect((await getBacklinks.run(ctx, { path: "ai/Alpha.md", limit: 2, offset: 2 })).blocks).toEqual([
			"ai/sub/Gamma.md\nnotes/Journal.md",
		]);
		expect((await getBacklinks.run(ctx, { path: "ai/Alpha.md", limit: 1, offset: 1 })).blocks).toEqual([
			"ai/Self.md\n(2 more not shown. Continue with offset=2.)",
		]);
		expect((await getBacklinks.run(ctx, { path: "ai/Alpha.md", offset: 4 })).blocks).toEqual([
			"ai/Alpha.md has 4 linking notes. offset=4 is past the last one.",
		]);
	});

	it("ends a page early at the character cap, and every linking note can still be reached", async () => {
		const files: Record<string, string> = { "Hub.md": "hub\n" };
		for (let i = 0; i < 614; i++) files[`notes/${"long note name ".repeat(6)}${String(i).padStart(4, "0")}.md`] = "see [[Hub]]\n";
		const { ctx } = setup(files);

		const seen: string[] = [];
		let offset = 0;
		for (;;) {
			const lines = text(await getBacklinks.run(ctx, { path: "Hub", limit: 500, offset })).split("\n");
			const next = /^\(\d+ more not shown\. Continue with offset=(\d+)\.\)$/.exec(lines.at(-1) ?? "");
			const items = next ? lines.slice(0, -1) : lines;
			expect(items.join("\n").length).toBeLessThanOrEqual(LIST_MAX_CHARS);
			seen.push(...items);
			if (!next) break;
			offset = Number(next[1]);
		}
		expect(seen).toHaveLength(614);
		expect(new Set(seen).size).toBe(614);
		expect(seen.length).toBeGreaterThan(500);
	});

	it("uses a default limit for a hub note", async () => {
		const files: Record<string, string> = { "Hub.md": "hub\n" };
		for (let i = 0; i < 58; i++) files[`notes/n${String(i).padStart(2, "0")}.md`] = "see [[Hub]]\n";
		const { ctx } = setup(files);
		const lines = text(await getBacklinks.run(ctx, { path: "Hub" })).split("\n");
		expect(lines).toHaveLength(51);
		expect(lines[50]).toBe("(8 more not shown. Continue with offset=50.)");
	});

	it("says (none), and refuses an excluded note", async () => {
		const { ctx } = setup();
		expect((await getBacklinks.run(ctx, { path: "Root.md" })).blocks).toEqual(["(none)"]);
		expect((await getBacklinks.run(ctx, { path: "shared/carp/Readme.md" })).isError).toBe(true);
	});
});

describe("get_outlinks", () => {
	it("lists resolved and unresolved links, and marks a link into an excluded folder", async () => {
		const { ctx } = setup();
		expect((await getOutlinks.run(ctx, { path: "ai/Alpha.md" })).blocks).toEqual([
			"Resolved:\nai/Beta.md\nshared/notor/docs/vault-tools.md (excluded: true)\n\nUnresolved:\nMissing Note",
		]);
	});

	it("leaves out a note's link to itself and says (none) for an empty section", async () => {
		const { ctx } = setup();
		expect((await getOutlinks.run(ctx, { path: "ai/Self.md" })).blocks).toEqual([
			"Resolved:\nai/Alpha.md\n\nUnresolved:\n(none)",
		]);
		expect((await getOutlinks.run(ctx, { path: "Root.md" })).blocks).toEqual(["Resolved:\n(none)\n\nUnresolved:\n(none)"]);
	});

	it("refuses an excluded note", async () => {
		const { ctx } = setup();
		expect((await getOutlinks.run(ctx, { path: "vault-tools" })).isError).toBe(true);
	});

	it("caps each section by entries and by characters, and says how many it left out", async () => {
		// Short names: the entry limit ends the section. Long names: the characters do.
		const short = Array.from({ length: 250 }, (_, i) => `n${String(i).padStart(3, "0")}`);
		const long = Array.from({ length: 250 }, (_, i) => `${"long note name ".repeat(7)}${String(i).padStart(3, "0")}`);
		const files: Record<string, string> = {
			"Short.md": short.map((n) => `[[${n}]]`).join(" "),
			"Long.md": long.map((n) => `[[${n}]] [[missing ${n}]]`).join(" "),
		};
		for (const n of [...short, ...long]) files[`notes/${n}.md`] = "x\n";
		const { ctx } = setup(files);

		const byEntries = text(await getOutlinks.run(ctx, { path: "Short.md" })).split("\n");
		expect(byEntries).toHaveLength(1 + OUTLINKS_MAX + 1 + 3);
		expect(byEntries[OUTLINKS_MAX + 1]).toBe("(50 more not shown)");

		const byChars = text(await getOutlinks.run(ctx, { path: "Long.md" }));
		expect(byChars.length).toBeLessThan(LIST_MAX_CHARS + 200);
		const [resolved = "", unresolved = ""] = byChars.split("\n\nUnresolved:\n");
		const shown = (section: string) => section.split("\n").filter((l) => l.includes("long note name")).length;
		expect(shown(resolved)).toBeLessThan(OUTLINKS_MAX);
		expect(resolved.endsWith(`(${250 - shown(resolved)} more not shown)`)).toBe(true);
		expect(unresolved.endsWith(`(${250 - shown(unresolved)} more not shown)`)).toBe(true);
	});
});

describe("fitLines", () => {
	it("counts the lines that fit when joined with newlines, and never returns none", () => {
		expect(fitLines([], 10)).toBe(0);
		expect(fitLines(["abc", "def", "ghi"], 100)).toBe(3);
		expect(fitLines(["abc", "def", "ghi"], 7)).toBe(2); // "abc\ndef" is 7
		expect(fitLines(["abc", "def", "ghi"], 6)).toBe(1);
		expect(fitLines(["a line that is longer than the cap", "next"], 5)).toBe(1);
	});
});

describe("every tool when Obsidian cannot be reached", () => {
	const calls: Array<[string, (ctx: ToolContext) => Promise<ToolResult>]> = [
		["read_note", (ctx) => readNote.run(ctx, { path: "ai/Alpha.md" })],
		["search_vault", (ctx) => searchVault.run(ctx, { query: "needle" })],
		["list_vault", (ctx) => listVault.run(ctx, { path: "ai" })],
		["read_frontmatter", (ctx) => readFrontmatter.run(ctx, { path: "ai/Alpha.md" })],
		["get_backlinks", (ctx) => getBacklinks.run(ctx, { path: "ai/Alpha.md" })],
		["get_outlinks", (ctx) => getOutlinks.run(ctx, { path: "ai/Alpha.md" })],
	];

	it.each(calls)("%s fails with the backend's message", async (name, call) => {
		const { ctx, backend } = setup();
		backend.unavailable = new BackendError("cli-not-enabled", "Obsidian's command line interface is switched off.");
		const result = await runTool(ctx, name, () => call(ctx));
		expect(result).toEqual({ blocks: ["Obsidian's command line interface is switched off."], isError: true });
	});

	it("turns an unexpected exception into a plain error and logs the detail", async () => {
		const { ctx, log } = setup();
		const result = await runTool(ctx, "read_note", async () => {
			throw new TypeError("secret detail");
		});
		expect(result.isError).toBe(true);
		expect(text(result)).not.toContain("secret detail");
		expect(log.join("\n")).toContain("secret detail");
	});
});
