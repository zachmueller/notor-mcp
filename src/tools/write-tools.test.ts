import { describe, expect, it } from "vitest";
import { FakeVaultBackend } from "../backend/fake.js";
import { BackendError } from "../backend/types.js";
import { MemoryChangeLog } from "../change-log.js";
import { PathGate } from "../gate.js";
import { parsePrefix } from "../paths.js";
import { newWriteState, runTool, type ToolContext, type ToolResult } from "./context.js";
import * as readNote from "./read-note.js";
import * as replaceInNote from "./replace-in-note.js";
import * as updateFrontmatter from "./update-frontmatter.js";
import { RecordingReviewLauncher } from "../review/launch.js";
import { WRITE_ATTEMPTS } from "./write.js";
import * as writeNote from "./write-note.js";

const FILES: Record<string, string> = {
	"ai/Plan.md": "---\nstatus: design\ntags: [a, b]\n---\n\n# Plan\n\nStep one.\nStep two.\nStep three.\n",
	"ai/Plain.md": "line 1\nline 2\nline 3\nline 4\nline 5\n",
	"ai/sub/Gamma.md": "# Gamma\n\nGamma body.\n",
	"ai/Bad.md": "a\uFFFDb\n",
	"notes/Journal.md": "journal\n",
	"shared/Hidden.md": "hidden\n",
};

function setup(files: Record<string, string> = FILES) {
	const backend = new FakeVaultBackend({ files, invalidUtf8: ["ai/Bad.md"] });
	const changeLog = new MemoryChangeLog();
	const log: string[] = [];
	let waits = 0;
	const ctx: ToolContext = {
		backend,
		gate: new PathGate({ autoApprovePaths: [parsePrefix("ai/")], excludePaths: [parsePrefix("shared/")] }, backend),
		log: (m) => log.push(m),
		writes: newWriteState(changeLog, async () => {
			waits++;
			onWait();
		}),
		reviews: new RecordingReviewLauncher(),
	};
	let onWait = () => backend.autosave();
	const content = async (p: string) => (await backend.readNote(p))?.content;
	return {
		ctx, backend, changeLog, log, content,
		waits: () => waits,
		setOnWait: (f: () => void) => { onWait = f; },
		call: <A>(tool: { name: string; run: (c: ToolContext, a: A) => Promise<ToolResult> }, args: A) =>
			runTool(ctx, tool.name, () => tool.run(ctx, args)),
	};
}

const text = (r: ToolResult) => r.blocks.join("\n");

describe("write_note: create", () => {
	it("creates a note and its folders under an approved path, and logs it", async () => {
		const { call, content, changeLog } = setup();
		const r = await call(writeNote, { path: "ai/new/deep/Idea", content: "# Idea\n" });
		expect(r).toEqual({ blocks: ["Note created: ai/new/deep/Idea.md (7 characters)"] });
		expect(await content("ai/new/deep/Idea.md")).toBe("# Idea\n");
		expect(changeLog.entries).toEqual([{ tool: "write_note", path: "ai/new/deep/Idea.md", before: null, after: "# Idea\n" }]);
	});

	it("takes a path that is not in the index literally, even when a note of that name exists elsewhere", async () => {
		const { call, content } = setup();
		const r = await call(writeNote, { path: "ai/Gamma", content: "new" });
		expect(r.blocks[0]).toBe("Note created: ai/Gamma.md (3 characters)");
		expect(await content("ai/sub/Gamma.md")).toBe("# Gamma\n\nGamma body.\n");
	});

	it("puts a new note in an existing folder in that folder's indexed case", async () => {
		const { call, content } = setup();
		const r = await call(writeNote, { path: "AI/sub/Delta", content: "d" });
		expect(r.blocks).toEqual(["Note created: ai/sub/Delta.md (1 characters)", '[notor-mcp] "AI/sub/Delta" is the note ai/sub/Delta.md.']);
		expect(await content("ai/sub/Delta.md")).toBe("d");
	});

	it("refuses when the create finds the note already there, and writes nothing", async () => {
		const { call, backend, content, changeLog } = setup();
		// The gate saw no note; by the time of the create there is one (another session).
		const stat = backend.stat.bind(backend);
		backend.stat = async (p) => (p === "ai/Race.md" ? { kind: "missing", path: p } : stat(p));
		backend.write("ai/race.md", "theirs");
		const r = await call(writeNote, { path: "ai/Race", content: "mine" });
		expect(r.isError).toBe(true);
		expect(text(r)).toMatch(/^Nothing was written\. ai\/race\.md already exists/);
		expect(await content("ai/race.md")).toBe("theirs");
		expect(changeLog.entries).toEqual([]);
	});
});

