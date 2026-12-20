// Spike 05: how does Obsidian's `processFrontMatter` output differ from an MCP-side
// edit with the `yaml` package's Document API?
//
// Two ways to apply the same `update_frontmatter` operation ({set, remove}):
//   P. Obsidian: `app.fileManager.processFrontMatter`
//   Y. MCP-side: parse the block with `yaml`'s `parseDocument`, edit the Document, stringify
//   S. MCP-side splice: use `yaml` only to find each top-level key's source range and to
//      stringify the new value, then replace just those lines in the original text
//
// `processFrontMatter(file, fn)` is `vault.process(file, text => transform(text, fn))`.
// The transform is not exported, so the snippet calls the real method with a stand-in
// `this.vault.process` that feeds it a string. That runs Obsidian's own transform in
// memory, with no file written. The fixtures run is also done through real files to
// prove the two give the same bytes.
//
// Usage:
//   NOTOR_SPIKE_VAULT=<scratch> node spikes/05-frontmatter-formatting/run.mjs
//   NOTOR_SPIKE_VAULT=<scratch> node spikes/05-frontmatter-formatting/run.mjs \
//       --vault-dir ~/vault [--skip folder ...] [--show 5]
//
// With `--vault-dir`, the frontmatter blocks of every note under that folder are read
// (read-only) and only counts are printed, unless `--show` asks for example diffs.

import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Document, parseDocument, isMap, isScalar } from "yaml";
import {
	SCRATCH_DIR, evalEnvelope, removeScratch, scratchVault, tmpFile, vaultRoot, waitIndexed,
} from "../lib/obsidian.mjs";
import { fixtures, ops } from "./fixtures.mjs";

const vault = scratchVault();

// ── P: Obsidian's transform ──────────────────────────────────────────────────────

const applyOp =
	"(fm) => { for (const [k, v] of Object.entries(op.set)) fm[k] = v; for (const k of op.remove) delete fm[k]; }";

/** In memory, batched: texts → [{text} | {err}] */
async function obsidianInMemory(texts, op) {
	const tmpIn = await tmpFile(JSON.stringify({ texts, op }));
	const tmpOut = await tmpFile("");
	try {
		const { envelope, raw } = await evalEnvelope(
			vault,
			`const fs = require('fs');
			const { texts, op } = JSON.parse(fs.readFileSync(P.in, 'utf8'));
			const out = [];
			for (const text of texts) {
				let res;
				try {
					await app.fileManager.processFrontMatter.call(
						{ vault: { process: async (file, fn) => { res = fn(text); } } },
						{ extension: 'md' },
						${applyOp},
					);
					out.push({ text: res });
				} catch (e) { out.push({ err: String(e && e.message || e) }); }
			}
			fs.writeFileSync(P.out, JSON.stringify(out), 'utf8');
			return out.length;`,
			{ in: tmpIn, out: tmpOut },
		);
		if (!envelope?.ok) throw new Error(`eval failed: ${raw}`);
		return JSON.parse(await fs.readFile(tmpOut, "utf8"));
	} finally {
		await fs.rm(tmpIn, { force: true });
		await fs.rm(tmpOut, { force: true });
	}
}

/** Through a real file in the scratch vault. */
async function obsidianRealFile(root, rel, text, op) {
	await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
	await fs.writeFile(path.join(root, rel), text);
	await waitIndexed(vault, rel);
	const tmpIn = await tmpFile(JSON.stringify({ op }));
	try {
		const { envelope } = await evalEnvelope(
			vault,
			`const { op } = JSON.parse(require('fs').readFileSync(P.in, 'utf8'));
			await app.fileManager.processFrontMatter(app.vault.getAbstractFileByPath(P.path), ${applyOp});
			return await app.vault.adapter.read(P.path);`,
			{ in: tmpIn, path: rel },
		);
		return envelope?.ok ? { text: envelope.value } : { err: envelope?.error ?? "eval failed" };
	} finally {
		await fs.rm(tmpIn, { force: true });
	}
}

// ── Y: MCP-side edit with the `yaml` Document API ────────────────────────────────

/** Locate the frontmatter block. Returns null when the note has none. */
export function splitFrontmatter(text) {
	const firstNl = text.indexOf("\n");
	if (firstNl === -1) return null;
	if (text.slice(0, firstNl).replace(/\r$/, "") !== "---") return null;
	let pos = firstNl + 1;
	for (;;) {
		const nl = text.indexOf("\n", pos);
		const lineEnd = nl === -1 ? text.length : nl;
		if (text.slice(pos, lineEnd).replace(/\r$/, "") === "---") {
			return { yamlStart: firstNl + 1, yamlEnd: pos };
		}
		if (nl === -1) return null;
		pos = nl + 1;
	}
}

