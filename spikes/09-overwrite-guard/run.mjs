// Spike 09: the `open-and-dirty` guard on a whole-note overwrite.
//
// Spike 04 found that overwriting a whole note drops unsaved typing in an open editor.
// The design answers with a guard in the overwrite snippet: refuse while any open view
// of the note has unsaved typing. This spike adds that guard to a copy of the apply
// snippet from spike 02 and tests it (part A). It also covers the case spike 04 left
// open: an edit that replaces a large region containing the line being typed on
// (part B). Part B found typing being lost, so part C tries a guard for that case too.
//
// Typing is simulated with editor transactions (`editor.replaceRange`), as in spike 04.
//
// Usage: NOTOR_SPIKE_VAULT=<scratch> node spikes/09-overwrite-guard/run.mjs

import { promises as fs } from "node:fs";
import path from "node:path";
import {
	SCRATCH_DIR, cli, evalEnvelope, removeScratch, scratchVault, sleep, tmpFile, vaultRoot,
	waitIndexed,
} from "../lib/obsidian.mjs";

const vault = scratchVault();
const root = await vaultRoot(vault);
const dir = `${SCRATCH_DIR}/guard`;
const j = JSON.stringify;

// ── The fixed snippets ───────────────────────────────────────────────────────────
// `__ARGS__` is the only substitution: a JSON literal `{tmp, out, path}`.
const DONE = `const done = (r) => { const s = JSON.stringify(r); fs.writeFileSync(A.out + '.part', s, 'utf8'); fs.renameSync(A.out + '.part', A.out); return s; };`;

/**
 * Overwrite an existing note, only if it still equals `base` AND no open view of it has
 * unsaved typing.
 *
 * The guard looks at every markdown view of the note, in every pane and window. It runs
 * twice: once up front, and again inside the `vault.process` callback, which Obsidian
 * calls after it has read the file and immediately before it writes. A view without a
 * boolean `dirty` field is reported, never treated as clean.
 */
const OVERWRITE = `(async () => {
	const A = __ARGS__;
	const fs = require('fs');
	${DONE}
	try {
		const { base, next } = JSON.parse(fs.readFileSync(A.tmp, 'utf8'));
		const file = app.vault.getAbstractFileByPath(A.path);
		if (!file || file.children) return done({ ok: false, error: 'not-found' });
		const views = [];
		app.workspace.iterateAllLeaves((leaf) => {
			const v = leaf.view;
			if (v && v.file && v.file.path === A.path && v.getViewType() === 'markdown') views.push(v);
		});
		const guard = () => {
			for (const v of views) {
				if (typeof v.dirty !== 'boolean') return 'dirty-flag-missing';
				if (v.dirty) return 'open-and-dirty';
			}
			return null;
		};
		let refused = guard();
		if (refused) return done({ ok: false, error: refused, openViews: views.length });
		let stale = false;
		await app.vault.process(file, (cur) => {
			refused = guard();
			if (refused) return cur;
			if (cur !== base) { stale = true; return cur; }
			return next;
		});
		if (refused) return done({ ok: false, error: refused, openViews: views.length });
		return done(stale ? { ok: false, error: 'stale' } : { ok: true, openViews: views.length });
	} catch (e) {
		return done({ ok: false, error: 'exception', message: String(e && e.message || e) });
	} finally {
		try { fs.unlinkSync(A.tmp); } catch (e) {}
	}
})()`;

/** The unguarded apply from spike 02, as `replace_in_note` uses it. */
const APPLY = `(async () => {
	const A = __ARGS__;
	const fs = require('fs');
	${DONE}
	try {
		const { base, next } = JSON.parse(fs.readFileSync(A.tmp, 'utf8'));
		const file = app.vault.getAbstractFileByPath(A.path);
		if (!file || file.children) return done({ ok: false, error: 'not-found' });
		let stale = false;
		await app.vault.process(file, (cur) => {
			if (cur !== base) { stale = true; return cur; }
			return next;
		});
		return done(stale ? { ok: false, error: 'stale' } : { ok: true });
	} catch (e) {
		return done({ ok: false, error: 'exception', message: String(e && e.message || e) });
	} finally {
		try { fs.unlinkSync(A.tmp); } catch (e) {}
	}
})()`;

/**
 * A candidate for every content write (part C): the apply from spike 02, refusing only
 * when the lines it replaces touch lines that have unsaved changes in an open editor.
 *
 * Both ranges are measured against the file as it is on disk: the edit's range from
 * `base` to `next`, the user's range from the file to the editor's buffer. The check
 * runs inside the `vault.process` callback, where `cur === base` is already known.
 *
 * If `view.dirty` is missing, the buffer comparison alone decides whether a view has
 * unsaved typing, and the result carries `dirtyFlag: 'missing'`.
 */
