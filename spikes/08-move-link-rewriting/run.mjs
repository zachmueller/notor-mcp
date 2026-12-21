// Spike 08: `move` and link rewriting.
//
// What does the CLI's `move` do with its `to=` argument, which links does Obsidian
// rewrite, what changes with "Automatically update internal links" off, when is the
// rewriting finished, how can the MCP learn which files were rewritten, and is a fixed
// `eval` around `fileManager.renameFile` a better backing than the CLI command?
//
// The script switches the vault's `alwaysUpdateLinks` setting back and forth and
// restores the original value in `finally`. With the setting off, a move opens an
// "Update links" dialog in the Obsidian window. The script answers every dialog it
// causes with "Do not update" or "Just once", never with "Always update".
//
// Usage: NOTOR_SPIKE_VAULT=<scratch> node spikes/08-move-link-rewriting/run.mjs

import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	SCRATCH_DIR, cli, cliRaw, evalEnvelope, removeScratch, scratchVault, sleep, tmpFile,
	vaultRoot, waitIndexed,
} from "../lib/obsidian.mjs";

const vault = scratchVault();
const root = await vaultRoot(vault);
const dir = `${SCRATCH_DIR}/mv`;
const j = JSON.stringify;

// ── The fixed move snippet ───────────────────────────────────────────────────────
// `__ARGS__` is the only substitution: a JSON literal `{out, from, to}`. Like the
// snippets of spike 02, it reports through a result file, so the outcome survives a
// CLI client that hangs or is killed.
//
// It checks, in the app and right before the rename, everything the CLI's `move`
// leaves to chance: the link-update setting (off would open a dialog and block), the
// destination (case-insensitively), and the destination folder (created if missing).
// It then reports which files Obsidian rewrote: `predicted` is every file whose
// resolved links pointed at the note, `rewritten` is the part of it whose content
// changed, and `alsoModified` is anything else the vault reported as modified
// while the rename ran.
const MOVE = `(async () => {
	const A = __ARGS__;
	const fs = require('fs');
	const done = (r) => { const s = JSON.stringify(r); fs.writeFileSync(A.out + '.part', s, 'utf8'); fs.renameSync(A.out + '.part', A.out); return s; };
	try {
		if (app.vault.getConfig('alwaysUpdateLinks') !== true) return done({ ok: false, error: 'links-setting-off' });
		const file = app.vault.getAbstractFileByPath(A.from);
		if (!file || file.children) return done({ ok: false, error: 'not-found' });
		if (A.from === A.to) return done({ ok: false, error: 'same-path' });
		const hit = app.vault.getAbstractFileByPathInsensitive(A.to);
		if (hit === file) return done({ ok: false, error: 'case-only' });
		if (hit) return done({ ok: false, error: 'exists' });
		const parent = A.to.includes('/') ? A.to.slice(0, A.to.lastIndexOf('/')) : '';
		if (parent && !app.vault.getAbstractFileByPath(parent)) await app.vault.createFolder(parent);
		const links = app.metadataCache.resolvedLinks;
		const predicted = Object.keys(links).filter((src) => links[src][A.from] && src !== A.from);
		const read = async (p) => { try { return await app.vault.adapter.read(p); } catch (e) { return null; } };
		const before = {};
		for (const p of predicted) before[p] = await read(p);
		const selfBefore = await read(A.from);
		const modified = new Set();
		const ref = app.vault.on('modify', (f) => modified.add(f.path));
		try {
			await app.fileManager.renameFile(file, A.to);
		} finally {
			app.vault.offref(ref);
		}
		const rewritten = [];
		for (const p of predicted) if ((await read(p)) !== before[p]) rewritten.push(p);
		const selfChanged = (await read(A.to)) !== selfBefore;
		const alsoModified = [...modified].filter((p) => !rewritten.includes(p) && p !== A.to);
		return done({ ok: true, predicted: predicted.length, rewritten, selfChanged, alsoModified });
	} catch (e) {
		// A failure part-way must not be reported as a clean "nothing happened".
		return done({
			ok: false, error: 'exception', message: String(e && e.message || e),
			fromExists: !!app.vault.getAbstractFileByPath(A.from), toExists: !!app.vault.getAbstractFileByPath(A.to),
		});
	}
})()`;

/** Run the move snippet. `killAfterMs` kills the CLI client early, to imitate a hang. */
async function evalMove(from, to, { killAfterMs } = {}) {
	const out = await tmpFile("");
	await fs.rm(out);
	try {
		const code = MOVE.replace("__ARGS__", () => j({ out, from, to }));
		const t0 = performance.now();
		const r = await cliRaw(vault, ["eval", `code=${code}`], killAfterMs === undefined ? {} : { timeoutMs: killAfterMs });
		const ms = Math.round(performance.now() - t0);
		let envelope = null;
		for (let i = 0; i < 200 && !envelope; i++) {
			try { envelope = JSON.parse(await fs.readFile(out, "utf8")); } catch { await sleep(50); }
			if (killAfterMs === undefined) break;
		}
		return { envelope, ms, killed: r.killed };
	} finally {
		await fs.rm(out, { force: true });
		await fs.rm(`${out}.part`, { force: true });
	}
}

