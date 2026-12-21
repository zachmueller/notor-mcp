// Spike 07: the user-scope registration, seen from a real Claude Code session.
//
// Spike 01 drove the server over stdio with the MCP SDK client. This drives it the way
// it will really be used: a Claude Code session started in an unrelated folder, which
// loads the server from the user-scope registration and calls its tools.
//
// It runs short headless sessions (`claude -p`), so it spends model tokens (about $1):
//   A. default permission mode, no allow rule: one tool call. In a headless session a
//      tool that would prompt is denied instead, so a denial here means "this prompts".
//   B. the same, with an allow rule for the server: all four tools.
//   C. only with NOTOR_SPIKE_VAULT set: `read_note` on a 150 KB note in the scratch
//      vault, to see what Claude Code does with a result over its output cap.
//
// The registered server points at whatever vault it was registered with, so the folder,
// note and query to use are arguments. The tools are read-only. Tool output is measured
// but never printed.
//
// Usage: node spikes/07-registered-server/run.mjs <folder> <note path> <search query>
//   NOTOR_SPIKE_VAULT  scratch vault for part C (optional)
//   SPIKE_SERVER  registered server name (default notor-mcp-spike)
//   CLAUDE_BIN    the Claude Code binary (default: on PATH, else inside the VS Code extension)
//   CLAUDE_MODEL  optional model override for the two sessions

import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [folder, note, query] = process.argv.slice(2);
if (!folder || !note || !query) {
	console.error("Usage: node spikes/07-registered-server/run.mjs <folder> <note path> <search query>");
	process.exit(2);
}
const SERVER = process.env.SPIKE_SERVER ?? "notor-mcp-spike";
const TOOLS = ["read_note", "search_vault", "list_vault", "get_backlinks"];
const full = (t) => `mcp__${SERVER}__${t}`;