describe("write_note: overwrite", () => {
	it("refuses a note that has not been read in this session", async () => {
		const { call, content, backend } = setup();
		const r = await call(writeNote, { path: "ai/Plain", content: "x\n" });
		expect(r.isError).toBe(true);
		expect(text(r)).toMatch(/^Nothing was written\. write_note replaces the whole of ai\/Plain\.md, and it has not been read/);
		expect(await content("ai/Plain.md")).toBe(FILES["ai/Plain.md"]);
		expect(backend.calls.filter((c) => c.startsWith("applyNote"))).toEqual([]);
	});

	it("overwrites a note that was read, and logs before and after", async () => {
		const { call, content, changeLog } = setup();
		await call(readNote, { path: "ai/Plain", limit: 1 });
		const r = await call(writeNote, { path: "ai/Plain", content: "new body\n" });
		expect(r).toEqual({ blocks: ["Note updated: ai/Plain.md (9 characters)"] });
		expect(await content("ai/Plain.md")).toBe("new body\n");
		expect(changeLog.entries).toEqual([{ tool: "write_note", path: "ai/Plain.md", before: FILES["ai/Plain.md"], after: "new body\n" }]);
	});

	it("can write the same note again without reading it again", async () => {
		const { call, content } = setup();
		await call(readNote, { path: "ai/Plain" });
		await call(writeNote, { path: "ai/Plain", content: "one\n" });
		expect((await call(writeNote, { path: "ai/Plain", content: "two\n" })).isError).toBeUndefined();
		expect(await content("ai/Plain.md")).toBe("two\n");
	});

	it("refuses when the note changed since it was read", async () => {
		const { call, backend, content } = setup();
		await call(readNote, { path: "ai/Plain" });
		backend.write("ai/Plain.md", "the user's edit\n");
		const r = await call(writeNote, { path: "ai/Plain", content: "x\n" });
		expect(r.isError).toBe(true);
		expect(text(r)).toMatch(/has changed since it was last read/);
		expect(await content("ai/Plain.md")).toBe("the user's edit\n");
	});

	it("refuses when the note changes between the check and the write (stale), and does not retry", async () => {
		const { call, backend, content } = setup();
		await call(readNote, { path: "ai/Plain" });
		backend.beforeApply = (p) => backend.write(p, "autosaved\n");
		const r = await call(writeNote, { path: "ai/Plain", content: "x\n" });
		expect(text(r)).toMatch(/has changed since it was last read/);
		expect(backend.calls.filter((c) => c.startsWith("applyNote"))).toHaveLength(1);
		expect(await content("ai/Plain.md")).toBe("autosaved\n");
	});

	it("keeps the frontmatter when the new content has none, so a read and a write give back the same bytes", async () => {
		const { call, content } = setup();
		const read = await call(readNote, { path: "ai/Plan" });
		expect(read.blocks[0]).toBe("# Plan\n\nStep one.\nStep two.\nStep three.\n");
		const same = await call(writeNote, { path: "ai/Plan", content: read.blocks[0] as string });
		expect(same.blocks[0]).toBe("No change: ai/Plan.md already has this content. Nothing was written.");
		const r = await call(writeNote, { path: "ai/Plan", content: "# Plan\n\nRewritten.\n" });
		expect(r.blocks).toEqual([
			"Note updated: ai/Plan.md (56 characters)",
			"[notor-mcp] The new content had no frontmatter, so the note's existing frontmatter was kept.",
		]);
		expect(await content("ai/Plan.md")).toBe("---\nstatus: design\ntags: [a, b]\n---\n\n# Plan\n\nRewritten.\n");
	});

	it("replaces the frontmatter when the new content has its own", async () => {
		const { call, content } = setup();
		await call(readNote, { path: "ai/Plan" });
		await call(writeNote, { path: "ai/Plan", content: "---\nstatus: done\n---\nBody\n" });
		expect(await content("ai/Plan.md")).toBe("---\nstatus: done\n---\nBody\n");
	});

	it("refuses at once while the note has unsaved typing, without waiting for the autosave", async () => {
		const { call, backend, content, waits } = setup();
		await call(readNote, { path: "ai/Plain" });
		backend.openEditor("ai/Plain.md", "line 1\nline 2 TYPED\nline 3\nline 4\nline 5\n");
		const r = await call(writeNote, { path: "ai/Plain", content: "x\n" });
		expect(r.isError).toBe(true);
		expect(text(r)).toMatch(/^Nothing was written\. ai\/Plain\.md is open in Obsidian.*unsaved typing.*would drop that typing/);
		expect(waits()).toBe(0);
		expect(await content("ai/Plain.md")).toBe(FILES["ai/Plain.md"]);
	});

	it("overwrites a note that is open and clean", async () => {
		const { call, backend, content } = setup();
		await call(readNote, { path: "ai/Plain" });
		const editor = backend.openEditor("ai/Plain.md");
		expect((await call(writeNote, { path: "ai/Plain", content: "x\n" })).isError).toBeUndefined();
		expect(await content("ai/Plain.md")).toBe("x\n");
		expect(editor.buffer).toBe("x\n");
	});

	it("refuses a note that is not valid UTF-8", async () => {
		const { call } = setup();
		await call(readNote, { path: "ai/Bad" });
		expect(text(await call(writeNote, { path: "ai/Bad", content: "x" }))).toMatch(/not valid UTF-8/);
	});

	it("overwrites the existing note when the path differs only in case", async () => {
		const { call, content } = setup();
		await call(readNote, { path: "ai/plain" });
		const r = await call(writeNote, { path: "AI/PLAIN.md", content: "x\n" });
		expect(r.blocks).toEqual(["Note updated: ai/Plain.md (2 characters)", '[notor-mcp] "AI/PLAIN.md" is the note ai/Plain.md.']);
		expect(await content("ai/Plain.md")).toBe("x\n");
	});

	it("does not count a read of a note that the user then changed and notor-mcp edited", async () => {
		const { call, backend } = setup();
		await call(readNote, { path: "ai/Plain" });
		backend.write("ai/Plain.md", "line 1\nline 2\nline 3\nline 4\nline 5 (user)\n");
		expect((await call(replaceInNote, { path: "ai/Plain", changes: [{ old_text: "line 1", new_text: "LINE 1" }] })).isError).toBeUndefined();
		// The session has not seen "(user)", so a whole-note overwrite is still refused.
		expect(text(await call(writeNote, { path: "ai/Plain", content: "x\n" }))).toMatch(/has changed since it was last read/);
	});
});

