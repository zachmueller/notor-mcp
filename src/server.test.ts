import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { FakeVaultBackend } from "./backend/fake.js";
import { BackendError } from "./backend/types.js";
import { PathGate } from "./gate.js";
import { parsePrefix } from "./paths.js";
import { MemoryChangeLog } from "./change-log.js";
import { RecordingReviewLauncher } from "./review/launch.js";
import { readReview, saveReview } from "./review/store.js";
import { createServer, serverInstructions } from "./server.js";
import { newWriteState } from "./tools/context.js";

// The tools as an MCP client sees them, over an in-memory transport.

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
	const reviewsDir = await fs.mkdtemp(path.join(os.tmpdir(), "notor-mcp-server-test-"));
	closers.push(() => fs.rm(reviewsDir, { recursive: true, force: true }));
	const reviews = new RecordingReviewLauncher(reviewsDir);
	const server = createServer(
		{ backend, gate, log: () => {}, writes: newWriteState(new MemoryChangeLog()), reviews },
		{ instructions: serverInstructions(["ai/"]) },
	);
	const client = new Client({ name: "test", version: "0.0.0" });
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
	closers.push(() => client.close());

	const call = async (name: string, args: Record<string, unknown>) => {
		const result = await client.callTool({ name, arguments: args });
		const content = result.content as Array<{ type: string; text: string }>;
		return { blocks: content.map((c) => c.text), isError: result.isError === true };
	};
	return { client, backend, call, reviews };
}

