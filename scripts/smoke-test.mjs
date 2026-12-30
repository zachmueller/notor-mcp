// Integration smoke test: the built server (dist/index.js), driven over stdio by the
// MCP SDK client, against the real Obsidian CLI in a scratch vault.
//
// It needs Obsidian running with the scratch vault open, so it is not part of
// `npm test`. Modelled on spikes/01-read-mcp/smoke-test.mjs.
//
//   npm run build
//   NOTOR_SMOKE_VAULT=<scratch> npm run smoke
//
// Rules it keeps:
// - There is no default vault. It refuses to run without NOTOR_SMOKE_VAULT, and it
//   refuses a vault that is not open (calling a closed vault would make Obsidian open
//   its window).
// - Everything it creates is inside `notor-mcp-spike/` in that vault, plus temp folders
//   under os.tmpdir(), and all of it is deleted at the end.
// - Besides the fixtures (written straight to the vault's folder) and the cleanup, the
//   only writes are the server's own: immediate ones into `notor-mcp-spike/smoke/approved/`,
//   the one folder its config approves, and the ones a review confirms, into
//   `notor-mcp-spike/smoke/staged/`. Its change log and its reviews go to temp files,
//   never to ~/.notor-mcp/.
// - The review process that submit_for_review starts is told not to open a browser.
//   Confirm is sent to it over HTTP, the way the page sends it.
// - The unsaved-typing checks open notes of the scratch vault in its window and type
//   into them with editor transactions, as spike 09 did, and close the tabs again.
//
// The scratch vault may be on a case-sensitive volume. Path-case checks therefore also
// go through folders that are symlinked in from os.tmpdir(), which is not.
//
// NOTOR_SMOKE_READS sets how many sequential read_note calls to make (default 600).
// The CLI client hangs on about 1 call in 400, so a few of them should hit it.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { runCli } from "../dist/backend/cli-runner.js";
import { ObsidianCliBackend } from "../dist/backend/obsidian-cli.js";
import { DEFAULT_OBSIDIAN_BIN } from "../dist/config.js";
import { READ_PAGE_MAX_BYTES, SEARCH_LINE_MAX_CHARS } from "../dist/limits.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(here, "..", "dist", "index.js");
const BIN = process.env.OBSIDIAN_BIN ?? DEFAULT_OBSIDIAN_BIN;
const SCRATCH = "notor-mcp-spike";
const DIR = `${SCRATCH}/smoke`;
const READS = Number(process.env.NOTOR_SMOKE_READS ?? 600);

const vault = process.env.NOTOR_SMOKE_VAULT;
if (!vault) {
	console.error("Set NOTOR_SMOKE_VAULT to the name of a scratch vault that is open in Obsidian.");
	process.exit(2);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const j = JSON.stringify;
/** Never print a home folder or a temp path. */
const scrub = (s) =>
	String(s).replaceAll(os.homedir(), "~").replace(/\/(private\/)?var\/folders\/[^\s'"]+/g, "<tmp>");

/** The paths of a list_vault result, without each file's date and size. */
const paths = (text) => text.split("\n").map((line) => line.replace(/ {2}\(.*\)$/, ""));

const results = [];
const check = (name, pass, detail = "") => {
	results.push(pass);
	console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? `\n      ${scrub(detail)}` : ""}`);
};

// ── Talking to Obsidian for setup and cleanup (not through the server) ────────────

async function cli(args) {
	const r = await runCli(BIN, [`vault=${vault}`, ...args], { timeoutMs: 15_000, settleMs: 1_000 });
	return r.stdout;
}

/** Run test-only code in Obsidian and return its value. The last stdout line is the result. */
async function evalValue(body, params = {}) {
	const code =
		`(async () => { const P = ${j(params)}; try { return JSON.stringify({ ok: true, value: await (async () => { ${body} })() ?? null }); }` +
		` catch (e) { return JSON.stringify({ ok: false, error: String(e && e.message || e) }); } })()`;
	const lines = (await cli(["eval", `code=${code}`])).trimEnd().split("\n");
	const last = lines[lines.length - 1] ?? "";
	if (!last.startsWith("=> ")) throw new Error("eval gave no result");
	const envelope = JSON.parse(last.slice(3));
	if (!envelope.ok) throw new Error(`eval failed: ${envelope.error}`);
	return envelope.value;
}

async function waitFor(what, test, timeoutMs = 15_000) {
	const start = Date.now();
	for (;;) {
		if (await test()) return;
		if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${what}`);
		await sleep(150);
	}
}

// ── Preconditions: the vault is known, open, and answering ────────────────────────

const known = (await runCli(BIN, ["vaults", "verbose"], { timeoutMs: 10_000, settleMs: 1_000 })).stdout
	.split("\n")
	.map((line) => line.split("\t"))
	.find(([name]) => name === vault);
if (!known) {
	console.error(`Obsidian does not list a vault named "${vault}" (or Obsidian is not running).`);
	process.exit(2);
}
// Obsidian's own record of which vaults have a window. Not a documented file: it is
// only used here to avoid calling a closed vault, which would open it.
try {
	const file = path.join(os.homedir(), "Library", "Application Support", "obsidian", "obsidian.json");
	const entries = Object.values(JSON.parse(await fs.readFile(file, "utf8")).vaults ?? {});
	const mine = entries.find((v) => path.basename(v.path ?? "") === vault);
	if (mine && !mine.open) {
		console.error(`The vault "${vault}" is not open in Obsidian. Open it first.`);
		process.exit(2);
	}
} catch {
	// No such file on this system: the call below is the check.
}
if ((await cli(["vault", "info=name"])).trim() !== vault) {
	console.error(`The vault "${vault}" does not answer. Is it open in Obsidian, with the CLI enabled?`);
	process.exit(2);
}
const root = (await cli(["vault", "info=path"])).trim();
if (!path.isAbsolute(root)) throw new Error("could not get the vault's folder");

// ── Fixtures ──────────────────────────────────────────────────────────────────────

const big = Array.from({ length: 2000 }, (_, i) => `Line ${i + 1}: ${"some filler text ".repeat(4)}[[Alpha]]\n`).join("");
const longLine = `${"lorem ipsum dolor sit amet ".repeat(40)}zebra-needle${" consectetur adipiscing".repeat(40)}`;
const nfdName = "cafe\u0301 note"; // decomposed on disk

const notes = {
	"Alpha.md":
		"---\ntitle: Alpha note\ntags: [one, two]\ncount: 3\n---\n# Alpha\n\n" +
		"Links to [[Beta]], [[Hidden]], [[Linked Note]] and [[Missing Note]]. needle Needle in alpha\n",
	"Beta.md": "# Beta\n\nBack to [[Alpha]]. needle in beta",
	"Error line.md": "Error: this is the note's own text, not a CLI error\n",
	"sub/Gamma.md": "# Gamma\n\n[[Alpha]] again\n",
	"Big.md": big,
	"Long.md": `${longLine}\nshort line\n`,
	"Bom crlf.md": "\uFEFFline one\r\nline two",
	[`${nfdName}.md`]: "decomposed name\n",
	"approved/Plan.md": "plan\n",
	// A sibling whose name starts like `sub`, to see that a folder filter is by segment.
	"sub-other/Delta.md": "delta, again\n",
	// A real U+FFFD character: valid UTF-8, unlike the damaged file written below.
	"Real fffd.md": "a\uFFFDb\n",
	"excluded/Hidden.md": "Hidden links to [[Alpha]]. needle in an excluded note\n",
	"excluded/run.json": "{}\n",
	// For the write tools, under the approved folder.
	"approved/Doc.md": "---\nstatus: draft # keep this comment\ntags: [a, b]\n---\n\n# Doc\n\nFirst paragraph.\nSecond   paragraph.\n",
	"approved/Crlf.md": "one\r\ntwo\r\nthree\r\n",
	"approved/Typing.md": Array.from({ length: 8 }, (_, i) => `line ${i + 1}\n`).join(""),
	"approved/Overwrite.md": "old text\n",
	// For staging and review: outside the approved folder.
	"staged/Edit.md": "# Edit\n\nFirst line.\n\nSecond line.\n",
	"staged/Fm.md": "---\n# a comment\nstatus: draft\n---\nbody\n",
	"staged/Reject.md": "keep me\n",
	"staged/Stale.md": "stale base\n",
	"staged/Merge.md": "# Merge\n\nFirst paragraph.\n\nSecond paragraph.\n",
	"staged/Clash.md": "Only paragraph.\n",
};

const tmpBase = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "notor-mcp-smoke-")));
const linkedExcluded = path.join(tmpBase, "linked-excluded");
const linkedOpen = path.join(tmpBase, "linked-open");
const configFile = path.join(tmpBase, "config.json");
const changeLog = path.join(tmpBase, "changes.jsonl");
const emptyHome = path.join(tmpBase, "empty-home");

/** Notes that get a modified time in the past, to check sorting and filtering by date. */
const aged = { "Alpha.md": Date.UTC(2020, 0, 1), "Beta.md": Date.UTC(2021, 5, 1) };

