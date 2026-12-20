// Spike 01: drive the spike server over stdio with the MCP SDK client, against
// fixture notes in the scratch vault.
//
// Usage: NOTOR_SPIKE_VAULT=<scratch> node spikes/01-read-mcp/smoke-test.mjs

import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
	OBSIDIAN_BIN, SCRATCH_DIR, removeScratch, scratchVault, sleep, vaultRoot, waitIndexed,
} from "../lib/obsidian.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const vault = scratchVault();
const root = await vaultRoot(vault);
const dir = `${SCRATCH_DIR}/mcp`;

const notes = {
	"Alpha.md": "# Alpha\n\nLinks to [[Beta]]. needle in alpha\n",
	"Beta.md": "# Beta\n\nBack to [[Alpha]]. needle in beta",
	"Error line.md": "Error: this is the note's own text, not a CLI error\n",
	"sub/Gamma.md": "# Gamma\n\n[[Alpha]] again\n",
};
for (const [name, content] of Object.entries(notes)) {
	await fs.mkdir(path.dirname(path.join(root, dir, name)), { recursive: true });
	await fs.writeFile(path.join(root, dir, name), content);
}
for (const name of Object.keys(notes)) await waitIndexed(vault, `${dir}/${name}`);
await sleep(1500); // let the metadata cache resolve links

const results = [];
const check = (name, pass, detail = "") => {
	results.push(pass);
	console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? `\n      ${detail}` : ""}`);
};
const j = JSON.stringify;

// A deliberately bare environment: the server must not depend on PATH.
const transport = new StdioClientTransport({
	command: process.execPath,
	args: [path.join(here, "server.mjs")],
	env: { PATH: "/nonexistent", NOTOR_MCP_VAULT: vault, OBSIDIAN_BIN },
	stderr: "pipe",
});
let stderr = "";
transport.stderr?.on("data", (d) => { stderr += d; });
const client = new Client({ name: "spike-smoke-test", version: "0.0.0" });

try {
	await client.connect(transport);
	const call = async (name, args) => {
		const t0 = performance.now();
		const r = await client.callTool({ name, arguments: args });
		return { text: r.content.map((c) => c.text).join("\n"), isError: !!r.isError, ms: Math.round(performance.now() - t0) };
	};

	const tools = (await client.listTools()).tools.map((t) => t.name).sort();
	check("server lists its four tools", j(tools) === j(["get_backlinks", "list_vault", "read_note", "search_vault"]), j(tools));

	let r = await call("read_note", { path: `${dir}/Alpha` });
	check("read_note returns the note (extension optional)", !r.isError && r.text === notes["Alpha.md"], `${r.ms} ms`);

	r = await call("read_note", { path: `${dir}/Missing` });
	check("read_note on a missing note is an error result", r.isError && r.text.startsWith("Note not found"), j(r.text));

	r = await call("read_note", { path: `${dir}/Error line` });
	check("a note whose text starts with 'Error:' is still returned as content", !r.isError && r.text === notes["Error line.md"], j(r.text));

	r = await call("read_note", { path: `${dir}/Beta` });
	check(
		"KNOWN GAP: read_note adds a final newline to a note that has none",
		r.text === `${notes["Beta.md"]}\n`,
		j(r.text.slice(-20)),
	);

	r = await call("search_vault", { query: "needle", path: dir });
	check("search_vault finds both notes with line numbers", r.text.includes("Alpha.md") && r.text.includes("Beta.md") && /\d+: /.test(r.text), j(r.text));

	r = await call("search_vault", { query: "zzzqqqxxx", path: dir });
	check("search_vault with no hits says so", !r.isError && r.text === "No matches found.", j(r.text));

	r = await call("list_vault", { path: dir });
	check(
		"list_vault lists direct children, folders first",
		r.text === [`${dir}/sub/`, `${dir}/Alpha.md`, `${dir}/Beta.md`, `${dir}/Error line.md`].join("\n"),
		j(r.text),
	);

	r = await call("get_backlinks", { path: `${dir}/Alpha.md` });
	check("get_backlinks lists the linking notes", r.text.split("\n").sort().join() === [`${dir}/Beta.md`, `${dir}/sub/Gamma.md`].join(), j(r.text));

	r = await call("get_backlinks", { path: `${dir}/Error line.md` });
	check("get_backlinks with none returns (none)", r.text === "(none)", j(r.text));

	// Many calls in a row: the CLI client hangs on roughly 1 call in 400, so 1,500
	// read_note calls (3,000 CLI calls) should hit it several times. Every call must
	// still return the right content.
	const N = 1500;
	const times = [];
	let wrong = 0;
	for (let i = 0; i < N; i++) {
		const one = await call("read_note", { path: `${dir}/Alpha` });
		if (one.isError || one.text !== notes["Alpha.md"]) wrong++;
		times.push(one.ms);
	}
	times.sort((a, b) => a - b);
	const recovered = (stderr.match(/did not exit and was killed/g) ?? []).length;
	check(
		`${N} sequential read_note calls all return the right content`,
		wrong === 0,
		`ms median=${times[N >> 1]} p99=${times[Math.floor(N * 0.99)]} max=${times[N - 1]} (two CLI calls each); hung CLI processes killed and recovered: ${recovered}`,
	);

	check("server started cleanly", /ready \(vault=/.test(stderr) && !/warning/.test(stderr), j(stderr.trim().split("\n").slice(-3).join(" | ")));
} finally {
	await client.close().catch(() => {});
	await removeScratch(vault);
}

const failed = results.filter((p) => !p).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exitCode = failed ? 1 : 0;
