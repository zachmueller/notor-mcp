import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runCli } from "./cli-runner.js";

// A stand-in for the CLI client: a script that behaves the ways the real one was seen
// to behave (spikes 01 and 10). The runner starts it with Node.
let dir: string;
let script: string;

beforeAll(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "notor-mcp-runner-test-"));
	script = path.join(dir, "fake-cli.cjs");
	await fs.writeFile(
		script,
		`const mode = process.argv[2];
const hang = () => { process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); };
if (mode === "answer") { process.stdout.write("the answer\\n"); }
else if (mode === "args") { process.stdout.write(JSON.stringify(process.argv.slice(3))); }
else if (mode === "hang-after-answer") { process.stdout.write("complete answer\\n"); hang(); }
else if (mode === "silent") { hang(); }
else if (mode === "not-running") { process.stderr.write("The CLI is unable to find Obsidian.\\n"); process.exitCode = 1; }
else if (mode === "slow-chunks") {
	process.stdout.write("one\\n");
	setTimeout(() => process.stdout.write("two\\n"), 60);
	setTimeout(() => process.stdout.write("three\\n"), 120);
	setTimeout(() => process.exit(0), 180);
}
`,
	);
});

afterAll(async () => {
	await fs.rm(dir, { recursive: true, force: true });
});

const run = (mode: string, options: { timeoutMs?: number; settleMs?: number } = {}, extra: string[] = []) =>
	runCli(process.execPath, [script, mode, ...extra], { timeoutMs: 5_000, settleMs: 1_000, ...options });

describe("runCli", () => {
	it("returns stdout and the exit code of a call that ends normally", async () => {
		expect(await run("answer")).toEqual({ stdout: "the answer\n", stderr: "", code: 0, killed: "no" });
	});

	it("passes arguments through without a shell", async () => {
		const args = ["path=ai/My Note.md", 'code=(async () => { return "$HOME `x` \\n" })()', "query=/a|b/"];
		const result = await run("args", {}, args);
		expect(JSON.parse(result.stdout)).toEqual(args);
	});

	it("keeps stderr and the exit code, for 'Obsidian is not running'", async () => {
		const result = await run("not-running");
		expect(result).toMatchObject({ stdout: "", code: 1, killed: "no" });
		expect(result.stderr).toContain("unable to find Obsidian");
	});

	it("kills a client that printed its answer and then hangs, ignoring SIGTERM, and keeps the answer", async () => {
		const started = Date.now();
		const result = await run("hang-after-answer", { settleMs: 150 });
		expect(result).toEqual({ stdout: "complete answer\n", stderr: "", code: null, killed: "settled" });
		expect(Date.now() - started).toBeLessThan(3_000);
	});

	it("kills a client that never prints anything at the overall limit", async () => {
		const started = Date.now();
		const result = await run("silent", { timeoutMs: 300 });
		expect(result).toEqual({ stdout: "", stderr: "", code: null, killed: "timeout" });
		expect(Date.now() - started).toBeLessThan(3_000);
	});

	it("does not kill a client that is still printing: the quiet period restarts with every chunk", async () => {
		const result = await run("slow-chunks", { settleMs: 100 });
		expect(result).toMatchObject({ stdout: "one\ntwo\nthree\n", code: 0, killed: "no" });
	});

	it("rejects when the binary cannot be started", async () => {
		await expect(
			runCli(path.join(dir, "no-such-binary"), [], { timeoutMs: 1_000, settleMs: 100 }),
		).rejects.toMatchObject({ code: "ENOENT" });
	});
});