async function writeFixtures() {
	for (const [name, content] of Object.entries(notes)) {
		const file = path.join(root, DIR, name);
		await fs.mkdir(path.dirname(file), { recursive: true });
		await fs.writeFile(file, content);
		if (aged[name]) await fs.utimes(file, new Date(aged[name]), new Date(aged[name]));
	}
	await fs.writeFile(path.join(root, DIR, "pic.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
	await fs.writeFile(path.join(root, DIR, "Bad utf8.md"), Buffer.from([0x61, 0xff, 0xfe, 0x62, 0x0a]));
	await fs.mkdir(path.join(root, DIR, "empty"), { recursive: true });

	// Two folders that live outside the vault, on the (case-insensitive) temp volume.
	await fs.mkdir(linkedExcluded);
	await fs.writeFile(path.join(linkedExcluded, "Linked Note.md"), "Linked links to [[Alpha]]. needle in a linked note\n");
	await fs.mkdir(linkedOpen);
	await fs.writeFile(path.join(linkedOpen, "Outside.md"), "outside the vault\n");
	await fs.symlink(linkedExcluded, path.join(root, DIR, "linked-excluded"));
	await fs.symlink(linkedOpen, path.join(root, DIR, "linked-open"));
	await fs.mkdir(emptyHome);

	const indexed = [
		...Object.keys(notes).map((n) => `${DIR}/${n.normalize("NFC")}`),
		`${DIR}/linked-excluded/Linked Note.md`,
		`${DIR}/linked-open/Outside.md`,
		`${DIR}/Bad utf8.md`,
	];
	await waitFor("the fixtures to be indexed", () =>
		evalValue("return P.paths.every((p) => !!app.vault.getAbstractFileByPath(p));", { paths: indexed }),
	);
	await waitFor("the index to have the modified times", () =>
		evalValue(
			"return Object.entries(P.aged).every(([name, time]) => app.vault.getAbstractFileByPath(P.dir + '/' + name).stat.mtime === time);",
			{ aged, dir: DIR },
		),
	);
	await waitFor("the links to be resolved", () =>
		evalValue(
			"const r = app.metadataCache.resolvedLinks; return !!(r[P.a] && r[P.a][P.b] && r[P.h] && r[P.h][P.a] && r[P.l] && r[P.l][P.a] && r[P.big] && r[P.big][P.a]);",
			{ a: `${DIR}/Alpha.md`, b: `${DIR}/Beta.md`, h: `${DIR}/excluded/Hidden.md`, l: `${DIR}/linked-excluded/Linked Note.md`, big: `${DIR}/Big.md` },
		),
	);
}

/** Stop any review process that is still serving (only if a check failed on the way). */
async function stopReviewProcesses() {
	const dir = baseConfig.reviewsDir;
	for (const name of await fs.readdir(dir).catch(() => [])) {
		if (!name.endsWith(".serving.json")) continue;
		const { pid } = JSON.parse(await fs.readFile(path.join(dir, name), "utf8").catch(() => "{}"));
		if (typeof pid === "number") {
			try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
		}
	}
}

async function cleanup() {
	await stopReviewProcesses();
	// The links first, directly, so that nothing walks through them.
	for (const link of ["linked-excluded", "linked-open"]) {
		await fs.unlink(path.join(root, DIR, link)).catch(() => {});
	}
	await evalValue(
		"const f = app.vault.getAbstractFileByPath(P.dir); if (f) await app.vault.delete(f, true); return null;",
		{ dir: SCRATCH },
	).catch((e) => console.error(`cleanup through Obsidian failed: ${e.message}`));
	await sleep(300);
	await fs.rm(path.join(root, SCRATCH), { recursive: true, force: true });
	await fs.rm(tmpBase, { recursive: true, force: true });
	const left = await fs.access(path.join(root, SCRATCH)).then(() => true, () => false);
	check("the scratch folder is gone from the vault", !left);
}

// ── The server under test ─────────────────────────────────────────────────────────

/** Start dist/index.js with a bare environment: it must not depend on PATH. */
async function startServer(config, env = {}) {
	const file = path.join(tmpBase, `config-${Math.random().toString(36).slice(2)}.json`);
	await fs.writeFile(file, j(config));
	const transport = new StdioClientTransport({
		command: process.execPath,
		args: [SERVER, "--config", file],
		env: { PATH: "/nonexistent", HOME: os.homedir(), ...env },
		stderr: "pipe",
	});
	const server = { stderr: "" };
	transport.stderr?.on("data", (d) => { server.stderr += d; });
	const client = new Client({ name: "notor-mcp-smoke-test", version: "0.0.0" });
	await client.connect(transport);
	server.client = client;
	server.call = async (name, args) => {
		const t0 = performance.now();
		const r = await client.callTool({ name, arguments: args });
		const blocks = r.content.map((c) => c.text);
		return { blocks, text: blocks.join("\n"), isError: !!r.isError, ms: Math.round(performance.now() - t0) };
	};
	server.close = () => client.close().catch(() => {});
	return server;
}

const baseConfig = {
	vault,
	obsidianBin: BIN,
	autoApprovePaths: [`${DIR}/approved/`],
	excludePaths: [`${DIR}/excluded/`, `${DIR}/Linked-Excluded`],
	// For get_note_context: a repository that contextChecks makes with git.
	repoNotes: { [path.join(tmpBase, "repo")]: [`${DIR}/approved/`, `${DIR}/Alpha.md`] },
	changeLog,
	reviewsDir: path.join(tmpBase, "reviews"),
	review: { openBrowser: false },
};

// ── Write tools ───────────────────────────────────────────────────────────────────

const A = `${DIR}/approved`;
const disk = (rel) => fs.readFile(path.join(root, rel), "utf8");
const exists = (rel) => fs.access(path.join(root, rel)).then(() => true, () => false);
const AUTOSAVE_WAIT = 3_500;

/** Every markdown view of a note, in pane order (spike 09). */
const VIEWS =
	"const views = []; app.workspace.iterateAllLeaves(l => { const v = l.view; if (v && v.file && v.file.path === P.path && v.getViewType() === 'markdown') views.push(v); });" +
	"if (!views.length) throw new Error('note is not open');";
const typeInto = (rel, text, line, ch) =>
	evalValue(VIEWS + "views[0].editor.replaceRange(P.text, { line: P.line, ch: P.ch }); return views[0].dirty;", { path: rel, text, line, ch });
const closeTabs = () =>
	evalValue(
		"const ls = []; app.workspace.iterateAllLeaves(l => { if (l.view && l.view.file && l.view.file.path.startsWith(P.dir)) ls.push(l); }); ls.forEach(l => l.detach()); return ls.length;",
		{ dir: SCRATCH },
	);
async function openNote(rel) {
	await closeTabs();
	await cli(["open", `path=${rel}`]);
	const want = await disk(rel);
	await waitFor(`the editor to show ${rel}`, () =>
		evalValue(VIEWS + "return views[0].editor.getValue() === P.content && views[0].dirty === false;", { path: rel, content: want }).catch(() => false),
	);
}
const changeLines = async () =>
	(await fs.readFile(changeLog, "utf8").catch(() => "")).split("\n").filter(Boolean).map((l) => JSON.parse(l));

// ── move_note ─────────────────────────────────────────────────────────────────────

/**
 * An approved move with add_alias, against the real rename: the links in a note outside
 * the approved folder, an excluded note and a note in a folder symlinked in from outside
 * the vault are rewritten, a canvas follows shortly after, and the change log has the
 * move and the alias. Then the refusals, and the link setting switched off.
 * The fixtures are written here, after the read checks, so their listings don't change.
 */
async function moveChecks(server) {
	// The scratch vault may have "Automatically update internal links" off (a new vault
	// had it so): switch it on for these checks, and put the vault's own value back.
	const original = await evalValue("return app.vault.getConfig('alwaysUpdateLinks');");
	try {
		await evalValue("app.vault.setConfig('alwaysUpdateLinks', true); return null;");
		await moveChecksWithLinkUpdates(server);
		await stagedMoveChecks(server);
	} finally {
		await evalValue("app.vault.setConfig('alwaysUpdateLinks', P.v); return null;", { v: original });
	}
	check("the vault's own link setting is put back", (await evalValue("return app.vault.getConfig('alwaysUpdateLinks');")) === original, j(original));
}

async function moveChecksWithLinkUpdates({ call }) {
	const M = `${DIR}/moves`;
	const fixtures = {
		[`${A}/Move me.md`]: "---\ntags: [m]\n---\n# Heading\n\nMove me.\n",
		[`${M}/Links.md`]: "Links to [[Move me]] and [[Move me#Heading|the heading]].\n",
		[`${DIR}/excluded/Move hidden.md`]: "Hidden link to [[Move me]].\n",
		[`${M}/Board.canvas`]: j({ nodes: [{ id: "n1", type: "file", file: `${A}/Move me.md`, x: 0, y: 0, width: 400, height: 300 }], edges: [] }),
	};
	for (const [rel, content] of Object.entries(fixtures)) {
		await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
		await fs.writeFile(path.join(root, rel), content);
	}
	const linkedFile = path.join(linkedExcluded, "Linked move.md");
	await fs.writeFile(linkedFile, "Linked from outside: [[Move me]].\n");
	const linking = [`${M}/Links.md`, `${DIR}/excluded/Move hidden.md`, `${DIR}/linked-excluded/Linked move.md`, `${M}/Board.canvas`];
	await waitFor("the move fixtures' links to be resolved", () =>
		evalValue("const r = app.metadataCache.resolvedLinks; return P.from.every((f) => r[f] && r[f][P.to]);", { from: linking, to: `${A}/Move me.md` }),
	);

	const changesBefore = (await changeLines()).length;
	let r = await call("move_note", { path: `${A}/Move me`, new_path: `${A}/moved/Renamed`, add_alias: true });
	check(
		"move_note moves an approved note, lists the visible rewritten files, counts the excluded ones, and adds the alias",
		!r.isError &&
			r.blocks[0] ===
				`Moved: ${A}/Move me.md → ${A}/moved/Renamed.md.\nObsidian rewrote the links to it in 2 files:\n- ${M}/Links.md\n- ${M}/Board.canvas\n` +
					`And in 2 files under excluded folders.\nAlias: added "Move me" to its aliases.`,
		`${r.ms} ms ${j(r.blocks)}`,
	);
	check(
		"...and says that the canvas gets its new path shortly after",
		r.blocks[1] === `[notor-mcp] Obsidian puts the new path into a canvas that shows the note shortly after the move returns: ${M}/Board.canvas.`,
		j(r.blocks[1]),
	);
	check(
		"...the note is at its new path with the alias, and the links are rewritten in all three notes, including the real file outside the vault",
		!(await exists(`${A}/Move me.md`)) &&
			(await disk(`${A}/moved/Renamed.md`)) === "---\ntags: [m]\naliases:\n  - Move me\n---\n# Heading\n\nMove me.\n" &&
			(await disk(`${M}/Links.md`)) === "Links to [[Renamed]] and [[Renamed#Heading|the heading]].\n" &&
			(await disk(`${DIR}/excluded/Move hidden.md`)) === "Hidden link to [[Renamed]].\n" &&
			(await fs.readFile(linkedFile, "utf8")) === "Linked from outside: [[Renamed]].\n",
		j([await disk(`${A}/moved/Renamed.md`).catch(() => null), await disk(`${M}/Links.md`)]),
	);
	await waitFor("the canvas to get the new path", async () => (await disk(`${M}/Board.canvas`)).includes(`${A}/moved/Renamed.md`), 5_000).catch(() => {});
	check("...and the canvas has the new path soon after", (await disk(`${M}/Board.canvas`)).includes(`${A}/moved/Renamed.md`));
	const logged = (await changeLines()).slice(changesBefore);
	const realLinked = await fs.realpath(linkedFile);
	check(
		"...the change log has the move (paths, hash, rewritten files, the real location outside the vault) and then the alias",
		logged.length === 2 &&
			logged[0].tool === "move_note" && logged[0].path === `${A}/Move me.md` && logged[0].newPath === `${A}/moved/Renamed.md` &&
			logged[0].hash === createHash("sha256").update(fixtures[`${A}/Move me.md`]).digest("hex") &&
			j([...logged[0].rewritten].sort()) === j([...linking].sort()) &&
			j(logged[0].realPaths) === j({ [`${DIR}/linked-excluded/Linked move.md`]: realLinked }) &&
			logged[0].diff === undefined && logged[0].reviewId === null &&
			logged[1].tool === "move_note" && logged[1].path === `${A}/moved/Renamed.md` && logged[1].diff.includes("+  - Move me"),
		j(logged.map((l) => ({ ...l, diff: l.diff ? "…" : undefined, realPaths: l.realPaths ? Object.keys(l.realPaths) : undefined }))),
	);

	// ── refusals ─────────────────────────────────────────────────────────────────
	// A new path outside the approved folder stages the move (part 2), which is dropped again.
	r = await call("move_note", { path: `${A}/moved/Renamed`, new_path: `${M}/Out.md` });
	check(
		"move_note to a new path outside the approved folder stages the move, and nothing moves",
		!r.isError && r.blocks[0].startsWith("NOT applied — call submit_for_review. Staged a move of") && (await exists(`${A}/moved/Renamed.md`)) && !(await exists(`${M}/Out.md`)),
		j(r.blocks[0]),
	);
	r = await call("discard_staged", {});
	check("...and discard_staged drops it", !r.isError && r.blocks[0].endsWith(`- ${A}/moved/Renamed.md (and its staged move to ${M}/Out.md)`), j(r.blocks));

	const refusals = [
		["a folder path", { path: `${A}/moved/Renamed`, new_path: `${A}/` }, /is a folder path\. Give the full new path/],
		["an existing note in another case", { path: `${A}/moved/Renamed`, new_path: `${A}/plan.md` }, /already exists/],
		["an excluded new path", { path: `${A}/moved/Renamed`, new_path: `${DIR}/excluded/X.md` }, /excludePaths.*Nothing was moved\./s],
	];
	for (const [what, args, expected] of refusals) {
		r = await call("move_note", args);
		check(`move_note refuses ${what}, and nothing moves`, r.isError && expected.test(r.text) && (await exists(`${A}/moved/Renamed.md`)), r.text);
	}

	// ── the link setting off ─────────────────────────────────────────────────────
	await evalValue("app.vault.setConfig('alwaysUpdateLinks', false); return null;");
	r = await call("move_note", { path: `${A}/moved/Renamed`, new_path: `${A}/Again.md` });
	check(
		"with \"Automatically update internal links\" off, move_note refuses before any rename, so no dialog opens",
		r.isError && /"Automatically update internal links" is off/.test(r.text) && (await exists(`${A}/moved/Renamed.md`)) && !(await exists(`${A}/Again.md`)),
		`${r.ms} ms ${r.text}`,
	);
	await evalValue("app.vault.setConfig('alwaysUpdateLinks', true); return null;");
	check("...and no further change-log lines were written", (await changeLines()).length === changesBefore + 2);
}

/**
 * Staged moves (step 7 part 2), through the real review process: one move kept with an
 * edit and an alias, one rejected. Confirm writes the edit, then moves, then adds the alias.
 */
async function stagedMoveChecks({ call }) {
	const S = `${DIR}/staged`;
	const M = `${DIR}/moves`;
	const fixtures = {
		[`${S}/Moving.md`]: "# Moving\n\nBody.\n",
		[`${S}/Stay.md`]: "stay\n",
		[`${M}/Links to moving.md`]: "See [[Moving]] and [[Stay]].\n",
	};
	for (const [rel, content] of Object.entries(fixtures)) await fs.writeFile(path.join(root, rel), content);
	await waitFor("the staged-move fixtures' links to be resolved", () =>
		evalValue("const r = app.metadataCache.resolvedLinks[P.from]; return !!(r && r[P.a] && r[P.b]);", { from: `${M}/Links to moving.md`, a: `${S}/Moving.md`, b: `${S}/Stay.md` }),
	);

	let r = await call("move_note", { path: `${S}/Moving`, new_path: `${S}/archive/Moved`, add_alias: true });
	check(
		"move_note outside the approved folder stages the move: NOT applied, nothing moves",
		!r.isError && r.blocks[0].startsWith(`NOT applied — call submit_for_review. Staged a move of ${S}/Moving.md to ${S}/archive/Moved.md, adding "Moving" to its aliases.`) &&
			(await exists(`${S}/Moving.md`)) && !(await exists(`${S}/archive/Moved.md`)),
		j(r.blocks[0]),
	);
	r = await call("replace_in_note", { path: `${S}/Moving`, changes: [{ old_text: "Body.", new_text: "Body, edited." }] });
	check("...an edit to it is staged with the move", !r.isError && /\(1 staged edit in all, and a staged move to /.test(r.blocks[0]), j(r.blocks[0]));
	r = await call("read_note", { path: `${S}/archive/Moved` });
	check("...and read_note on the new path points at the old one", r.isError && /is the new path of a staged move of .*Moving\.md/.test(r.text), r.text);
	await call("move_note", { path: `${S}/Stay`, new_path: `${S}/archive/Stay` });

	const changesBefore = (await changeLines()).length;
	r = await call("submit_for_review", {});
	const id = /as (r-[0-9a-z]+)/.exec(r.blocks[0])?.[1];
	check(
		"submit_for_review lists the notes with their moves",
		!!id && r.blocks[0].includes(`- ${S}/Moving.md (edits and move to ${S}/archive/Moved.md)`) && r.blocks[0].includes(`- ${S}/Stay.md (move to ${S}/archive/Stay.md)`),
		j(r.blocks[0]),
	);
	if (!id) return;
	const serving = JSON.parse(await fs.readFile(path.join(baseConfig.reviewsDir, `${id}.serving.json`), "utf8"));
	const { url } = serving;
	const port = new URL(url).port;
	const data = JSON.parse((await httpRequest(`${url}review.json`)).body);
	const moving = data.notes.find((n) => n.path === `${S}/Moving.md`);
	check(
		"the page data shows the move, its alias and the file that links to the note",
		j(moving?.move) === j({ to: `${S}/archive/Moved.md`, alias: "Moving", backlinks: [{ path: `${M}/Links to moving.md` }], problem: null }),
		j(moving?.move),
	);

	const t0 = performance.now();
	const confirm = await httpRequest(`${url}confirm`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Origin: `http://127.0.0.1:${port}` },
		body: j({
			loadId: data.loadId,
			finals: data.notes.map((n) => n.proposed),
			moves: data.notes.map((n) => n.path === `${S}/Moving.md`),
			comments: data.notes.map((n) => (n.path === `${S}/Stay.md` ? "Leave this one where it is." : "")),
			comment: "Thanks, the archive move is right.",
		}),
	});
	const ms = Math.round(performance.now() - t0);
	const result = confirm.status === 200 ? JSON.parse(confirm.body) : { notes: [] };
	check(
		"Confirm writes the edit, moves the kept one with its alias, and leaves the rejected one",
		j(result.notes.map((n) => [n.path.slice(S.length + 1), n.status, n.move?.status, n.move?.rewritten, n.move?.alias])) ===
			j([["Moving.md", "applied", "applied", 1, 'added "Moving"'], ["Stay.md", "applied", "rejected", undefined, undefined]]),
		`${ms} ms; ${confirm.status} ${j(result.notes)}`,
	);
	check(
		"...the disk has the edited note at its new path with the alias, the link rewritten, and the rejected note in place",
		!(await exists(`${S}/Moving.md`)) &&
			(await disk(`${S}/archive/Moved.md`)) === "---\naliases:\n  - Moving\n---\n# Moving\n\nBody, edited.\n" &&
			(await disk(`${M}/Links to moving.md`)) === "See [[Moved]] and [[Stay]].\n" &&
			(await exists(`${S}/Stay.md`)) && !(await exists(`${S}/archive/Stay.md`)),
		j([await disk(`${S}/archive/Moved.md`).catch(() => null), await disk(`${M}/Links to moving.md`)]),
	);
	const logged = (await changeLines()).slice(changesBefore);
	check(
		"...the change log has the edit, the move and the alias, each with the review id",
		j(logged.map((l) => [l.tool, l.path.slice(DIR.length + 1), l.newPath?.slice(DIR.length + 1) ?? null, l.reviewId === id])) ===
			j([["review", "staged/Moving.md", null, true], ["review", "staged/Moving.md", "staged/archive/Moved.md", true], ["review", "staged/archive/Moved.md", null, true]]) &&
			j(logged[1].rewritten) === j([`${M}/Links to moving.md`]),
		j(logged.map((l) => ({ ...l, diff: l.diff ? "…" : undefined }))),
	);
	await waitFor("the review process to exit", async () => pidGone(serving.pid), 10_000).catch(() => {});
	check("...and the review process has exited", pidGone(serving.pid));
	r = await call("get_review_result", { review_id: id });
	check(
		"get_review_result gives each move's outcome under its note",
		r.blocks[0].includes(`- ${S}/Moving.md: applied as proposed\n    move to ${S}/archive/Moved.md: moved (links rewritten in 1 file; alias: added "Moving")`) &&
			r.blocks[0].includes(`- ${S}/Stay.md: no content changes\n    move to ${S}/archive/Stay.md: rejected, not moved`),
		j(r.blocks[0]),
	);
	check(
		"...with the review's comment first and the note's comment under its line",
		r.blocks[0].includes(".\nThe user's comment on the whole review:\n> Thanks, the archive move is right.\n2 notes:\n") &&
			r.blocks[0].includes("rejected, not moved\n    The user's comment on this note:\n    > Leave this one where it is.") &&
			/comments: these are the user's own words/.test(r.blocks.at(-1)),
		j(r.blocks[0]),
	);
}

// ── get_note_context ──────────────────────────────────────────────────────────────

const git = (...args) =>
	new Promise((resolve, reject) => execFile("/usr/bin/git", ["-c", "user.name=smoke", "-c", "user.email=smoke@example.invalid", ...args], (e, out) => (e ? reject(e) : resolve(out))));

/** A real repository and a real linked worktree, made with git, mapped in the config. */
async function contextChecks({ call }) {
	const repo = path.join(tmpBase, "repo");
	const wt = path.join(tmpBase, "repo-wt");
	await git("init", "-q", repo);
	await git("-C", repo, "commit", "-q", "--allow-empty", "-m", "smoke");
	await git("-C", repo, "worktree", "add", "-q", wt);
	await fs.mkdir(path.join(wt, "src", "deep"), { recursive: true });

	let r = await call("get_note_context", { cwd: path.join(wt, "src", "deep") });
	const lines = r.blocks[0]?.split("\n") ?? [];
	check(
		"get_note_context maps a subfolder of a git worktree to its main checkout's notes, with what a write there does",
		!r.isError && lines[0] === `${wt} (a worktree of ${repo}) maps to these vault notes, through "${repo}" in repoNotes:` &&
			lines[1] === `- ${A}/ (folder): writes apply at once. Its notes, most recently modified first:` &&
			lines.includes(`- ${DIR}/Alpha.md (note): writes are staged for the user's review`) &&
			lines.some((l) => l.startsWith(`  - ${A}/Plan.md (modified `)),
		`${r.ms} ms ${j(lines.slice(0, 3))}`,
	);
	r = await call("get_note_context", { cwd: os.tmpdir() });
	check("...and says there is no mapping for a folder outside it", !r.isError && /^No mapping for .*: no note is mapped to this repository\. Ask the user which note to update; don't guess\.$/.test(r.blocks[0]), j(r.blocks[0]));
}

// ── Staging, submit_for_review, and Confirm in the review process ─────────────────

const S = `${DIR}/staged`;
const STAGED = /^NOT applied — call submit_for_review\. /;
const REMINDER = /^\[notor-mcp\] (\d+) notes? staged, not submitted/;
const reminderCount = (r) => Number(r.blocks.map((b) => REMINDER.exec(b)?.[1]).find(Boolean) ?? 0);

/** A request to the review process, with full control over the Host header. */
function httpRequest(url, { method = "GET", headers = {}, body } = {}) {
	const u = new URL(url);
	return new Promise((resolve, reject) => {
		const req = http.request({ host: u.hostname, port: u.port, path: u.pathname, method, headers: { Host: u.host, ...headers } }, (res) => {
			let data = "";
			res.setEncoding("utf8");
			res.on("data", (d) => { data += d; });
			res.on("end", () => resolve({ status: res.statusCode, body: data, headers: res.headers }));
		});
		req.on("error", reject);
		req.end(body);
	});
}

const CONFIRMED = /^\[notor-mcp\] reviews? (r-[0-9a-z]{4}).* confirmed — call get_review_result/;
const confirmedNotice = (r) => r.blocks.find((b) => CONFIRMED.test(b));

async function stagingChecks({ call }) {
	let r;
	const before = Object.fromEntries(await Promise.all(["Edit", "Fm", "Reject", "Stale"].map(async (n) => [n, await disk(`${S}/${n}.md`)])));
	const changesBefore = (await changeLines()).length;

	// ── Staging: nothing is written, chained edits build on each other ──────────
	r = await call("replace_in_note", { path: `${S}/Edit`, changes: [{ old_text: "First line.", new_text: "First line, edited." }] });
	const r2 = await call("replace_in_note", { path: `${S}/Edit`, changes: [{ old_text: "First line, edited.\n\nSecond line.", new_text: "First line, edited.\n\nSecond line, edited." }] });
	check(
		"replace_in_note outside autoApprovePaths is staged: NOT applied, nothing on disk changes, and a second edit builds on the first",
		STAGED.test(r.text) && STAGED.test(r2.text) && r2.text.includes("(2 staged edits in all)") && (await disk(`${S}/Edit.md`)) === before.Edit,
		j([r.blocks[0].slice(0, 90), r2.blocks[0].slice(0, 120)]),
	);
	check("...and the response ends with the staged reminder", reminderCount(r2) === 1 && REMINDER.test(r2.blocks.at(-1)), j(r2.blocks.at(-1)));

	r = await call("read_note", { path: `${S}/Edit` });
	check(
		"read_note returns the staged version, with the NOT-applied warning in a separate block",
		r.blocks[0].startsWith("[notor-mcp] ⚠ This text includes 2 staged edits NOT yet applied") &&
			r.blocks[1] === "# Edit\n\nFirst line, edited.\n\nSecond line, edited.\n",
		j(r.blocks.slice(0, 2)),
	);
	r = await call("read_note", { path: `${S}/Edit`, raw: true });
	check("read_note raw=true returns the file on disk", r.blocks[1] === before.Edit && /This is the file on disk/.test(r.blocks[0]), j(r.blocks.slice(0, 2)));

	r = await call("update_frontmatter", { path: `${S}/Fm`, set: { status: "final" } });
	const fm = await call("read_frontmatter", { path: `${S}/Fm` });
	check(
		"update_frontmatter is staged too, and read_frontmatter shows the staged properties while the disk keeps the old ones",
		STAGED.test(r.text) && j(JSON.parse(fm.blocks[1])) === j({ status: "final" }) && (await disk(`${S}/Fm.md`)) === before.Fm,
		j([r.blocks[0].slice(0, 80), fm.blocks]),
	);

	r = await call("write_note", { path: `${S}/New note`, content: "# New note\n\nStaged, then confirmed.\n" });
	check(
		"write_note to a new note outside autoApprovePaths is staged and not created",
		STAGED.test(r.text) && r.text.includes("a new note") && !(await exists(`${S}/New note.md`)) && reminderCount(r) === 3,
		j(r.blocks),
	);

	await call("replace_in_note", { path: `${S}/Reject`, changes: [{ old_text: "keep me", new_text: "change me" }] });
	await call("replace_in_note", { path: `${S}/Stale`, changes: [{ old_text: "stale base", new_text: "staged on a base that will change" }] });
	r = await call("list_vault", { path: S });
	check("every response carries the reminder while anything is staged, also a read-only tool's", reminderCount(r) === 5, j(r.blocks.at(-1)));

	// ── submit_for_review ────────────────────────────────────────────────────────
	r = await call("submit_for_review", {});
	const id = /^Submitted for review as (r-[0-9a-z]{4}): 5 notes\./.exec(r.blocks[0])?.[1];
	check(
		"submit_for_review returns a review id at once and nothing is staged afterwards",
		!!id && !r.isError && reminderCount(r) === 0 && /no browser was opened/.test(r.text) && !/http:/.test(r.text),
		`${r.ms} ms; ${j(r.blocks)}`,
	);
	if (!id) return;
	const review = JSON.parse(await fs.readFile(path.join(baseConfig.reviewsDir, `${id}.json`), "utf8"));
	const mode = (await fs.stat(path.join(baseConfig.reviewsDir, `${id}.json`))).mode & 0o777;
	check(
		"the review file holds the batch: paths, bases and proposals, pending, 0600",
		review.status === "pending" && review.notes.length === 5 && mode === 0o600 &&
			review.notes.find((n) => n.path === `${S}/New note.md`)?.baseContent === null &&
			review.notes.find((n) => n.path === `${S}/Edit.md`)?.baseContent === before.Edit,
		j(review.notes.map((n) => n.path)),
	);
	r = await call("read_note", { path: `${S}/Edit` });
	check(
		"after submit, read_note shows the disk again, after a warning that the note is in the pending review",
		r.blocks[0] === `[notor-mcp] ⚠ ${S}/Edit.md is in pending review ${id}: edits to it are refused until the user confirms or discards that review. list_staged shows it.` &&
			r.blocks[1] === before.Edit && reminderCount(r) === 0,
		j(r.blocks),
	);

	const serving = JSON.parse(await fs.readFile(path.join(baseConfig.reviewsDir, `${id}.serving.json`), "utf8"));
	const url = serving.url;
	const port = new URL(url).port;
	let alive = true;
	try { process.kill(serving.pid, 0); } catch { alive = false; }
	check("a detached review process serves the page on 127.0.0.1 and has said where", alive && url.startsWith(`http://127.0.0.1:${port}/r/`), scrub(url.replace(/\/r\/[^/]+\//, "/r/<token>/")));

	// ── get_review_result before Confirm ─────────────────────────────────────────
	r = await call("get_review_result", { review_id: id });
	check(
		"get_review_result before Confirm says pending, that the page is open in the review process, how to open it, and not to poll; no URL",
		!r.isError && r.blocks[0].startsWith(`Review ${id} is pending`) &&
			r.text.includes(`Its page is open in the user's browser (review process ${serving.pid}).`) &&
			r.text.includes(`To open it, the user runs: ${process.execPath} ${SERVER} review ${id} --config `) &&
			/Do not call get_review_result again until/.test(r.text) && !/http:/.test(r.text) && !confirmedNotice(r),
		`${r.ms} ms; ${scrub(r.blocks[1] ?? "")}`,
	);

	// ── The review server's guards, against the real process ────────────────────
	const statuses = [
		(await httpRequest(url, { headers: { Host: `localhost:${port}` } })).status,
		(await httpRequest(`http://127.0.0.1:${port}/`)).status,
		(await httpRequest(`http://127.0.0.1:${port}/r/${"x".repeat(32)}/`)).status,
		(await httpRequest(url)).status,
	];
	check("the review server refuses a wrong Host (403) and a missing or wrong token (404)", j(statuses) === j([403, 404, 404, 200]), j(statuses));
	const page = await httpRequest(url);
	check(
		"the page comes with a strict CSP and its nonce",
		/script-src 'self'; style-src 'self' 'nonce-[^']+'/.test(page.headers["content-security-policy"] ?? "") && !/unsafe/.test(page.headers["content-security-policy"]),
		page.headers["content-security-policy"],
	);

	const data = JSON.parse((await httpRequest(`${url}review.json`)).body);
	const byPath = Object.fromEntries(data.notes.map((n, i) => [n.path, { ...n, i }]));
	check(
		"the page data has every note, none with a problem or a rebase, and marks the new one",
		data.notes.length === 5 && data.notes.every((n) => n.problem === null && n.rebased === null) && byPath[`${S}/New note.md`]?.isNew === true,
		j(data.notes.map((n) => [n.path, n.problem?.slice(0, 30) ?? null, n.rebased])),
	);

	// The user changes one note on disk after the page loaded: its compare-and-swap at
	// Confirm loses, and it is failed (reopening would merge again).
	await fs.writeFile(path.join(root, S, "Stale.md"), "the user changed this\n");

	// ── Confirm: what each editor would show ────────────────────────────────────
	const finals = data.notes.map((n) => {
		if (n.path === `${S}/Edit.md`) return n.proposed.replace("Second line, edited.", "Second line."); // one chunk rejected
		if (n.path === `${S}/Reject.md`) return n.original; // the whole note rejected
		return n.proposed; // Fm, New note: accepted; Stale: accepted, but its disk changed after the load
	});
	const t0 = performance.now();
	const confirm = await httpRequest(`${url}confirm`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Origin: `http://127.0.0.1:${port}` },
		body: j({ loadId: data.loadId, finals }),
	});
	const ms = Math.round(performance.now() - t0);
	const result = confirm.status === 200 ? JSON.parse(confirm.body) : { notes: [] };
	const status = Object.fromEntries(result.notes.map((n) => [n.path.slice(S.length + 1), n.status]));
	check(
		"Confirm reports applied, modified, rejected and failed per note",
		j(status) === j({ "Edit.md": "modified", "Fm.md": "applied", "New note.md": "applied", "Reject.md": "rejected", "Stale.md": "failed" }),
		`${ms} ms; ${confirm.status} ${j(status)}`,
	);
	check(
		"...and the disk has exactly what the editors showed, with the frontmatter comment kept",
		(await disk(`${S}/Edit.md`)) === "# Edit\n\nFirst line, edited.\n\nSecond line.\n" &&
			(await disk(`${S}/Fm.md`)) === "---\n# a comment\nstatus: final\n---\nbody\n" &&
			(await disk(`${S}/New note.md`)) === "# New note\n\nStaged, then confirmed.\n" &&
			(await disk(`${S}/Reject.md`)) === before.Reject &&
			(await disk(`${S}/Stale.md`)) === "the user changed this\n",
		j(await Promise.all(["Edit", "Fm", "New note", "Reject", "Stale"].map((n) => disk(`${S}/${n}.md`).catch(() => null)))),
	);
	r = await call("read_note", { path: `${S}/New note` });
	check("...and Obsidian has indexed the note the review created", !r.isError && r.blocks[0] === "# New note\n\nStaged, then confirmed.\n", j(r.blocks));

	const logged = (await changeLines()).slice(changesBefore);
	check(
		"each applied note has a change-log line with the review id, and nothing else was logged",
		logged.length === 3 && logged.every((l) => l.reviewId === id && l.tool === "review") &&
			j(logged.map((l) => l.path.slice(S.length + 1)).sort()) === j(["Edit.md", "Fm.md", "New note.md"]) &&
			logged.find((l) => l.path.endsWith("New note.md"))?.beforeHash === null,
		j(logged.map((l) => [l.path, l.reviewId])),
	);

	await waitFor("the review process to exit", async () => {
		try { process.kill(serving.pid, 0); return false; } catch { return true; }
	}, 10_000).catch(() => {});
	const saved = JSON.parse(await fs.readFile(path.join(baseConfig.reviewsDir, `${id}.json`), "utf8"));
	const servingLeft = await fs.access(path.join(baseConfig.reviewsDir, `${id}.serving.json`)).then(() => true, () => false);
	let exited = true;
	try { process.kill(serving.pid, 0); exited = false; } catch { /* gone */ }
	check(
		"the review file now says confirmed with the per-note result, and the review process has exited",
		saved.status === "confirmed" && j(saved.result.notes) === j(result.notes) && exited && !servingLeft,
		j({ status: saved.status, exited, servingLeft }),
	);
	check("a modified note's result carries the diff from proposed to final", /-Second line, edited\.\n\+Second line\./.test(result.notes.find((n) => n.status === "modified")?.diff ?? ""), "");

	// ── The confirm notice and get_review_result after Confirm ──────────────────
	r = await call("list_vault", { path: S });
	const n1 = confirmedNotice(r);
	r = await call("read_note", { path: `${DIR}/Missing` });
	const n2 = confirmedNotice(r);
	check(
		"after Confirm, the next responses carry the one-line notice, errors too",
		n1 === `[notor-mcp] review ${id} confirmed — call get_review_result` && n2 === n1 && r.isError,
		j([n1, n2]),
	);
	r = await call("get_review_result", { review_id: id });
	const lines = r.blocks[0].split("\n");
	check(
		"get_review_result gives each note's status, the failed note's reason, the modified note's diff and the hints",
		!r.isError && lines[0] === `Review ${id} was confirmed by the user at ${saved.result.confirmedAt}. 5 notes:` &&
			lines.includes(`- ${S}/Edit.md: modified by the user (diff below)`) &&
			lines.includes(`- ${S}/Reject.md: rejected, nothing written`) &&
			lines.some((l) => l.startsWith(`- ${S}/Stale.md: failed, nothing written: The note changed on disk after the review page was opened`)) &&
			r.blocks[1].startsWith(`Diff for ${S}/Edit.md, from the proposed text to what was written:`) &&
			/-Second line, edited\.\n\+Second line\./.test(r.blocks[1]) &&
			/\[notor-mcp\] failed: nothing was written for that note/.test(r.blocks.at(-1)),
		`${r.ms} ms; ${j(lines)}`,
	);
	r = await call("list_vault", { path: S });
	check("...and the notice is gone once the result has been read", !confirmedNotice(r), j(r.blocks.slice(-1)));

	const other = await startServer(baseConfig);
	try {
		r = await other.call("get_review_result", { review_id: id });
		check(
			"another session reads the same result by id, and gets no notice for a review it did not submit",
			!r.isError && r.blocks[0].startsWith(`Review ${id} was confirmed by the user`) && !confirmedNotice(r),
			`${r.ms} ms`,
		);
	} finally {
		await other.close();
	}

	r = await call("submit_for_review", {});
	check(
		"submit_for_review with nothing staged is an explicit error",
		r.isError && /^Nothing staged — overlays are lost when the MCP restarts; re-stage the edits\./.test(r.text),
		r.text,
	);
}

/** `notor-mcp review …` from the command line, with a bare PATH. */
async function reviewCli(...args) {
	const config = path.join(tmpBase, "review-cli-config.json");
	await fs.writeFile(config, j(baseConfig));
	return new Promise((resolve) => {
		execFile(process.execPath, [SERVER, "review", ...args, "--config", config], { env: { PATH: "/nonexistent", HOME: os.homedir() }, timeout: 20_000 },
			(error, stdout, stderr) => resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr }));
	});
}