describe("the MCP server", () => {
	it("offers the six read tools, get_note_context, the three write tools, move_note and the four staging and review tools, with Notor's names and descriptions", async () => {
		const { client } = await connect();
		const { tools } = await client.listTools();
		expect(Object.fromEntries(tools.map((t) => [t.name, t.description]))).toEqual({
			read_note: "Read the contents of a note in the vault.",
			search_vault: "Search across notes in the vault using regex or text patterns.",
			list_vault: "List the folder and note structure of the vault or a subdirectory.",
			read_frontmatter: "Read the parsed YAML frontmatter of a note as structured key-value data.",
			get_backlinks: "Returns all notes in the vault that link TO the specified note.",
			get_outlinks: "Returns all notes that the specified note links TO.",
			get_note_context:
				"Find the vault notes that the notor-mcp config maps to a code repository (repoNotes). Pass your working directory as cwd: a git worktree or a subfolder maps like the main checkout.",
			write_note:
				"Create a new note or overwrite an existing note's entire content. For very large content (roughly 1,000+ words), first write a skeleton with placeholder markers, then fill each section with follow-up replace_in_note edits.",
			replace_in_note:
				"Make targeted find/replace edits within a note. Ideal for filling in a skeleton section by section: target one placeholder marker per edit.",
			update_frontmatter: "Add, modify, or remove specific frontmatter properties.",
			move_note: "Move and/or rename a note within the vault.",
			submit_for_review:
				"Submit every note with staged edits (NOT yet applied) to the user as one batch for review in the browser. Returns a review id at once; nothing is written until the user confirms.",
			list_staged:
				"List the notes with staged edits (NOT yet applied) in this session, and the submitted reviews that are still waiting for the user, from any session.",
			discard_staged:
				"Discard staged edits (NOT yet applied) in this session: those of the notes in `paths`, or all of them. Nothing in the vault changes. Submitted reviews are not affected.",
			get_review_result:
				"Get the result of a review submitted with submit_for_review: per note applied, modified (with the user's changes as a diff), rejected or failed (with the reason); or that the user discarded it; or pending if the user has not confirmed it yet.",
		});
	});

	it("declares the parameters each tool takes", async () => {
		const { client } = await connect();
		const { tools } = await client.listTools();
		const params = Object.fromEntries(
			tools.map((t) => [t.name, { all: Object.keys(t.inputSchema.properties ?? {}).sort(), required: t.inputSchema.required ?? [] }]),
		);
		expect(params).toEqual({
			read_note: { all: ["include_frontmatter", "limit", "offset", "path", "raw"], required: ["path"] },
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
			get_note_context: { all: ["cwd"], required: [] },
			write_note: { all: ["content", "path"], required: ["path", "content"] },
			replace_in_note: { all: ["changes", "path"], required: ["path", "changes"] },
			update_frontmatter: { all: ["path", "remove", "set"], required: ["path"] },
			move_note: { all: ["add_alias", "new_path", "path"], required: ["path", "new_path"] },
			list_staged: { all: [], required: [] },
			discard_staged: { all: ["paths"], required: [] },
			submit_for_review: { all: [], required: [] },
			get_review_result: { all: ["review_id"], required: ["review_id"] },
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

	it("sends the staging contract as its instructions", async () => {
		const { client } = await connect();
		const instructions = client.getInstructions() ?? "";
		expect(instructions).toContain('under "ai/" apply at once');
		expect(instructions).toMatch(/STAGED: they are NOT applied/);
		expect(instructions).toContain("call submit_for_review");
		expect(instructions).toMatch(/Never write to the vault with Bash/);
		expect(instructions).toMatch(/a later notor-mcp response says so\. Then call get_review_result once with its id/);
		expect(instructions).toContain("Don't poll it");
		expect(instructions).toContain("never open, confirm or discard a review yourself");
		expect(instructions).toContain("get_note_context, with your working directory as cwd");
		expect(instructions).toContain('move_note applies at once when the note and its new path are both under "ai/"; any other move is STAGED');
	});

	it("applies a write over the protocol, and stages one outside autoApprovePaths", async () => {
		const { call, backend } = await connect();
		expect(await call("replace_in_note", { path: "ai/Beta", changes: [{ old_text: "needle", new_text: "pin" }] })).toEqual({
			blocks: ["Applied 1 replacement to ai/Beta.md"], isError: false,
		});
		expect((await backend.readNote("ai/Beta.md"))?.content).toBe("Back to [[Alpha]]. pin\n");
		expect((await call("update_frontmatter", { path: "ai/Alpha", set: { status: "done" } })).blocks[0]).toBe(
			"Updated frontmatter on ai/Alpha.md: set 1 property",
		);
		const outside = await call("write_note", { path: "notes/New", content: "x" });
		expect(outside.isError).toBe(false);
		expect(outside.blocks[0]).toMatch(/^NOT applied — call submit_for_review\. Staged a new note/);
		expect(await backend.readNote("notes/New.md")).toBeNull();
		expect(outside.blocks.at(-1)).toBe(
			"[notor-mcp] 1 note staged, not submitted: NOT applied until the user confirms them. Call submit_for_review when the batch is ready.",
		);
	});

	it("ends every response with the staged reminder while anything is staged, errors too, and not after submit", async () => {
		const { call, reviews } = await connect();
		const reminder = /^\[notor-mcp\] (\d+) notes? staged, not submitted/;
		expect((await call("list_vault", {})).blocks.some((b) => reminder.test(b))).toBe(false);
		await call("write_note", { path: "notes/One", content: "1" });
		await call("write_note", { path: "notes/Two", content: "2" });
		const read = await call("read_note", { path: "ai/Alpha" });
		expect(read.blocks.at(-1)).toMatch(/^\[notor-mcp\] 2 notes staged, not submitted/);
		const error = await call("read_note", { path: "ai/Nope" });
		expect(error.isError).toBe(true);
		expect(error.blocks.at(-1)).toMatch(reminder);
		const submitted = await call("submit_for_review", {});
		expect(submitted.blocks[0]).toMatch(/^Submitted for review as r-[0-9a-z]{4}: 2 notes\./);
		expect(submitted.blocks.some((b) => reminder.test(b))).toBe(false);
		expect(reviews.launched).toHaveLength(1);
		expect((await call("list_vault", {})).blocks.some((b) => reminder.test(b))).toBe(false);
	});

	it("says on every response that a submitted review is confirmed, until get_review_result reads it", async () => {
		const { call, reviews } = await connect();
		const confirmedLine = /^\[notor-mcp\] review (r-[0-9a-z]{4}) confirmed — call get_review_result$/;
		await call("write_note", { path: "notes/One", content: "1" });
		const submitted = await call("submit_for_review", {});
		const id = /as (r-[0-9a-z]{4})/.exec(submitted.blocks[0] ?? "")?.[1] ?? "";
		expect((await call("list_vault", {})).blocks.some((b) => confirmedLine.test(b))).toBe(false);

		const review = await readReview(reviews.dir, id);
		await saveReview(reviews.dir, {
			...review!,
			status: "confirmed",
			result: { confirmedAt: "2026-12-30T10:00:00.000Z", notes: [{ path: "notes/One.md", status: "applied" }] },
		});
		// Every response, errors too, and before the staged reminder.
		await call("write_note", { path: "notes/Two", content: "2" });
		const error = await call("read_note", { path: "ai/Nope" });
		expect(error.isError).toBe(true);
		expect(error.blocks.slice(-2)).toEqual([
			`[notor-mcp] review ${id} confirmed — call get_review_result`,
			"[notor-mcp] 1 note staged, not submitted: NOT applied until the user confirms them. Call submit_for_review when the batch is ready.",
		]);
		expect((await call("list_vault", {})).blocks.at(-2)).toMatch(confirmedLine);

		const result = await call("get_review_result", { review_id: id });
		expect(result.blocks[0]).toMatch(new RegExp(`^Review ${id} was confirmed`));
		expect(result.blocks.some((b) => confirmedLine.test(b))).toBe(false);
		expect((await call("list_vault", {})).blocks.some((b) => confirmedLine.test(b))).toBe(false);
	});

	it("names several confirmed reviews in one line", async () => {
		const { call, reviews } = await connect();
		const ids: string[] = [];
		for (const n of ["One", "Two"]) {
			await call("write_note", { path: `notes/${n}`, content: n });
			ids.push(/as (r-[0-9a-z]{4})/.exec((await call("submit_for_review", {})).blocks[0] ?? "")?.[1] ?? "");
		}
		for (const id of ids) {
			const review = await readReview(reviews.dir, id);
			await saveReview(reviews.dir, { ...review!, status: "confirmed", result: { confirmedAt: "2026-12-30T10:00:00.000Z", notes: [] } });
		}
		expect((await call("list_vault", {})).blocks.at(-1)).toBe(
			`[notor-mcp] reviews ${ids[0]}, ${ids[1]} confirmed — call get_review_result for each`,
		);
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