const APPLY_GUARDED = `(async () => {
	const A = __ARGS__;
	const fs = require('fs');
	${DONE}
	try {
		const { base, next } = JSON.parse(fs.readFileSync(A.tmp, 'utf8'));
		const file = app.vault.getAbstractFileByPath(A.path);
		if (!file || file.children) return done({ ok: false, error: 'not-found' });
		const views = [];
		app.workspace.iterateAllLeaves((leaf) => {
			const v = leaf.view;
			if (v && v.file && v.file.path === A.path && v.getViewType() === 'markdown') views.push(v);
		});
		const lines = (s) => s.replace(/\\r\\n/g, '\\n').split('\\n');
		// [first changed line, line after the last changed one) of a, compared with b.
		const changed = (a, b) => {
			let p = 0;
			while (p < a.length && p < b.length && a[p] === b[p]) p++;
			let s = 0;
			while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
			return [p, a.length - s];
		};
		const B = lines(base);
		let flagMissing = false;
		const crlf = base.includes('\\r\\n');
		const edit = changed(B, lines(next));
		const guard = () => {
			for (const v of views) {
				const buffer = lines(v.getViewData());
				// view.dirty is not part of Obsidian's API. If it is gone, fall back to
				// the documented signal: the view's buffer differs from the file.
				let unsaved = v.dirty;
				if (typeof unsaved !== 'boolean') {
					flagMissing = true;
					unsaved = buffer.join('\\n') !== B.join('\\n');
				}
				if (!unsaved) continue;
				// Obsidian does not merge an outside change into a dirty editor when the
				// file has CRLF line endings: its next autosave writes the edit away.
				if (crlf) return { error: 'open-and-dirty', reason: 'crlf' };
				const user = changed(B, buffer);
				// Touching counts: a neighbouring line is close enough to misplace text.
				if (user[0] <= edit[1] && user[1] >= edit[0]) return { error: 'open-and-dirty', editLines: edit, unsavedLines: user };
			}
			return null;
		};
		let stale = false;
		let refused = null;
		await app.vault.process(file, (cur) => {
			if (cur !== base) { stale = true; return cur; }
			refused = guard();
			return refused ? cur : next;
		});
		// Reported on every outcome, so the server can say once that the flag is gone.
		const note = flagMissing ? { dirtyFlag: 'missing' } : {};
		if (stale) return done({ ok: false, error: 'stale', ...note });
		if (refused) return done({ ok: false, ...refused, ...note });
		return done({ ok: true, editLines: edit, ...note });
	} catch (e) {
		return done({ ok: false, error: 'exception', message: String(e && e.message || e) });
	} finally {
		try { fs.unlinkSync(A.tmp); } catch (e) {}
	}
})()`;

async function run(snippet, relPath, base, next) {
	const tmp = await tmpFile(j({ base, next }));
	const out = `${tmp}.result`;
	try {
		const code = snippet.replace("__ARGS__", () => j({ tmp, out, path: relPath }));
		const t0 = performance.now();
		await cli(vault, ["eval", `code=${code}`]);
		const ms = Math.round(performance.now() - t0);
		let envelope = null;
		try { envelope = JSON.parse(await fs.readFile(out, "utf8")); } catch { /* no result file: failure */ }
		return { ...envelope, ms };
	} finally {
		await fs.rm(tmp, { force: true });
		await fs.rm(out, { force: true });
		await fs.rm(`${out}.part`, { force: true });
	}
}
const overwrite = (rel, base, next) => run(OVERWRITE, rel, base, next);
const apply = (rel, base, next) => run(APPLY, rel, base, next);
const applyGuarded = (rel, base, next) => run(APPLY_GUARDED, rel, base, next);