describe("the gate for writes", () => {
	it.each([
		[writeNote, { path: "notes/Journal", content: "x" }],
		[writeNote, { path: "notes/New", content: "x" }],
		[replaceInNote, { path: "notes/Journal", changes: [{ old_text: "journal", new_text: "j" }] }],
		[updateFrontmatter, { path: "notes/Journal", set: { a: 1 } }],
	] as const)("stages a write outside autoApprovePaths instead of writing it (%#)", async (tool, args) => {
		const { call, backend, content, changeLog, ctx } = setup();
		if (tool === writeNote && args.path === "notes/Journal") await call(readNote, { path: "notes/Journal" });
		const r = await call(tool as never, args as never);
		expect(r.isError).toBeUndefined();
		expect(text(r)).toMatch(/^NOT applied — call submit_for_review\. Staged .* for notes\/(Journal|New)\.md .*Nothing was written to the vault/);
		expect(await content("notes/Journal.md")).toBe("journal\n");
		expect(backend.writes).toEqual([]);
		expect(changeLog.entries).toEqual([]);
		expect(ctx.writes.staging.size).toBe(1);
	});

	it("refuses an excluded note and a dot-segment path, saying nothing was written", async () => {
		const { call, backend } = setup();
		const excluded = await call(writeNote, { path: "shared/Hidden", content: "x" });
		expect(text(excluded)).toMatch(/excludePaths.*Nothing was written\.$/);
		const dot = await call(writeNote, { path: "ai/.secret", content: "x" });
		expect(text(dot)).toMatch(/starts with a dot.*Nothing was written\.$/);
		expect(backend.writes).toEqual([]);
	});
});

