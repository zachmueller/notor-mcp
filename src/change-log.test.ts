import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { changeLine, FileChangeLog, sha256 } from "./change-log.js";

let dir: string;
beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "notor-mcp-changelog-test-"));
});
afterEach(async () => {
	await fs.rm(dir, { recursive: true, force: true });
});

const time = new Date(Date.UTC(2026, 11, 21, 10, 0, 0));

describe("changeLine", () => {
	it("records time, session, tool, path, hashes, no review, and a unified diff", () => {
		const line = JSON.parse(changeLine({ tool: "replace_in_note", path: "ai/n.md", before: "a\nb\n", after: "a\nB\n" }, "s-1", time));
		expect(line).toEqual({
			time: "2026-12-21T10:00:00.000Z",
			session: "s-1",
			tool: "replace_in_note",
			path: "ai/n.md",
			beforeHash: sha256("a\nb\n"),
			afterHash: sha256("a\nB\n"),
			reviewId: null,
			diff: expect.stringContaining("--- a/ai/n.md\n+++ b/ai/n.md\n@@ -1,2 +1,2 @@\n a\n-b\n+B\n"),
		});
	});

	it("records a create with no before hash and a diff from /dev/null", () => {
		const line = JSON.parse(changeLine({ tool: "write_note", path: "ai/n.md", before: null, after: "new\n" }, "s-1", time));
		expect(line.beforeHash).toBeNull();
		expect(line.diff).toContain("--- /dev/null\n+++ b/ai/n.md\n");
		expect(line.diff).toContain("+new\n");
	});

	it("records the review a write came from", () => {
		const line = JSON.parse(changeLine({ tool: "review", path: "notes/n.md", before: "a", after: "b", reviewId: "r-7k2f" }, "s-1", time));
		expect([line.tool, line.reviewId]).toEqual(["review", "r-7k2f"]);
	});

	it("is one line, whatever the note holds", () => {
		const line = changeLine({ tool: "write_note", path: "ai/n.md", before: "x\r\ny", after: "\u2028z\n" }, "s", time);
		expect(line.includes("\n")).toBe(false);
	});
});

describe("FileChangeLog", () => {
	it("creates the folder and appends one line per write, readable by its owner only", async () => {
		const file = path.join(dir, "nested", "changes.jsonl");
		const log = new FileChangeLog(file, "s-2", () => time);
		await log.append({ tool: "write_note", path: "ai/a.md", before: null, after: "a" });
		await log.append({ tool: "write_note", path: "ai/b.md", before: null, after: "b" });
		const lines = (await fs.readFile(file, "utf8")).split("\n");
		expect(lines).toHaveLength(3);
		expect(lines[2]).toBe("");
		expect(lines.slice(0, 2).map((l) => JSON.parse(l).path)).toEqual(["ai/a.md", "ai/b.md"]);
		expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
	});
});
