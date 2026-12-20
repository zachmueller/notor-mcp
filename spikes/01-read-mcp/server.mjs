#!/usr/bin/env node
// Spike 01: a minimal read-only stdio MCP server over the Obsidian CLI.
//
// Four tools: read_note, search_vault, list_vault, get_backlinks. No gate, no
// excludes, no overlay: this only proves the plumbing (stdio transport, absolute CLI
// binary, in-band error handling) before the real server is built in `src/`.
//
// Config comes from the environment, because the server inherits whatever Claude Code
// was started with:
//   NOTOR_MCP_VAULT   vault name, required (passed as `vault=` on every call)
//   OBSIDIAN_BIN      absolute path of the CLI (default: the app bundle's binary)
//
// stdout belongs to the MCP protocol. Everything else goes to stderr.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { cliRaw } from "../lib/obsidian.mjs";

const OBSIDIAN_BIN =
	process.env.OBSIDIAN_BIN ?? "/Applications/Obsidian.app/Contents/MacOS/obsidian-cli";
const VAULT = process.env.NOTOR_MCP_VAULT;

const log = (msg) => process.stderr.write(`notor-mcp-spike: ${msg}\n`);

/**
 * Run one CLI command and return stdout. `cliRaw` never waits on the process exit
 * alone, because the CLI client occasionally hangs after printing its answer.
 */
async function cli(args) {
	try {
		const r = await cliRaw(VAULT, args, { bin: OBSIDIAN_BIN });
		if (r.killed) log(`CLI did not exit and was killed: ${args[0]} (${r.stdout.length} bytes of output kept)`);
		return r.stdout.toString("utf8");
	} catch (e) {
		throw new Error(`cannot run ${OBSIDIAN_BIN}: ${e.message}`);
	}
}

/** In-band failures: the CLI prints these on stdout with exit code 0. */
const inBandError = (out) =>
	out.startsWith("Error: ") || out.trim() === "Vault not found." ? out.trim() : null;

const text = (s) => ({ content: [{ type: "text", text: s }] });
const fail = (s) => ({ content: [{ type: "text", text: s }], isError: true });

/** Notes only: append `.md` unless it is already there. */
const notePath = (p) => (p.toLowerCase().endsWith(".md") ? p : `${p}.md`);

/** `file path=` distinguishes "missing" from "a note whose text is an error line". */
async function exists(path) {
	const out = await cli(["file", `path=${path}`]);
	return inBandError(out) === null && out.startsWith("path\t");
}

const server = new McpServer({ name: "notor-mcp-spike", version: "0.0.0" });

server.registerTool(
	"read_note",
	{
		description: "Read the contents of a note in the vault.",
		inputSchema: {
			path: z.string().describe("Path to the note relative to vault root. The '.md' extension is optional."),
		},
	},
	async ({ path }) => {
		const p = notePath(path);
		if (!(await exists(p))) return fail(`Note not found: ${p}`);
		// Known gap (spike 03): `read` appends a newline when the note has none.
		return text(await cli(["read", `path=${p}`]));
	},
);

server.registerTool(
	"search_vault",
	{
		description: "Search across notes in the vault for a text string.",
		inputSchema: {
			query: z.string().describe("Text to search for"),
			path: z.string().default("").describe("Directory to search within, relative to vault root."),
			limit: z.number().int().min(1).max(200).default(20).describe("Maximum number of files to return."),
		},
	},
	async ({ query, path, limit }) => {
		const args = ["search:context", `query=${query}`, "format=json"];
		if (path) args.push(`path=${path}`);
		// No `limit=` on the CLI call: the real server filters excluded paths first.
		const out = await cli(args);
		const err = inBandError(out);
		if (err) return fail(err);
		if (out.trim() === "No matches found.") return text("No matches found.");
		let hits;
		try {
			hits = JSON.parse(out);
		} catch {
			return fail(`Unexpected search output: ${out.slice(0, 200)}`);
		}
		const shown = hits.slice(0, limit);
		const body = shown
			.map((h) => `${h.file}\n${h.matches.map((m) => `  ${m.line}: ${m.text}`).join("\n")}`)
			.join("\n\n");
		const more = hits.length > shown.length ? `\n\n(${hits.length - shown.length} more files not shown)` : "";
		return text(body + more);
	},
);

server.registerTool(
	"list_vault",
	{
		description: "List the folders and notes directly inside a vault folder.",
		inputSchema: {
			path: z.string().default("").describe("Directory to list, relative to vault root."),
			limit: z.number().int().min(1).max(500).default(50).describe("Maximum number of items to return."),
		},
	},
	async ({ path, limit }) => {
		const dir = path.replace(/^\/+|\/+$/g, "");
		const scope = dir ? [`folder=${dir}`] : [];
		const [foldersOut, filesOut] = await Promise.all([cli(["folders", ...scope]), cli(["files", ...scope])]);
		const err = inBandError(foldersOut) ?? inBandError(filesOut);
		if (err) return fail(err);
		// Both commands list recursively. Keep direct children only.
		const prefix = dir ? `${dir}/` : "";
		const direct = (out) =>
			out.split("\n").filter((l) => l && l !== "/" && l !== dir && l.startsWith(prefix) && !l.slice(prefix.length).includes("/"));
		const folders = direct(foldersOut).map((f) => `${f}/`);
		const files = direct(filesOut);
		// A missing folder and an empty one both print nothing.
		if (!folders.length && !files.length) return text(`(empty, or no such folder: ${dir || "/"})`);
		const items = [...folders, ...files];
		const more = items.length > limit ? `\n(${items.length - limit} more not shown)` : "";
		return text(items.slice(0, limit).join("\n") + more);
	},
);

server.registerTool(
	"get_backlinks",
	{
		description: "Returns all notes in the vault that link TO the specified note.",
		inputSchema: {
			path: z.string().describe("Path to the note relative to vault root."),
		},
	},
	async ({ path }) => {
		const p = notePath(path);
		if (!(await exists(p))) return fail(`Note not found: ${p}`);
		const out = await cli(["backlinks", `path=${p}`, "format=json"]);
		const err = inBandError(out);
		if (err) return fail(err);
		let rows;
		try {
			rows = JSON.parse(out);
		} catch {
			// No backlinks is reported as a sentence, not as `[]`.
			return text("(none)");
		}
		return text(rows.length ? rows.map((r) => r.file).join("\n") : "(none)");
	},
);

// Startup check: fail fast, on stderr, with a message that says what is wrong.
if (!VAULT) {
	log("NOTOR_MCP_VAULT is not set");
	process.exit(1);
}
try {
	const info = await cli(["vault", "info=name"]);
	if (info.trim() !== VAULT) log(`warning: vault check returned ${JSON.stringify(info.trim())}; tools will report errors`);
} catch (e) {
	log(`warning: ${e.message}; tools will report errors`);
}

await server.connect(new StdioServerTransport());
log(`ready (vault=${VAULT})`);
