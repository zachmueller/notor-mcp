import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { FakeVaultBackend } from "./backend/fake.js";
import { BackendError } from "./backend/types.js";
import { PathGate } from "./gate.js";
import { parsePrefix } from "./paths.js";
import { MemoryChangeLog } from "./change-log.js";
import { createServer } from "./server.js";
import { newWriteState } from "./tools/context.js";

// The six tools as an MCP client sees them, over an in-memory transport.

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const close of closers.splice(0)) await close();
});

async function connect() {
	const backend = new FakeVaultBackend({
		files: {
			"ai/Alpha.md": "---\ntitle: Alpha\n---\n# Alpha\n\nSee [[Beta]].\n",
			"ai/Beta.md": "Back to [[Alpha]]. needle\n",
			"shared/Hidden.md": "needle\n",
		},
	});
	const gate = new PathGate({ autoApprovePaths: [parsePrefix("ai/")], excludePaths: [parsePrefix("shared/")] }, backend);
	const server = createServer({ backend, gate, log: () => {}, writes: newWriteState(new MemoryChangeLog()) });
	const client = new Client({ name: "test", version: "0.0.0" });
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
	closers.push(() => client.close());

	const call = async (name: string, args: Record<string, unknown>) => {
		const result = await client.callTool({ name, arguments: args });
		const content = result.content as Array<{ type: string; text: string }>;
		return { blocks: content.map((c) => c.text), isError: result.isError === true };
	};
	return { client, backend, call };
}

describe("the MCP server", () => {
	it("offers exactly the six read tools and the three write tools, with Notor's names and descriptions", async () => {
		const { client } = await connect();
		const { tools } = await client.listTools();
		expect(Object.fromEntries(tools.map((t) => [t.name, t.description]))).toEqual({
			read_note: "Read the contents of a note in the vault.",
			search_vault: "Search across notes in the vault using regex or text patterns.",
			list_vault: "List the folder and note structure of the vault or a subdirectory.",
			read_frontmatter: "Read the parsed YAML frontmatter of a note as structured key-value data.",
			get_backlinks: "Returns all notes in the vault that link TO the specified note.",
			get_outlinks: "Returns all notes that the specified note links TO.",
			write_note:
				"Create a new note or overwrite an existing note's entire content. For very large content (roughly 1,000+ words), first write a skeleton with placeholder markers, then fill each section with follow-up replace_in_note edits.",
			replace_in_note:
				"Make targeted find/replace edits within a note. Ideal for filling in a skeleton section by section: target one placeholder marker per edit.",
			update_frontmatter: "Add, modify, or remove specific frontmatter properties.",
		});
	});

	it("declares the parameters each tool takes", async () => {
		const { client } = await connect();
		const { tools } = await client.listTools();
		const params = Object.fromEntries(
			tools.map((t) => [t.name, { all: Object.keys(t.inputSchema.properties ?? {}).sort(), required: t.inputSchema.required ?? [] }]),
		);
		expect(params).toEqual({
			read_note: { all: ["include_frontmatter", "limit", "offset", "path"], required: ["path"] },
			search_vault: {
				all: ["limit", "modified_after", "modified_before", "offset", "path", "query", "sort_by"],
				required: ["query"],
			},
			list_vault: {
				all: ["limit", "modified_after", "modified_before", "offset", "path", "recursive", "sort_by"],
				required: [],
			},
			read_frontmatter: { all: ["path"], required: ["path"] },
			get_backlinks: { all: ["limit", "offset", "path"], required: ["path"] },
			get_outlinks: { all: ["path"], required: ["path"] },
			write_note: { all: ["content", "path"], required: ["path", "content"] },
			replace_in_note: { all: ["changes", "path"], required: ["path", "changes"] },
			update_frontmatter: { all: ["path", "remove", "set"], required: ["path"] },
		});
	});

	it("describes the items of replace_in_note's changes", async () => {
		const { client } = await connect();
		const { tools } = await client.listTools();
		const changes = tools.find((t) => t.name === "replace_in_note")?.inputSchema.properties?.["changes"] as
			{ type: string; items: { properties: Record<string, unknown>; required: string[] } };
		expect(changes.type).toBe("array");
		expect(Object.keys(changes.items.properties).sort()).toEqual(["new_text", "old_text"]);
		expect(changes.items.required).toEqual(["old_text", "new_text"]);
	});

	it("applies a write over the protocol, and refuses one outside autoApprovePaths", async () => {
		const { call, backend } = await connect();
		expect(await call("replace_in_note", { path: "ai/Beta", changes: [{ old_text: "needle", new_text: "pin" }] })).toEqual({
			blocks: ["Applied 1 replacement to ai/Beta.md"], isError: false,
		});
		expect((await backend.readNote("ai/Beta.md"))?.content).toBe("Back to [[Alpha]]. pin\n");
		expect((await call("update_frontmatter", { path: "ai/Alpha", set: { status: "done" } })).blocks[0]).toBe(
			"Updated frontmatter on ai/Alpha.md: set 1 property",
		);
		const outside = await call("write_note", { path: "notes/New", content: "x" });
		expect(outside.isError).toBe(true);
		expect(outside.blocks[0]).toMatch(/^Nothing was written\..*staging is not built yet/);
	});

	it("answers each tool", async () => {
		const { call } = await connect();
		expect(await call("read_note", { path: "ai/Alpha" })).toEqual({ blocks: ["# Alpha\n\nSee [[Beta]].\n"], isError: false });
		expect((await call("search_vault", { query: "needle" })).blocks[0]).toBe("1 match in 1 file.\n\nai/Beta.md (1 match)\n  1: Back to [[Alpha]]. needle");
		expect(await call("list_vault", {})).toEqual({ blocks: ["ai/"], isError: false });
		expect(await call("list_vault", { path: "ai" })).toEqual({
			blocks: ["ai/Beta.md  (2026-01-01T00:01:00Z, 26 bytes)\nai/Alpha.md  (2026-01-01T00:00:00Z, 44 bytes)"],
			isError: false,
		});
		expect(JSON.parse((await call("read_frontmatter", { path: "ai/Alpha.md" })).blocks[0] ?? "")).toEqual({ title: "Alpha" });
		expect(await call("get_backlinks", { path: "ai/Alpha.md" })).toEqual({ blocks: ["ai/Beta.md"], isError: false });
		expect(await call("get_outlinks", { path: "ai/Alpha.md" })).toEqual({
			blocks: ["Resolved:\nai/Beta.md\n\nUnresolved:\n(none)"], isError: false,
		});
	});

	it("returns a refusal as an error result, not as a protocol error", async () => {
		const { call } = await connect();
		const refused = await call("read_note", { path: "shared/Hidden.md" });
		expect(refused.isError).toBe(true);
		expect(refused.blocks[0]).toContain("excludePaths");
	});

	it("returns the backend's message when Obsidian cannot be reached", async () => {
		const { call, backend } = await connect();
		backend.unavailable = new BackendError("obsidian-not-running", "Obsidian is not running.");
		expect(await call("list_vault", {})).toEqual({ blocks: ["Obsidian is not running."], isError: true });
	});

	it("rejects arguments of the wrong type", async () => {
		const { call } = await connect();
		const result = await call("read_note", { path: 42 }).catch((e: unknown) => ({ isError: true, blocks: [String(e)] }));
		expect(result.isError).toBe(true);
	});
});