const pidGone = (pid) => {
	try { process.kill(pid, 0); return false; } catch { return true; }
};

async function discardChecks({ call }) {
	let r;
	const reviewsDir = baseConfig.reviewsDir;
	const keep = await disk(`${S}/Reject.md`);
	const changesBefore = (await changeLines()).length;

	// ── Discard on the page ──────────────────────────────────────────────────────
	await call("replace_in_note", { path: `${S}/Reject`, changes: [{ old_text: "keep me", new_text: "discard me" }] });
	r = await call("submit_for_review", {});
	const id1 = /^Submitted for review as (r-[0-9a-z]{4})/.exec(r.blocks[0])?.[1];
	const serving = id1 ? JSON.parse(await fs.readFile(path.join(reviewsDir, `${id1}.serving.json`), "utf8")) : null;
	if (!id1 || !serving) {
		check("a second review is submitted and served", false, j(r.blocks));
		return;
	}
	r = await call("list_staged", {});
	check(
		"list_staged lists the pending review on disk: id, by this session, page open with the process, its note; the commands are for the user; no URL",
		!r.isError && r.blocks[0] === "Nothing is staged in this session." &&
			new RegExp(`- ${id1}: submitted \\S+ \\(just now\\), by this session, page open \\(process ${serving.pid}\\), 1 note\\n    ${S}/Reject\\.md`).test(r.blocks[1]) &&
			/To discard one without opening it, the user runs: .* review --discard <id> --config /.test(r.text) &&
			/do not run these commands yourself/.test(r.text) && !/http:/.test(r.text),
		`${r.ms} ms; ${scrub(r.blocks[1] ?? "")}`,
	);
	let cli = await reviewCli("--discard", id1);
	check(
		"notor-mcp review --discard refuses a review whose page is open, and it stays pending",
		cli.code === 1 && /is open in process \d+; discard it with the Discard button on its page/.test(cli.stderr) &&
			JSON.parse(await fs.readFile(path.join(reviewsDir, `${id1}.json`), "utf8")).status === "pending",
		`exit ${cli.code}; ${cli.stderr.trim()}`,
	);

	const url = serving.url;
	const port = new URL(url).port;
	const data = JSON.parse((await httpRequest(`${url}review.json`)).body);
	const t0 = performance.now();
	const discard = await httpRequest(`${url}discard`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Origin: `http://127.0.0.1:${port}` },
		body: j({ loadId: data.loadId }),
	});
	const ms = Math.round(performance.now() - t0);
	await waitFor("the review process to exit after Discard", async () => pidGone(serving.pid), 10_000).catch(() => {});
	const saved = JSON.parse(await fs.readFile(path.join(reviewsDir, `${id1}.json`), "utf8"));
	const servingLeft = await fs.access(path.join(reviewsDir, `${id1}.serving.json`)).then(() => true, () => false);
	check(
		"Discard on the page marks the review discarded by the page, writes nothing, and the review process exits",
		discard.status === 200 && saved.status === "discarded" && saved.discarded?.by === "page" && saved.result === null &&
			(await disk(`${S}/Reject.md`)) === keep && (await changeLines()).length === changesBefore && pidGone(serving.pid) && !servingLeft,
		`${ms} ms; ${discard.status}; ${j({ status: saved.status, by: saved.discarded?.by, exited: pidGone(serving.pid), servingLeft })}`,
	);
	r = await call("list_vault", { path: S });
	const n = r.blocks.find((b) => /discarded — call get_review_result/.test(b));
	check("the next response says the review was discarded", n === `[notor-mcp] review ${id1} discarded — call get_review_result`, j(n));
	r = await call("get_review_result", { review_id: id1 });
	check(
		"get_review_result says it was discarded on the review page and nothing was written, and the notice ends",
		!r.isError && new RegExp(`^Review ${id1} was discarded by the user at \\S+, on the review page\\. Nothing in it was written\\.`).test(r.blocks[0]) &&
			!r.blocks.some((b) => /discarded — call/.test(b)),
		j(r.blocks[0]),
	);

	// ── A page closed without deciding, then discarded from the command line ────
	await call("replace_in_note", { path: `${S}/Reject`, changes: [{ old_text: "keep me", new_text: "left pending" }] });
	r = await call("submit_for_review", {});
	const id2 = /^Submitted for review as (r-[0-9a-z]{4})/.exec(r.blocks[0])?.[1];
	const serving2 = id2 ? JSON.parse(await fs.readFile(path.join(reviewsDir, `${id2}.serving.json`), "utf8")) : null;
	if (!id2 || !serving2) {
		check("a third review is submitted and served", false, j(r.blocks));
		return;
	}
	process.kill(serving2.pid, "SIGTERM");
	await waitFor("the review process to stop on SIGTERM", async () => pidGone(serving2.pid), 10_000).catch(() => {});
	const servingLeft2 = await fs.access(path.join(reviewsDir, `${id2}.serving.json`)).then(() => true, () => false);
	check("a review process stopped with SIGTERM removes its serving record, and the review stays pending",
		pidGone(serving2.pid) && !servingLeft2 && JSON.parse(await fs.readFile(path.join(reviewsDir, `${id2}.json`), "utf8")).status === "pending",
		j({ exited: pidGone(serving2.pid), servingLeft2 }));

	cli = await reviewCli();
	const listed = cli.stdout.split("\n");
	check(
		"notor-mcp review with no id lists the pending review on stdout, page not open, with the commands",
		cli.code === 0 && listed[0] === `1 pending review for the vault "${vault}":` &&
			new RegExp(`^- ${id2}: submitted \\S+ \\(just now\\), page not open, 1 note$`).test(listed[1]) && listed[2] === `    ${S}/Reject.md` &&
			/^To open one: +\S+ \S+ review <id> --config /.test(listed[4]) && /^To discard one without opening: \S+ \S+ review --discard <id> --config /.test(listed[5]) &&
			cli.stderr === "",
		scrub(j(listed.slice(0, 3))),
	);
	cli = await reviewCli("--discard", id2);
	const saved2 = JSON.parse(await fs.readFile(path.join(reviewsDir, `${id2}.json`), "utf8"));
	check(
		"notor-mcp review --discard discards it without opening a page, and says which note it frees",
		cli.code === 0 && cli.stdout === `Discarded review ${id2} (1 note). Nothing was written, and its notes can be edited again:\n    ${S}/Reject.md\n` &&
			saved2.status === "discarded" && saved2.discarded?.by === "command" && (await disk(`${S}/Reject.md`)) === keep,
		`exit ${cli.code}; ${scrub(cli.stdout.trim())}`,
	);
	r = await call("get_review_result", { review_id: id2 });
	check("get_review_result says it was discarded from the command line", /, from the command line\. Nothing in it was written\./.test(r.blocks[0]), j(r.blocks[0]));
	cli = await reviewCli();
	r = await call("list_staged", {});
	check(
		"afterwards neither notor-mcp review nor list_staged lists a pending review",
		cli.stdout.trim() === `No pending reviews for the vault "${vault}".` && r.blocks[1] === "No submitted review is waiting for the user.",
		j([cli.stdout.trim(), r.blocks[1]]),
	);

	// ── discard_staged ──────────────────────────────────────────────────────────
	const fmBefore = await disk(`${S}/Fm.md`);
	await call("update_frontmatter", { path: `${S}/Fm`, set: { status: "dropped" } });
	await call("write_note", { path: `${S}/Never`, content: "never written\n" });
	r = await call("list_staged", {});
	const listedStaged = r.blocks[0];
	r = await call("discard_staged", { paths: [`${S}/fm`] });
	const one = r;
	r = await call("discard_staged", {});
	check(
		"discard_staged drops one named note (in another case), then the rest, and nothing on disk changes",
		listedStaged === `Staged in this session, NOT applied and not submitted: 2 notes\n- ${S}/Fm.md (1 staged edit)\n- ${S}/Never.md (new note, 1 staged edit)` &&
			one.blocks[0].endsWith(`\n- ${S}/Fm.md`) && reminderCount(one) === 1 &&
			r.blocks[0].endsWith(`\n- ${S}/Never.md (new note)`) && reminderCount(r) === 0 &&
			(await disk(`${S}/Fm.md`)) === fmBefore && !(await exists(`${S}/Never.md`)) && (await changeLines()).length === changesBefore,
		j([listedStaged, one.blocks[0], r.blocks[0]]),
	);
}