// ── Helpers ──────────────────────────────────────────────────────────────────────
const results = [];
const check = (name, pass, detail) => {
	results.push({ name, pass });
	console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? `\n      ${detail}` : ""}`);
};
const obs = (name, detail) => console.log(`OBS   ${name}${detail ? `\n      ${detail}` : ""}`);
const section = (s) => console.log(`\n── ${s}`);
const show = (r) => j(r && { ok: r.ok, error: r.error, reason: r.reason, dirtyFlag: r.dirtyFlag, openViews: r.openViews, editLines: r.editLines, unsavedLines: r.unsavedLines });

const ev = async (body, params) => {
	const { envelope, raw } = await evalEnvelope(vault, body, params);
	if (!envelope?.ok) throw new Error(`eval failed: ${raw}`);
	return envelope.value;
};
const disk = (rel) => fs.readFile(path.join(root, rel), "utf8");
const baseOf = (rel) => ev("return await app.vault.adapter.read(P.path);", { path: rel });

/** Every markdown view of the note, in pane order. */
const VIEWS =
	"const views = []; app.workspace.iterateAllLeaves(l => { const v = l.view; if (v && v.file && v.file.path === P.path && v.getViewType() === 'markdown') views.push(v); });" +
	"if (!views.length) throw new Error('note is not open');";
const state = (rel) =>
	ev(
		VIEWS + "const cur = await app.vault.adapter.read(P.path);" +
		"return views.map(v => ({ text: v.editor.getValue(), dirty: v.dirty, mode: v.getMode(), bufferDiffers: v.getViewData() !== cur.replace(/\\r\\n/g, '\\n') }));",
		{ path: rel },
	);
const type = (rel, text, line, ch, pane = 0) =>
	ev(VIEWS + "views[P.pane].editor.replaceRange(P.text, { line: P.line, ch: P.ch }); return null;", { path: rel, text, line, ch, pane });
const untype = (rel, line, from, to, pane = 0) =>
	ev(VIEWS + "views[P.pane].editor.replaceRange('', { line: P.line, ch: P.from }, { line: P.line, ch: P.to }); return null;", { path: rel, line, from, to, pane });

/** Close every tab that shows a note of this spike, in any window. */
const closeAll = () =>
	ev(
		"const ls = []; app.workspace.iterateAllLeaves(l => { if (l.view && l.view.file && l.view.file.path.startsWith(P.dir)) ls.push(l); }); ls.forEach(l => l.detach()); return ls.length;",
		{ dir: SCRATCH_DIR },
	);

async function open(name, content) {
	// A fresh tab each time: `open` reuses the active tab, including its reading mode.
	await closeAll();
	const rel = `${dir}/${name}.md`;
	await fs.mkdir(path.join(root, dir), { recursive: true });
	await fs.writeFile(path.join(root, rel), content);
	await waitIndexed(vault, rel);
	await cli(vault, ["open", `path=${rel}`]);
	for (let i = 0; i < 50; i++) {
		const ok = await evalEnvelope(vault, VIEWS + "return views[0].editor.getValue() === P.content;", { path: rel, content: content.replace(/\r\n/g, "\n") });
		if (ok.envelope?.ok && ok.envelope.value) return rel;
		await sleep(100);
	}
	throw new Error(`editor never showed ${rel}`);
}
const SEED = "line 1\nline 2\nline 3\nline 4\nline 5\n";
const NEW = "# Rewritten\n\ncompletely new body\n";
const AUTOSAVE_WAIT = 3500;

try {
	// ── A. The guard ────────────────────────────────────────────────────────────────
	section("A. Overwrite guard");

	// A1. Not open at all.
	{
		const rel = `${dir}/a1-closed.md`;
		await fs.mkdir(path.join(root, dir), { recursive: true });
		await fs.writeFile(path.join(root, rel), SEED);
		await waitIndexed(vault, rel);
		const r = await overwrite(rel, SEED, NEW);
		check("note not open: applied", r.ok === true && r.openViews === 0 && (await disk(rel)) === NEW, `${show(r)} ${r.ms} ms`);
	}

	// A2. Open, nothing unsaved.
	{
		const rel = await open("a2-clean", SEED);
		const r = await overwrite(rel, await baseOf(rel), NEW);
		await sleep(300);
		const st = await state(rel);
		check("open and clean: applied, and the editor shows the new note", r.ok === true && r.openViews === 1 && (await disk(rel)) === NEW && st[0].text === NEW, show(r));
	}

	// A3. Open with unsaved typing.
	{
		const rel = await open("a3-dirty", SEED);
		await type(rel, " TYPED", 1, 6);
		const base = await baseOf(rel);
		const r = await overwrite(rel, base, NEW);
		const right = await state(rel);
		const diskRight = await disk(rel);
		await sleep(AUTOSAVE_WAIT);
		check(
			"open with unsaved typing: refused as `open-and-dirty`, nothing written, typing saved by the autosave",
			r.error === "open-and-dirty" && diskRight === SEED && right[0].text.includes("TYPED") && (await disk(rel)) === "line 1\nline 2 TYPED\nline 3\nline 4\nline 5\n",
			`${show(r)} ${r.ms} ms; disk right after=${j(diskRight)}; disk after autosave=${j(await disk(rel))}`,
		);
	}

	// A4. What the MCP's retry sees: the same overwrite, repeated until it stops being refused.
	const retry = async (rel, base, next) => {
		const t0 = Date.now();
		const seen = [];
		for (let i = 0; i < 24; i++) {
			const r = await overwrite(rel, base, next);
			const label = r.ok ? "ok" : r.error;
			if (seen.at(-1)?.result !== label) seen.push({ result: label, atMs: Date.now() - t0 });
			if (label !== "open-and-dirty") break;
			await sleep(250);
		}
		return seen;
	};
	{
		const rel = await open("a4-retry", SEED);
		await type(rel, " TYPED", 1, 6);
		const base = await baseOf(rel);
		const seen = await retry(rel, base, NEW);
		check(
			"retrying the same overwrite after real typing never succeeds: `open-and-dirty` until the autosave, then `stale`",
			j(seen.map((s) => s.result)) === j(["open-and-dirty", "stale"]) && (await disk(rel)) === "line 1\nline 2 TYPED\nline 3\nline 4\nline 5\n",
			`${j(seen)}; disk=${j(await disk(rel))}`,
		);
	}
	// A5. The one way a retry does succeed: the typing nets out to no change.
	{
		const rel = await open("a5-undone", SEED);
		await type(rel, " TYPED", 1, 6);
		await untype(rel, 1, 6, 12);
		const st = await state(rel);
		const seen = await retry(rel, await baseOf(rel), NEW);
		check(
			"typed and deleted again (buffer equals the file, flag still set): refused, then applied once the flag clears",
			st[0].dirty === true && st[0].bufferDiffers === false && j(seen.map((s) => s.result)) === j(["open-and-dirty", "ok"]) && (await disk(rel)) === NEW,
			`dirty=${st[0].dirty} bufferDiffersFromDisk=${st[0].bufferDiffers}; ${j(seen)}`,
		);
	}

	// A6. When the flag clears, with one keystroke and with continuous typing. Sampled
	//     inside the app, so the timing is not blurred by CLI round trips.
	{
		const rel = await open("a6-timing", SEED);
		const t = await ev(
			VIEWS + `
			const view = views[0], editor = view.editor;
			const watch = async (keyEveryMs, typeForMs) => {
				const t0 = Date.now(); const samples = []; const saves = [];
				const ref = app.vault.on('modify', f => { if (f.path === P.path) saves.push(Date.now() - t0); });
				editor.replaceRange('y', { line: 0, ch: 6 });
				const typer = keyEveryMs ? setInterval(() => editor.replaceRange('y', { line: 0, ch: 6 }), keyEveryMs) : null;
				const sampler = setInterval(() => samples.push([Date.now() - t0, view.dirty]), 20);
				await new Promise(r => setTimeout(r, typeForMs));
				if (typer) clearInterval(typer);
				await new Promise(r => setTimeout(r, 3000));
				clearInterval(sampler); app.vault.offref(ref);
				const cleanWhileTyping = samples.filter(([at, dirty]) => at < typeForMs && !dirty).length * 20;
				return { saves, firstClear: (samples.find(([, dirty]) => !dirty) || [null])[0], cleanMsWhileTyping: cleanWhileTyping };
			};
			return { once: await watch(0, 0), continuous: await watch(300, 7000) };`,
			{ path: rel },
		);
		const gaps = t.continuous.saves.slice(1).map((s, i) => s - t.continuous.saves[i]);
		// Usually 2.0 s. Sometimes about 1.5 s: the save timer does not restart on a
		// keystroke, so one that Obsidian started shortly before still counts.
		check(
			"one keystroke: the note is saved and the flag clears within 2 s",
			t.once.saves.length === 1 && t.once.firstClear > 1000 && t.once.firstClear < 2600,
			`saved at ${t.once.saves[0]} ms, flag clear at ${t.once.firstClear} ms`,
		);
		check(
			"continuous typing (a key every 0.3 s for 7 s): saved every 2 s all the same, flag clear from each save to the next key",
			t.continuous.saves.length >= 3 && gaps.every((g) => g > 1800 && g < 2600) && t.continuous.cleanMsWhileTyping > 0,
			`saves at ${j(t.continuous.saves)} ms; flag clear for ${t.continuous.cleanMsWhileTyping} ms of the 7 s`,
		);

		// An overwrite fired repeatedly while typing goes on is never applied.
		const base = await baseOf(rel);
		const seen = {};
		const t1 = Date.now();
		while (Date.now() - t1 < 6000) {
			await type(rel, "z", 1, 6);
			const r = await overwrite(rel, base, NEW);
			const label = r.ok ? "ok" : r.error;
			seen[label] = (seen[label] ?? 0) + 1;
			await sleep(150);
		}
		check(
			"an overwrite repeated for 6 s of continuous typing is never applied: refused, or stale after a save",
			!seen.ok && seen["open-and-dirty"] > 0 && Object.keys(seen).every((k) => k === "open-and-dirty" || k === "stale"),
			j(seen),
		);
		await sleep(AUTOSAVE_WAIT);
	}

	// A7. The undocumented field is missing.
	{
		const rel = await open("a7-missing", SEED);
		await type(rel, " TYPED", 1, 6);
		const how = await ev(
			VIEWS + "const v = views[0]; const own = Object.prototype.hasOwnProperty.call(v, 'dirty'); delete v.dirty; return { wasOwnProperty: own, typeAfterDelete: typeof v.dirty };",
			{ path: rel },
		);
		const base = await baseOf(rel);
		const r = await overwrite(rel, base, NEW);
		const naive = await ev(
			"return app.workspace.getLeavesOfType('markdown').some(l => l.view.file && l.view.file.path === P.path && l.view.dirty);",
			{ path: rel },
		);
		const st = await state(rel);
		check(
			"`view.dirty` missing: reported as `dirty-flag-missing`, nothing written, the typing is still in the editor",
			how.typeAfterDelete === "undefined" && r.error === "dirty-flag-missing" && (await disk(rel)) === SEED && st[0].text.includes("TYPED"),
			`${show(r)}; field removed for the test: ${j(how)}`,
		);
		check("a guard that only tests `view.dirty` for truth would have called this note clean", naive === false, `naive check → ${naive}`);
		// Put the field back so the editor can save and close normally.
		await ev(VIEWS + "views[0].dirty = true; views[0].requestSave(); return null;", { path: rel });
		await sleep(AUTOSAVE_WAIT);
		obs("after the field is put back the note saves as usual", j(await disk(rel)));
	}

	// A8. The same note in two panes.
	{
		const rel = await open("a8-two-panes", SEED);
		await ev("const leaf = app.workspace.getLeaf('split'); await leaf.openFile(app.vault.getAbstractFileByPath(P.path)); return null;", { path: rel });
		await sleep(800);
		const clean = await state(rel);
		const r0 = await overwrite(rel, await baseOf(rel), SEED.replace("line 5", "line five"));
		const afterClean = await disk(rel);
		check("two panes, both clean: applied", clean.length === 2 && r0.ok === true && r0.openViews === 2 && afterClean.includes("line five"), show(r0));
		await sleep(500);

		await type(rel, " TYPED", 1, 6, 1); // in the second pane
		const st = await state(rel);
		const base = await baseOf(rel);
		const r = await overwrite(rel, base, NEW);
		check(
			"typing in the second pane: both editors show it, but only that pane's flag is set",
			st.every((s) => s.text.includes("TYPED")) && st[0].dirty === false && st[1].dirty === true,
			`dirty per pane=${j(st.map((s) => s.dirty))}`,
		);
		check("the guard still refuses, because it looks at every view of the note", r.error === "open-and-dirty" && (await disk(rel)) === afterClean, show(r));
		await sleep(AUTOSAVE_WAIT);
		await type(rel, " AGAIN", 2, 6, 0); // now in the first pane
		const st2 = await state(rel);
		const r2 = await overwrite(rel, await baseOf(rel), NEW);
		check("typing in the first pane: refused as well", r2.error === "open-and-dirty" && st2[0].dirty === true && st2[1].dirty === false, `${show(r2)} dirty per pane=${j(st2.map((s) => s.dirty))}`);
		await sleep(AUTOSAVE_WAIT);
		const final = await disk(rel);
		check("no typing from either pane was lost", final.includes("line 2 TYPED") && final.includes("line 3 AGAIN"), j(final));
	}

	// A9. Reading view.
	{
		const rel = await open("a9-reading", SEED);
		await type(rel, " TYPED", 1, 6);
		await ev(VIEWS + "await views[0].leaf.setViewState({ type: 'markdown', state: { file: P.path, mode: 'preview' } }); return null;", { path: rel });
		await sleep(200);
		const st = await state(rel);
		const r = await overwrite(rel, await baseOf(rel), NEW);
		obs("typed, then switched to reading view at once", `mode=${st[0].mode} dirty=${st[0].dirty} → ${show(r)}; disk=${j(await disk(rel))}`);
		await sleep(AUTOSAVE_WAIT);
		const r2 = await overwrite(rel, await baseOf(rel), NEW);
		check("reading view, nothing unsaved: applied", r2.ok === true && (await disk(rel)) === NEW, show(r2));
	}

	// A10. A documented signal to compare against: the view's buffer (`getViewData()`)
	//      against the file, line endings normalised. Does it agree with the
	//      undocumented flag?
	{
		const rows = [];
		const sample = async (label, rel) => { for (const [i, s] of (await state(rel)).entries()) rows.push({ label: `${label}${i ? ` (pane ${i + 1})` : ""}`, dirty: s.dirty, bufferDiffers: s.bufferDiffers }); };
		const rel = await open("a10-signal", SEED);
		await sample("clean", rel);
		await type(rel, " TYPED", 1, 6);
		await sample("typed", rel);
		await sleep(AUTOSAVE_WAIT);
		await sample("after autosave", rel);
		await ev("const leaf = app.workspace.getLeaf('split'); await leaf.openFile(app.vault.getAbstractFileByPath(P.path)); return null;", { path: rel });
		await sleep(800);
		await type(rel, " TWO", 2, 6, 1);
		await sample("two panes, typed in pane 2", rel);
		await sleep(AUTOSAVE_WAIT);
		await closeAll();
		const crlf = await open("a10-crlf", "c1\r\nc2\r\n");
		await sample("CRLF note, clean", crlf);
		await type(crlf, " TYPED", 0, 2);
		await sample("CRLF note, typed", crlf);
		await sleep(AUTOSAVE_WAIT);
		await sample("CRLF note, after autosave", crlf);
		const undone = await open("a10-undone", SEED);
		await type(undone, " TYPED", 1, 6);
		await untype(undone, 1, 6, 12);
		await sample("typed and deleted again", undone);
		await sleep(AUTOSAVE_WAIT);
		obs("a CRLF note after typing and autosave", `on disk: ${j(await disk(crlf))}`);
		for (const r of rows) console.log(`      | ${r.label} | ${r.dirty} | ${r.bufferDiffers} |`);
		const disagree = rows.filter((r) => r.dirty !== r.bufferDiffers);
		obs(
			"buffer differs from the file, against `view.dirty`",
			`${rows.length - disagree.length}/${rows.length} agree; differs in: ${j(disagree.map((r) => r.label))}`,
		);
	}

	// A11. Cost of the guard.
	{
		const rel = `${dir}/a11-latency.md`;
		await fs.writeFile(path.join(root, rel), "0\n");
		await waitIndexed(vault, rel);
		await cli(vault, ["open", `path=${rel}`]);
		await sleep(500);
		const times = [];
		for (let i = 0; i < 10; i++) {
			const r = await overwrite(rel, `${i}\n`, `${i + 1}\n`);
			if (r.ok) times.push(r.ms);
		}
		times.sort((a, b) => a - b);
		check("10 sequential guarded overwrites of an open note all succeed", times.length === 10, `ms min=${times[0]} median=${times[5]} max=${times[9]}`);
	}
	await closeAll();

	// ── B. A replace that covers the line being typed on ────────────────────────────
	// The unguarded apply, as `replace_in_note` uses it. Observation: where does the
	// typed text end up when the replaced region contains its line?
	section("B. `replace_in_note` over a large region that contains the typed line");
	const LINES = [
		"# Plan",
		"",
		"The gate lives inside the server and decides what applies immediately.",
		"Staged edits are kept per note until the batch is submitted for review.",
		"A change log outside the vault records every applied write.",
		"The review page shows one merge view per note.",
		"Conflicts appear as markers in the editable document.",
		"Moves are staged like edits and applied after them.",
		"Excluded folders are invisible to every tool.",
		"The backend talks to the app through its command line.",
		"Temp files live outside the vault and are removed afterwards.",
		"",
		"## Later",
		"",
		"Nothing in this section is touched.",
		"",
	];
	const DOC = LINES.join("\n");
	const REGION = [3, 10]; // lines 4–11, eight lines of prose; the typing is on line 7
	const TYPED_LINE = 6;
	const rewrite = (fn) => LINES.map((l, i) => (i >= REGION[0] && i <= REGION[1] ? fn(l, i) : l)).filter((l) => l !== null).join("\n");
	const scenarios = [
		{
			name: "every line of the region reworded",
			type: (rel) => type(rel, " AND I AM TYPING HERE", TYPED_LINE, LINES[TYPED_LINE].length),
			next: rewrite((l, i) => `Reworded sentence number ${i} that shares nothing with the old one.`),
		},
		{
			name: "region reworded, the typed line itself left as it was",
			type: (rel) => type(rel, " AND I AM TYPING HERE", TYPED_LINE, LINES[TYPED_LINE].length),
			next: rewrite((l, i) => (i === TYPED_LINE ? l : `Reworded sentence number ${i} that shares nothing with the old one.`)),
		},
		{
			name: "every line of the region lightly edited",
			type: (rel) => type(rel, " AND I AM TYPING HERE", TYPED_LINE, LINES[TYPED_LINE].length),
			next: rewrite((l) => l.replace(/\.$/, ", as decided.")),
		},
		{
			name: "region deleted",
			type: (rel) => type(rel, " AND I AM TYPING HERE", TYPED_LINE, LINES[TYPED_LINE].length),
			next: rewrite(() => null),
		},
		{
			name: "region replaced by a two-line summary",
			type: (rel) => type(rel, " AND I AM TYPING HERE", TYPED_LINE, LINES[TYPED_LINE].length),
			next: rewrite((l, i) => (i === REGION[0] ? "Summary line one of the section." : i === REGION[0] + 1 ? "Summary line two of the section." : null)),
		},
		{
			name: "typing in the MIDDLE of a line of the reworded region",
			type: (rel) => type(rel, "TYPED-MID ", TYPED_LINE, 10),
			next: rewrite((l, i) => `Reworded sentence number ${i} that shares nothing with the old one.`),
		},
		{
			name: "a NEW line typed inside the reworded region",
			type: (rel) => type(rel, "\nA whole new sentence I am typing.", TYPED_LINE, LINES[TYPED_LINE].length),
			next: rewrite((l, i) => `Reworded sentence number ${i} that shares nothing with the old one.`),
		},
		{
			name: "everything below the title replaced (the largest edit short of a whole-note overwrite)",
			type: (rel) => type(rel, " AND I AM TYPING HERE", TYPED_LINE, LINES[TYPED_LINE].length),
			next: "# Plan\n\nA new body.\n\nSecond paragraph of the new body.\n",
		},
	];
	const only = (fn) => LINES.map((l, i) => (i === TYPED_LINE ? fn(l) : l)).filter((l) => l !== null).join("\n");
	scenarios.push(
		{
			name: "ONLY the typed line reworded beyond recognition (a one-line edit)",
			type: (rel) => type(rel, " AND I AM TYPING HERE", TYPED_LINE, LINES[TYPED_LINE].length),
			next: only(() => "Reworded sentence that shares nothing with the old one."),
		},
		{
			name: "ONLY the typed line reworded, half of its words kept",
			type: (rel) => type(rel, " AND I AM TYPING HERE", TYPED_LINE, LINES[TYPED_LINE].length),
			next: only(() => "Conflicts show up as markers inside the merge view."),
		},
		{
			name: "ONLY the typed line deleted",
			type: (rel) => type(rel, " AND I AM TYPING HERE", TYPED_LINE, LINES[TYPED_LINE].length),
			next: only(() => null),
		},
	);
	const tally = { kept: 0, lost: 0 };
	for (const [n, s] of scenarios.entries()) {
		const rel = await open(`b${n + 1}`, DOC);
		await s.type(rel);
		const typedText = (await state(rel))[0].text;
		const typed = /AND I AM TYPING HERE|TYPED-MID|A whole new sentence I am typing\./.exec(typedText)[0];
		const base = await baseOf(rel);
		const r = await apply(rel, base, s.next);
		await sleep(AUTOSAVE_WAIT);
		const final = await disk(rel);
		const st = await state(rel);
		const consistent = st[0].text === final && !st[0].dirty;
		const finalLines = final.split("\n");
		const at = finalLines.findIndex((l) => l.includes(typed));
		const verdict = at < 0 ? "LOST" : "kept";
		tally[at < 0 ? "lost" : "kept"]++;
		const mcpIntact = s.next.split("\n").filter((l) => l).every((l) => finalLines.some((f) => f.includes(l)));
		obs(
			`B${n + 1}. ${s.name}: typed text ${verdict}`,
			`apply → ${show(r)}; editor and file agree=${consistent}; all of the MCP's lines intact=${mcpIntact}` +
			(at >= 0 ? `\n      line ${at + 1} of the result: ${j(finalLines[at])}` : `\n      result: ${j(final)}`),
		);
		await closeAll();
	}
	console.log(`\n      typed text over ${scenarios.length} scenarios: ${j(tally)}`);

	// The reverse loss: a note with CRLF line endings. Edit and typing are far apart.
	{
		const body = "c1\r\nc2\r\nc3\r\nc4\r\n";
		const rel = await open("b-crlf", body);
		await type(rel, " TYPED", 0, 2);
		const r = await apply(rel, await baseOf(rel), body.replace("c4", "c4 MCP"));
		const diskRight = await disk(rel);
		const editorRight = (await state(rel))[0].text;
		await sleep(AUTOSAVE_WAIT);
		const final = await disk(rel);
		check(
			"CRLF note, typing on line 1, edit on line 4: the editor does not take the edit in, and its autosave writes the MCP's edit away",
			r.ok === true && diskRight.includes("c4 MCP") && !editorRight.includes("c4 MCP") && !final.includes("c4 MCP") && final.includes("c1 TYPED"),
			`apply → ${show(r)}; right after: disk=${j(diskRight)} editor=${j(editorRight)}; after autosave: disk=${j(final)}`,
		);
		const clean = await open("b-crlf-clean", body);
		const r2 = await apply(clean, body, body.replace("c4", "c4 MCP"));
		await sleep(500);
		check("CRLF note open with nothing unsaved: the edit is taken in as usual", r2.ok === true && (await state(clean))[0].text.includes("c4 MCP") && (await disk(clean)) === body.replace("c4", "c4 MCP"), j(await disk(clean)));
		await closeAll();
	}

	// ── C. A guard for that case ────────────────────────────────────────────────────
	section("C. Candidate: refuse any edit whose lines touch lines with unsaved typing");
	{
		let refused = 0;
		let typingSaved = 0;
		let untouched = 0;
		let wouldRematch = 0;
		for (const [n, s] of scenarios.entries()) {
			const rel = await open(`c${n + 1}`, DOC);
			await s.type(rel);
			const typed = /AND I AM TYPING HERE|TYPED-MID|A whole new sentence I am typing\./.exec((await state(rel))[0].text)[0];
			const base = await baseOf(rel);
			const r = await applyGuarded(rel, base, s.next);
			if (r.error === "open-and-dirty") refused++;
			if ((await disk(rel)) === DOC) untouched++;
			await sleep(AUTOSAVE_WAIT);
			const final = await disk(rel);
			if (final.includes(typed)) typingSaved++;
			// What the MCP's retry would then do: read again and look for the old text.
			const oldRegion = LINES.slice(REGION[0], REGION[1] + 1).join("\n");
			if (final.includes(oldRegion)) wouldRematch++;
			await closeAll();
		}
		check(
			`all ${scenarios.length} scenarios of part B: refused as \`open-and-dirty\`, file untouched, typing saved by the autosave`,
			refused === scenarios.length && untouched === scenarios.length && typingSaved === scenarios.length,
			`refused=${refused} untouched=${untouched} typing on disk afterwards=${typingSaved}; the old region text still matches exactly after the autosave in ${wouldRematch}`,
		);
	}
	{
		// The cases spike 04 found safe must still go through.
		let rel = await open("c-apart", SEED);
		await type(rel, " TYPED", 1, 6);
		let base = await baseOf(rel);
		let r = await applyGuarded(rel, base, base.replace("line 4", "line 4 MCP"));
		await sleep(AUTOSAVE_WAIT);
		check("typing on line 2, edit on line 4: applied, both survive", r.ok === true && (await disk(rel)) === "line 1\nline 2 TYPED\nline 3\nline 4 MCP\nline 5\n", `${show(r)} ${j(await disk(rel))}`);

		rel = await open("c-insert-above", SEED);
		await type(rel, " TYPED", 3, 6);
		base = await baseOf(rel);
		r = await applyGuarded(rel, base, base.replace("line 1\n", "line 1\nNEW A\nNEW B\n"));
		await sleep(AUTOSAVE_WAIT);
		check("typing on line 4, two lines inserted after line 1: applied, both survive", r.ok === true && (await disk(rel)) === "line 1\nNEW A\nNEW B\nline 2\nline 3\nline 4 TYPED\nline 5\n", `${show(r)} ${j(await disk(rel))}`);

		rel = await open("c-frontmatter", "---\nstatus: draft\n---\nline 1\nline 2\n");
		await type(rel, " TYPED", 4, 6);
		base = await baseOf(rel);
		r = await applyGuarded(rel, base, base.replace("status: draft", "status: done"));
		await sleep(AUTOSAVE_WAIT);
		check("typing in the body, frontmatter line changed: applied, both survive", r.ok === true && (await disk(rel)) === "---\nstatus: done\n---\nline 1\nline 2 TYPED\n", `${show(r)} ${j(await disk(rel))}`);

		rel = await open("c-adjacent", SEED);
		await type(rel, " TYPED", 1, 6);
		base = await baseOf(rel);
		r = await applyGuarded(rel, base, base.replace("line 3", "line 3 MCP"));
		await sleep(AUTOSAVE_WAIT);
		check("typing on line 2, edit on the next line: refused (touching lines count)", r.error === "open-and-dirty" && (await disk(rel)) === "line 1\nline 2 TYPED\nline 3\nline 4\nline 5\n", `${show(r)} ${j(await disk(rel))}`);

		rel = await open("c-clean", SEED);
		r = await applyGuarded(rel, SEED, NEW);
		check("whole-note overwrite of a clean open note: applied", r.ok === true && (await disk(rel)) === NEW, show(r));

		rel = await open("c-overwrite", SEED);
		await type(rel, " TYPED", 1, 6);
		r = await applyGuarded(rel, await baseOf(rel), NEW);
		await sleep(AUTOSAVE_WAIT);
		check("whole-note overwrite with unsaved typing: refused, so this one rule also covers part A", r.error === "open-and-dirty" && (await disk(rel)).includes("TYPED"), show(r));

		rel = await open("c-crlf", "c1\r\nc2\r\nc3\r\nc4\r\n");
		await type(rel, " TYPED", 0, 2);
		base = await baseOf(rel);
		r = await applyGuarded(rel, base, base.replace("c4", "c4 MCP"));
		const crlfRight = await disk(rel);
		await sleep(AUTOSAVE_WAIT);
		check(
			"a CRLF note with unsaved typing anywhere: refused, because Obsidian would not merge the edit",
			r.error === "open-and-dirty" && r.reason === "crlf" && crlfRight === base && (await disk(rel)).includes("c1 TYPED"),
			`${show(r)} ${j(await disk(rel))}`,
		);
		rel = await open("c-crlf-clean", "c1\r\nc2\r\nc3\r\nc4\r\n");
		r = await applyGuarded(rel, "c1\r\nc2\r\nc3\r\nc4\r\n", "c1\r\nc2\r\nc3\r\nc4 MCP\r\n");
		check("a CRLF note open and clean: applied, line endings kept", r.ok === true && (await disk(rel)) === "c1\r\nc2\r\nc3\r\nc4 MCP\r\n", `${show(r)} ${j(await disk(rel))}`);
		await closeAll();
	}
	{
		// `view.dirty` missing: the buffer comparison takes over. The field is deleted
		// from the view for the test, as in A7. That also changes how Obsidian itself
		// treats the view, so only the snippet's decision is checked here, not what
		// Obsidian does with an edit that is let through next to unsaved typing.
		const dropFlag = (rel) => ev(VIEWS + "delete views[0].dirty; return typeof views[0].dirty;", { path: rel });
		const restoreFlag = (rel, dirty) => ev(VIEWS + "views[0].dirty = P.dirty; if (P.dirty) views[0].requestSave(); return null;", { path: rel, dirty });

		let rel = await open("c-noflag-overlap", SEED);
		await type(rel, " TYPED", 1, 6);
		await dropFlag(rel);
		let r = await applyGuarded(rel, await baseOf(rel), SEED.replace("line 2", "line two"));
		const diskRight = await disk(rel);
		await restoreFlag(rel, true);
		await sleep(AUTOSAVE_WAIT);
		check(
			"flag missing, typing on the edited line: refused through the buffer comparison, and the result says the flag is missing",
			r.error === "open-and-dirty" && r.dirtyFlag === "missing" && diskRight === SEED && (await disk(rel)).includes("line 2 TYPED"),
			`${show(r)} ${j(await disk(rel))}`,
		);

		rel = await open("c-noflag-overwrite", SEED);
		await type(rel, " TYPED", 1, 6);
		await dropFlag(rel);
		r = await applyGuarded(rel, await baseOf(rel), NEW);
		await restoreFlag(rel, true);
		await sleep(AUTOSAVE_WAIT);
		check("flag missing, whole-note overwrite with unsaved typing: refused", r.error === "open-and-dirty" && r.dirtyFlag === "missing" && (await disk(rel)).includes("TYPED"), show(r));

		rel = await open("c-noflag-apart", SEED);
		await type(rel, " TYPED", 1, 6);
		await dropFlag(rel);
		const st = (await state(rel))[0];
		const decision = await ev(
			VIEWS + "const lines = s => s.replace(/\\r\\n/g, '\\n').split('\\n'); const B = lines(await app.vault.adapter.read(P.path)); return lines(views[0].getViewData()).join('\\n') !== B.join('\\n');",
			{ path: rel },
		);
		await restoreFlag(rel, true);
		await sleep(AUTOSAVE_WAIT);
		check("flag missing, typing present: the buffer comparison sees the unsaved typing", decision === true && st.bufferDiffers === true, `bufferDiffers=${decision}`);

		rel = await open("c-noflag-clean", SEED);
		await dropFlag(rel);
		r = await applyGuarded(rel, SEED, NEW);
		await restoreFlag(rel, false);
		check("flag missing, nothing unsaved: applied, with the marker", r.ok === true && r.dirtyFlag === "missing" && (await disk(rel)) === NEW, show(r));

		await closeAll();
	}
} finally {
	await closeAll().catch(() => {});
	await removeScratch(vault);
}

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exitCode = failed.length ? 1 : 0;