describe("replace_in_note", () => {
	it("applies the edits in order, each on the result of the one before, and logs once", async () => {
		const { call, content, changeLog } = setup();
		const r = await call(replaceInNote, {
			path: "ai/Plan",
			changes: [
				{ old_text: "Step one.", new_text: "Step 1." },
				{ old_text: "Step 1.\nStep two.", new_text: "Steps 1 and 2." },
			],
		});
		expect(r).toEqual({ blocks: ["Applied 2 replacements to ai/Plan.md"] });
		expect(await content("ai/Plan.md")).toBe("---\nstatus: design\ntags: [a, b]\n---\n\n# Plan\n\nSteps 1 and 2.\nStep three.\n");
		expect(changeLog.entries).toHaveLength(1);
	});

	it("tolerates whitespace and typographic differences, as Notor's matcher does", async () => {
		const { call, content } = setup({ "ai/T.md": "He said “hello” — twice.\n    indented line\n" });
		await call(replaceInNote, {
			path: "ai/T",
			changes: [
				{ old_text: 'He said "hello" - twice.', new_text: "Changed." },
				{ old_text: "indented line", new_text: "flush" },
			],
		});
		expect(await content("ai/T.md")).toBe("Changed.\n    flush\n");
	});

	it("resolves a bare name like a wikilink and says which note it changed", async () => {
		const { call, content } = setup();
		const r = await call(replaceInNote, { path: "Gamma", changes: [{ old_text: "Gamma body.", new_text: "New body." }] });
		expect(r.blocks).toEqual(["Applied 1 replacement to ai/sub/Gamma.md", '[notor-mcp] "Gamma" is the note ai/sub/Gamma.md.']);
		expect(await content("ai/sub/Gamma.md")).toBe("# Gamma\n\nNew body.\n");
	});

	it("writes nothing when an edit matches nothing, or more than one place", async () => {
		const { call, backend } = setup();
		const none = await call(replaceInNote, { path: "ai/Plan", changes: [{ old_text: "Step one.", new_text: "x" }, { old_text: "nowhere", new_text: "y" }] });
		expect(none.isError).toBe(true);
		expect(text(none)).toBe('Edit 2 did not match any text in ai/Plan.md. No changes were applied. Read the note again with read_note to see its current text. The text to find was: "nowhere"');
		const many = await call(replaceInNote, { path: "ai/Plan", changes: [{ old_text: "Step", new_text: "x" }] });
		expect(text(many)).toMatch(/^Edit 1 matched 3 locations in ai\/Plan\.md\. Add surrounding context/);
		expect(backend.writes).toEqual([]);
	});

	it("checks the changes as Notor does", async () => {
		const { call } = setup();
		expect(text(await call(replaceInNote, { path: "ai/Plan", changes: [] }))).toBe("Missing or empty required parameter: changes");
		expect(text(await call(replaceInNote, { path: "ai/Plan", changes: [{ old_text: "", new_text: "x" }] }))).toBe(
			"Edit 1 has an empty old_text string. The text to find must be non-empty.",
		);
		expect(text(await call(replaceInNote, { path: "ai/Nope", changes: [{ old_text: "a", new_text: "b" }] }))).toBe("Note not found: ai/Nope.md");
	});

	it("skips no-op edits with a warning, and writes nothing when that leaves no change", async () => {
		const { call, backend } = setup();
		const r = await call(replaceInNote, { path: "ai/Plan", changes: [{ old_text: "Step one.", new_text: "Step one." }] });
		expect(r.blocks[0]).toMatch(/^No change: the edits leave ai\/Plan\.md as it is\. Nothing was written\. ⚠️ Edit\(s\) 1 were no-ops/);
		expect(backend.writes).toEqual([]);
		const mixed = await call(replaceInNote, { path: "ai/Plan", changes: [{ old_text: "a", new_text: "a" }, { old_text: "Step two.", new_text: "Two." }] });
		expect(mixed.blocks[0]).toMatch(/^Applied 1 replacement to ai\/Plan\.md ⚠️ Edit\(s\) 1 were no-ops/);
	});

	it("reads again and matches again when an autosave lands between the read and the write (stale)", async () => {
		const { call, backend, content } = setup();
		let first = true;
		backend.beforeApply = (p) => {
			if (first) backend.write(p, `${FILES["ai/Plain.md"]}line 6 typed by the user\n`);
			first = false;
		};
		const r = await call(replaceInNote, { path: "ai/Plain", changes: [{ old_text: "line 1", new_text: "LINE 1" }] });
		expect(r.isError).toBeUndefined();
		expect(await content("ai/Plain.md")).toBe("LINE 1\nline 2\nline 3\nline 4\nline 5\nline 6 typed by the user\n");
	});

	it("gives a normal 'did not match' when the change in between took the targeted text away", async () => {
		const { call, backend, content } = setup();
		backend.beforeApply = (p) => backend.write(p, "line one, reworded\n");
		const r = await call(replaceInNote, { path: "ai/Plain", changes: [{ old_text: "line 1", new_text: "LINE 1" }] });
		expect(text(r)).toMatch(/^Edit 1 did not match any text/);
		expect(await content("ai/Plain.md")).toBe("line one, reworded\n");
	});

	it("gives up after a few stale attempts in a row", async () => {
		const { call, backend } = setup();
		let n = 0;
		backend.beforeApply = (p) => backend.write(p, `${FILES["ai/Plain.md"]}${n++}\n`);
		const r = await call(replaceInNote, { path: "ai/Plain", changes: [{ old_text: "line 1", new_text: "LINE 1" }] });
		expect(text(r)).toMatch(new RegExp(`^Nothing was written\\. ai/Plain\\.md changed on disk each of the ${WRITE_ATTEMPTS} times`));
		expect(n).toBe(WRITE_ATTEMPTS);
	});

	it("applies at once when the unsaved typing is elsewhere in the note", async () => {
		const { call, backend, content, waits } = setup();
		backend.openEditor("ai/Plain.md", "line 1 TYPED\nline 2\nline 3\nline 4\nline 5\n");
		await call(replaceInNote, { path: "ai/Plain", changes: [{ old_text: "line 4", new_text: "LINE 4" }] });
		expect(waits()).toBe(0);
		expect(await content("ai/Plain.md")).toBe("line 1\nline 2\nline 3\nLINE 4\nline 5\n");
	});

	it("waits for the autosave when the edit lands on unsaved typing, then matches on what was saved", async () => {
		const { call, backend, content, waits } = setup();
		backend.openEditor("ai/Plain.md", "line 1\nline 2\nline 3 TYPED\nline 4\nline 5\n");
		const r = await call(replaceInNote, { path: "ai/Plain", changes: [{ old_text: "line 4", new_text: "LINE 4" }] });
		expect(r.isError).toBeUndefined();
		expect(waits()).toBe(1);
		expect(await content("ai/Plain.md")).toBe("line 1\nline 2\nline 3 TYPED\nLINE 4\nline 5\n");
	});

	it("after the autosave, an edit of the line that was typed on no longer matches", async () => {
		const { call, backend, content } = setup();
		backend.openEditor("ai/Plain.md", "line 1\nline 2\nline 3 TYPED\nline 4\nline 5\n");
		const r = await call(replaceInNote, { path: "ai/Plain", changes: [{ old_text: "line 2\nline 3\nline 4", new_text: "merged" }] });
		expect(text(r)).toMatch(/^Edit 1 did not match any text/);
		expect(await content("ai/Plain.md")).toBe("line 1\nline 2\nline 3 TYPED\nline 4\nline 5\n");
	});

	it("gives up while the typing goes on, having waited between the attempts", async () => {
		const { call, backend, content, waits, setOnWait } = setup();
		backend.openEditor("ai/Plain.md", "line 1\nline 2 TYPED\nline 3\nline 4\nline 5\n");
		setOnWait(() => {}); // the user keeps typing: no autosave clears the flag
		const r = await call(replaceInNote, { path: "ai/Plain", changes: [{ old_text: "line 2", new_text: "LINE 2" }] });
		expect(text(r)).toMatch(new RegExp(`^Nothing was written\\. ai/Plain\\.md is open in Obsidian, and the edit would land on or next to lines with unsaved typing\\. It was tried ${WRITE_ATTEMPTS} times`));
		expect(waits()).toBe(WRITE_ATTEMPTS - 1);
		expect(await content("ai/Plain.md")).toBe(FILES["ai/Plain.md"]);
	});

	it("refuses a CRLF note with unsaved typing anywhere", async () => {
		const crlf = "a\r\nb\r\nc\r\nd\r\n";
		const { call, backend, setOnWait } = setup({ "ai/C.md": crlf });
		backend.openEditor("ai/C.md", "a TYPED\nb\nc\nd\n");
		setOnWait(() => {});
		const r = await call(replaceInNote, { path: "ai/C", changes: [{ old_text: "d", new_text: "D" }] });
		expect(text(r)).toMatch(/Windows \(CRLF\) line endings/);
	});

	it("logs a missing dirty flag once per session, and still decides by the buffer", async () => {
		const { call, backend, log, content } = setup();
		backend.openEditor("ai/Plain.md", undefined, "missing");
		await call(replaceInNote, { path: "ai/Plain", changes: [{ old_text: "line 1", new_text: "LINE 1" }] });
		await call(replaceInNote, { path: "ai/Plain", changes: [{ old_text: "line 2", new_text: "LINE 2" }] });
		expect(await content("ai/Plain.md")).toBe("LINE 1\nLINE 2\nline 3\nline 4\nline 5\n");
		expect(log.filter((l) => l.includes("`dirty`"))).toHaveLength(1);
	});

	it("still reports success when the change log cannot be written, and says so", async () => {
		const { call, changeLog, content, log } = setup();
		changeLog.failNext = new Error("disk full");
		const r = await call(replaceInNote, { path: "ai/Plain", changes: [{ old_text: "line 1", new_text: "LINE 1" }] });
		expect(r.isError).toBeUndefined();
		expect(r.blocks[1]).toMatch(/change-log entry could not be/);
		expect(await content("ai/Plain.md")).toMatch(/^LINE 1/);
		expect(log.some((l) => l.includes("disk full"))).toBe(true);
	});

	it("refuses a note that is not valid UTF-8", async () => {
		const { call } = setup();
		expect(text(await call(replaceInNote, { path: "ai/Bad", changes: [{ old_text: "a", new_text: "b" }] }))).toMatch(/not valid UTF-8/);
	});

	it("turns a backend failure into an error result", async () => {
		const { call, backend } = setup();
		backend.failNextWrite = new BackendError("write-unknown", "Obsidian did not confirm the write.");
		expect(await call(replaceInNote, { path: "ai/Plain", changes: [{ old_text: "line 1", new_text: "x" }] })).toEqual({
			blocks: ["Obsidian did not confirm the write."], isError: true,
		});
	});
});