async function heldChecks({ call }) {
	let r;
	const reviewsDir = baseConfig.reviewsDir;
	const edit = `${S}/Edit.md`;
	const before = await disk(edit);

	// This session stages Edit.md; another session then stages and submits it.
	await call("replace_in_note", { path: `${S}/Edit`, changes: [{ old_text: "Second line.", new_text: "Second line, from session A." }] });
	const other = await startServer(baseConfig);
	const approved = await startServer({ ...baseConfig, autoApprovePaths: [...baseConfig.autoApprovePaths, `${S}/`] });
	try {
		await other.call("replace_in_note", { path: `${S}/Edit`, changes: [{ old_text: "First line, edited.", new_text: "First line, from session B." }] });
		r = await other.call("submit_for_review", {});
		const id = /^Submitted for review as (r-[0-9a-z]{4})/.exec(r.blocks[0])?.[1];
		const serving = id ? JSON.parse(await fs.readFile(path.join(reviewsDir, `${id}.serving.json`), "utf8")) : null;
		if (!id || !serving) {
			check("another session submits a review of Edit.md", false, j(r.blocks));
			return;
		}

		r = await call("replace_in_note", { path: `${S}/edit`, changes: [{ old_text: "Second line, from session A.", new_text: "again" }] });
		check(
			"a gated edit to a note in another session's pending review is refused, with the page's process and both commands for the user",
			r.isError && r.blocks[0].startsWith(`Nothing was staged or written. Note ${edit} is under review ${id} — ask the user to finish or discard it.`) &&
				r.blocks[1].includes(`Review ${id}'s page is open in the user's browser (review process ${serving.pid}).`) &&
				new RegExp(`To open it, the user runs: \\S+ \\S+ review ${id} --config `).test(r.blocks[1]) &&
				new RegExp(`To discard it, the user runs: \\S+ \\S+ review --discard ${id} --config `).test(r.blocks[1]) &&
				/do not run these commands yourself/.test(r.blocks[1]) && !/http:/.test(r.text) && (await disk(edit)) === before,
			`${r.ms} ms; ${j(r.blocks[0])}`,
		);
		r = await call("read_note", { path: `${S}/Edit`, raw: true });
		check(
			"read_note warns that the note is in a pending review, in a block before the text",
			r.blocks[0] === `[notor-mcp] ⚠ ${edit} is in pending review ${id}: edits to it are refused until the user confirms or discards that review. list_staged shows it.` &&
				r.blocks.includes(before),
			`${r.ms} ms; ${j(r.blocks[0])}`,
		);
		const reviewFiles = async () => (await fs.readdir(reviewsDir)).filter((n) => /^r-[0-9a-z]+\.json$/.test(n)).length;
		const filesBefore = await reviewFiles();
		r = await call("submit_for_review", {});
		const stillStaged = reminderCount(r);
		check(
			"submit_for_review refuses a batch with a note another review holds, and keeps it staged",
			r.isError && r.blocks[0] === `Nothing was submitted: a note in this batch is under review already, and a note can be in only one pending review.\n- ${edit}: under review ${id}` &&
				stillStaged === 1 && (await reviewFiles()) === filesBefore,
			j(r.blocks[0]),
		);
		r = await approved.call("replace_in_note", { path: `${S}/Edit`, changes: [{ old_text: "First line, edited.", new_text: "applied at once?" }] });
		check(
			"a write under autoApprovePaths to a note in a pending review is refused too, and nothing is written",
			r.isError && r.blocks[0].startsWith(`Nothing was written. Note ${edit} is under review ${id}`) && (await disk(edit)) === before,
			j(r.blocks[0]),
		);

		// The user discards it on the page: the note is free again.
		const data = JSON.parse((await httpRequest(`${serving.url}review.json`)).body);
		await httpRequest(`${serving.url}discard`, {
			method: "POST", headers: { "Content-Type": "application/json" }, body: j({ loadId: data.loadId }),
		});
		await waitFor("the review process to exit", async () => pidGone(serving.pid), 10_000).catch(() => {});
		r = await call("replace_in_note", { path: `${S}/Edit`, changes: [{ old_text: "Second line, from session A.", new_text: "Second line, staged after the discard." }] });
		const read = await call("read_note", { path: `${S}/Edit`, raw: true });
		check(
			"once the review is discarded, edits to the note are taken again and reads no longer warn",
			STAGED.test(r.text) && read.blocks[0] !== undefined && !/pending review/.test(read.text),
			j(r.blocks[0].slice(0, 80)),
		);
	} finally {
		await other.close();
		await approved.close();
		await call("discard_staged", {});
	}
}

