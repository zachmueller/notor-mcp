// Shared helpers for the spike scripts: run the Obsidian CLI, run a fixed `eval`
// snippet with a JSON envelope, and manage a scratch folder inside the scratch vault.
//
// Spike code only. The real backend lives behind `VaultBackend` in `src/`.

import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

export const OBSIDIAN_BIN =
	process.env.OBSIDIAN_BIN ?? "/Applications/Obsidian.app/Contents/MacOS/obsidian-cli";

/** Folder inside the scratch vault that every write spike is confined to. */
export const SCRATCH_DIR = "notor-mcp-spike";

/**
 * The scratch vault name. There is deliberately no default: a write spike must never
 * fall through to whichever vault Obsidian focused last.
 */
export function scratchVault() {
	const name = process.env.NOTOR_SPIKE_VAULT;
	if (!name) {
		throw new Error(
			"Set NOTOR_SPIKE_VAULT to the name of a scratch vault that is open in Obsidian.",
		);
	}
	return name;
}

/**
 * Run one CLI command. Returns raw stdout/stderr buffers and the exit code.
 * Never rejects on a non-zero exit: the CLI reports errors in-band anyway.
 *
 * The CLI client sometimes fails to exit: about 1 call in 400 prints its complete
 * answer and then blocks forever, ignoring SIGTERM (see spikes/01-read-mcp/FINDINGS.md).
 * So this never waits for the exit alone. Once stdout has been quiet for `settleMs`
 * after the first output, or after `timeoutMs` with no output at all, the process is
 * SIGKILLed and whatever was printed is returned with `killed: true`. Callers decide
 * whether that output is complete (an envelope or JSON either parses or it doesn't).
 *
 * `vault: null` sends no `vault=` argument, for commands that are not about one vault
 * (`vaults`). `env` replaces the child's environment (spike 10 points `HOME` elsewhere).
 */
export function cliRaw(vault, args, { bin = OBSIDIAN_BIN, timeoutMs = 30_000, settleMs = 1_000, env } = {}) {
	return new Promise((resolve, reject) => {
		const argv = vault == null ? args : [`vault=${vault}`, ...args];
		const child = spawn(bin, argv, { stdio: ["ignore", "pipe", "pipe"], ...(env ? { env } : {}) });
		const out = [];
		const err = [];
		let killed = false;
		let settle;
		const kill = () => {
			killed = true;
			child.kill("SIGKILL");
		};
		const overall = setTimeout(kill, timeoutMs);
		child.stdout.on("data", (d) => {
			out.push(d);
			clearTimeout(settle);
			settle = setTimeout(kill, settleMs);
		});
		child.stderr.on("data", (d) => err.push(d));
		child.on("error", (e) => {
			clearTimeout(overall);
			clearTimeout(settle);
			reject(e);
		});
		child.on("close", (code) => {
			clearTimeout(overall);
			clearTimeout(settle);
			resolve({ stdout: Buffer.concat(out), stderr: Buffer.concat(err), code: code ?? 0, killed });
		});
	});
}

/** Run one CLI command and return stdout as a UTF-8 string. */
export async function cli(vault, args) {
	const r = await cliRaw(vault, args);
	return r.stdout.toString("utf8");
}

/**
 * Run a fixed eval snippet. `params` is JSON-encoded and spliced in as a literal.
 * The snippet body sees `P` (the params) and must `return` a JSON-serialisable value.
 * The wrapper turns the outcome into `{ok, value}` / `{ok:false, error}` and
 * stringifies it, so the CLI prints `=> <one line of JSON>`.
 *
 * Returns `{envelope, raw}`. `envelope` is null when the output was not a valid
 * envelope, which callers must treat as a failure.
 */
export async function evalEnvelope(vault, body, params = {}) {
	// One self-contained async IIFE expression. Do not rely on the CLI's own wrapping:
	// it only allows top-level `await`/`return` when the code contains no async
	// function of its own (see spikes/02-eval-compare-and-swap/FINDINGS.md).
	const code =
		`(async () => { const P = ${JSON.stringify(params)};` +
		` try { const value = await (async () => { ${body} })();` +
		` return JSON.stringify({ok: true, value: value === undefined ? null : value}); }` +
		` catch (e) { return JSON.stringify({ok: false, error: String(e && e.message || e)}); } })()`;
	const raw = await cli(vault, ["eval", `code=${code}`]);
	return { envelope: parseEnvelope(raw), raw };
}

/**
 * Parse the envelope from eval stdout. Anything that is not a valid envelope is null.
 *
 * Only the LAST line counts. While a snippet runs, `eval` captures the app's console
 * and prints it before the `=> result` line. That includes Obsidian's own
 * `Received CLI command [...]` line for every other CLI call that arrives meanwhile
 * (see spikes/02-eval-compare-and-swap/FINDINGS.md).
 */
export function parseEnvelope(raw) {
	const lines = raw.replace(/\n$/, "").split("\n");
	const last = lines[lines.length - 1] ?? "";
	if (!last.startsWith("=> ")) return null;
	try {
		const v = JSON.parse(last.slice(3));
		if (v && typeof v === "object" && typeof v.ok === "boolean") return v;
	} catch {
		// fall through
	}
	return null;
}

/** Absolute filesystem path of the vault root, asked from the CLI. */
export async function vaultRoot(vault) {
	const out = (await cli(vault, ["vault", "info=path"])).trim();
	if (!path.isAbsolute(out)) throw new Error(`Could not resolve vault path: ${out}`);
	return out;
}

/** Create a temp file outside the vault and return its path. Caller removes it. */
export async function tmpFile(content) {
	const p = path.join(os.tmpdir(), `notor-mcp-spike-${crypto.randomBytes(6).toString("hex")}`);
	await fs.writeFile(p, content);
	return p;
}

export function sha(buf) {
	return crypto.createHash("sha256").update(buf).digest("hex").slice(0, 12);
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Wait until Obsidian's vault index knows (or no longer knows) a path. */
export async function waitIndexed(vault, relPath, present = true, timeoutMs = 10_000) {
	const start = Date.now();
	for (;;) {
		const { envelope } = await evalEnvelope(
			vault,
			"return !!app.vault.getAbstractFileByPath(P.path);",
			{ path: relPath },
		);
		if (envelope?.ok && envelope.value === present) return;
		if (Date.now() - start > timeoutMs) {
			throw new Error(`Timed out waiting for ${relPath} to be ${present ? "indexed" : "gone"}`);
		}
		await sleep(100);
	}
}

/** Remove the scratch folder from the scratch vault (through Obsidian, permanently). */
export async function removeScratch(vault) {
	await evalEnvelope(
		vault,
		"const f = app.vault.getAbstractFileByPath(P.dir); if (f) await app.vault.delete(f, true); return null;",
		{ dir: SCRATCH_DIR },
	);
}

/** Markdown-ish result table helper for findings output. */
export function row(...cells) {
	return `| ${cells.join(" | ")} |`;
}