export function yamlUpdate(text, op) {
	const noChange = Object.keys(op.set).length === 0 && op.remove.length === 0;
	const fm = splitFrontmatter(text);
	const src = fm ? text.slice(fm.yamlStart, fm.yamlEnd) : "";
	const crlf = src.includes("\r\n") || (!fm && text.includes("\r\n"));
	const eol = crlf ? "\r\n" : "\n";
	const doc = parseDocument(src.replace(/\r\n/g, "\n"));
	if (doc.errors.length) throw new Error(doc.errors[0].message);
	if (doc.contents != null && !isMap(doc.contents)) {
		if (!(isScalar(doc.contents) && doc.contents.value == null)) throw new Error("frontmatter is not a map");
	}
	if (noChange) return text; // an MCP-side no-op never rewrites anything
	for (const [k, v] of Object.entries(op.set)) doc.set(k, v);
	for (const k of op.remove) if (isMap(doc.contents)) doc.delete(k);
	const empty = !isMap(doc.contents) || doc.contents.items.length === 0;
	let out = empty ? "" : doc.toString({ lineWidth: 0 });
	if (crlf) out = out.replace(/\n/g, "\r\n");
	if (fm) return text.slice(0, fm.yamlStart) + out + text.slice(fm.yamlEnd);
	return empty ? text : `---${eol}${out}---${eol}${text}`;
}

/**
 * S: splice. Only the lines of the keys named in the op change; everything else in
 * the block is copied through byte for byte.
 */
export function yamlSplice(text, op) {
	if (Object.keys(op.set).length === 0 && op.remove.length === 0) return text;
	const fm = splitFrontmatter(text);
	const raw = fm ? text.slice(fm.yamlStart, fm.yamlEnd) : "";
	const crlf = raw.includes("\r\n") || (!fm && text.includes("\r\n"));
	const eol = crlf ? "\r\n" : "\n";
	const src = raw.replace(/\r\n/g, "\n");
	const doc = parseDocument(src);
	if (doc.errors.length) throw new Error(doc.errors[0].message);
	if (doc.contents != null && !isMap(doc.contents)) {
		if (!(isScalar(doc.contents) && doc.contents.value == null)) throw new Error("frontmatter is not a map");
	}
	const items = isMap(doc.contents) ? doc.contents.items : [];
	const keyOf = (pair) => (isScalar(pair.key) ? String(pair.key.value) : null);
	/** Source span of a top-level pair, as whole lines. */
	const span = (pair) => {
		const start = src.lastIndexOf("\n", pair.key.range[0] - 1) + 1;
		const last = Math.max(pair.key.range[1], pair.value?.range?.[1] ?? 0);
		const nl = src.indexOf("\n", Math.max(last - 1, start));
		return [start, nl === -1 ? src.length : nl + 1];
	};
	const render = (k, v) => new Document({ [k]: v }).toString({ lineWidth: 0 });

	const edits = []; // [start, end, replacement]
	const appended = [];
	for (const [k, v] of Object.entries(op.set)) {
		const pair = items.find((p) => keyOf(p) === k);
		if (pair) edits.push([...span(pair), render(k, v)]);
		else appended.push(render(k, v));
	}
	for (const k of op.remove) {
		const pair = items.find((p) => keyOf(p) === k);
		if (pair && !(k in op.set)) edits.push([...span(pair), ""]);
	}
	let out = src;
	for (const [start, end, rep] of edits.sort((a, b) => b[0] - a[0])) out = out.slice(0, start) + rep + out.slice(end);
	if (appended.length) out = (out === "" || out.endsWith("\n") ? out : `${out}\n`) + appended.join("");
	if (crlf) out = out.replace(/\n/g, "\r\n");
	if (fm) return text.slice(0, fm.yamlStart) + out + text.slice(fm.yamlEnd);
	return out === "" ? text : `---${eol}${out}---${eol}${text}`;
}

/** Y without the short-circuit, to measure the library's own round trip. */
function yamlRoundTrip(text) {
	const fm = splitFrontmatter(text);
	if (!fm) return text;
	const src = text.slice(fm.yamlStart, fm.yamlEnd);
	const doc = parseDocument(src.replace(/\r\n/g, "\n"));
	if (doc.errors.length) throw new Error(doc.errors[0].message);
	if (doc.contents == null) return text;
	let out = doc.toString({ lineWidth: 0 });
	if (src.includes("\r\n")) out = out.replace(/\n/g, "\r\n");
	return text.slice(0, fm.yamlStart) + out + text.slice(fm.yamlEnd);
}

