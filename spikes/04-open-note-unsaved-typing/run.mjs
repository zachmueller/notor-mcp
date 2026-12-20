// Spike 04: is the compare-and-swap apply safe on a note that is open in the editor
// with unsaved typing?
//
// Each scenario seeds a note, opens it in the scratch vault's window, "types" without
// waiting for the ~2 s autosave, runs the compare-and-swap apply, and then records the
// editor buffer and the file on disk before and after the autosave.
//
// Typing is simulated two ways:
//   - `editor.replaceRange` (a CodeMirror transaction, the same path a keystroke takes
//     from the editor down: it marks the view dirty and schedules the autosave)
//   - CDP `Input.insertText` through `dev:cdp` (input events from the browser side)
//
// Usage: NOTOR_SPIKE_VAULT=<scratch> node spikes/04-open-note-unsaved-typing/run.mjs

import { promises as fs } from "node:fs";
import path from "node:path";
import {
	SCRATCH_DIR, cli, evalEnvelope, parseEnvelope, removeScratch, scratchVault, sleep, tmpFile,
	vaultRoot, waitIndexed,
} from "../lib/obsidian.mjs";

const vault = scratchVault();
const root = await vaultRoot(vault);
const dir = `${SCRATCH_DIR}/open`;

const SEED = "line 1\nline 2\nline 3\nline 4\nline 5\n";

// Same snippet as spike 02.
const APPLY = `(async () => {
	const A = __ARGS__;
	const fs = require('fs');
	try {
		const { base, next } = JSON.parse(fs.readFileSync(A.tmp, 'utf8'));
		const file = app.vault.getAbstractFileByPath(A.path);
		if (!file || file.children) return JSON.stringify({ ok: false, error: 'not-found' });
		let stale = false;
		await app.vault.process(file, (cur) => {
			if (cur !== base) { stale = true; return cur; }
			return next;
		});
		return JSON.stringify(stale ? { ok: false, error: 'stale' } : { ok: true });
	} catch (e) {
		return JSON.stringify({ ok: false, error: 'exception', message: String(e && e.message || e) });
	} finally {
		try { fs.unlinkSync(A.tmp); } catch (e) {}
	}
})()`;

async function apply(rel, base, next) {
	const tmp = await tmpFile(JSON.stringify({ base, next }));
	try {
		const code = APPLY.replace("__ARGS__", () => JSON.stringify({ tmp, path: rel }));
		return parseEnvelope(await cli(vault, ["eval", `code=${code}`]));
	} finally {
		await fs.rm(tmp, { force: true });
	}
}

const VIEW =
	"const leaf = app.workspace.getLeavesOfType('markdown').find(l => l.view.file && l.view.file.path === P.path);" +
	"if (!leaf) throw new Error('note is not open'); const view = leaf.view; const editor = view.editor;";

const ev = async (body, params) => {
	const { envelope, raw } = await evalEnvelope(vault, body, params);
	if (!envelope?.ok) throw new Error(`eval failed: ${raw}`);
	return envelope.value;
};

const disk = (rel) => fs.readFile(path.join(root, rel), "utf8");
const baseOf = (rel) => ev("return await app.vault.adapter.read(P.path);", { path: rel });
const editorState = (rel) =>
	ev(VIEW + "return { text: editor.getValue(), dirty: view.dirty, cursor: editor.getCursor(), mode: view.getMode() };", { path: rel });
const type = (rel, text, line, ch) =>
	ev(VIEW + "editor.replaceRange(P.text, { line: P.line, ch: P.ch }); return null;", { path: rel, text, line, ch });
const setCursor = (rel, line, ch) =>
	ev(VIEW + "editor.setCursor({ line: P.line, ch: P.ch }); editor.focus(); return null;", { path: rel, line, ch });

async function open(name, content = SEED) {
	const rel = `${dir}/${name}.md`;
	await fs.mkdir(path.join(root, dir), { recursive: true });
	await fs.writeFile(path.join(root, rel), content);
	await waitIndexed(vault, rel);
	await cli(vault, ["open", `path=${rel}`]);
	for (let i = 0; i < 50; i++) {
		const ok = await evalEnvelope(vault, VIEW + "return editor.getValue() === P.content;", { path: rel, content });
		if (ok.envelope?.ok && ok.envelope.value) return rel;
		await sleep(100);
	}
	throw new Error(`editor never showed ${rel}`);
}

const close = (rel) =>
	evalEnvelope(
		vault,
		"app.workspace.getLeavesOfType('markdown').filter(l => l.view.file && l.view.file.path === P.path).forEach(l => l.detach()); return null;",
		{ path: rel },
	);

