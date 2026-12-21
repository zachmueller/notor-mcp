// Spike 10: startup detection.
//
// Can the server tell "Obsidian is not running" from "the CLI is switched off" from
// "the vault is known but not open", before any tool is called?
//
// Three modes:
//
//   simulate   Needs nothing from Obsidian. Points the CLI client at a temp HOME and
//              shows what it does when its socket is missing, stale, silent, or closed
//              in its face. The client only ever talks to `$HOME/.obsidian-cli.sock`.
//
//   probe      Reads the signals once in whatever state Obsidian is in now, and prints
//              the verdict of the startup check. `--expect <verdict>` turns it into a
//              pass/fail check. Careful: probing a vault that is known but closed
//              makes Obsidian open it.
//
//   watch      Records the signals while someone changes Obsidian's state by hand
//              (switch the CLI off and on, quit, start again, close the scratch vault).
//              Passive signals are polled twice a second. The CLI is called when they
//              change and every 10 s. Ends once it has seen Obsidian gone, the scratch
//              vault closed, and everything answering again; or on `--minutes`; or when
//              the stop file it names is created.
//
// The script never quits, starts, or reconfigures Obsidian. The CLI commands it runs
// are read-only (`vault info=name`, `vaults`).
//
// Usage:
//   node spikes/10-startup-detection/run.mjs simulate
//   NOTOR_SPIKE_VAULT=<scratch> node spikes/10-startup-detection/run.mjs probe [--expect ready]
//   NOTOR_SPIKE_VAULT=<scratch> node spikes/10-startup-detection/run.mjs watch [--minutes 60]