async function heartbeatChecks({ call }) {
	let r;
	const reviewsDir = baseConfig.reviewsDir;
	await call("update_frontmatter", { path: `${S}/Fm`, set: { status: "heartbeat" } });
	r = await call("submit_for_review", {});
	const id = /^Submitted for review as (r-[0-9a-z]{4})/.exec(r.blocks[0])?.[1];
	const serving = id ? JSON.parse(await fs.readFile(path.join(reviewsDir, `${id}.serving.json`), "utf8")) : null;
	if (!id || !serving) {
		check("a review is submitted for the heartbeat checks", false, j(r.blocks));
		return;
	}
	const post = (route, body) =>
		httpRequest(`${serving.url}${route}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: j(body) });
	try {
		// The page loads, says it is closing, and then a heartbeat arrives (a reload or a
		// second tab): the process must still be there a minute after the closing.
		const { loadId } = JSON.parse((await httpRequest(`${serving.url}review.json`)).body);
		const t0 = Date.now();
		const closing = await post("closing", { loadId });
		await sleep(30_000);
		const beat = await post("heartbeat", { loadId });
		await sleep(65_000 - (Date.now() - t0));
		const aliveAfter = !pidGone(serving.pid);
		check(
			"a heartbeat after closing keeps the review process serving past the one-minute grace",
			closing.status === 204 && beat.status === 204 && aliveAfter,
			`${Math.round((Date.now() - t0) / 1000)} s after closing; alive: ${aliveAfter}`,
		);

		// Now the page is closed for good: the process exits about a minute later.
		const t1 = Date.now();
		await post("closing", { loadId });
		await sleep(50_000);
		const aliveAt50 = !pidGone(serving.pid);
		await waitFor("the review process to exit after the page was closed", async () => pidGone(serving.pid), 25_000).catch(() => {});
		const exitedAfter = Math.round((Date.now() - t1) / 1000);
		const saved = JSON.parse(await fs.readFile(path.join(reviewsDir, `${id}.json`), "utf8"));
		const servingLeft = await fs.access(path.join(reviewsDir, `${id}.serving.json`)).then(() => true, () => false);
		check(
			"about a minute after the page says it is closing, the review process exits, its serving record goes, and the review stays pending",
			aliveAt50 && pidGone(serving.pid) && exitedAfter <= 70 && !servingLeft && saved.status === "pending",
			`alive at 50 s: ${aliveAt50}; gone after ~${exitedAfter} s; status ${saved.status}`,
		);
		r = await call("get_review_result", { review_id: id });
		check("get_review_result then says pending with its page not open", /is pending/.test(r.blocks[0]) && /Its page is not open\./.test(r.text), j(r.blocks[1]?.split("\n")[0]));
	} finally {
		if (!pidGone(serving.pid)) process.kill(serving.pid, "SIGTERM");
		await reviewCli("--discard", id);
		// This session watches the review: reading its result ends the notice, which would
		// otherwise ride on every later response.
		await call("get_review_result", { review_id: id });
	}
}

async function pruneChecks() {
	const reviewsDir = baseConfig.reviewsDir;
	const DAY = 24 * 60 * 60 * 1000;
	const at = (ms) => new Date(Date.now() - ms).toISOString();
	const base = { version: 1, createdAt: at(30 * DAY), session: "s-smoke", vault, notes: [{ path: `${S}/x.md`, baseContent: "a", baseHash: null, proposedContent: "b" }] };
	const files = {
		"r-old1.json": { ...base, id: "r-old1", status: "confirmed", result: { confirmedAt: at(15 * DAY), notes: [] } },
		"r-old2.json": { ...base, id: "r-old2", status: "discarded", result: null, discarded: { at: at(20 * DAY), by: "command" } },
		"r-new1.json": { ...base, id: "r-new1", status: "confirmed", result: { confirmedAt: at(13 * DAY), notes: [] } },
		"r-pend.json": { ...base, id: "r-pend", status: "pending", result: null, createdAt: at(100 * DAY) },
		"r-pend.serving.json": { pid: 2 ** 30, url: "http://127.0.0.1:1/r/x/", startedAt: at(DAY) },
	};
	for (const [name, value] of Object.entries(files)) await fs.writeFile(path.join(reviewsDir, name), j(value), { mode: 0o600 });
	const part = path.join(reviewsDir, ".r-old1.0123456789ab.part");
	await fs.writeFile(part, "x");
	await fs.utimes(part, new Date(Date.now() - 2 * DAY), new Date(Date.now() - 2 * DAY));
	const has = (name) => fs.access(path.join(reviewsDir, name)).then(() => true, () => false);

	const t0 = performance.now();
	const fresh = await startServer(baseConfig);
	try {
		await waitFor("the new server to prune", async () => !(await has("r-old1.json")) && !(await has(path.basename(part))), 10_000).catch(() => {});
		const ms = Math.round(performance.now() - t0);
		const state = Object.fromEntries(await Promise.all([...Object.keys(files), path.basename(part)].map(async (n) => [n, await has(n)])));
		check(
			"a server start prunes finished reviews older than 14 days, a dead serving record and an old temp file, and keeps the rest",
			j(state) === j({ "r-old1.json": false, "r-old2.json": false, "r-new1.json": true, "r-pend.json": true, "r-pend.serving.json": false, [path.basename(part)]: false }) &&
				/pruned 2 finished reviews older than 14 days \(r-old1, r-old2\), 1 serving record of processes that are gone, 1 left-behind temp file/.test(fresh.stderr),
			`${ms} ms; ${j(state)}`,
		);
	} finally {
		await fresh.close();
		for (const n of ["r-new1.json", "r-pend.json"]) await fs.rm(path.join(reviewsDir, n), { force: true });
	}
}

async function mergeChecks({ call }) {
	let r;
	const reviewsDir = baseConfig.reviewsDir;
	const changesBefore = (await changeLines()).length;
	await call("replace_in_note", { path: `${S}/Merge`, changes: [{ old_text: "Second paragraph.", new_text: "Second paragraph, by Claude." }] });
	await call("replace_in_note", { path: `${S}/Clash`, changes: [{ old_text: "Only paragraph.", new_text: "Only paragraph, by Claude." }] });

	// The user edits both notes on disk after the edits were staged.
	const userMerge = "# Merge\n\nFirst paragraph, by the user.\n\nSecond paragraph.\n";
	const userClash = "Only paragraph, by the user.\n";
	await fs.writeFile(path.join(root, S, "Merge.md"), userMerge);
	await fs.writeFile(path.join(root, S, "Clash.md"), userClash);
	await waitFor("Obsidian to see the user's edits", () =>
		evalValue("return P.files.every(([p, n]) => app.vault.getAbstractFileByPath(p)?.stat.size === n);", {
			files: [[`${S}/Merge.md`, Buffer.byteLength(userMerge)], [`${S}/Clash.md`, Buffer.byteLength(userClash)]],
		}),
	);

	r = await call("submit_for_review", {});
	const id = /^Submitted for review as (r-[0-9a-z]{4})/.exec(r.blocks[0])?.[1];
	const serving = id ? JSON.parse(await fs.readFile(path.join(reviewsDir, `${id}.serving.json`), "utf8")) : null;
	if (!id || !serving) {
		check("a review is submitted for the merge checks", false, j(r.blocks));
		return;
	}
	const post = (route, body) =>
		httpRequest(`${serving.url}${route}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: j(body) });
	try {
		const t0 = performance.now();
		const data = JSON.parse((await httpRequest(`${serving.url}review.json`)).body);
		const ms = Math.round(performance.now() - t0);
		const [merge, clash] = [`${S}/Merge.md`, `${S}/Clash.md`].map((p) => data.notes.find((n) => n.path === p));
		const merged = "# Merge\n\nFirst paragraph, by the user.\n\nSecond paragraph, by Claude.\n";
		const markers = `${data.markers.disk}\nOnly paragraph, by the user.\n=======\nOnly paragraph, by Claude.\n${data.markers.proposed}\n`;
		check(
			"opening the page merges a note that changed on disk: compared against the disk now, with the user's and Claude's edits combined, rebased",
			merge?.original === userMerge && merge?.proposed === merged && j(merge?.rebased) === j({ conflicts: 0 }) && merge?.problem === null,
			`${ms} ms for review.json; ${j(merge?.proposed)}`,
		);
		check(
			"...and overlapping edits become one labelled conflict block, disk side first",
			clash?.original === userClash && clash?.proposed === markers && j(clash?.rebased) === j({ conflicts: 1 }) &&
				data.markers.disk === "<<<<<<< on disk now (changed after staging)" && data.markers.proposed === ">>>>>>> proposed by Claude",
			j(clash?.proposed),
		);
		const finalsFor = (clashText) => data.notes.map((n) => (n.path === `${S}/Clash.md` ? clashText : n.proposed));
		const refused = await post("confirm", { loadId: data.loadId, finals: finalsFor(markers) });
		check(
			"Confirm with conflict markers left is refused, and nothing is written",
			refused.status === 400 && refused.body === `Conflict markers are left in ${S}/Clash.md. Nothing was written.` &&
				(await disk(`${S}/Merge.md`)) === userMerge && (await disk(`${S}/Clash.md`)) === userClash,
			`${refused.status} ${refused.body}`,
		);
		const resolved = "Only paragraph, by the user and by Claude.\n";
		const confirm = await post("confirm", { loadId: data.loadId, finals: finalsFor(resolved) });
		const result = confirm.status === 200 ? JSON.parse(confirm.body) : { notes: [] };
		const byPath = Object.fromEntries(result.notes.map((n) => [n.path.slice(S.length + 1), n]));
		const logged = (await changeLines()).slice(changesBefore);
		check(
			"Confirm writes the clean merge (applied, rebased) and the resolved conflict (modified, rebased) over the disk the page loaded, with change-log lines from the user's text",
			confirm.status === 200 && byPath["Merge.md"]?.status === "applied" && byPath["Merge.md"]?.rebased === true &&
				byPath["Clash.md"]?.status === "modified" && byPath["Clash.md"]?.rebased === true &&
				(await disk(`${S}/Merge.md`)) === merged && (await disk(`${S}/Clash.md`)) === resolved &&
				logged.length === 2 && logged.every((l) => l.reviewId === id) &&
				logged.find((l) => l.path.endsWith("Merge.md"))?.beforeHash === createHash("sha256").update(userMerge).digest("hex"),
			`${confirm.status}; ${j(Object.entries(byPath).map(([k, v]) => [k, v.status, v.rebased]))}`,
		);
		r = await call("get_review_result", { review_id: id });
		check(
			"get_review_result says both were rebased, with the diff against Claude's proposal and the rebase hint",
			r.text.includes(`- ${S}/Merge.md: applied as proposed, rebased onto changes made on disk after staging (diff below)`) &&
				r.text.includes(`- ${S}/Clash.md: modified by the user, rebased onto changes made on disk after staging (diff below)`) &&
				/-First paragraph\.\n\+First paragraph, by the user\./.test(r.text) && /\[notor-mcp\] rebased: the note had changed on disk/.test(r.text),
			j(r.blocks[0]),
		);
		await waitFor("the review process to exit", async () => pidGone(serving.pid), 10_000).catch(() => {});
	} finally {
		if (!pidGone(serving.pid)) process.kill(serving.pid, "SIGTERM");
	}
}