const AUTOSAVE_WAIT = 3500;
const results = [];
const j = JSON.stringify;

/** Record a scenario. `expect` is the content both the editor and the disk should end on. */
async function finish(name, rel, { applied, expect, note }) {
	const right = await editorState(rel);
	const diskRight = await disk(rel);
	await sleep(AUTOSAVE_WAIT);
	const after = await editorState(rel);
	const diskAfter = await disk(rel);
	const consistent = after.text === diskAfter && !after.dirty;
	const pass = expect === undefined ? consistent : consistent && diskAfter === expect;
	results.push({ name, pass });
	console.log(`${expect === undefined ? "OBS " : pass ? "PASS" : "FAIL"}  ${name}`);
	console.log(`      apply → ${j(applied)}${note ? `   (${note})` : ""}`);
	console.log(`      right after apply: editor=${j(right.text)} dirty=${right.dirty} cursor=${j(right.cursor)}`);
	console.log(`                         disk  =${j(diskRight)}`);
	console.log(`      after autosave:    editor=${j(after.text)} dirty=${after.dirty} cursor=${j(after.cursor)}`);
	console.log(`                         disk  =${j(diskAfter)}`);
	if (expect !== undefined && !pass) console.log(`      expected:          ${j(expect)}`);
	if (expect === undefined && !consistent) console.log("      editor and disk DISAGREE after autosave");
	await close(rel);
}