import { execFile, spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { OBSIDIAN_BIN, cliRaw, scratchVault, sleep } from "../lib/obsidian.mjs";

const mode = process.argv[2];
const flag = (name) => {
	const i = process.argv.indexOf(name);
	return i < 0 ? undefined : process.argv[i + 1];
};
const j = JSON.stringify;

// macOS locations. The socket path is built into the CLI client (`%s/.obsidian-cli.sock`
// with `$HOME`). The config file is where Obsidian keeps its list of vaults.
const SOCK = path.join(os.homedir(), ".obsidian-cli.sock");
const CONFIG = path.join(os.homedir(), "Library", "Application Support", "obsidian", "obsidian.json");
const APP_MAIN = path.join(path.dirname(OBSIDIAN_BIN), "Obsidian");

const results = [];
const check = (name, pass, detail) => {
	results.push(pass);
	console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? `\n      ${detail}` : ""}`);
};
const obs = (name, detail) => console.log(`OBS   ${name}${detail ? `\n      ${detail}` : ""}`);
/** Never print a home folder. */
const scrub = (s) => String(s).replaceAll(os.homedir(), "~").replace(/\/(private\/)?var\/folders\/[^\s'"]+/g, "<tmp>");

// ── Signals ──────────────────────────────────────────────────────────────────────

/** Is Obsidian's main process running? Looks at the process table only. */
function appRunning() {
	return new Promise((resolve) => {
		execFile("ps", ["-axo", "comm="], { maxBuffer: 8 << 20 }, (err, out) => {
			resolve(!err && out.split("\n").some((l) => l.trim() === APP_MAIN));
		});
	});
}

/** Connect to a unix socket and hang up at once. Resolves to "ok" or the error code. */
function tryConnect(sockPath, timeoutMs = 2000) {
	return new Promise((resolve) => {
		const s = net.connect(sockPath);
		const t = setTimeout(() => { s.destroy(); resolve("timeout"); }, timeoutMs);
		s.once("connect", () => { clearTimeout(t); s.destroy(); resolve("ok"); });
		s.once("error", (e) => { clearTimeout(t); resolve(e.code ?? String(e)); });
	});
}

/** Signals that need no contact with Obsidian: process table, socket file, config file. */
async function passive(vault) {
	let sock = "absent";
	try { sock = (await fs.stat(SOCK)).isSocket() ? "socket" : "not-a-socket"; } catch { /* absent */ }
	let cfg = null;
	try { cfg = JSON.parse(await fs.readFile(CONFIG, "utf8")); } catch { /* unreadable */ }
	const vaults = Object.values(cfg?.vaults ?? {});
	// A vault's name is its folder name.
	const mine = vaults.find((v) => path.basename(v.path ?? "") === vault);
	return {
		running: await appRunning(),
		sock,
		cliFlag: cfg === null ? "no-config" : cfg.cli ?? null,
		known: !!mine,
		openFlag: mine ? !!mine.open : null,
		knownVaults: vaults.length,
		openVaults: vaults.filter((v) => v.open).length,
	};
}

async function call(vault, args, opts = {}) {
	const t0 = performance.now();
	try {
		const r = await cliRaw(vault, args, { timeoutMs: 5000, ...opts });
		return {
			out: r.stdout.toString("utf8").trimEnd(), err: r.stderr.toString("utf8").trimEnd(),
			code: r.code, killed: r.killed, ms: Math.round(performance.now() - t0),
		};
	} catch (e) {
		return { out: "", err: `spawn failed: ${e.message}`, code: null, killed: false, ms: Math.round(performance.now() - t0) };
	}
}

/** Signals that touch Obsidian: one connect, two read-only CLI calls. */
async function active(vault) {
	const connect = await tryConnect(SOCK);
	const info = await call(vault, ["vault", "info=name"]);
	const list = await call(null, ["vaults"]);
	return { connect, info, listed: list.out.split("\n").map((l) => l.trim()).includes(vault), list };
}

/**
 * The startup check, as corrected by what `watch` recorded.
 *
 * The socket says whether Obsidian can be reached. If it can, Obsidian's own answer to
 * one `vault info=name` call says the rest. The config file plays no part.
 */
function classify(p, a) {
	if (a.connect !== "ok") return p.running ? "starting" : "obsidian-not-running";
	const out = a.info.out;
	if (out === (a.vault ?? "")) return "ready";
	if (out.startsWith("Command line interface is not enabled")) return "cli-not-enabled";
	if (out === "Vault not found.") return "vault-unknown";
	// Seen while Obsidian starts and right after a call has opened a closed vault:
	// the vault's commands are not registered yet. Ask again.
	if (/^Error: Command ".*" not found/.test(out)) return "vault-loading";
	return "unexpected-answer";
}

const brief = (c) => j({ out: scrub(c.out).slice(0, 160), err: scrub(c.err).slice(0, 160), code: c.code, killed: c.killed, ms: c.ms });

// ── simulate ─────────────────────────────────────────────────────────────────────
async function simulate() {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "notor-mcp-spike-home-"));
	const sock = path.join(home, ".obsidian-cli.sock");
	const env = { HOME: home, PATH: "/usr/bin:/bin" };
	const before = await appRunning();
	const helpers = [];
	/** A helper process that owns a fake socket. `behaviour`: silent | hangup | echo-request. */
	const fake = (behaviour) =>
		new Promise((resolve, reject) => {
			const code = `
				const net = require('net'); const fs = require('fs');
				const server = net.createServer((c) => {
					if (${j(behaviour)} === 'hangup') return c.destroy();
					c.on('data', (d) => fs.appendFileSync(process.argv[2], d));
					c.on('error', () => {});
				});
				server.listen(process.argv[1], () => process.stdout.write('ready'));`;
			const child = spawn(process.execPath, ["-e", code, sock, `${sock}.request`], { stdio: ["ignore", "pipe", "inherit"] });
			helpers.push(child);
			child.stdout.once("data", () => resolve(child));
			child.once("error", reject);
		});
	const stop = (child) => new Promise((resolve) => { child.once("exit", resolve); child.kill("SIGKILL"); });

	try {
		// 0. Baseline: with the real HOME the same command answers (only if Obsidian is up).
		// 1. No socket file.
		let r = await call("any-vault", ["vault", "info=name"], { env });
		check(
			"no socket file: the client fails at once, on STDERR, with a non-zero exit code",
			r.out === "" && /unable to find Obsidian/.test(r.err) && r.code !== 0 && !r.killed && r.ms < 1000,
			`${brief(r)}; node connect → ${await tryConnect(sock)}`,
		);
		const absentMessage = r.err;
		check("the client uses `$HOME/.obsidian-cli.sock` and nothing else", (await tryConnect(sock)) === "ENOENT");

		// 2. A stale socket file: something was listening and died without cleaning up.
		const dead = await fake("silent");
		await stop(dead); // SIGKILL leaves the socket file behind
		const isSocket = await fs.stat(sock).then((s) => s.isSocket(), () => false);
		r = await call("any-vault", ["vault", "info=name"], { env });
		check(
			"stale socket file (nobody listening): the same message and exit code as no socket",
			isSocket && r.err === absentMessage && r.code !== 0 && !r.killed,
			`${brief(r)}; node connect → ${await tryConnect(sock)}`,
		);
		await fs.rm(sock, { force: true });

		// 3. Something accepts the connection and never answers.
		const silent = await fake("silent");
		r = await call("any-vault", ["vault", "info=name"], { env, timeoutMs: 2000 });
		check(
			"a listener that never answers: the client waits for ever; only the runner's timeout ends it",
			r.killed && r.out === "" && r.ms >= 2000,
			`${brief(r)}; node connect → ${await tryConnect(sock)}`,
		);
		const request = await fs.readFile(`${sock}.request`, "utf8").catch(() => "");
		obs("what the client sends", scrub(request).slice(0, 200));
		await stop(silent);
		await fs.rm(sock, { force: true });
		await fs.rm(`${sock}.request`, { force: true });

		// 4. Something accepts and hangs up at once.
		const rude = await fake("hangup");
		r = await call("any-vault", ["vault", "info=name"], { env, timeoutMs: 3000 });
		obs("a listener that hangs up at once", brief(r));
		await stop(rude);

		check("none of this started Obsidian", (await appRunning()) === before, `Obsidian running before=${before} after=${await appRunning()}`);

		// The answers `watch` recorded in the states that need a person, replayed
		// through the check.
		const recorded = [
			["CLI switched off", { running: true }, "ok", "Command line interface is not enabled. Please turn it on in Settings > General > Advanced.", "cli-not-enabled"],
			["Obsidian quit", { running: false }, "ENOENT", "", "obsidian-not-running"],
			["Obsidian starting, socket not there yet", { running: true }, "ENOENT", "", "starting"],
			["Obsidian starting, vault not loaded yet", { running: true }, "ok", 'Error: Command "vault" not found. Did you mean: daily?', "vault-loading"],
			["a known vault whose window was closed (the call opens it)", { running: true }, "ok", 'Error: Command "vault" not found. Did you mean: daily?', "vault-loading"],
			["a vault name Obsidian has never seen", { running: true }, "ok", "Vault not found.", "vault-unknown"],
			["everything up", { running: true }, "ok", "my-vault", "ready"],
		];
		const got = recorded.map(([, p, connect, out]) => classify(p, { connect, vault: "my-vault", info: { out } }));
		check(
			"the check gives the right verdict for every recorded state",
			recorded.every(([, , , , want], i) => got[i] === want),
			recorded.map(([name], i) => `${name} → ${got[i]}`).join("\n      "),
		);
	} finally {
		for (const h of helpers) if (h.exitCode === null && !h.killed) h.kill("SIGKILL");
		await fs.rm(home, { recursive: true, force: true });
	}
}

// ── probe ────────────────────────────────────────────────────────────────────────
async function probe(vault) {
	const p = await passive(vault);
	const a = await active(vault);
	a.vault = vault;
	const after = await passive(vault);
	const verdict = classify(p, a);
	console.log(`passive    ${j(p)}`);
	console.log(`connect    ${a.connect}`);
	console.log(`vault info ${brief(a.info)}`);
	console.log(`vaults     listed=${a.listed} code=${a.list.code} lines=${a.list.out ? a.list.out.split("\n").length : 0} err=${j(scrub(a.list.err).slice(0, 120))}`);
	if (j(after) !== j(p)) console.log(`CHANGED BY THE PROBE: ${j(after)}`);
	console.log(`verdict    ${verdict}`);
	const expect = flag("--expect");
	if (expect) check(`verdict is ${expect}`, verdict === expect, `got ${verdict}`);
	return { p, a, after, verdict };
}

// ── watch ────────────────────────────────────────────────────────────────────────
async function watch(vault) {
	const minutes = Number(flag("--minutes") ?? 60);
	const stopFile = path.join(os.tmpdir(), "notor-mcp-spike-10.stop");
	await fs.rm(stopFile, { force: true });
	const t0 = Date.now();
	const stamp = () => `[${String(Math.round((Date.now() - t0) / 100) / 10).padStart(7)} s]`;
	const log = (s) => console.log(`${stamp()} ${s}`);
	log(`watching for up to ${minutes} min; create ${stopFile} to stop early`);

	let lastKey = null;
	let changedAt = 0;
	let pending = false;
	let lastActive = 0;
	let wasRunning = null;
	let seenNotRunning = false;
	let seenVaultClosed = false;
	const verdicts = [];

	const runActive = async (p) => {
		try {
			const a = await active(vault);
			a.vault = vault;
			const after = await passive(vault);
			const verdict = classify(p, a);
			if (verdicts.at(-1) !== verdict) verdicts.push(verdict);
			lastActive = Date.now();
			log(`ACTIVE  connect=${a.connect} info=${brief(a.info)} listed=${a.listed} vaultsCode=${a.list.code} vaultsErr=${j(scrub(a.list.err).slice(0, 80))}`);
			if (j(after) !== j(p)) log(`        the probe itself changed the state: ${j(after)}`);
			log(`VERDICT ${verdict}`);
			return verdict;
		} catch (e) {
			log(`ACTIVE  failed: ${e.message}`);
			return null;
		}
	};

	/** Right after Obsidian appears: how do the signals come up, and in what order? */
	const startupBurst = async () => {
		log("BURST   Obsidian appeared; sampling every 300 ms for 40 s");
		let last = null;
		const end = Date.now() + 40_000;
		while (Date.now() < end) {
			const p = await passive(vault);
			const connect = p.sock === "socket" ? await tryConnect(SOCK, 500) : "no-socket";
			// Ask the scratch vault only while Obsidian itself says it is open.
			const info = connect === "ok" && p.openFlag ? await call(vault, ["vault", "info=name"], { timeoutMs: 2000 }) : null;
			const key = j({ sock: p.sock, connect, cliFlag: p.cliFlag, openFlag: p.openFlag, out: info?.out ?? null, err: info?.err ?? null, killed: info?.killed ?? null });
			if (key !== last) { log(`BURST   ${scrub(key)}`); last = key; }
			await sleep(300);
		}
		log("BURST   end");
	};

	while (Date.now() - t0 < minutes * 60_000) {
		if (await fs.access(stopFile).then(() => true, () => false)) { log("stop file found"); break; }
		const p = await passive(vault);
		const key = j(p);
		if (key !== lastKey) {
			log(`PASSIVE ${key}`);
			lastKey = key;
			changedAt = Date.now();
			pending = true;
			if (wasRunning === false && p.running) { await startupBurst(); changedAt = Date.now(); }
			if (!p.running) seenNotRunning = true;
			wasRunning = p.running;
		} else if ((pending && Date.now() - changedAt > 1500) || Date.now() - lastActive > 10_000) {
			pending = false;
			const verdict = await runActive(p);
			if (p.running && p.known && p.openFlag === false) seenVaultClosed = true;
			if (seenNotRunning && seenVaultClosed && verdict === "ready") { log("seen: Obsidian gone, scratch vault closed, and ready again. Done."); break; }
		}
		await sleep(500);
	}
	await fs.rm(stopFile, { force: true });
	log(`verdicts in order: ${verdicts.join(" → ")}`);
}

if (mode === "simulate") await simulate();
else if (mode === "probe") await probe(scratchVault());
else if (mode === "watch") await watch(scratchVault());
else {
	console.error("Usage: run.mjs simulate | probe [--expect <verdict>] | watch [--minutes <n>]");
	process.exit(2);
}

if (results.length) {
	const failed = results.filter((p) => !p).length;
	console.log(`\n${results.length - failed}/${results.length} passed`);
	process.exitCode = failed ? 1 : 0;
}