// ── Helpers ──────────────────────────────────────────────────────────────────────
const results = [];
const check = (name, pass, detail) => {
	results.push({ name, pass });
	console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? `\n      ${detail}` : ""}`);
};
const obs = (name, detail) => console.log(`OBS   ${name}${detail ? `\n      ${detail}` : ""}`);
const section = (s) => console.log(`\n── ${s}`);

const run = async (args, timeoutMs = 30_000) => {
	const t0 = performance.now();
	const r = await cliRaw(vault, args, { timeoutMs });
	return { out: r.stdout.toString("utf8").trimEnd(), ms: Math.round(performance.now() - t0), killed: r.killed };
};
const move = (from, to, timeoutMs) => run(["move", `path=${from}`, `to=${to}`], timeoutMs);
const ev = async (body, params) => {
	const { envelope, raw } = await evalEnvelope(vault, body, params);
	if (!envelope?.ok) throw new Error(`eval failed: ${raw}`);
	return envelope.value;
};
const abs = (rel) => path.join(root, rel);
const disk = (rel) => fs.readFile(abs(rel), "utf8");
const onDisk = (rel) => fs.access(abs(rel)).then(() => true, () => false);
const indexed = (rel) => ev("return !!app.vault.getAbstractFileByPath(P.path);", { path: rel });
async function seed(rel, content) {
	await fs.mkdir(path.dirname(abs(rel)), { recursive: true });
	await fs.writeFile(abs(rel), content);
	await waitIndexed(vault, rel);
	return rel;
}
async function mkdir(rel) {
	await fs.mkdir(abs(rel), { recursive: true });
	await waitIndexed(vault, rel);
}
/** Wait until the metadata cache has resolved `src`'s link to `target`. */
async function waitLinked(src, target) {
	for (let i = 0; i < 100; i++) {
		if (await ev("return !!(app.metadataCache.resolvedLinks[P.src] || {})[P.target];", { src, target })) return;
		await sleep(100);
	}
	throw new Error(`link ${src} → ${target} never resolved`);
}

const dialogs = () =>
	ev("return Array.from(document.querySelectorAll('.modal')).filter(m => m.innerText.startsWith('Update links')).map(m => m.innerText.replace(/\\n+/g, ' / '));");
/** Click a button of the "Update links" dialog. Never called with "Always update". */
const answer = (label) =>
	ev(
		"const m = Array.from(document.querySelectorAll('.modal')).find(m => m.innerText.startsWith('Update links'));" +
		"if (!m) return 'no dialog'; const b = Array.from(m.querySelectorAll('button')).find(b => b.innerText === P.label);" +
		"if (!b) return 'no button'; b.click(); return 'clicked';",
		{ label },
	);
async function dismissDialogs() {
	for (let i = 0; i < 10; i++) {
		if ((await answer("Do not update")) !== "clicked") return;
		await sleep(200);
	}
}
const getSetting = () => ev("return app.vault.getConfig('alwaysUpdateLinks');");
const setSetting = (v) => ev("app.vault.setConfig('alwaysUpdateLinks', P.v); return null;", { v });

const TARGET = "# Target\n\n## Section\n\ntext ^blk\n";
/** One line per link form, pointing at note `T` in folder `S`. */
const FORMS = (T, S) => [
	["wikilink", `[[${T}]]`],
	["wikilink with path", `[[${S}/${T}]]`],
	["alias", `[[${T}|shown text]]`],
	["heading link", `[[${T}#Section]]`],
	["heading link with alias", `[[${T}#Section|sec]]`],
	["block link", `[[${T}#^blk]]`],
	["embed", `![[${T}]]`],
	["embed of a heading", `![[${T}#Section]]`],
	["markdown link", `[text](${T}.md)`],
	["markdown link with path", `[text](${S}/${T}.md)`],
	["markdown link to a heading", `[text](${T}.md#Section)`],
	["markdown link without .md", `[text](${T})`],
	["markdown link in angle brackets", `[text](<${T}.md>)`],
	["wikilink with different case", `[[${T.toUpperCase()}]]`],
	["inline code (not a link)", `\`[[${T}]]\``],
	["plain mention (not a link)", `${T} is mentioned here`],
];
const linkerBody = (T, S) =>
	`---\nrelated: "[[${T}]]"\n---\n` + FORMS(T, S).map(([, text]) => `${text}\n`).join("") + "```\n[[" + T + "]]\n```\n";

const originalSetting = await getSetting();
console.log(`alwaysUpdateLinks is ${originalSetting} in this vault; link format: ${await ev("return app.vault.getConfig('newLinkFormat') ?? 'shortest (default)';")}`);

// For the symlink sections: a folder outside the vault, linked into the scratch folder.
const ext = await fs.mkdtemp(path.join(os.tmpdir(), "notor-mcp-spike-mv-"));
const extLink = abs(`${dir}/linked`);

try {
	// ── 1. What `to=` means ─────────────────────────────────────────────────────────
	// Notes without backlinks, so the link-update setting plays no part.
	section("1. `move path= to=`: output and the meaning of `to=`");
	{
		const d = `${dir}/to`;
		for (const n of ["A", "B", "C", "E", "F", "G", "H", "I", "K"]) await seed(`${d}/${n}.md`, `# ${n}\n`);
		await seed(`${d}/dest/Existing.md`, "# Existing\n");
		await mkdir(`${d}/dir.v2`);

		let r = await move(`${d}/A.md`, `${d}/dest`);
		check("`to=` an existing folder: the note moves into it and keeps its name", r.out === `Moved: ${d}/A.md -> ${d}/dest/A.md` && (await onDisk(`${d}/dest/A.md`)), `${j(r.out)} ${r.ms} ms`);
		r = await move(`${d}/B.md`, `${d}/dest/`);
		check("`to=` an existing folder with a trailing slash: same", r.out === `Moved: ${d}/B.md -> ${d}/dest/B.md`, j(r.out));
		r = await move(`${d}/C.md`, `${d}/dest/Renamed.md`);
		check("`to=` a full path: moved and renamed", r.out === `Moved: ${d}/C.md -> ${d}/dest/Renamed.md` && (await onDisk(`${d}/dest/Renamed.md`)), j(r.out));
		r = await move(`${d}/E.md`, `${d}/dest/Existing.md`);
		check("destination exists: refused, both notes untouched", r.out === "Error: Destination file already exists!" && (await disk(`${d}/E.md`)) === "# E\n" && (await disk(`${d}/dest/Existing.md`)) === "# Existing\n", j(r.out));
		r = await move(`${d}/E.md`, `${d}/nofolder/E.md`);
		check(
			"destination folder missing: a raw ENOENT that prints the vault's absolute path; no folder is created",
			r.out.startsWith("Error: ENOENT") && r.out.includes(root) && (await onDisk(`${d}/E.md`)) && !(await onDisk(`${d}/nofolder`)),
			j(r.out.replaceAll(root, "<vault>")),
		);
		r = await move(`${d}/E.md`, `${d}/nofolder2`);
		check("`to=` with no extension is always read as a folder, existing or not", r.out.startsWith("Error: ENOENT") && r.out.includes(`${d}/nofolder2/E.md`), j(r.out.replaceAll(root, "<vault>")));
		r = await move(`${d}/F.md`, `${d}/Note v1.2`);
		check(
			"`to=` a name with a dot in it is read as a full path: the note LOSES its .md",
			r.out === `Moved: ${d}/F.md -> ${d}/Note v1.2` && (await onDisk(`${d}/Note v1.2`)) && !(await onDisk(`${d}/Note v1.2.md`)),
			j(r.out),
		);
		r = await move(`${d}/G.md`, `${d}/G.txt`);
		check("`to=` with another extension: the note becomes a .txt file", r.out === `Moved: ${d}/G.md -> ${d}/G.txt` && (await onDisk(`${d}/G.txt`)), j(r.out));
		r = await move(`${d}/H.md`, `${d}/dir.v2`);
		check("`to=` an existing folder whose name has a dot: refused as an existing file", r.out === "Error: Destination file already exists!" && (await onDisk(`${d}/H.md`)), j(r.out));
		r = await move(`${d}/H.md`, `${d}/H.md`);
		check("source and destination the same: reports `Moved`, nothing happens", r.out === `Moved: ${d}/H.md -> ${d}/H.md` && (await onDisk(`${d}/H.md`)), j(r.out));
		r = await move(`${d}/Missing.md`, `${d}/dest`);
		check("missing source: `Error: File … not found.`", r.out === `Error: File "${d}/Missing.md" not found.`, j(r.out));
		r = await move(`${d}/dest`, `${d}/dest2`);
		check("a folder as the source is refused", r.out === `Error: "${d}/dest" is a folder, not a file.`, j(r.out));
		r = await move(`${d}/I.md`, "../outside.md");
		check("`to=` with `..` is refused", r.out === 'Error: Path "../outside.md" is outside the vault.' && (await onDisk(`${d}/I.md`)), j(r.out));
		r = await move(`${d}/I.md`, "/abs/outside.md");
		check("an absolute `to=` is read as vault-relative, not refused", r.out.startsWith("Error: ENOENT") && r.out.includes(`${root}/abs/outside.md`), j(r.out.replaceAll(root, "<vault>")));
		r = await run(["move", `path=${d}/I.md`]);
		check("`to=` is required", r.out.startsWith("Error: Missing required parameter: to=<path>"), j(r.out));
		r = await run(["rename", `path=${d}/K.md`, "name=K renamed"]);
		obs("`rename path= name=` (the sibling command)", `${j(r.out)}; K renamed.md exists: ${await onDisk(`${d}/K renamed.md`)}`);
	}

	// ── 2. Setting off ──────────────────────────────────────────────────────────────
	section('2. "Automatically update internal links" OFF');
	await setSetting(false);
	{
		const d = `${dir}/off`;
		await seed(`${d}/Lonely.md`, "# no backlinks\n");
		await mkdir(`${d}/moved`);
		let r = await move(`${d}/Lonely.md`, `${d}/moved/Lonely.md`, 5000);
		check("a note with no backlinks moves at once, no dialog", r.out.startsWith("Moved:") && !r.killed && (await dialogs()).length === 0, `${j(r.out)} ${r.ms} ms`);

		for (const [label, expectRewrite] of [["Do not update", false], ["Just once", true]]) {
			const T = `OffTarget${expectRewrite ? "Once" : "No"}`;
			await seed(`${d}/${T}.md`, TARGET);
			const before = `see [[${T}]] and [[${T}|alias]]\n`;
			await seed(`${d}/${T} linker.md`, before);
			await seed(`${d}/${T} other.md`, "# a second note, no backlinks\n");
			await waitLinked(`${d}/${T} linker.md`, `${d}/${T}.md`);

			const first = move(`${d}/${T}.md`, `${d}/moved/${T} moved.md`, 12_000);
			await sleep(1500);
			const open = await dialogs();
			check(`[${label}] a note WITH backlinks: the CLI does not return, a dialog is open in the app`, open.length === 1, j(open[0]));
			check(
				`[${label}] while the dialog is open the note is already at its new path, links not yet touched`,
				(await onDisk(`${d}/moved/${T} moved.md`)) && !(await onDisk(`${d}/${T}.md`)) && (await disk(`${d}/${T} linker.md`)) === before,
			);
			// A second, unrelated move while the first is waiting. Its client is killed after 3 s.
			const second = await move(`${d}/${T} other.md`, `${d}/moved/${T} other.md`, 3000);
			check(
				`[${label}] a second move (no backlinks) queues behind the dialog: no output, nothing moved`,
				second.killed && second.out === "" && (await onDisk(`${d}/${T} other.md`)),
				`killed after ${second.ms} ms`,
			);
			const clicked = await answer(label);
			r = await first;
			check(`[${label}] answering the dialog lets the first CLI call finish`, clicked === "clicked" && r.out.startsWith("Moved:") && !r.killed, `${j(r.out)} after ${r.ms} ms`);
			await sleep(500);
			check(
				`[${label}] the queued second move then runs, although its CLI client was killed`,
				(await onDisk(`${d}/moved/${T} other.md`)) && !(await onDisk(`${d}/${T} other.md`)),
			);
			const after = await disk(`${d}/${T} linker.md`);
			check(`[${label}] links ${expectRewrite ? "are rewritten" : "stay as they were (now dangling)"}`, expectRewrite ? after !== before && after.includes(`${T} moved`) : after === before, j(after));
			check(`[${label}] the setting itself is unchanged`, (await getSetting()) === false);
		}

		// The same through the API.
		const T = "OffTargetApi";
		await seed(`${d}/${T}.md`, TARGET);
		await seed(`${d}/${T} linker.md`, `see [[${T}]]\n`);
		await waitLinked(`${d}/${T} linker.md`, `${d}/${T}.md`);
		const pending = evalEnvelope(
			vault,
			"const p = app.fileManager.renameFile(app.vault.getAbstractFileByPath(P.from), P.to); return await Promise.race([p.then(() => 'resolved'), new Promise(r => setTimeout(() => r('still pending after 2 s'), 2000))]);",
			{ from: `${d}/${T}.md`, to: `${d}/moved/${T} moved.md` },
		);
		const raced = (await pending).envelope?.value;
		const open = await dialogs();
		await answer("Do not update");
		check("`fileManager.renameFile` in an eval opens the same dialog and stays pending", open.length === 1 && raced === "still pending after 2 s", j(raced));

		await seed(`${d}/VaultRename.md`, TARGET);
		await seed(`${d}/VaultRename linker.md`, "see [[VaultRename]]\n");
		await waitLinked(`${d}/VaultRename linker.md`, `${d}/VaultRename.md`);
		await ev("await app.vault.rename(app.vault.getAbstractFileByPath(P.from), P.to); return null;", { from: `${d}/VaultRename.md`, to: `${d}/moved/VaultRename moved.md` });
		await sleep(300);
		check("`vault.rename` never asks and never rewrites links", (await dialogs()).length === 0 && (await disk(`${d}/VaultRename linker.md`)) === "see [[VaultRename]]\n");

		// The move snippet refuses instead of opening a dialog.
		await seed(`${d}/Snippet.md`, TARGET);
		await seed(`${d}/Snippet linker.md`, "see [[Snippet]]\n");
		await waitLinked(`${d}/Snippet linker.md`, `${d}/Snippet.md`);
		const m = await evalMove(`${d}/Snippet.md`, `${d}/moved/Snippet moved.md`);
		check(
			"the move snippet returns `links-setting-off`, opens no dialog, moves nothing",
			m.envelope?.error === "links-setting-off" && (await dialogs()).length === 0 && (await onDisk(`${d}/Snippet.md`)),
			`${j(m.envelope)} ${m.ms} ms`,
		);
	}
	await dismissDialogs();

	// ── 3. Setting on: which link forms are rewritten, and when ─────────────────────
	section('3. "Automatically update internal links" ON: link forms and timing');
	await setSetting(true);
	{
		const d = `${dir}/on`;
		const T = "FormsTarget";
		await seed(`${d}/${T}.md`, TARGET);
		const before = linkerBody(T, d);
		await seed(`${d}/Linker.md`, before);
		await seed(`${d}/sub/Deep.md`, `deep: [[${T}]] and [relative](../${T}.md)\n`);
		await seed(`${d}/Mention.md`, `${T} in plain text only\n`);
		await mkdir(`${d}/moved`);
		await waitLinked(`${d}/Linker.md`, `${d}/${T}.md`);
		await waitLinked(`${d}/sub/Deep.md`, `${d}/${T}.md`);

		const predictedCli = JSON.parse(await cli(vault, ["backlinks", `path=${d}/${T}.md`, "format=json"])).map((b) => b.file).sort();
		await ev("window.__spike08 = { events: [] }; window.__spike08.refs = [app.vault.on('modify', f => window.__spike08.events.push(['modify', Date.now(), f.path])), app.vault.on('rename', f => window.__spike08.events.push(['rename', Date.now(), f.path]))]; return null;");
		const t0 = Date.now();
		const r = await move(`${d}/${T}.md`, `${d}/moved/Forms Renamed.md`, 10_000);
		const t1 = Date.now();
		const linkerAtReturn = await disk(`${d}/Linker.md`);
		const deepAtReturn = await disk(`${d}/sub/Deep.md`);
		await sleep(1500);
		const events = await ev("const s = window.__spike08; s.refs.forEach(r => app.vault.offref(r)); delete window.__spike08; return s.events;");

		check("the move returns `Moved:` with no dialog", r.out === `Moved: ${d}/${T}.md -> ${d}/moved/Forms Renamed.md` && (await dialogs()).length === 0, `${r.ms} ms`);
		const after = await disk(`${d}/Linker.md`);
		const afterLines = after.split("\n");
		const beforeLines = before.split("\n");
		console.log("      | link form | before | after |");
		console.log(`      | frontmatter property | \`${beforeLines[1]}\` | \`${afterLines[1]}\` |`);
		const forms = FORMS(T, d);
		let wrong = afterLines[1] === beforeLines[1] ? 1 : 0;
		forms.forEach(([name, text], i) => {
			const got = afterLines[3 + i];
			const isLink = !name.includes("not a link");
			if ((got !== text) !== isLink) wrong++;
			console.log(`      | ${name} | \`${text.replaceAll("|", "\\|")}\` | \`${got.replaceAll("|", "\\|")}\` |`);
		});
		const fence = afterLines.slice(3 + forms.length, 6 + forms.length).join("\\n");
		console.log(`      | fenced code block (not a link) | \`[[${T}]]\` | \`${afterLines[4 + forms.length]}\` |`);
		if (afterLines[4 + forms.length] !== `[[${T}]]`) wrong++;
		check("every link form is rewritten (frontmatter too); code and plain text are left alone", wrong === 0, `fence=${j(fence)}`);
		check("a link from another folder, wikilink and relative markdown link, is rewritten", deepAtReturn === "deep: [[Forms Renamed]] and [relative](Forms%20Renamed.md)\n", j(deepAtReturn));
		check("a note that only mentions the name is untouched", (await disk(`${d}/Mention.md`)) === `${T} in plain text only\n`);
		check(
			"the rewrites are on disk by the time the CLI returns",
			linkerAtReturn === after && deepAtReturn === (await disk(`${d}/sub/Deep.md`)) && events.every((e) => e[1] <= t1),
			`events, ms after the call started (CLI returned at ${t1 - t0}): ${events.map((e) => `${e[0]} ${path.basename(e[2])} ${e[1] - t0}`).join(", ")}`,
		);
		check(
			"`backlinks format=json`, asked before the move, names exactly the files that were then modified",
			j(predictedCli) === j(events.filter((e) => e[0] === "modify").map((e) => e[2]).sort()),
			j(predictedCli.map((p) => path.basename(p))),
		);

		// The moved note's own links.
		await seed(`${d}/own/Neighbour.md`, "# Neighbour\n");
		const ownBefore = "[[Neighbour]] [[own/Neighbour]] [md](Neighbour.md) [self](#Section) [[#Section]]\n\n## Section\n";
		await seed(`${d}/own/Mover.md`, ownBefore);
		await waitLinked(`${d}/own/Mover.md`, `${d}/own/Neighbour.md`);
		await move(`${d}/own/Mover.md`, `${d}/moved/Mover.md`, 10_000);
		const ownAfter = await disk(`${d}/moved/Mover.md`);
		obs("links INSIDE the moved note, after it changes folder", `before ${j(ownBefore)}\n      after  ${j(ownAfter)}`);
	}

	// ── 4. Many backlinks ───────────────────────────────────────────────────────────
	section("4. Scale: 300 backlinking notes");
	{
		const d = `${dir}/many`;
		const N = 300;
		await fs.mkdir(abs(`${d}/src`), { recursive: true });
		await fs.writeFile(abs(`${d}/Hub.md`), TARGET);
		for (let i = 0; i < N; i++) await fs.writeFile(abs(`${d}/src/n${i}.md`), `note ${i} links to [[Hub]] twice: [[Hub|again]]\n`);
		await waitIndexed(vault, `${d}/src/n${N - 1}.md`);
		for (let i = 0; i < 100; i++) {
			if ((await ev("return Object.values(app.metadataCache.resolvedLinks).filter(m => m[P.t]).length;", { t: `${d}/Hub.md` })) === N) break;
			await sleep(200);
		}
		const r = await move(`${d}/Hub.md`, `${d}/Hub moved.md`, 60_000);
		let rewrittenAtReturn = 0;
		for (let i = 0; i < N; i++) if ((await disk(`${d}/src/n${i}.md`)).includes("[[Hub moved]]")) rewrittenAtReturn++;
		check(`CLI move with ${N} backlinking notes: all rewritten when it returns`, r.out.startsWith("Moved:") && rewrittenAtReturn === N, `${r.ms} ms, killed=${r.killed}, rewritten at return: ${rewrittenAtReturn}/${N}`);

		const m = await evalMove(`${d}/Hub moved.md`, `${d}/sub/Hub again.md`);
		check(
			`move snippet with ${N} backlinking notes: reports all of them as rewritten, creates the missing folder`,
			m.envelope?.ok === true && m.envelope.rewritten.length === N && m.envelope.predicted === N && m.envelope.alsoModified.length === 0 && (await onDisk(`${d}/sub/Hub again.md`)),
			`${m.ms} ms, predicted=${m.envelope?.predicted} rewritten=${m.envelope?.rewritten?.length} alsoModified=${j(m.envelope?.alsoModified)}`,
		);

		// The client dies while Obsidian is still rewriting.
		const k = await evalMove(`${d}/sub/Hub again.md`, `${d}/Hub third.md`, { killAfterMs: 300 });
		let rewrittenAfterKill = 0;
		for (let i = 0; i < N; i++) if ((await disk(`${d}/src/n${i}.md`)).includes("[[Hub third]]")) rewrittenAfterKill++;
		check(
			"client killed 300 ms into that move: Obsidian still finishes all rewrites, and the result file arrives",
			k.killed && k.envelope?.ok === true && k.envelope.rewritten.length === N && rewrittenAfterKill === N,
			`client killed after ${k.ms} ms; result file: ok=${k.envelope?.ok} rewritten=${k.envelope?.rewritten?.length}; on disk: ${rewrittenAfterKill}/${N}`,
		);
	}

	// ── 5. The list of rewritten files ──────────────────────────────────────────────
	section("5. Which files were rewritten: prediction against what happened");
	{
		const d = `${dir}/list`;
		const T = "ListTarget";
		await seed(`${d}/${T}.md`, TARGET);
		await seed(`${d}/Body.md`, `[[${T}]]\n`);
		await seed(`${d}/Frontmatter only.md`, `---\nrelated: "[[${T}]]"\n---\nno link in the body\n`);
		await seed(`${d}/Embed only.md`, `![[${T}]]\n`);
		await seed(`${d}/Twice.md`, `[[${T}]] and [[${T}#Section]]\n`);
		await seed(`${d}/Board.canvas`, j({ nodes: [{ id: "1", type: "file", file: `${d}/${T}.md`, x: 0, y: 0, width: 200, height: 200 }], edges: [] }));
		for (const n of ["Body", "Frontmatter only", "Embed only", "Twice"]) await waitLinked(`${d}/${n}.md`, `${d}/${T}.md`);
		await sleep(500);
		const cliBacklinks = JSON.parse(await cli(vault, ["backlinks", `path=${d}/${T}.md`, "format=json"])).map((b) => path.basename(b.file)).sort();
		const m = await evalMove(`${d}/${T}.md`, `${d}/moved/List Renamed.md`);
		const names = (m.envelope?.rewritten ?? []).map((p) => path.basename(p)).sort();
		check(
			"the snippet's `rewritten` list is every linking file, including the frontmatter-only note",
			m.envelope?.ok === true && j(names) === j(["Board.canvas", "Body.md", "Embed only.md", "Frontmatter only.md", "Twice.md"]) && m.envelope.alsoModified.length === 0,
			`predicted=${m.envelope?.predicted} rewritten=${j(names)} alsoModified=${j(m.envelope?.alsoModified)}`,
		);
		check("the CLI's `backlinks` gives the same files beforehand", j(cliBacklinks) === j(names), j(cliBacklinks));
		// A canvas is rewritten in two steps: re-serialised during the rename, and given
		// the new path only some time after the rename has resolved.
		const canvasFile = async () => JSON.parse(await disk(`${d}/Board.canvas`)).nodes[0].file;
		const atReturn = await canvasFile();
		const t0 = Date.now();
		let canvasMs = null;
		for (let i = 0; i < 50 && canvasMs === null; i++) {
			if ((await canvasFile()) === `${d}/moved/List Renamed.md`) canvasMs = Date.now() - t0;
			else await sleep(50);
		}
		check(
			"a canvas with a file node counts as a backlink and is rewritten, but only AFTER the move has returned",
			cliBacklinks.includes("Board.canvas") && atReturn === `${d}/${T}.md` && canvasMs !== null,
			`when the snippet returned the node still pointed at ${j(path.basename(atReturn))}; the new path was on disk ${canvasMs} ms later`,
		);
	}

	// ── 6. A backlinking note in a folder symlinked in from outside the vault ───────
	section("6. Symlinked folder (outside the vault, case-insensitive volume)");
	{
		const d = `${dir}/sym`;
		const T = "SymTarget";
		await fs.mkdir(abs(dir), { recursive: true });
		await fs.writeFile(path.join(ext, "External linker.md"), `from another repo: [[${T}]]\n`);
		await fs.writeFile(path.join(ext, "note.md"), "# lower-case name\n");
		await fs.symlink(ext, extLink);
		await waitIndexed(vault, `${dir}/linked/External linker.md`);
		await seed(`${d}/${T}.md`, TARGET);
		await waitLinked(`${dir}/linked/External linker.md`, `${d}/${T}.md`);
		let insensitive = true;
		try { await fs.access(path.join(ext, "NOTE.md")); } catch { insensitive = false; }

		const m = await evalMove(`${d}/${T}.md`, `${d}/moved/Sym Renamed.md`);
		const external = await fs.readFile(path.join(ext, "External linker.md"), "utf8");
		check(
			"a backlinking note inside the symlinked folder is rewritten, in the real file outside the vault",
			m.envelope?.ok === true && external === "from another repo: [[Sym Renamed]]\n" && j(m.envelope.rewritten) === j([`${dir}/linked/External linker.md`]),
			`external file: ${j(external)}; rewritten=${j(m.envelope?.rewritten)}`,
		);
		const real = await fs.realpath(abs(`${dir}/linked/External linker.md`));
		check("`fs.realpath` of the reported path gives the file's true location", real === (await fs.realpath(path.join(ext, "External linker.md"))));

		// Case-only rename, where the volume is case-insensitive.
		const r = await move(`${dir}/linked/note.md`, `${dir}/linked/Note.md`, 10_000);
		check("CLI `move` refuses a rename that only changes case", r.out === "Error: Destination file already exists!", `insensitiveFs=${insensitive} ${j(r.out)}`);
		const c = await evalMove(`${dir}/linked/note.md`, `${dir}/linked/Note.md`);
		const listing = (await fs.readdir(ext)).sort();
		check("the move snippet refuses it as `case-only` (a bare `renameFile` throws the same `Destination file already exists!`)", c.envelope?.error === "case-only" && listing.includes("note.md"), `${j(c.envelope)}; folder now: ${j(listing)}`);
		const exists = await evalMove(`${d}/moved/Sym Renamed.md`, `${dir}/linked/EXTERNAL LINKER.md`);
		check("the snippet refuses a destination that exists under another case", exists.envelope?.error === "exists", j(exists.envelope));
	}

	// ── 7. Open notes with unsaved typing ───────────────────────────────────────────
	section("7. Move while a note is open with unsaved typing");
	{
		const d = `${dir}/open`;
		const VIEW =
			"const leaf = app.workspace.getLeavesOfType('markdown').find(l => l.view.file && l.view.file.path === P.path);" +
			"if (!leaf) throw new Error('note is not open'); const view = leaf.view; const editor = view.editor;";
		const openNote = async (rel, content) => {
			await cli(vault, ["open", `path=${rel}`]);
			for (let i = 0; i < 50; i++) {
				const ok = await evalEnvelope(vault, VIEW + "return editor.getValue() === P.content;", { path: rel, content });
				if (ok.envelope?.ok && ok.envelope.value) return;
				await sleep(100);
			}
			throw new Error(`editor never showed ${rel}`);
		};
		const type = (rel, text, line, ch) => ev(VIEW + "editor.replaceRange(P.text, { line: P.line, ch: P.ch }); return view.dirty;", { path: rel, text, line, ch });
		const state = (rel) => ev(VIEW + "return { text: editor.getValue(), dirty: view.dirty };", { path: rel });
		const openPaths = () => ev("return app.workspace.getLeavesOfType('markdown').map(l => l.view.file && l.view.file.path).filter(p => p && p.startsWith(P.d));", { d });
		const closeAll = () => ev("app.workspace.getLeavesOfType('markdown').filter(l => l.view.file && l.view.file.path.startsWith(P.d)).forEach(l => l.detach()); return null;", { d });
		const AUTOSAVE = 3500;
		try {
			// a. The moved note itself is open and dirty.
			{
				const body = "line 1\nline 2\nline 3\n";
				await seed(`${d}/Moving.md`, body);
				await seed(`${d}/Moving linker.md`, "[[Moving]]\n");
				await waitLinked(`${d}/Moving linker.md`, `${d}/Moving.md`);
				await openNote(`${d}/Moving.md`, body);
				const dirty = await type(`${d}/Moving.md`, " TYPED", 1, 6);
				const m = await evalMove(`${d}/Moving.md`, `${d}/moved/Moving renamed.md`);
				const tabs = await openPaths();
				const right = await state(`${d}/moved/Moving renamed.md`);
				const diskRight = await disk(`${d}/moved/Moving renamed.md`);
				await sleep(AUTOSAVE);
				const after = await state(`${d}/moved/Moving renamed.md`);
				check(
					"the MOVED note open with unsaved typing: the tab follows the note and the typing is saved at the new path",
					dirty === true && m.envelope?.ok === true && j(tabs) === j([`${d}/moved/Moving renamed.md`]) &&
					(await disk(`${d}/moved/Moving renamed.md`)) === "line 1\nline 2 TYPED\nline 3\n" && !after.dirty && !(await onDisk(`${d}/Moving.md`)),
					`right after the move: editor=${j(right.text)} dirty=${right.dirty} disk=${j(diskRight)}; after autosave: disk=${j(await disk(`${d}/moved/Moving renamed.md`))}; old path exists: ${await onDisk(`${d}/Moving.md`)}`,
				);
				await closeAll();
			}
			// b. A backlinking note is open and dirty, typing on another line.
			{
				const body = "intro\nsee [[Apart]] for details\noutro\n";
				await seed(`${d}/Apart.md`, TARGET);
				await seed(`${d}/Apart linker.md`, body);
				await waitLinked(`${d}/Apart linker.md`, `${d}/Apart.md`);
				await openNote(`${d}/Apart linker.md`, body);
				await type(`${d}/Apart linker.md`, " TYPED", 2, 5);
				const m = await evalMove(`${d}/Apart.md`, `${d}/moved/Apart renamed.md`);
				const right = await state(`${d}/Apart linker.md`);
				const diskRight = await disk(`${d}/Apart linker.md`);
				await sleep(AUTOSAVE);
				const final = await disk(`${d}/Apart linker.md`);
				check(
					"a BACKLINKING note open with unsaved typing on another line: link rewritten and typing kept",
					m.envelope?.ok === true && final === "intro\nsee [[Apart renamed]] for details\noutro TYPED\n",
					`right after the move: editor=${j(right.text)} dirty=${right.dirty} disk=${j(diskRight)}; after autosave: ${j(final)}; rewritten=${j(m.envelope?.rewritten)}`,
				);
				await closeAll();
			}
			// c. Typing on the very line that holds the link.
			{
				const body = "intro\nsee [[Same]] for details\noutro\n";
				await seed(`${d}/Same.md`, TARGET);
				await seed(`${d}/Same linker.md`, body);
				await waitLinked(`${d}/Same linker.md`, `${d}/Same.md`);
				await openNote(`${d}/Same linker.md`, body);
				await type(`${d}/Same linker.md`, " TYPED", 1, 24);
				const m = await evalMove(`${d}/Same.md`, `${d}/moved/Same renamed.md`);
				const right = await state(`${d}/Same linker.md`);
				const diskRight = await disk(`${d}/Same linker.md`);
				await sleep(AUTOSAVE);
				const final = await disk(`${d}/Same linker.md`);
				check(
					"typing on the SAME line as the link: link rewritten and typing kept",
					m.envelope?.ok === true && final === "intro\nsee [[Same renamed]] for details TYPED\noutro\n",
					`right after the move: editor=${j(right.text)} dirty=${right.dirty} disk=${j(diskRight)}; after autosave: ${j(final)}; rewritten=${j(m.envelope?.rewritten)}`,
				);
				await closeAll();
			}
			// d. The same as b, through the CLI's `move`.
			{
				const body = "intro\nsee [[ViaCli]] for details\noutro\n";
				await seed(`${d}/ViaCli.md`, TARGET);
				await seed(`${d}/ViaCli linker.md`, body);
				await waitLinked(`${d}/ViaCli linker.md`, `${d}/ViaCli.md`);
				await openNote(`${d}/ViaCli linker.md`, body);
				await type(`${d}/ViaCli linker.md`, " TYPED", 2, 5);
				const r = await move(`${d}/ViaCli.md`, `${d}/moved/ViaCli renamed.md`, 10_000);
				await sleep(AUTOSAVE);
				const final = await disk(`${d}/ViaCli linker.md`);
				check("the same through the CLI's `move`", r.out.startsWith("Moved:") && final === "intro\nsee [[ViaCli renamed]] for details\noutro TYPED\n", j(final));
				await closeAll();
			}
		} finally {
			await closeAll();
		}
	}

	// ── 8. A CLI client that dies mid-move ──────────────────────────────────────────
	section("8. Killing the CLI client at different moments");
	{
		const d = `${dir}/kill`;
		await mkdir(`${d}/moved`);
		// Move and rename, so that the link text has to change.
		const dest = (T) => `${d}/moved/${T} renamed.md`;
		const tally = (rows) => rows.reduce((t, r) => ((t[r] = (t[r] ?? 0) + 1), t), {});
		const classify = async (T) => {
			const moved = (await onDisk(dest(T))) && !(await onDisk(`${d}/${T}.md`));
			const untouched = (await onDisk(`${d}/${T}.md`)) && !(await onDisk(dest(T)));
			const rewritten = (await disk(`${d}/${T} linker.md`)) === `[[${T} renamed]]\n`;
			if (untouched && !rewritten) return "not moved";
			if (moved && rewritten) return "moved, links rewritten";
			return `INCONSISTENT (moved=${moved} untouched=${untouched} rewritten=${rewritten})`;
		};
		const prepare = async (T) => {
			await seed(`${d}/${T}.md`, TARGET);
			await seed(`${d}/${T} linker.md`, `[[${T}]]\n`);
			await waitLinked(`${d}/${T} linker.md`, `${d}/${T}.md`);
		};
		const delays = [0, 1, 2, 3, 4, 5, 6, 8, 10, 12, 15, 20];

		const cliRows = [];
		let cliAnswered = 0;
		for (const [i, ms] of delays.entries()) {
			const T = `KillCli${i}`;
			await prepare(T);
			const r = await move(`${d}/${T}.md`, dest(T), ms);
			if (r.out.startsWith("Moved:")) cliAnswered++;
			await sleep(400);
			cliRows.push(await classify(T));
		}
		check(
			"CLI `move`, client killed after 0–20 ms: the move either happened completely or not at all",
			cliRows.every((r) => !r.startsWith("INCONSISTENT")),
			`${j(tally(cliRows))}; the client had printed \`Moved:\` in ${cliAnswered} of ${delays.length}`,
		);

		const evalRows = [];
		let agree = 0;
		for (const [i, ms] of delays.entries()) {
			const T = `KillEval${i}`;
			await prepare(T);
			const m = await evalMove(`${d}/${T}.md`, dest(T), { killAfterMs: ms });
			await sleep(200);
			const state = await classify(T);
			evalRows.push(state);
			if ((state === "moved, links rewritten") === (m.envelope?.ok === true)) agree++;
		}
		check(
			"move snippet, client killed after 0–20 ms: complete or not at all, and the result file says which",
			evalRows.every((r) => !r.startsWith("INCONSISTENT")) && agree === delays.length,
			`${j(tally(evalRows))}; result file agreed with the vault in ${agree} of ${delays.length}`,
		);

		// Recovery from an unknown outcome without a result file: look at both paths.
		await prepare("Recover");
		const lost = await move(`${d}/Recover.md`, dest("Recover"), 12);
		await sleep(400);
		const where = await ev("return { from: !!app.vault.getAbstractFileByPath(P.from), to: !!app.vault.getAbstractFileByPath(P.to) };", { from: `${d}/Recover.md`, to: dest("Recover") });
		obs(`client killed after 12 ms (output: ${j(lost.out)}); one eval over both paths tells what happened`, `${j(where)} → ${where.from && !where.to ? "not moved: run it again" : !where.from && where.to ? "moved: do not run it again" : "ambiguous: report"}`);
		const again = await move(`${d}/Recover.md`, dest("Recover"), 10_000);
		obs("running the same CLI move a second time", j(again.out));
	}

	// ── 9. The move snippet's refusals ──────────────────────────────────────────────
	section("9. Move snippet: preconditions");
	{
		const d = `${dir}/pre`;
		await seed(`${d}/One.md`, "# One\n");
		await seed(`${d}/Two.md`, "# Two\n");
		let m = await evalMove(`${d}/Nope.md`, `${d}/x/Nope.md`);
		check("missing source → `not-found`, and no folder is created", m.envelope?.error === "not-found" && !(await onDisk(`${d}/x`)), j(m.envelope));
		m = await evalMove(`${d}/One.md`, `${d}/Two.md`);
		check("destination exists → `exists`, both untouched", m.envelope?.error === "exists" && (await disk(`${d}/One.md`)) === "# One\n" && (await disk(`${d}/Two.md`)) === "# Two\n", j(m.envelope));
		m = await evalMove(`${d}/One.md`, `${d}/One.md`);
		check("same path → `same-path`", m.envelope?.error === "same-path", j(m.envelope));
		m = await evalMove(`${d}`, `${d}-renamed`);
		check("a folder as the source → `not-found`", m.envelope?.error === "not-found", j(m.envelope));
		m = await evalMove(`${d}/One.md`, `${d}/deep/er/One moved.md`);
		check("missing destination folders are created", m.envelope?.ok === true && (await disk(`${d}/deep/er/One moved.md`)) === "# One\n", `${j(m.envelope)} ${m.ms} ms`);
		const times = [];
		for (let i = 0; i < 10; i++) {
			const r = await evalMove(i % 2 ? `${d}/Two b.md` : `${d}/Two.md`, i % 2 ? `${d}/Two.md` : `${d}/Two b.md`);
			if (r.envelope?.ok) times.push(r.ms);
		}
		times.sort((a, b) => a - b);
		check("10 sequential snippet moves all succeed", times.length === 10, `ms min=${times[0]} median=${times[5]} max=${times[9]}`);
	}
} finally {
	await dismissDialogs().catch(() => {});
	await ev("if (window.__spike08) { window.__spike08.refs.forEach(r => app.vault.offref(r)); delete window.__spike08; } return null;").catch(() => {});
	await setSetting(originalSetting);
	console.log(`\nalwaysUpdateLinks restored to ${await getSetting()}; dialogs left open: ${(await dialogs()).length}`);
	await fs.rm(extLink, { force: true });
	await fs.rm(ext, { recursive: true, force: true });
	await removeScratch(vault);
}

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exitCode = failed.length ? 1 : 0;