const results = [];
const check = (name, pass, detail = "") => {
	results.push(pass);
	console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? `\n      ${detail}` : ""}`);
};
const info = (s) => console.log(`      (info) ${s}`);
const j = JSON.stringify;

async function findClaude() {
	if (process.env.CLAUDE_BIN) return process.env.CLAUDE_BIN;
	for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
		const p = path.join(dir, "claude");
		try { await fs.access(p, fs.constants.X_OK); return p; } catch { /* next */ }
	}
	// Running as an editor extension, the binary is not on PATH.
	const ext = path.join(os.homedir(), ".vscode", "extensions");
	const dirs = (await fs.readdir(ext).catch(() => [])).filter((d) => d.startsWith("anthropic.claude-code-")).sort();
	for (const d of dirs.reverse()) {
		const p = path.join(ext, d, "resources", "native-binary", "claude");
		try { await fs.access(p, fs.constants.X_OK); return p; } catch { /* next */ }
	}
	throw new Error("Claude Code binary not found. Set CLAUDE_BIN.");
}

function run(bin, args, { cwd, onLine } = {}) {
	return new Promise((resolve, reject) => {
		const child = spawn(bin, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
		let out = "";
		let buf = "";
		child.stdout.on("data", (d) => {
			out += d;
			buf += d;
			let i;
			while ((i = buf.indexOf("\n")) >= 0) {
				onLine?.(buf.slice(0, i));
				buf = buf.slice(i + 1);
			}
		});
		child.stderr.on("data", (d) => { out += d; });
		child.on("error", reject);
		child.on("close", () => resolve(out));
	});
}

/** Run one headless session and collect what happened to each tool call. */
async function session(bin, cwd, prompt, extraArgs, onToolResult) {
	const s = { init: null, calls: new Map(), denials: [], searched: false, result: null };
	const pending = [];
	const args = [
		"-p", prompt, "--output-format", "stream-json", "--verbose", "--no-session-persistence",
		"--permission-mode", "default", "--max-turns", "12", ...extraArgs,
	];
	if (process.env.CLAUDE_MODEL) args.push("--model", process.env.CLAUDE_MODEL);
	await run(bin, args, {
		cwd,
		onLine: (line) => {
			let d;
			try { d = JSON.parse(line); } catch { return; }
			const now = performance.now();
			if (d.type === "system" && d.subtype === "init") s.init = d;
			if (d.type === "result") s.result = d;
			for (const c of d.message?.content ?? []) {
				if (c?.type === "tool_use") {
					if (c.name === "ToolSearch") s.searched = true;
					s.calls.set(c.id, { name: c.name, input: c.input, t0: now });
				}
				if (c?.type === "tool_result" && s.calls.has(c.tool_use_id)) {
					const call = s.calls.get(c.tool_use_id);
					call.ms = Math.round(now - call.t0);
					call.isError = !!c.is_error;
					const text = typeof c.content === "string" ? c.content : (c.content ?? []).map((x) => x.text ?? "").join("\n");
					call.chars = text.length;
					call.lines = text.split("\n").length;
					call.longestLine = Math.max(...text.split("\n").map((l) => l.length));
					call.denied = /requested permissions/.test(text);
					call.head = text.slice(0, 300);
					if (onToolResult && call.name.startsWith("mcp__")) pending.push(onToolResult(text));
				}
			}
		},
	});
	await Promise.all(pending);
	s.denials = s.result?.permission_denials ?? [];
	return s;
}

const bin = await findClaude();
const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "notor-mcp-spike-07-"));
try {
	// 1. Registration as Claude Code reports it.
	const got = await run(bin, ["mcp", "get", SERVER]);
	check("`claude mcp get` reports the server at user scope and connected", /Scope: User/.test(got) && /Connected/.test(got));

	// 2. No allow rule covers the spike server's tools.
	const settings = JSON.parse(await fs.readFile(path.join(os.homedir(), ".claude", "settings.json"), "utf8").catch(() => "{}"));
	const allow = settings.permissions?.allow ?? [];
	const covering = allow.filter((r) => r === `mcp__${SERVER}` || r.startsWith(`mcp__${SERVER}__`));
	info(`user allow rules covering this server: ${covering.length}`);

	// A. Default permission mode, nothing allowed.
	const a = await session(
		bin, cwd,
		`Call the tool ${full("list_vault")} with path ${j(folder)} and limit 3. Then reply with the single word done.`,
		[],
	);
	const mcp = (a.init?.mcp_servers ?? []).find((m) => m.name === SERVER);
	check("a session started in an unrelated folder has the server connected", mcp?.status === "connected", j(mcp));
	const listed = TOOLS.filter((t) => (a.init?.tools ?? []).includes(full(t)));
	check("all four tools are listed to the session", listed.length === TOOLS.length, `${listed.length}/4 of ${a.init?.tools?.length} tools`);
	info(`the session ${a.searched ? "had to load the tool's schema through ToolSearch first (tools are deferred)" : "called the tool directly (schemas were loaded up front)"}`);
	const denied = a.denials.some((d) => d.tool_name === full("list_vault"));
	if (covering.length) {
		info("an allow rule covers the server, so the no-rule case cannot be shown here");
	} else {
		check(
			"with no allow rule, a call needs permission (headless: denied; interactive: a prompt)",
			denied,
			j([...a.calls.values()].filter((c) => c.name.startsWith("mcp__")).map((c) => ({ name: c.name, denied: c.denied }))),
		);
	}

	// B. With the server allowed, all four tools.
	const b = await session(
		bin, cwd,
		[
			"Call each of these four tools exactly once, then reply with the single word done.",
			`1. ${full("read_note")} with path ${j(note)}`,
			`2. ${full("search_vault")} with query ${j(query)}, path ${j(folder)}, limit 5`,
			`3. ${full("list_vault")} with path ${j(folder)}, limit 10`,
			`4. ${full("get_backlinks")} with path ${j(note)}`,
		].join("\n"),
		["--allowedTools", `mcp__${SERVER}`],
	);
	for (const t of TOOLS) {
		const c = [...b.calls.values()].find((x) => x.name === full(t));
		check(
			`${t} runs without a permission stop under an \`mcp__${SERVER}\` allow rule`,
			!!c && c.isError === false && !c.denied,
			c ? `${c.ms} ms, ${c.chars} chars in ${c.lines} lines, longest line ${c.longestLine} chars` : "not called",
		);
	}
	check("no permission denials in the allowed session", b.denials.length === 0, j(b.denials.map((d) => d.tool_name)));
	let cost = (a.result?.total_cost_usd ?? 0) + (b.result?.total_cost_usd ?? 0);

	// C. A note larger than Claude Code's cap on MCP tool output. This one needs a note
	//    of a known size, so it uses the scratch vault through a second, session-only
	//    copy of the same server (`--mcp-config`), and is skipped without one.
	if (!process.env.NOTOR_SPIKE_VAULT) {
		info("NOTOR_SPIKE_VAULT is not set: skipping the oversized-note check");
	} else {
		const { OBSIDIAN_BIN, SCRATCH_DIR, removeScratch, scratchVault, vaultRoot, waitIndexed } = await import("../lib/obsidian.mjs");
		const vault = scratchVault();
		const root = await vaultRoot(vault);
		const rel = `${SCRATCH_DIR}/big/Big.md`;
		const scratchServer = `${SERVER}-scratch`;
		const configPath = path.join(cwd, "mcp.json");
		let saved = null;
		try {
			const words = "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu".split(" ");
			let big = "";
			for (let i = 0; big.length < 150 * 1024; i++) {
				big += `Line ${i}: ${Array.from({ length: 12 }, (_, k) => words[(i * 7 + k * 3) % words.length]).join(" ")}\n`;
			}
			await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
			await fs.writeFile(path.join(root, rel), big);
			await waitIndexed(vault, rel);
			await fs.writeFile(configPath, j({
				mcpServers: {
					[scratchServer]: {
						command: process.execPath,
						args: [path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "01-read-mcp", "server.mjs")],
						env: { NOTOR_MCP_VAULT: vault, OBSIDIAN_BIN },
					},
				},
			}));
			let existedDuring = false;
			const c = await session(
				bin, cwd,
				`Call the tool mcp__${scratchServer}__read_note with path ${j(rel)} exactly once. Do not read any file. Then reply with the single word done.`,
				["--mcp-config", configPath, "--strict-mcp-config", "--allowedTools", `mcp__${scratchServer}`],
				async (text) => {
					saved = /saved to (\/.*?\.txt)/.exec(text)?.[1] ?? null;
					if (saved) existedDuring = await fs.access(saved).then(() => true, () => false);
				},
			);
			cost += c.result?.total_cost_usd ?? 0;
			const call = [...c.calls.values()].find((x) => x.name === `mcp__${scratchServer}__read_note`);
			check(
				`a ${Math.round(big.length / 1024)} KB note does not come back through the tool result`,
				!!call && call.chars < big.length / 10 && /exceeds maximum allowed tokens/.test(call.head ?? ""),
				call ? `tool result is ${call.chars} chars: ${j((call.head ?? "").slice(0, 90))}` : "not called",
			);
			const savedIsCopy = !!saved && existedDuring;
			check(
				"Claude Code saved the whole note to a file under ~/.claude/projects/ instead",
				savedIsCopy && saved.startsWith(path.join(os.homedir(), ".claude", "projects")),
				saved ? `…/${path.relative(path.join(os.homedir(), ".claude"), saved).replace(/[0-9a-f-]{36}/, "<session>")}` : "no path in the result",
			);
			const stillThere = saved ? await fs.access(saved).then(() => true, () => false) : false;
			info(`that file ${stillThere ? "is still there" : "is gone"} after the session ended (this session ran with --no-session-persistence)`);
		} finally {
			if (saved) await fs.rm(saved, { force: true });
			await removeScratch(vault);
		}
	}
	info(`cost of the sessions: $${cost.toFixed(2)}`);
} finally {
	// A session that saved a tool result leaves an empty project folder named after its
	// working directory. Remove it if it is empty (`rmdir` refuses otherwise).
	const slug = (await fs.realpath(cwd)).replace(/[^a-zA-Z0-9]/g, "-");
	await fs.rmdir(path.join(os.homedir(), ".claude", "projects", slug)).catch(() => {});
	await fs.rm(cwd, { recursive: true, force: true });
}

const failed = results.filter((p) => !p).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exitCode = failed ? 1 : 0;