describe("update_frontmatter", () => {
	it("sets and removes keys, touching only their lines", async () => {
		const { call, content, changeLog } = setup();
		const r = await call(updateFrontmatter, { path: "ai/Plan", set: { status: "done", reviewed: true }, remove: ["tags"] });
		expect(r).toEqual({ blocks: ["Updated frontmatter on ai/Plan.md: set 2 properties, removed 1 property"] });
		expect(await content("ai/Plan.md")).toBe("---\nstatus: done\nreviewed: true\n---\n\n# Plan\n\nStep one.\nStep two.\nStep three.\n");
		expect(changeLog.entries).toHaveLength(1);
	});

	it("adds a block to a note without frontmatter", async () => {
		const { call, content } = setup();
		await call(updateFrontmatter, { path: "ai/sub/Gamma", set: { related: ["[[Plan]]"] } });
		expect(await content("ai/sub/Gamma.md")).toBe('---\nrelated:\n  - "[[Plan]]"\n---\n# Gamma\n\nGamma body.\n');
	});

	it("refuses a key in both set and remove, and a call with neither", async () => {
		const { call, backend } = setup();
		expect(text(await call(updateFrontmatter, { path: "ai/Plan", set: { status: "x" }, remove: ["status"] }))).toBe(
			`Nothing was written. "status" is in both 'set' and 'remove'. Name each key in only one of them.`,
		);
		expect(text(await call(updateFrontmatter, { path: "ai/Plan", set: null, remove: null }))).toBe("At least one of 'set' or 'remove' must be provided");
		expect(backend.writes).toEqual([]);
	});

	it("leaves frontmatter that is not valid YAML alone", async () => {
		const { call, backend } = setup({ "ai/Broken.md": "---\na: [1, 2\n---\nbody\n" });
		const r = await call(updateFrontmatter, { path: "ai/Broken", set: { b: 1 } });
		expect(text(r)).toMatch(/^Nothing was written to ai\/Broken\.md\. The note's frontmatter is not valid YAML/);
		expect(backend.writes).toEqual([]);
	});

	it("writes nothing when the frontmatter already says that", async () => {
		const { call, backend } = setup();
		const r = await call(updateFrontmatter, { path: "ai/Plan", remove: ["missing"] });
		expect(r.blocks[0]).toBe("No change: the frontmatter of ai/Plan.md already says that. Nothing was written.");
		expect(backend.writes).toEqual([]);
	});

	it("retries after an autosave in between, on the new text", async () => {
		const { call, backend, content } = setup();
		let first = true;
		backend.beforeApply = (p) => {
			if (first) backend.write(p, FILES["ai/Plan.md"]?.replace("Step three.", "Step three, typed.") ?? "");
			first = false;
		};
		await call(updateFrontmatter, { path: "ai/Plan", set: { status: "done" } });
		expect(await content("ai/Plan.md")).toBe("---\nstatus: done\ntags: [a, b]\n---\n\n# Plan\n\nStep one.\nStep two.\nStep three, typed.\n");
	});

	it("lets a body edit with unsaved typing in the body through", async () => {
		const { call, backend, content, waits } = setup();
		backend.openEditor("ai/Plan.md", FILES["ai/Plan.md"]?.replace("Step three.", "Step three. TYPED"));
		await call(updateFrontmatter, { path: "ai/Plan", set: { status: "done" } });
		expect(waits()).toBe(0);
		expect(await content("ai/Plan.md")).toMatch(/^---\nstatus: done\n/);
	});
});
