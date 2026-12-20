// Spike 02: the fixed compare-and-swap `eval` snippet.
//
// Checks that the snippet returns its JSON envelope, that a stale base leaves the file
// untouched, and how create / overwrite / missing-file cases behave.
//
// Usage: NOTOR_SPIKE_VAULT=<scratch> node spikes/02-eval-compare-and-swap/run.mjs

import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	SCRATCH_DIR, cli, parseEnvelope, removeScratch, scratchVault, sleep, tmpFile, vaultRoot,
	waitIndexed,
} from "../lib/obsidian.mjs";

const vault = scratchVault();
const root = await vaultRoot(vault);
const dir = `${SCRATCH_DIR}/cas`;

// ── The fixed snippets ───────────────────────────────────────────────────────────
// `__ARGS__` is the only substitution: a JSON literal `{tmp, out, path}`. Content never
// appears in the code. The temp file `tmp` holds `{base, next}` and is removed in
// `finally` by the snippet (and again by the caller, in case the snippet never ran).
//
// The envelope comes back twice: as the snippet's return value (the last stdout line)
// and in the result file `out`. The result file is the one to trust: stdout also
// carries captured console output, and is cut short if the CLI has to be killed.
const DONE = `const done = (r) => { const s = JSON.stringify(r); fs.writeFileSync(A.out + '.part', s, 'utf8'); fs.renameSync(A.out + '.part', A.out); return s; };`;

/** Replace the content of an existing note, only if it still equals `base`. */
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

/** Same, but the stale case throws inside the callback (the design note's wording). */
const APPLY_THROW = `(async () => {
	const A = __ARGS__;
	const fs = require('fs');
	${DONE}
	try {
		const { base, next } = JSON.parse(fs.readFileSync(A.tmp, 'utf8'));
		const file = app.vault.getAbstractFileByPath(A.path);
		if (!file || file.children) return done({ ok: false, error: 'not-found' });
		await app.vault.process(file, (cur) => {
			if (cur !== base) throw new Error('STALE');
			return next;
		});
		return done({ ok: true });
	} catch (e) {
		const m = String(e && e.message || e);
		return done(m === 'STALE' ? { ok: false, error: 'stale' } : { ok: false, error: 'exception', message: m });
	} finally {
		try { fs.unlinkSync(A.tmp); } catch (e) {}
	}
})()`;

/** Create a note that must not exist yet. Parent folders are created as needed. */
const CREATE = `(async () => {
	const A = __ARGS__;
	const fs = require('fs');
	${DONE}
	try {
		const { next } = JSON.parse(fs.readFileSync(A.tmp, 'utf8'));
		if (app.vault.getAbstractFileByPathInsensitive(A.path)) return done({ ok: false, error: 'exists' });
		const parent = A.path.includes('/') ? A.path.slice(0, A.path.lastIndexOf('/')) : '';
		if (parent && !app.vault.getAbstractFileByPath(parent)) await app.vault.createFolder(parent);
		await app.vault.create(A.path, next);
		return done({ ok: true });
	} catch (e) {
		return done({ ok: false, error: 'exception', message: String(e && e.message || e) });
	} finally {
		try { fs.unlinkSync(A.tmp); } catch (e) {}
	}
})()`;

async function run(snippet, relPath, payload) {
	const tmp = await tmpFile(JSON.stringify(payload));
	const out = `${tmp}.result`;
	try {
		const code = snippet.replace("__ARGS__", () => JSON.stringify({ tmp, out, path: relPath }));
		const t0 = performance.now();
		const raw = await cli(vault, ["eval", `code=${code}`]);
		const ms = Math.round(performance.now() - t0);
		let tmpLeft = true;
		try { await fs.access(tmp); } catch { tmpLeft = false; }
		let envelope = null;
		try { envelope = JSON.parse(await fs.readFile(out, "utf8")); } catch { /* no result file: failure */ }
		return { envelope, stdoutEnvelope: parseEnvelope(raw), raw: raw.trimEnd(), ms, tmpLeft };
	} finally {
		await fs.rm(tmp, { force: true });
		await fs.rm(out, { force: true });
		await fs.rm(`${out}.part`, { force: true });
	}
}