async function writeChecks({ call }) {
	let r;

	// ── write_note: create ───────────────────────────────────────────────────────
	const created = "# Created\n\nNo final newline, a CRLF\r\nand $& ${x} in it";
	r = await call("write_note", { path: `${A}/new/deep/Created`, content: created });
	check(
		"write_note creates a note and its folders, byte for byte",
		!r.isError && r.text === `Note created: ${A}/new/deep/Created.md (${created.length} characters)` && (await disk(`${A}/new/deep/Created.md`)) === created,
		`${j(r.text)} ${r.ms} ms`,
	);
	r = await call("read_note", { path: `${A}/new/deep/Created`, include_frontmatter: true });
	check("...and Obsidian has indexed it: read_note returns it", !r.isError && r.blocks[0] === created, j(r.blocks[0]));

	r = await call("write_note", { path: `${A}/plan`, content: "would clobber" });
	check(
		"write_note to an existing note's name in another case is an overwrite of that note, refused until it has been read",
		r.isError && /has not been read/.test(r.text) && r.text.includes(`${A}/Plan.md`) && (await disk(`${A}/Plan.md`)) === "plan\n" && !(await exists(`${A}/Plan 1.md`)),
		r.text,
	);

	// The create snippet on its own, through the real CLI: the name collision that the
	// gate did not see (another session created the note in between).
	{
		const backend = new ObsidianCliBackend({ bin: BIN, vault });
		const same = await backend.createNote(`${A}/Plan.md`, "x");
		const otherCase = await backend.createNote(`${A}/PLAN.md`, "x");
		check(
			"a create over an existing note is refused, also in another case, and Obsidian picks no 'Plan 1.md'",
			same.status === "exists" && same.path === `${A}/Plan.md` && otherCase.status === "exists" && otherCase.path === `${A}/Plan.md` &&
				(await disk(`${A}/Plan.md`)) === "plan\n" && !(await exists(`${A}/Plan 1.md`)) && !(await exists(`${A}/PLAN.md`)),
			j([same, otherCase]),
		);
	}

	// ── write_note: overwrite ────────────────────────────────────────────────────
	r = await call("write_note", { path: `${A}/Overwrite`, content: "new\n" });
	check(
		"write_note refuses to overwrite a note that has not been read in this session",
		r.isError && /has not been read/.test(r.text) && (await disk(`${A}/Overwrite.md`)) === "old text\n",
		r.text,
	);

	await call("read_note", { path: `${A}/Overwrite` });
	r = await call("write_note", { path: `${A}/Overwrite`, content: "new text, no newline" });
	check(
		"after read_note, write_note overwrites it byte for byte",
		!r.isError && r.text === `Note updated: ${A}/Overwrite.md (20 characters)` && (await disk(`${A}/Overwrite.md`)) === "new text, no newline",
		`${j(r.text)} ${r.ms} ms`,
	);

	const doc = notes["approved/Doc.md"];
	r = await call("read_note", { path: `${A}/Doc` });
	const docBody = r.blocks[0];
	r = await call("write_note", { path: `${A}/Doc`, content: `${docBody}Third paragraph.\n` });
	check(
		"write_note without frontmatter keeps the note's frontmatter, byte for byte",
		!r.isError && /existing frontmatter was kept/.test(r.blocks[1] ?? "") && (await disk(`${A}/Doc.md`)) === `${doc}Third paragraph.\n`,
		j(await disk(`${A}/Doc.md`)),
	);

	// A stale base: the note changes on disk after read_note.
	await call("read_note", { path: `${A}/Overwrite` });
	await fs.writeFile(path.join(root, A, "Overwrite.md"), "changed behind the server's back\n");
	r = await call("write_note", { path: `${A}/Overwrite`, content: "should not land\n" });
	check(
		"write_note refuses when the note changed on disk since it was read (stale base), and writes nothing",
		r.isError && /changed since it was last read/.test(r.text) && (await disk(`${A}/Overwrite.md`)) === "changed behind the server's back\n",
		r.text,
	);
	{
		// The compare-and-swap itself, through the real CLI: a wrong base leaves content and mtime alone.
		const backend = new ObsidianCliBackend({ bin: BIN, vault });
		const before = await fs.stat(path.join(root, A, "Overwrite.md"));
		const stale = await backend.applyNote(`${A}/Overwrite.md`, "not the base\n", "should not land\n");
		const after = await fs.stat(path.join(root, A, "Overwrite.md"));
		check(
			"the guarded apply with a stale base reports stale and leaves content and mtime untouched",
			stale.status === "stale" && after.mtimeMs === before.mtimeMs && (await disk(`${A}/Overwrite.md`)) === "changed behind the server's back\n",
			j(stale),
		);
	}

	// ── replace_in_note ──────────────────────────────────────────────────────────
	r = await call("replace_in_note", {
		path: `${A}/Doc`,
		changes: [
			{ old_text: "First paragraph.", new_text: "First paragraph, edited." },
			{ old_text: "Second paragraph.", new_text: "Second, matched despite extra spaces." },
		],
	});
	check(
		"replace_in_note applies edits in order, with the lenient matcher",
		!r.isError && r.text === `Applied 2 replacements to ${A}/Doc.md` &&
			(await disk(`${A}/Doc.md`)) ===
				`${doc.replace("First paragraph.", "First paragraph, edited.").replace("Second   paragraph.", "Second, matched despite extra spaces.")}Third paragraph.\n`,
		`${j(r.text)} ${r.ms} ms`,
	);

	r = await call("replace_in_note", { path: `${A}/Crlf`, changes: [{ old_text: "two", new_text: "TWO" }] });
	check("replace_in_note keeps CRLF line endings", !r.isError && (await disk(`${A}/Crlf.md`)) === "one\r\nTWO\r\nthree\r\n", j(await disk(`${A}/Crlf.md`)));

	r = await call("replace_in_note", { path: `${A}/Doc`, changes: [{ old_text: "no such text", new_text: "x" }] });
	check("replace_in_note that matches nothing writes nothing", r.isError && /did not match any text/.test(r.text), r.text);

	// ── update_frontmatter ───────────────────────────────────────────────────────
	const beforeFm = await disk(`${A}/Doc.md`);
	r = await call("update_frontmatter", { path: `${A}/Doc`, set: { reviewed: true, related: ["[[Alpha]]"] }, remove: ["tags"] });
	const afterFm = await disk(`${A}/Doc.md`);
	check(
		"update_frontmatter splices only the named keys: the comment and the body are untouched",
		!r.isError && r.text === `Updated frontmatter on ${A}/Doc.md: set 2 properties, removed 1 property` &&
			afterFm === beforeFm.replace("tags: [a, b]\n", "").replace("---\n\n# Doc", 'reviewed: true\nrelated:\n  - "[[Alpha]]"\n---\n\n# Doc'),
		j(afterFm.slice(0, 120)),
	);
	r = await call("read_frontmatter", { path: `${A}/Doc` });
	check("...and Obsidian reads the new properties", j(JSON.parse(r.text)) === j({ status: "draft", reviewed: true, related: ["[[Alpha]]"] }), r.text);

	// ── outside the approved folder (staging itself is checked in stagingChecks) ─
	// Delta, because no other check reads it: the read checks above have read Beta, and
	// an overwrite of a note read in this session is staged.
	r = await call("write_note", { path: `${DIR}/sub-other/Delta`, content: "x" });
	check(
		"write_note over an unread note outside autoApprovePaths is refused, stages nothing and writes nothing",
		r.isError && /has not been read in this session/.test(r.text) && !r.blocks.some((b) => /staged, not submitted/.test(b)) &&
			(await disk(`${DIR}/sub-other/Delta.md`)) === notes["sub-other/Delta.md"],
		r.text,
	);

	// ── unsaved typing in an open note (spike 09) ────────────────────────────────
	const T = `${A}/Typing.md`;
	const seed = notes["approved/Typing.md"];
	try {
		// a. A whole-note overwrite while there is unsaved typing: refused at once.
		await call("read_note", { path: T });
		await openNote(T);
		const dirty = await typeInto(T, " TYPED", 1, 6);
		r = await call("write_note", { path: T, content: "replacement\n" });
		const right = await disk(T);
		await sleep(AUTOSAVE_WAIT);
		check(
			"write_note on a note with unsaved typing is refused at once as open-and-dirty; Obsidian then saves the typing",
			dirty === true && r.isError && /unsaved typing/.test(r.text) && r.ms < 2_000 && right === seed &&
				(await disk(T)) === seed.replace("line 2", "line 2 TYPED"),
			`${r.ms} ms; ${r.text}`,
		);

		// b. A one-line edit far from the typing: applied at once, and both survive.
		const b = await disk(T);
		await openNote(T);
		await typeInto(T, " TYPED", 0, 6);
		r = await call("replace_in_note", { path: T, changes: [{ old_text: "line 7", new_text: "LINE 7" }] });
		await sleep(AUTOSAVE_WAIT);
		check(
			"replace_in_note far from the unsaved typing applies at once, and the typing survives the autosave",
			!r.isError && r.ms < 2_000 && (await disk(T)) === b.replace("line 1", "line 1 TYPED").replace("line 7", "LINE 7"),
			`${r.ms} ms; ${j(await disk(T))}`,
		);

		// c. An edit next to the typing: the server waits for the autosave, matches
		//    again on what was saved, and applies.
		const c = await disk(T);
		await openNote(T);
		await typeInto(T, " TYPED", 3, 6);
		r = await call("replace_in_note", { path: T, changes: [{ old_text: "line 5", new_text: "LINE 5" }] });
		await sleep(AUTOSAVE_WAIT);
		check(
			"replace_in_note next to the unsaved typing waits for the autosave, then applies; both end up on disk",
			!r.isError && r.ms >= 2_000 && (await disk(T)) === c.replace("line 4", "line 4 TYPED").replace("line 5", "LINE 5"),
			`${r.ms} ms; ${j(r.text)}; ${j(await disk(T))}`,
		);

		// d. A multi-line rewrite over the typed line (spike 09, B1): after the autosave
		//    the old text no longer matches, so nothing is written and the typing is kept.
		const d = await disk(T);
		await openNote(T);
		await typeInto(T, " TYPED", 2, 6);
		r = await call("replace_in_note", { path: T, changes: [{ old_text: "line 2 TYPED\nline 3\nline 4 TYPED", new_text: "rewritten block" }] });
		await sleep(AUTOSAVE_WAIT);
		check(
			"a multi-line replace over the typed line is held for the autosave and then does not match: the typing is kept",
			r.isError && /did not match any text/.test(r.text) && r.ms >= 2_000 && (await disk(T)) === d.replace("line 3\n", "line 3 TYPED\n"),
			`${r.ms} ms; ${r.text}`,
		);
	} finally {
		await closeTabs().catch(() => {});
	}

	// ── the change log ───────────────────────────────────────────────────────────
	const lines = await changeLines();
	const mode = (await fs.stat(changeLog)).mode & 0o777;
	check(
		"every applied write has one change-log line, with hashes and a diff, in a file only its owner can read",
		lines.length === 8 && lines[0].tool === "write_note" && lines[0].beforeHash === null && lines[0].reviewId === null &&
			lines.every((l) => typeof l.diff === "string" && l.diff.includes("+++ b/") && /^s-[0-9a-f]{8}$/.test(l.session)) && mode === 0o600,
		j(lines.map((l) => `${l.tool} ${l.path.slice(DIR.length + 1)}`)),
	);
}