try {
	// A. Baseline: the note is open but clean.
	{
		const rel = await open("a-clean");
		const base = await baseOf(rel);
		const applied = await apply(rel, base, base.replace("line 4", "line 4 MCP"));
		await finish("A. open, no unsaved typing: editor picks up the edit", rel, {
			applied,
			expect: "line 1\nline 2\nline 3\nline 4 MCP\nline 5\n",
		});
	}

	// B. Unsaved typing on line 2, MCP edit on line 4.
	{
		const rel = await open("b-apart");
		await setCursor(rel, 1, 6);
		await type(rel, " TYPED", 1, 6);
		const base = await baseOf(rel); // disk: does not include the typing yet
		const applied = await apply(rel, base, base.replace("line 4", "line 4 MCP"));
		await finish("B. unsaved typing on line 2, MCP edit on line 4: both survive", rel, {
			applied,
			expect: "line 1\nline 2 TYPED\nline 3\nline 4 MCP\nline 5\n",
			note: `base read from disk while dirty = ${j(base)}`,
		});
	}

	// C. MCP edit inserts lines above the typing (offsets shift).
	{
		const rel = await open("c-shift");
		await setCursor(rel, 3, 6);
		await type(rel, " TYPED", 3, 6);
		const base = await baseOf(rel);
		const applied = await apply(rel, base, base.replace("line 1\n", "line 1\nNEW A\nNEW B\n"));
		await finish("C. unsaved typing on line 4, MCP inserts two lines above it: both survive", rel, {
			applied,
			expect: "line 1\nNEW A\nNEW B\nline 2\nline 3\nline 4 TYPED\nline 5\n",
		});
	}

	// D. Typing continues after the apply, before any autosave.
	{
		const rel = await open("d-keep-typing");
		await type(rel, " TYPED-1", 1, 6);
		const base = await baseOf(rel);
		const applied = await apply(rel, base, base.replace("line 4", "line 4 MCP"));
		await type(rel, " TYPED-2", 0, 6);
		await finish("D. type, apply, type again before autosave: all three survive", rel, {
			applied,
			expect: "line 1 TYPED-2\nline 2 TYPED-1\nline 3\nline 4 MCP\nline 5\n",
		});
	}

	// E. Overlap: typing and the MCP edit hit the same line. Observation only: there is
	//    no single right answer, the question is what Obsidian's merge does.
	{
		const rel = await open("e-overlap-short");
		await type(rel, " TYPED", 1, 6);
		const base = await baseOf(rel);
		const applied = await apply(rel, base, base.replace("line 2", "line two (MCP)"));
		await finish("E1. unsaved typing and MCP edit on the SAME short line", rel, { applied });
	}
	{
		const prose =
			"# Design\n\n" +
			"The gate lives inside the server and decides what applies immediately.\n\n" +
			"Staged edits are kept per note until the batch is submitted for review.\n\n" +
			"A change log outside the vault records every applied write.\n";
		const rel = await open("e-overlap-prose", prose);
		// The user is typing at the end of the second paragraph...
		await type(rel, " I am still typing this sentence", 4, 71);
		const base = await baseOf(rel);
		// ...while the MCP rewrites that same paragraph.
		const applied = await apply(
			rel,
			base,
			base.replace(
				"Staged edits are kept per note until the batch is submitted for review.",
				"Staged edits live in a per-note overlay; submitting freezes them into a review.",
			),
		);
		await finish("E2. unsaved typing at the end of a paragraph the MCP rewrites", rel, { applied });
	}

	// F. Whole-note overwrite (write_note) while typing is unsaved. Observation only.
	{
		const rel = await open("f-overwrite");
		await type(rel, " TYPED", 1, 6);
		const base = await baseOf(rel);
		const applied = await apply(rel, base, "# Rewritten\n\ncompletely new body\n");
		await finish("F. unsaved typing, then the MCP overwrites the whole note", rel, { applied });
	}

	// G. Real input events through CDP instead of the editor API.
	{
		const rel = await open("g-cdp");
		await setCursor(rel, 1, 6);
		const cdp = await cli(vault, ["dev:cdp", "method=Input.insertText", `params=${j({ text: " KEYED" })}`]);
		const st = await editorState(rel);
		const base = await baseOf(rel);
		const applied = await apply(rel, base, base.replace("line 4", "line 4 MCP"));
		await finish("G. unsaved typing via CDP Input.insertText, MCP edit on line 4: both survive", rel, {
			applied,
			expect: "line 1\nline 2 KEYED\nline 3\nline 4 MCP\nline 5\n",
			note: `cdp=${j(cdp.trim())} editor after input=${j(st.text)} dirty=${st.dirty}`,
		});
	}

	// H. The realistic stale case: the MCP reads its base, the user's typing autosaves,
	//    then the MCP applies. The compare-and-swap must refuse.
	{
		const rel = await open("h-stale");
		const base = await baseOf(rel);
		await type(rel, " TYPED", 1, 6);
		await sleep(AUTOSAVE_WAIT);
		const applied = await apply(rel, base, base.replace("line 4", "line 4 MCP"));
		const ok = applied?.error === "stale";
		results.push({ name: "H", pass: ok });
		console.log(`${ok ? "PASS" : "FAIL"}  H. base read, then typing autosaves, then apply: refused as stale`);
		console.log(`      apply → ${j(applied)}  disk=${j(await disk(rel))}`);
		await close(rel);
	}

	// I. Reading view (preview mode). The source editor is hidden; is its buffer stale,
	//    and can it clobber the MCP edit when the user switches back and types?
	{
		const rel = await open("i-preview");
		const setMode = (mode) =>
			ev(VIEW + "await leaf.setViewState({ type: 'markdown', state: { file: P.path, mode: P.mode } }); return null;", { path: rel, mode });
		await setMode("preview");
		await sleep(300);
		const base = await baseOf(rel);
		const applied = await apply(rel, base, base.replace("line 4", "line 4 MCP"));
		await sleep(500);
		const inPreview = await ev(
			VIEW + "return { mode: view.getMode(), viewData: view.getViewData(), hiddenEditor: editor.getValue(), rendered: view.previewMode.containerEl.innerText };",
			{ path: rel },
		);
		console.log(`      (I) in reading view after apply → ${j(applied)}`);
		console.log(`          getViewData()=${j(inPreview.viewData)}`);
		console.log(`          hidden editor=${j(inPreview.hiddenEditor)}`);
		console.log(`          rendered text=${j(inPreview.rendered)}`);
		await setMode("source");
		await sleep(300);
		await type(rel, " TYPED", 1, 6);
		await finish("I. edit lands while in reading view; switch back to the editor and type", rel, {
			applied,
			expect: "line 1\nline 2 TYPED\nline 3\nline 4 MCP\nline 5\n",
		});
	}

	// J. Frontmatter edit via processFrontMatter while the body has unsaved typing.
	{
		const rel = await open("j-frontmatter", "---\nstatus: draft\n---\nline 1\nline 2\n");
		await type(rel, " TYPED", 4, 6);
		const r = await evalEnvelope(
			vault,
			"await app.fileManager.processFrontMatter(app.vault.getAbstractFileByPath(P.path), fm => { fm.status = 'done'; }); return null;",
			{ path: rel },
		);
		await finish("J. unsaved typing in the body, processFrontMatter changes a property: both survive", rel, {
			applied: r.envelope,
			expect: "---\nstatus: done\n---\nline 1\nline 2 TYPED\n",
		});
	}
} finally {
	// `dev:cdp` (scenario G) attaches a debugger to the window and leaves it attached.
	await cli(vault, ["dev:debug", "off"]);
	await removeScratch(vault);
}

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exitCode = failed.length ? 1 : 0;