// ── Comparison ───────────────────────────────────────────────────────────────────

/** Frontmatter lines, minus every line that belongs to one of the `touched` top-level keys. */
const fmLines = (text, touched = []) => {
	const fm = splitFrontmatter(text);
	if (!fm) return [];
	const out = [];
	let owner = null;
	for (const line of text.slice(fm.yamlStart, fm.yamlEnd).split("\n").slice(0, -1)) {
		const m = /^(?:"([^"]+)"|'([^']+)'|([^\s#\-"'][^:]*)):/.exec(line);
		if (m) owner = (m[1] ?? m[2] ?? m[3]).trim();
		else if (/^#/.test(line) || line.trim() === "") owner = null;
		if (owner === null || !touched.includes(owner)) out.push(line);
	}
	return out;
};

/**
 * Classify how `after` differs from `before`, looking only at lines the operation was
 * not supposed to touch (`touched` = keys named in the op).
 */
function collateral(before, after, touched = []) {
	const a = fmLines(before, touched);
	const b = fmLines(after, touched);
	const cats = new Set();
	if (splitFrontmatter(before) && before.slice(splitFrontmatter(before).yamlEnd) !== after.slice(splitFrontmatter(after)?.yamlEnd ?? 0)) {
		cats.add("body-or-delimiter-changed");
	}
	const count = (arr) => arr.reduce((m, l) => m.set(l, (m.get(l) ?? 0) + 1), new Map());
	const ca = count(a);
	const cb = count(b);
	const removed = [];
	const added = [];
	for (const [l, n] of ca) for (let i = 0; i < n - (cb.get(l) ?? 0); i++) removed.push(l);
	for (const [l, n] of cb) for (let i = 0; i < n - (ca.get(l) ?? 0); i++) added.push(l);
	const norms = [
		["trailing-whitespace", (l) => l.replace(/[ \t\r]+$/, "")],
		["quote-style", (l) => l.replace(/[ \t\r]+$/, "").replace(/''/g, "'").replace(/["']/g, "")],
		["indentation", (l) => l.replace(/[ \t\r]+$/, "").replace(/["']/g, "").replace(/^\s+/, "")],
	];
	const pool = [...added];
	for (const l of removed) {
		let matched = false;
		for (const [name, fn] of norms) {
			const i = pool.findIndex((x) => fn(x) === fn(l));
			if (i !== -1) {
				cats.add(name);
				pool.splice(i, 1);
				matched = true;
				break;
			}
		}
		if (matched) continue;
		if (l.trim() === "") cats.add("blank-line-dropped");
		else if (/^\s*#/.test(l)) cats.add("comment-dropped");
		else if (/\s#/.test(l) && pool.some((x) => x === l.replace(/\s+#.*$/, ""))) cats.add("comment-dropped");
		else if (/:\s*[[{]/.test(l)) cats.add("flow-collection-rewritten");
		else if (/:\s*[|>]/.test(l)) cats.add("block-scalar-restyled");
		else cats.add("value-rewritten");
	}
	if (!cats.size && removed.length === 0 && added.length === 0 && a.join("\n") !== b.join("\n")) cats.add("key-order");
	return cats;
}

/** Do two notes carry the same frontmatter data (as `yaml` parses it) and the same body? */
function sameFrontmatterData(a, b) {
	const data = (t) => {
		const fm = splitFrontmatter(t);
		if (!fm) return { data: null, body: t };
		const d = parseDocument(t.slice(fm.yamlStart, fm.yamlEnd).replace(/\r\n/g, "\n")).toJS();
		return { data: d && Object.keys(d).length ? d : null, body: t.slice(fm.yamlEnd).replace(/^---\r?\n?/, "") };
	};
	return JSON.stringify(data(a)) === JSON.stringify(data(b));
}

const touchedKeys = (op) => [...Object.keys(op.set), ...op.remove];
const tally = (m, k) => m.set(k, (m.get(k) ?? 0) + 1);
const pct = (n, d) => (d ? `${((100 * n) / d).toFixed(1)}%` : "n/a");

// ── Fixtures run ─────────────────────────────────────────────────────────────────

async function runFixtures() {
	const root = await vaultRoot(vault);
	const names = Object.keys(fixtures);
	const texts = names.map((n) => fixtures[n]);

	// 1. The in-memory stand-in gives the same bytes as real files.
	let same = 0;
	const mismatches = [];
	try {
		const op = ops["add-scalar"];
		const mem = await obsidianInMemory(texts, op);
		for (let i = 0; i < names.length; i++) {
			const real = await obsidianRealFile(root, `${SCRATCH_DIR}/fm/${names[i]}.md`, texts[i], op);
			if (JSON.stringify(real) === JSON.stringify(mem[i])) same++;
			else mismatches.push(names[i]);
		}
	} finally {
		await removeScratch(vault);
	}
	console.log(`in-memory transform == real-file processFrontMatter: ${same}/${names.length}${mismatches.length ? ` (differs: ${mismatches.join(", ")})` : ""}\n`);

	// 2. Per op: P vs Y.
	const show = process.argv.includes("--verbose");
	for (const [opName, op] of Object.entries(ops)) {
		const P = await obsidianInMemory(texts, op);
		let identical = 0;
		let pCollateral = 0;
		let yCollateral = 0;
		let sCollateral = 0;
		let sParsesSame = 0;
		const rows = [];
		for (let i = 0; i < names.length; i++) {
			let y;
			try { y = { text: yamlUpdate(texts[i], op) }; } catch (e) { y = { err: e.message }; }
			const p = P[i];
			const same = p.text !== undefined && p.text === y.text;
			if (same) identical++;
			const pc = p.text !== undefined ? [...collateral(texts[i], p.text, touchedKeys(op))] : [`ERROR: ${p.err}`];
			const yc = y.text !== undefined ? [...collateral(texts[i], y.text, touchedKeys(op))] : [`ERROR: ${y.err}`];
			let sp;
			try { sp = { text: yamlSplice(texts[i], op) }; } catch (e) { sp = { err: e.message }; }
			const sc = sp.text !== undefined ? [...collateral(texts[i], sp.text, touchedKeys(op))] : [`ERROR: ${sp.err}`];
			if (pc.length) pCollateral++;
			if (yc.length) yCollateral++;
			if (sc.length) sCollateral++;
			// S must mean the same thing as P: compare the parsed frontmatter.
			const sameData = p.text !== undefined && sp.text !== undefined && sameFrontmatterData(p.text, sp.text);
			if (sameData) sParsesSame++;
			rows.push({ name: names[i], same, pc, yc, sc, p, y, sp, sameData });
		}
		console.log(`## ${opName}  ${JSON.stringify(op)}`);
		console.log(`P == Y bytes: ${identical}/${names.length}   notes with collateral changes: P ${pCollateral}/${names.length}, Y ${yCollateral}/${names.length}, S ${sCollateral}/${names.length}   S parses to the same data as P: ${sParsesSame}/${names.length}`);
		for (const r of rows) {
			if (r.same && !r.pc.length && !r.yc.length && !r.sc.length && r.sameData) continue;
			console.log(`  ${r.name}: P [${r.pc.join(", ") || "clean"}]  Y [${r.yc.join(", ") || "clean"}]  S [${r.sc.join(", ") || "clean"}]${r.sameData ? "" : "  S DATA DIFFERS FROM P"}`);
			if (show) {
				console.log(`    P: ${JSON.stringify(r.p.text ?? r.p.err)}`);
				console.log(`    Y: ${JSON.stringify(r.y.text ?? r.y.err)}`);
				console.log(`    S: ${JSON.stringify(r.sp.text ?? r.sp.err)}`);
			}
		}
		console.log("");
	}
}

// ── Real-vault run (counts only) ─────────────────────────────────────────────────

async function collect(dir, skip) {
	const blocks = new Map(); // block text → count
	let notes = 0;
	let withFm = 0;
	async function walk(d, top) {
		let ents;
		try { ents = await fs.readdir(d, { withFileTypes: true }); } catch { return; }
		for (const e of ents) {
			if (e.name.startsWith(".")) continue;
			const p = path.join(d, e.name);
			if (e.isDirectory()) {
				if (top && skip.has(e.name)) continue;
				await walk(p, false);
			} else if (e.isFile() && e.name.endsWith(".md")) {
				notes++;
				const text = await fs.readFile(p, "utf8");
				const fm = splitFrontmatter(text);
				if (!fm) continue;
				withFm++;
				// Keep the block and its delimiters, replace the body with a stub.
				const block = `${text.slice(0, fm.yamlEnd)}---\nbody\n`;
				tally(blocks, block);
			}
		}
	}
	await walk(dir, true);
	return { blocks, notes, withFm };
}

async function runVault(dir, skip, showN) {
	const { blocks, notes, withFm } = await collect(dir, skip);
	const texts = [...blocks.keys()];
	const weight = texts.map((t) => blocks.get(t));
	const total = weight.reduce((a, b) => a + b, 0);
	console.log(`notes: ${notes}, with frontmatter: ${withFm}, distinct frontmatter blocks: ${texts.length}\n`);

	const chunk = async (op) => {
		const out = [];
		for (let i = 0; i < texts.length; i += 1000) out.push(...(await obsidianInMemory(texts.slice(i, i + 1000), op)));
		return out;
	};

	const realOps = {
		"no-op": { set: {}, remove: [] },
		"add-scalar": { set: { "notor-mcp-spike-key": true }, remove: [] },
		"add-string": { set: { "notor-mcp-spike-key": "plain words" }, remove: [] },
		"add-list": { set: { "notor-mcp-spike-key": ["a", "b"] }, remove: [] },
	};
	const examples = [];
	for (const [opName, op] of Object.entries(realOps)) {
		const P = await chunk(op);
		let pErr = 0, yErr = 0, same = 0, pColl = 0, yColl = 0, sColl = 0, sErr = 0, sData = 0, yRoundTripChanged = 0;
		const pCats = new Map();
		const yCats = new Map();
		for (let i = 0; i < texts.length; i++) {
			const w = weight[i];
			const p = P[i];
			let y;
			try { y = { text: yamlUpdate(texts[i], op) }; } catch (e) { y = { err: e.message }; }
			if (p.err) pErr += w;
			if (y.err) yErr += w;
			if (p.text !== undefined && p.text === y.text) same += w;
			if (p.text !== undefined) {
				const c = collateral(texts[i], p.text, touchedKeys(op));
				if (c.size) { pColl += w; for (const k of c) pCats.set(k, (pCats.get(k) ?? 0) + w); }
				if (c.size && opName === "no-op" && examples.length < showN) examples.push({ before: texts[i], after: p.text, cats: [...c] });
			}
			if (y.text !== undefined) {
				const c = collateral(texts[i], y.text, touchedKeys(op));
				if (c.size) { yColl += w; for (const k of c) yCats.set(k, (yCats.get(k) ?? 0) + w); }
			}
			try {
				const st = yamlSplice(texts[i], op);
				if (collateral(texts[i], st, touchedKeys(op)).size) sColl += w;
				if (p.text !== undefined && sameFrontmatterData(p.text, st)) sData += w;
			} catch { sErr += w; }
			if (opName === "no-op") {
				try { if (yamlRoundTrip(texts[i]) !== texts[i]) yRoundTripChanged += w; } catch { /* counted as yErr */ }
			}
		}
		const fmt = (m) => [...m].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${pct(n, total)}`).join(", ") || "none";
		console.log(`## ${opName}`);
		console.log(`  P == Y (identical bytes):        ${pct(same, total)}`);
		console.log(`  P changes untouched lines:       ${pct(pColl, total)}   [${fmt(pCats)}]`);
		console.log(`  Y changes untouched lines:       ${pct(yColl, total)}   [${fmt(yCats)}]`);
		console.log(`  S changes untouched lines:       ${pct(sColl, total)}   (S parses to the same data as P: ${pct(sData, total)})`);
		if (opName === "no-op") console.log(`  Y full parse→stringify not identical: ${pct(yRoundTripChanged, total)}`);
		console.log(`  errors: P ${pct(pErr, total)}, Y ${pct(yErr, total)}, S ${pct(sErr, total)}\n`);
	}
	for (const ex of examples) {
		console.log(`--- example (${ex.cats.join(", ")})\n${ex.before}\n→\n${ex.after}`);
	}
}

// ── main ─────────────────────────────────────────────────────────────────────────

const argv = process.argv.slice(2);
const dirIdx = argv.indexOf("--vault-dir");
if (dirIdx === -1) {
	await runFixtures();
} else {
	const dir = argv[dirIdx + 1].replace(/^~/, os.homedir());
	const skip = new Set();
	for (let i = 0; i < argv.length; i++) if (argv[i] === "--skip") skip.add(argv[i + 1]);
	const showIdx = argv.indexOf("--show");
	await runVault(dir, skip, showIdx === -1 ? 0 : Number(argv[showIdx + 1]));
}