let server;
const extra = [];
try {
	await writeFixtures();
	server = await startServer(baseConfig);
	const { call } = server;

	const tools = (await server.client.listTools()).tools.map((t) => t.name).sort();
	check(
		"the server lists its six read tools, get_note_context, three write tools, move_note and four staging and review tools",
		j(tools) === j(["discard_staged", "get_backlinks", "get_note_context", "get_outlinks", "get_review_result", "list_staged", "list_vault", "move_note", "read_frontmatter", "read_note", "replace_in_note", "search_vault", "submit_for_review", "update_frontmatter", "write_note"]),
		j(tools),
	);

	// ── read_note ────────────────────────────────────────────────────────────────
	let r = await call("read_note", { path: `${DIR}/Alpha` });
	check(
		"read_note returns the note without frontmatter (extension optional)",
		!r.isError && r.blocks.length === 1 && r.text === notes["Alpha.md"].slice(notes["Alpha.md"].indexOf("# Alpha")),
		`${r.ms} ms`,
	);

	r = await call("read_note", { path: `${DIR}/Alpha.md`, include_frontmatter: true });
	check("read_note with include_frontmatter returns the file exactly", r.text === notes["Alpha.md"]);

	r = await call("read_note", { path: `${DIR}/Beta` });
	check("read_note does NOT add a final newline to a note that has none", r.text === notes["Beta.md"], j(r.text.slice(-20)));

	r = await call("read_note", { path: `${DIR}/Bom crlf`, include_frontmatter: true });
	check("read_note keeps a BOM and CRLF line endings", r.blocks[0] === notes["Bom crlf.md"], j(r.blocks[0]));

	r = await call("read_note", { path: `${DIR}/Error line` });
	check("a note whose text starts with 'Error:' is returned as content", !r.isError && r.text === notes["Error line.md"]);

	r = await call("read_note", { path: `${DIR}/Missing` });
	check("read_note on a missing note is an error result", r.isError && r.text === `Note not found: ${DIR}/Missing.md`, j(r.text));

	r = await call("read_note", { path: `${DIR.toUpperCase()}/ALPHA.MD`, include_frontmatter: true });
	check(
		"read_note finds a note whose path was given in another case, and says which note it read",
		!r.isError && r.blocks[0] === notes["Alpha.md"] && r.blocks[1]?.includes(`${DIR}/Alpha.md`),
		j(r.blocks[1]),
	);

	r = await call("read_note", { path: "Gamma" });
	check("read_note resolves a bare name like a wikilink", !r.isError && r.blocks[0] === notes["sub/Gamma.md"] && r.blocks[1]?.includes(`${DIR}/sub/Gamma.md`), j(r.blocks[1]));

	const nfc = await call("read_note", { path: `${DIR}/${nfdName.normalize("NFC")}` });
	const nfd = await call("read_note", { path: `${DIR}/${nfdName}` });
	check(
		"read_note reads a note with a decomposed (NFD) name, asked for in either form",
		nfc.blocks[0] === "decomposed name\n" && nfd.blocks[0] === "decomposed name\n",
		j([nfc.text, nfd.text]),
	);

	const bad = await call("read_note", { path: `${DIR}/Bad utf8` });
	const real = await call("read_note", { path: `${DIR}/Real fffd` });
	check(
		"read_note warns about a note that is not valid UTF-8, and not about a note with a real U+FFFD",
		bad.blocks[0] === "a\uFFFD\uFFFDb\n" && /not valid UTF-8/.test(bad.blocks[1] ?? "") && j(real.blocks) === j(["a\uFFFDb\n"]),
		j([bad.blocks, real.blocks]),
	);

	// Paging: a 150 KB note comes back in parts that join to the note.
	{
		let offset;
		let joined = "";
		let pages = 0;
		let largest = 0;
		let ok = true;
		for (;;) {
			const page = await call("read_note", { path: `${DIR}/Big.md`, ...(offset ? { offset } : {}) });
			if (page.isError || page.blocks.length !== 2) { ok = false; break; }
			largest = Math.max(largest, Buffer.byteLength(page.blocks[0]));
			joined += page.blocks[0];
			pages++;
			const next = /Continue with offset=(\d+)\./.exec(page.blocks[1]);
			if (!next) break;
			offset = Number(next[1]);
			if (pages > 100) { ok = false; break; }
		}
		check(
			`read_note pages a ${Math.round(big.length / 1000)} KB note: every part under the limit, and the parts join to the note`,
			ok && joined === big && largest <= READ_PAGE_MAX_BYTES && pages > 1,
			`${pages} parts, largest ${largest} bytes (limit ${READ_PAGE_MAX_BYTES})`,
		);
	}

	r = await call("read_note", { path: `${DIR}/Big.md`, offset: 1999, limit: 5 });
	check(
		"read_note honours offset and limit",
		r.blocks[0] === big.split("\n").slice(1998, 2000).map((l) => `${l}\n`).join("") && /Lines 1999 to 2000 of 2000/.test(r.blocks[1] ?? ""),
		j(r.blocks[1]),
	);

	// ── The gate, through read_note ──────────────────────────────────────────────
	r = await call("read_note", { path: `${DIR}/excluded/Hidden.md` });
	check(
		"an excluded note is refused, with its real location",
		r.isError && r.text.includes(path.join(root, DIR, "excluded/Hidden.md")) && !r.text.includes("needle"),
		r.text,
	);

	r = await call("read_note", { path: `${DIR}/LINKED-EXCLUDED/linked note` });
	check(
		"an excluded note under a symlinked folder, asked for in another case, is refused with the real file outside the vault",
		r.isError && r.text.includes(path.join(linkedExcluded, "Linked Note.md")) && !r.text.includes("needle"),
		r.text,
	);

	r = await call("read_note", { path: `${DIR}/excluded/run.json` });
	check(
		"a file that is not Markdown under an excluded folder is refused as excluded, with its real location",
		r.isError && r.text.includes("excludePaths") && r.text.includes(path.join(root, DIR, "excluded/run.json")),
		r.text,
	);

	r = await call("read_note", { path: "Hidden" });
	check("an excluded note asked for by name is refused too", r.isError && r.text.includes("excludePaths"), r.text);

	r = await call("read_note", { path: `${DIR}/Linked-Open/OUTSIDE` });
	check(
		"a note under a symlink that is not excluded is refused as outside the vault, with a hint",
		r.isError && r.text.includes(path.join(linkedOpen, "Outside.md")) && r.text.includes("excludePaths") && !r.text.includes("outside the vault\n"),
		r.text,
	);

	const refusals = [
		["an absolute path", path.join(root, DIR, "Alpha.md"), `use "${DIR}/Alpha.md"`],
		["a path with ..", `${DIR}/../${DIR}/Alpha.md`, '".."'],
		["a dot-prefixed segment", ".obsidian/app.json", "starts with a dot"],
		["a file that is not Markdown", `${DIR}/pic.png`, "not a Markdown note"],
	];
	for (const [what, input, expected] of refusals) {
		r = await call("read_note", { path: input });
		check(`read_note refuses ${what}`, r.isError && r.text.includes(expected), r.text);
	}

	// ── search_vault ─────────────────────────────────────────────────────────────
	r = await call("search_vault", { query: "needle", path: DIR });
	check(
		"search_vault finds the visible notes, each line once, and hides excluded ones",
		!r.isError && r.text.includes(`${DIR}/Alpha.md (2 matches)`) && r.text.includes(`${DIR}/Beta.md (1 match)`) &&
			r.text.includes(`${DIR}/Long.md`) && !r.text.includes("excluded/") && !r.text.includes("needle in a") &&
			(r.text.match(/needle Needle in alpha/g) ?? []).length === 1,
		r.text.slice(0, 400),
	);
	const longHit = r.text.split("\n").find((l) => l.includes("zebra-needle")) ?? "";
	check(
		"search_vault cuts a long line to a window around the match",
		longHit.length > 0 && longHit.length <= SEARCH_LINE_MAX_CHARS + 12 && longHit.includes("…"),
		`${longHit.length} chars, from a line of ${longLine.length}`,
	);

	r = await call("search_vault", { query: "back to \\[\\[alph.\\]\\]", path: DIR });
	check("search_vault takes a regular expression and ignores case", !r.isError && r.text.startsWith("1 match in 1 file.") && r.text.includes("Beta.md"), r.text);

	r = await call("search_vault", { query: "a/b|needle in beta", path: DIR });
	check("search_vault escapes a slash in the pattern", !r.isError && r.text.includes("Beta.md"), r.text);

	r = await call("search_vault", { query: "again", path: `${DIR}/sub` });
	check(
		"search_vault in a folder does not reach a sibling folder whose name starts the same way",
		!r.isError && r.text.includes(`${DIR}/sub/Gamma.md`) && !r.text.includes("sub-other"),
		r.text,
	);

	r = await call("search_vault", { query: "needle", path: DIR, sort_by: "modified", modified_before: "2021-12-31T00:00:00Z" });
	check(
		"search_vault sorts and filters by modified time and shows each file's time",
		!r.isError && r.text.startsWith("3 matches in 2 files.") &&
			r.text.indexOf(`${DIR}/Beta.md (1 match, modified 2021-06-01T00:00:00Z)`) > 0 &&
			r.text.indexOf(`${DIR}/Beta.md (`) < r.text.indexOf(`${DIR}/Alpha.md (2 matches, modified 2020-01-01T00:00:00Z)`),
		r.text,
	);

	r = await call("search_vault", { query: "zzzqqqxxx", path: DIR });
	check("search_vault with no hits says so", !r.isError && r.text === "No matches found.", j(r.text));

	r = await call("search_vault", { query: "needle in an excluded note" });
	check("search_vault across the vault does not report a match in an excluded note", !r.isError && r.text === "No matches found.", j(r.text));

	r = await call("search_vault", { query: "fo(", path: DIR });
	check("search_vault reports an invalid pattern", r.isError && r.text.includes("Invalid search pattern"), r.text);

	r = await call("search_vault", { query: "needle", path: `${DIR}/excluded` });
	check("search_vault refuses to search inside an excluded folder", r.isError && r.text.includes("excludePaths"), r.text);

	// ── list_vault ───────────────────────────────────────────────────────────────
	r = await call("list_vault", { path: DIR, limit: 100, sort_by: "alphabetical" });
	const expectedList = [
		`${DIR}/approved/`, `${DIR}/empty/`, `${DIR}/linked-open/`, `${DIR}/staged/`, `${DIR}/sub/`, `${DIR}/sub-other/`,
		`${DIR}/Alpha.md`, `${DIR}/Bad utf8.md`, `${DIR}/Beta.md`, `${DIR}/Big.md`, `${DIR}/Bom crlf.md`,
		`${DIR}/${nfdName.normalize("NFC")}.md`, `${DIR}/Error line.md`, `${DIR}/Long.md`, `${DIR}/pic.png`,
		`${DIR}/Real fffd.md`,
	];
	check(
		"list_vault (alphabetical) lists direct children, folders first, without the excluded folders",
		j(paths(r.text)) === j(expectedList),
		j(r.text),
	);

	r = await call("list_vault", { path: DIR, limit: 100 });
	const lines = r.text.split("\n");
	const size = (name) => Buffer.byteLength(notes[name]);
	check(
		"list_vault by default lists the newest file first and folders last, with each file's date and size",
		j(lines.slice(-8)) ===
			j([
				`${DIR}/Beta.md  (2021-06-01T00:00:00Z, ${size("Beta.md")} bytes)`,
				`${DIR}/Alpha.md  (2020-01-01T00:00:00Z, ${size("Alpha.md")} bytes)`,
				`${DIR}/approved/`, `${DIR}/empty/`, `${DIR}/linked-open/`, `${DIR}/staged/`, `${DIR}/sub/`, `${DIR}/sub-other/`,
			]) && lines.length === expectedList.length,
		j(lines.slice(-8)),
	);

	r = await call("list_vault", { path: DIR, modified_before: "2020-12-31T00:00:00Z" });
	const recent = await call("list_vault", { path: DIR, recursive: true, modified_after: "1h", limit: 100 });
	check(
		"list_vault filters files by modified time, with an ISO time and with a duration",
		j(paths(r.text).filter((p) => !p.endsWith("/"))) === j([`${DIR}/Alpha.md`]) &&
			recent.text.includes(`${DIR}/sub/Gamma.md`) && !recent.text.includes("Alpha.md") && !recent.text.includes("Beta.md"),
		j([r.text, recent.text.slice(0, 200)]),
	);
	check(
		"a date filter keeps the folders among direct children and drops them from a recursive listing",
		paths(r.text).includes(`${DIR}/sub/`) && !paths(recent.text).some((p) => p.endsWith("/")),
		j([paths(r.text).filter((p) => p.endsWith("/")).length, paths(recent.text).filter((p) => p.endsWith("/")).length]),
	);

	r = await call("list_vault", { path: DIR, recursive: true, limit: 100 });
	check(
		"list_vault recursive includes nested notes and still no excluded paths",
		r.text.includes(`${DIR}/sub/Gamma.md`) && r.text.includes(`${DIR}/approved/Plan.md`) && !r.text.includes("Hidden") && !r.text.includes("Linked Note"),
		j(r.text),
	);

	r = await call("list_vault", { path: `${DIR}/empty` });
	const missing = await call("list_vault", { path: `${DIR}/nope` });
	check(
		"list_vault tells an empty folder from a missing one",
		!r.isError && r.text === `${DIR}/empty/ is empty.` && missing.isError && missing.text === `Folder not found: ${DIR}/nope`,
		j([r.text, missing.text]),
	);

	r = await call("list_vault", { path: `${DIR}/SUB/`, recursive: true });
	check(
		"list_vault takes a folder in another case, and does not reach a sibling whose name starts the same way",
		j(paths(r.text)) === j([`${DIR}/sub/Gamma.md`]),
		j(r.text),
	);

	r = await call("list_vault", { path: `${DIR}/excluded` });
	check("list_vault refuses an excluded folder", r.isError && r.text.includes("excludePaths"), r.text);

	r = await call("list_vault", { path: DIR, limit: 3 });
	check("list_vault caps the list and says how to continue", r.text.endsWith("(13 more not shown. Continue with offset=3.)"), j(r.text));

	// ── read_frontmatter, get_backlinks, get_outlinks ────────────────────────────
	r = await call("read_frontmatter", { path: `${DIR}/Alpha` });
	check("read_frontmatter returns the properties as JSON", j(JSON.parse(r.text)) === j({ title: "Alpha note", tags: ["one", "two"], count: 3 }), r.text);

	r = await call("read_frontmatter", { path: `${DIR}/Beta` });
	check("read_frontmatter on a note without frontmatter returns {}", r.text === "{}", j(r.text));

	r = await call("get_backlinks", { path: `${DIR}/Alpha.md` });
	check(
		"get_backlinks lists linking notes without the excluded sources",
		r.text === [`${DIR}/Beta.md`, `${DIR}/Big.md`, `${DIR}/sub/Gamma.md`].join("\n"),
		j(r.text),
	);

	r = await call("get_backlinks", { path: `${DIR}/Alpha.md`, limit: 1 });
	check("get_backlinks honours its limit and says how to continue", r.text === `${DIR}/Beta.md\n(2 more not shown. Continue with offset=1.)`, j(r.text));

	r = await call("get_backlinks", { path: `${DIR}/Alpha.md`, limit: 5, offset: 1 });
	check("get_backlinks continues from an offset", r.text === [`${DIR}/Big.md`, `${DIR}/sub/Gamma.md`].join("\n"), j(r.text));

	r = await call("get_backlinks", { path: `${DIR}/Error line.md` });
	check("get_backlinks with none returns (none)", r.text === "(none)", j(r.text));

	r = await call("get_outlinks", { path: `${DIR}/Alpha` });
	check(
		"get_outlinks lists resolved and unresolved links and marks links into excluded folders",
		r.text ===
			`Resolved:\n${DIR}/Beta.md\n${DIR}/excluded/Hidden.md (excluded: true)\n${DIR}/linked-excluded/Linked Note.md (excluded: true)\n\nUnresolved:\nMissing Note`,
		j(r.text),
	);

	await contextChecks(server);
	await writeChecks(server);
	await moveChecks(server);
	await stagingChecks(server);
	await discardChecks(server);
	await heldChecks(server);
	await mergeChecks(server);
	await heartbeatChecks(server);
	await pruneChecks();

	// ── Many calls in a row: the hang must be survived every time ────────────────
	{
		const times = [];
		let wrong = 0;
		for (let i = 0; i < READS; i++) {
			const one = await call("read_note", { path: `${DIR}/Beta` });
			if (one.isError || one.text !== notes["Beta.md"]) wrong++;
			times.push(one.ms);
		}
		times.sort((a, b) => a - b);
		const recovered = (server.stderr.match(/did not exit/g) ?? []).length;
		check(
			`${READS} sequential read_note calls all return the right content`,
			wrong === 0,
			`ms median=${times[READS >> 1]} p99=${times[Math.floor(READS * 0.99)]} max=${times[READS - 1]} (two CLI calls each); hung CLI clients killed and recovered: ${recovered}`,
		);
	}

	const leftover = (await fs.readdir(os.tmpdir())).filter((n) => /^notor-mcp-[0-9a-f]{16}\./.test(n));
	check("no temp files are left in os.tmpdir()", leftover.length === 0, `${leftover.length} left`);

	await waitFor("the startup check to be logged", async () => /startup check:/.test(server.stderr), 15_000).catch(() => {});
	check(
		"the server started cleanly and its startup check says ready",
		/serving vault/.test(server.stderr) && /startup check: ready/.test(server.stderr),
		j(server.stderr.trim().split("\n").filter((l) => !/did not exit/.test(l)).slice(-3).join(" | ")),
	);

	// ── What a tool says when Obsidian cannot serve the vault ────────────────────
	const unknown = await startServer({ ...baseConfig, vault: "notor-mcp-no-such-vault" });
	extra.push(unknown);
	r = await unknown.call("list_vault", {});
	check("with an unknown vault name, a tool says so and names the config key", r.isError && /does not know a vault named "notor-mcp-no-such-vault"/.test(r.text), r.text);
	await waitFor("its startup check", async () => /startup check:/.test(unknown.stderr), 15_000).catch(() => {});
	check("...and so does its startup check", /startup check: vault-unknown/.test(unknown.stderr), j(unknown.stderr.trim().split("\n").slice(-1)[0]));

	const noBin = await startServer({ ...baseConfig, obsidianBin: path.join(tmpBase, "no-such-cli") });
	extra.push(noBin);
	r = await noBin.call("read_note", { path: `${DIR}/Alpha` });
	check("with a wrong obsidianBin, a tool says the CLI cannot be run", r.isError && /Cannot run the Obsidian CLI/.test(r.text) && /obsidianBin/.test(r.text), r.text);

	// The CLI client only ever looks at `$HOME/.obsidian-cli.sock`. With HOME pointed at
	// an empty folder it finds no socket: stderr and exit code 1, for real, without
	// quitting anything. Obsidian's process is running, so this is the state seen on
	// 2026-12-21, when the socket file was deleted under a running Obsidian.
	const noSocket = await startServer(baseConfig, { HOME: emptyHome });
	extra.push(noSocket);
	r = await noSocket.call("read_note", { path: `${DIR}/Alpha` });
	check(
		"when the CLI client cannot find a running Obsidian (stderr, exit code 1), a tool says to restart Obsidian",
		r.isError && /Obsidian is running, but its command line interface cannot be reached/.test(r.text) && /restart Obsidian/.test(r.text),
		`${r.ms} ms; ${r.text}`,
	);
	r = await noSocket.call("search_vault", { query: "needle" });
	check("...on every tool, not only the first call", r.isError && /restart Obsidian/.test(r.text), r.text);
} finally {
	await server?.close();
	for (const s of extra) await s.close();
	await cleanup();
}

const failed = results.filter((p) => !p).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exitCode = failed ? 1 : 0;