const disk = (rel) => fs.readFile(path.join(root, rel), "utf8");
const mtime = async (rel) => (await fs.stat(path.join(root, rel))).mtimeMs;
const results = [];
const check = (name, pass, detail) => {
	results.push({ name, pass, detail });
	console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? `\n      ${detail}` : ""}`);
};

async function seed(name, content) {
	const rel = `${dir}/${name}.md`;
	await fs.mkdir(path.join(root, dir), { recursive: true });
	await fs.writeFile(path.join(root, rel), content);
	await waitIndexed(vault, rel);
	return rel;
}

try {
	// 1. Happy path.
	{
		const rel = await seed("happy", "one\ntwo\nthree\n");
		const r = await run(APPLY, rel, { base: "one\ntwo\nthree\n", next: "one\nTWO\nthree\n" });
		check(
			"apply with matching base writes `next` and returns {ok:true}",
			r.envelope?.ok === true && (await disk(rel)) === "one\nTWO\nthree\n" && !r.tmpLeft,
			`raw=${r.raw} ms=${r.ms} tmpLeft=${r.tmpLeft}`,
		);
	}

	// 2. Stale base, returned-from-callback variant: file content and mtime untouched.
	{
		const rel = await seed("stale-return", "current on disk\n");
		const before = await mtime(rel);
		await sleep(50);
		const r = await run(APPLY, rel, { base: "what the MCP thought\n", next: "SHOULD NOT LAND\n" });
		check(
			"stale base (callback returns `cur`) → {ok:false,error:'stale'}, content unchanged",
			r.envelope?.error === "stale" && (await disk(rel)) === "current on disk\n",
			`raw=${r.raw} mtimeChanged=${(await mtime(rel)) !== before}`,
		);
	}

	// 3. Stale base, throw-inside-callback variant.
	{
		const rel = await seed("stale-throw", "current on disk\n");
		const before = await mtime(rel);
		await sleep(50);
		const r = await run(APPLY_THROW, rel, { base: "what the MCP thought\n", next: "SHOULD NOT LAND\n" });
		check(
			"stale base (callback throws) → {ok:false,error:'stale'}, content unchanged",
			r.envelope?.error === "stale" && (await disk(rel)) === "current on disk\n",
			`raw=${r.raw} mtimeChanged=${(await mtime(rel)) !== before}`,
		);
		// The file must still be usable afterwards (no stuck lock / queue).
		const r2 = await run(APPLY, rel, { base: "current on disk\n", next: "after throw\n" });
		check(
			"a later apply on the same file still works after a throw in the callback",
			r2.envelope?.ok === true && (await disk(rel)) === "after throw\n",
			`raw=${r2.raw}`,
		);
	}

	// 4. Missing file.
	{
		const r = await run(APPLY, `${dir}/nope.md`, { base: "", next: "x" });
		check("apply on a missing note → {ok:false,error:'not-found'}", r.envelope?.error === "not-found", `raw=${r.raw} tmpLeft=${r.tmpLeft}`);
	}

	// 5. Byte-level content: no trailing newline, CRLF, Unicode, quotes, `$&` patterns, large.
	{
		const cases = {
			"no-trailing-newline": ["a\nb", "a\nB"],
			crlf: ["a\r\nb\r\n", "a\r\nB\r\n"],
			unicode: ["caf\u00e9 \ud83d\ude00\n", "cafe\u0301 \u201cq\u201d \ud83d\ude00\ud83d\ude00\n"],
			"quotes-and-dollars": ["x\n", "`back` 'single' \"double\" \\n $& $1 ${x} </script>\n"],
			"large-1mb": ["small\n", "0123456789abcdef\n".repeat(64 * 1024)],
		};
		for (const [name, [base, next]] of Object.entries(cases)) {
			const rel = await seed(`bytes-${name}`, base);
			const r = await run(APPLY, rel, { base, next });
			const got = await fs.readFile(path.join(root, rel));
			check(
				`apply is byte-exact: ${name}`,
				r.envelope?.ok === true && got.equals(Buffer.from(next, "utf8")),
				`raw=${r.raw} ms=${r.ms} bytes=${got.length}`,
			);
		}
	}

	// 5b. BOM: `vault.read` hides a leading BOM (spike 03), but the `process` callback
	//     sees it. So a base taken with `vault.read` is always stale for a BOM file;
	//     a base taken with `adapter.read` matches.
	{
		const rel = await seed("bom", "\uFEFFtitle\n");
		const r = await run(APPLY, rel, { base: "title\n", next: "TITLE\n" });
		check(
			"BOM file: a base without the BOM (what `vault.read` returns) is reported stale",
			r.envelope?.error === "stale",
			`raw=${r.raw}`,
		);
		const r2 = await run(APPLY, rel, { base: "\uFEFFtitle\n", next: "\uFEFFTITLE\n" });
		const got = await fs.readFile(path.join(root, rel));
		check(
			"BOM file: a base with the BOM (what `adapter.read` returns) applies, BOM kept",
			r2.envelope?.ok === true && got.equals(Buffer.from("\uFEFFTITLE\n", "utf8")),
			`raw=${r2.raw} bytes=${got.length}`,
		);
	}

	// 6. Create: must-not-exist precondition, nested folder creation.
	{
		const rel = `${dir}/new/nested/created.md`;
		const r = await run(CREATE, rel, { next: "created\n" });
		check("create in a new nested folder → {ok:true}", r.envelope?.ok === true && (await disk(rel)) === "created\n", `raw=${r.raw}`);
		const r2 = await run(CREATE, rel, { next: "clobber\n" });
		check("create over an existing note → {ok:false,error:'exists'}, content unchanged", r2.envelope?.error === "exists" && (await disk(rel)) === "created\n", `raw=${r2.raw}`);
	}

	// 6b. Case-only collision. The real vault is on case-insensitive APFS, but a scratch
	//     vault may sit on a case-sensitive volume. So link a folder from `os.tmpdir()`
	//     (case-insensitive on a default macOS install) into the scratch vault.
	{
		const ext = await fs.mkdtemp(path.join(os.tmpdir(), "notor-mcp-spike-ci-"));
		const link = path.join(root, dir, "ci");
		try {
			await fs.mkdir(path.join(root, dir), { recursive: true });
			await fs.writeFile(path.join(ext, "note.md"), "original\n");
			await fs.symlink(ext, link);
			const lower = `${dir}/ci/note.md`;
			const upper = `${dir}/ci/NOTE.md`;
			await waitIndexed(vault, lower);
			let insensitiveFs = true;
			try { await fs.access(path.join(ext, "NOTE.md")); } catch { insensitiveFs = false; }

			const exact = await cli(vault, ["read", `path=${upper}`]);
			check(
				"CLI `read path=` with the wrong case is 'not found' (exact match on the index)",
				exact.startsWith("Error:"),
				`insensitiveFs=${insensitiveFs} raw=${exact.trimEnd()}`,
			);
			const r = await run(CREATE, upper, { next: "case clobber\n" });
			check(
				"create with a path differing only in case → {ok:false,error:'exists'}, content unchanged",
				r.envelope?.error === "exists" && (await fs.readFile(path.join(ext, "note.md"), "utf8")) === "original\n",
				`raw=${r.raw} dir=${JSON.stringify(await fs.readdir(ext))}`,
			);
			const dedupe = await cli(vault, ["create", `path=${dir}/ci/NoTe.md`, "content=x"]);
			check(
				"CLI `create` (no `overwrite`) does NOT fail on a collision: it picks a new name",
				dedupe.startsWith("Created:") && !dedupe.includes("/NoTe.md"),
				`raw=${dedupe.trimEnd()}`,
			);
		} finally {
			await fs.rm(link, { force: true });
			await fs.rm(ext, { recursive: true, force: true });
		}
	}

	// 7. Concurrent applies against the same base: exactly one may win.
	//    Concurrency also shows what `eval` does to stdout: console output captured
	//    while the snippet runs is printed before the result line.
	{
		const rel = await seed("race", "base\n");
		const rs = await Promise.all(
			Array.from({ length: 8 }, (_, i) => run(APPLY, rel, { base: "base\n", next: `winner ${i}\n` })),
		);
		const wins = rs.filter((r) => r.envelope?.ok === true).length;
		const stales = rs.filter((r) => r.envelope?.error === "stale").length;
		check(
			"8 concurrent applies with the same base: exactly 1 wins, 7 stale (result file)",
			wins === 1 && stales === 7 && /^winner \d\n$/.test(await disk(rel)),
			`wins=${wins} stale=${stales} disk=${JSON.stringify(await disk(rel))}`,
		);
		check(
			"the last stdout line agrees with the result file in all 8",
			rs.every((r) => JSON.stringify(r.stdoutEnvelope) === JSON.stringify(r.envelope)),
		);
		const noisy = rs.filter((r) => !r.raw.startsWith("=> ")).length;
		console.log(`      (info) ${noisy}/8 had other output before the result line, e.g. ${JSON.stringify(rs.find((r) => !r.raw.startsWith("=> "))?.raw.split("\n")[0].slice(0, 60) ?? "none this run")}`);
	}

	// 7b. Console capture, shown deterministically: a slow snippet sees the log line
	//     Obsidian prints for an unrelated CLI call that arrives while it runs.
	{
		const slow = cli(vault, ["eval", "code=(async () => { await new Promise(r => setTimeout(r, 400)); console.log('from the snippet'); return JSON.stringify({ok:true}) })()"]);
		await sleep(100);
		await cli(vault, ["file", "path=some/other/note.md"]);
		const raw = await slow;
		check(
			"eval stdout carries captured console lines, including other CLI calls' arguments",
			raw.includes("Received CLI command") && raw.includes("some/other/note.md") && raw.includes("from the snippet"),
			`raw=${JSON.stringify(raw)}`,
		);
		check("the envelope is still the last line", parseEnvelope(raw)?.ok === true);
		check("a first-line-only parser would have failed", !raw.startsWith("=> "));
	}

	// 8. Envelope robustness: what the MCP sees when the snippet itself is broken or
	//    the vault is wrong. None of these may parse as a valid envelope.
	{
		const broken = await cli(vault, ["eval", "code=(async () => { syntax error here })()"]);
		check("syntactically broken snippet is not a valid envelope", parseEnvelope(broken) === null, `raw=${broken.trimEnd()}`);
		const spoof = await cli(vault, ["eval", "code=(async () => { console.log('=> {\"ok\":true}'); throw new Error('real failure'); })()"]);
		check("a console line that looks like an envelope, followed by a real error, is not accepted", parseEnvelope(spoof) === null, `raw=${JSON.stringify(spoof)}`);
		const wrongVault = await cli("no-such-vault-xyz", ["eval", "code=(async () => JSON.stringify({ok:true}))()"]);
		check("unknown vault is not a valid envelope", parseEnvelope(wrongVault) === null, `raw=${wrongVault.trimEnd()}`);
	}

	// 9. Latency of a small apply (10 sequential runs).
	{
		const rel = await seed("latency", "0\n");
		const times = [];
		for (let i = 0; i < 10; i++) {
			const r = await run(APPLY, rel, { base: `${i}\n`, next: `${i + 1}\n` });
			if (r.envelope?.ok) times.push(r.ms);
		}
		times.sort((a, b) => a - b);
		check("10 sequential applies all succeed", times.length === 10, `ms min=${times[0]} median=${times[5]} max=${times[9]}`);
	}
} finally {
	await removeScratch(vault);
}

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exitCode = failed.length ? 1 : 0;
