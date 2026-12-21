import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CliResult, CliRunner } from "./cli-runner.js";
import { ObsidianCliBackend, realpathAllowMissing, toRegexQuery } from "./obsidian-cli.js";
import { BackendError } from "./types.js";

// These tests drive the backend with a scripted runner in place of the CLI client.
// For `eval`, the script plays Obsidian's part: it reads the JSON literal out of the
// code it was given and writes the result file, as the fixed snippets do.

const answer = (stdout: string, extra: Partial<CliResult> = {}): CliResult => ({
	stdout, stderr: "", code: 0, killed: "no", ...extra,
});
const LOADING = answer('Error: Command "vault" not found. Did you mean: daily?\n');
const NOT_ENABLED = answer("Command line interface is not enabled. Please turn it on in Settings > General > Advanced.\n");
const NOT_RUNNING: CliResult = {
	stdout: "", stderr: "The CLI is unable to find Obsidian. Please make sure Obsidian is running and try again.\n", code: 1, killed: "no",
};

/** The JSON literal that `fillSnippet` put into the code. */
function snippetArgs(argv: readonly string[]): Record<string, string> {
	const code = argv.find((a) => a.startsWith("code=")) ?? "";
	const match = /const A = (\{.*?\});\n/.exec(code);
	if (!match?.[1]) throw new Error("no args literal in the eval code");
	return JSON.parse(match[1]) as Record<string, string>;
}

let tmpDir: string;
beforeEach(async () => {
	tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "notor-mcp-backend-test-"));
});
afterEach(async () => {
	await fs.rm(tmpDir, { recursive: true, force: true });
});

function backendWith(run: CliRunner, log: string[] = []) {
	const calls: string[][] = [];
	const backend = new ObsidianCliBackend({
		bin: "/opt/obsidian-cli",
		vault: "my-vault",
		tmpDir,
		loadingRetryMs: 400,
		loadingRetryIntervalMs: 5,
		log: (m) => log.push(m),
		run: (bin, argv, options) => {
			calls.push([...argv]);
			return run(bin, argv, options);
		},
	});
	return { backend, calls };
}

/** A runner that returns the queued answers in order, then repeats the last one. */
const sequence = (...results: CliResult[]): CliRunner => {
	let i = 0;
	return async () => results[Math.min(i++, results.length - 1)] as CliResult;
};

/** A runner that answers `eval` by writing the envelope (and content) the snippet would. */
const evalRunner = (envelope: unknown, content?: string, stdout = '=> {"ok":true}\n'): CliRunner => async (_bin, argv) => {
	const args = snippetArgs(argv);
	if (content !== undefined && args["tmp"]) await fs.writeFile(args["tmp"], content);
	await fs.writeFile(args["out"] as string, JSON.stringify(envelope));
	return answer(stdout);
};

const leftovers = async () => (await fs.readdir(tmpDir)).filter((name) => name.startsWith("notor-mcp-"));

describe("ObsidianCliBackend: every call", () => {
	it("passes vault= first and uses the configured binary", async () => {
		let usedBin = "";
		const { backend, calls } = backendWith(async (bin) => {
			usedBin = bin;
			return answer("No backlinks found.\n");
		});
		await backend.backlinks("ai/Note.md");
		expect(usedBin).toBe("/opt/obsidian-cli");
		expect(calls).toEqual([["vault=my-vault", "backlinks", "path=ai/Note.md", "format=json"]]);
	});

	it("retries while the vault says it is still loading, then answers", async () => {
		const { backend, calls } = backendWith(sequence(LOADING, LOADING, answer("/some/where/my-vault\n")));
		expect(await backend.vaultRoot()).toBe("/some/where/my-vault");
		expect(calls).toHaveLength(3);
	});

	it("gives up on a vault that keeps loading, with a message that says so", async () => {
		const { backend, calls } = backendWith(sequence(LOADING));
		await expect(backend.vaultRoot()).rejects.toMatchObject({ kind: "vault-loading" });
		expect(calls.length).toBeGreaterThan(2);
	});

	it("does not retry the other failures", async () => {
		for (const [result, kind] of [[NOT_ENABLED, "cli-not-enabled"], [NOT_RUNNING, "obsidian-not-running"], [answer("Vault not found.\n"), "vault-unknown"]] as const) {
			const { backend, calls } = backendWith(sequence(result));
			await expect(backend.backlinks("ai/Note.md")).rejects.toMatchObject({ kind });
			expect(calls).toHaveLength(1);
		}
	});

	it("reports a binary that cannot be started, naming the config key", async () => {
		const { backend } = backendWith(async () => {
			throw Object.assign(new Error("spawn /opt/obsidian-cli ENOENT"), { code: "ENOENT" });
		});
		await expect(backend.vaultRoot()).rejects.toMatchObject({ kind: "spawn-failed" });
		await expect(backend.vaultRoot()).rejects.toThrow(/obsidianBin/);
	});

	it("logs, and still uses the answer, when the client hung and was killed", async () => {
		const log: string[] = [];
		const { backend } = backendWith(sequence(answer("No backlinks found.\n", { code: null, killed: "settled" })), log);
		expect(await backend.backlinks("ai/Note.md")).toEqual([]);
		expect(log.join("\n")).toMatch(/did not exit/);
	});
});

describe("ObsidianCliBackend: commands", () => {
	it("vaultRoot asks once and remembers", async () => {
		const { backend, calls } = backendWith(sequence(answer("/some/where/my-vault\n")));
		expect(await backend.vaultRoot()).toBe("/some/where/my-vault");
		expect(await backend.vaultRoot()).toBe("/some/where/my-vault");
		expect(calls).toEqual([["vault=my-vault", "vault", "info=path"]]);
	});

	it("vaultRoot rejects an answer that is not a path", async () => {
		const { backend } = backendWith(sequence(answer("my-vault\n")));
		await expect(backend.vaultRoot()).rejects.toMatchObject({ kind: "unexpected-output" });
	});

	it("list asks for folders first and returns null for a missing folder without asking for files", async () => {
		const { backend, calls } = backendWith(sequence(answer('Error: Folder "ai/nope" not found.\n')));
		expect(await backend.list("ai/nope")).toBeNull();
		expect(calls).toEqual([["vault=my-vault", "folders", "folder=ai/nope"]]);
	});

	it("list combines both listings and accepts no files at all", async () => {
		const full = backendWith(sequence(answer("ai\nai/sub\n"), answer("ai/A.md\nai/sub/B.md\n")));
		expect(await full.backend.list("ai")).toEqual({ folders: ["ai/sub"], files: ["ai/A.md", "ai/sub/B.md"] });
		expect(full.calls).toEqual([
			["vault=my-vault", "folders", "folder=ai"],
			["vault=my-vault", "files", "folder=ai"],
		]);

		const empty = backendWith(sequence(answer("ai/empty\n"), answer("")));
		expect(await empty.backend.list("ai/empty")).toEqual({ folders: [], files: [] });
	});

	it("list sends no folder= for the vault root", async () => {
		const { backend, calls } = backendWith(sequence(answer("/\nai\n"), answer("Root.md\nai/A.md\n")));
		expect(await backend.list("")).toEqual({ folders: ["ai"], files: ["Root.md", "ai/A.md"] });
		expect(calls).toEqual([["vault=my-vault", "folders"], ["vault=my-vault", "files"]]);
	});

	it("list treats an empty answer to folders as a failure, since folders always prints", async () => {
		const { backend } = backendWith(sequence(answer("")));
		await expect(backend.list("ai")).rejects.toMatchObject({ kind: "empty-answer" });
	});

	it("search sends the pattern as a regular expression, without a limit", async () => {
		const { backend, calls } = backendWith(sequence(answer("No matches found.\n")));
		expect(await backend.search("a/b|c", "ai")).toEqual([]);
		expect(calls).toEqual([["vault=my-vault", "search:context", "query=/a\\/b|c/", "format=json", "path=ai"]]);
	});

	it("search leaves out path= for the whole vault", async () => {
		const { backend, calls } = backendWith(sequence(answer("No matches found.\n")));
		await backend.search("needle", "");
		expect(calls[0]).toEqual(["vault=my-vault", "search:context", "query=/needle/", "format=json"]);
	});

	it("keeps only what is below the folder by whole segments, however the CLI filters", async () => {
		const hits = JSON.stringify([
			{ file: "ai/A.md", matches: [{ line: 1, text: "needle" }] },
			{ file: "ai-old/B.md", matches: [{ line: 1, text: "needle" }] },
			{ file: "notes/ai/C.md", matches: [{ line: 1, text: "needle" }] },
		]);
		const searched = backendWith(sequence(answer(hits)));
		expect((await searched.backend.search("needle", "ai")).map((h) => h.file)).toEqual(["ai/A.md"]);

		const listed = backendWith(sequence(answer("ai\nai/sub\nai-old\n"), answer("ai/A.md\nai-old/B.md\nai/sub/C.md\n")));
		expect(await listed.backend.list("ai")).toEqual({ folders: ["ai/sub"], files: ["ai/A.md", "ai/sub/C.md"] });
	});

	it("properties returns null for a note without frontmatter", async () => {
		const { backend } = backendWith(sequence(answer("No frontmatter found.\n")));
		expect(await backend.properties("ai/Note.md")).toBeNull();
	});
});

describe("ObsidianCliBackend: fixed eval snippets", () => {
	it("readNote returns the content file's text exactly and removes its temp files", async () => {
		const text = "\uFEFFno trailing newline, CRLF\r\nand $& ${x} `quotes`";
		const { backend, calls } = backendWith(evalRunner({ ok: true, value: { validUtf8: true } }, text));
		expect(await backend.readNote("ai/Note.md")).toEqual({ content: text, validUtf8: true });
		expect(await leftovers()).toEqual([]);

		// One async IIFE, with the path only as part of one JSON literal.
		const code = (calls[0] ?? []).find((a) => a.startsWith("code=")) ?? "";
		expect(code.startsWith("code=(async () => {")).toBe(true);
		expect(code.endsWith("})()")).toBe(true);
		const args = snippetArgs(calls[0] ?? []);
		expect(Object.keys(args).sort()).toEqual(["out", "path", "tmp"]);
		expect(args["path"]).toBe("ai/Note.md");
		expect(path.dirname(args["out"] as string)).toBe(tmpDir);
		expect(path.dirname(args["tmp"] as string)).toBe(tmpDir);
	});

	it("readNote returns null for a note that is not in the index", async () => {
		const { backend } = backendWith(evalRunner({ ok: false, error: "not-found" }));
		expect(await backend.readNote("ai/Nope.md")).toBeNull();
		expect(await leftovers()).toEqual([]);
	});

	it("readNote passes on that a note is not valid UTF-8", async () => {
		const { backend } = backendWith(evalRunner({ ok: true, value: { validUtf8: false } }, "a\uFFFD\uFFFDb\n"));
		expect(await backend.readNote("ai/Bad.md")).toEqual({ content: "a\uFFFD\uFFFDb\n", validUtf8: false });
	});

	it("keeps a path with quotes, backslashes and $& intact inside the JSON literal", async () => {
		const odd = 'ai/It\'s "odd" $& \\ `x` ${y}.md';
		const { backend, calls } = backendWith(evalRunner({ ok: true, value: { kind: "file", path: odd } }));
		expect(await backend.stat(odd)).toEqual({ kind: "file", path: odd });
		expect(snippetArgs(calls[0] ?? [])["path"]).toBe(odd);
	});

	it("reads the envelope from the result file, never from stdout", async () => {
		// stdout carries another session's CLI call and a different, wrong envelope.
		const noisy = 'Received CLI command ["search","query=private thing"]\n=> {"ok":true,"value":{"kind":"file","path":"WRONG.md"}}\n';
		const { backend } = backendWith(evalRunner({ ok: true, value: { kind: "folder", path: "ai" } }, undefined, noisy));
		expect(await backend.stat("AI")).toEqual({ kind: "folder", path: "ai" });
	});

	it("fails when there is no result file, without passing eval stdout on", async () => {
		const { backend } = backendWith(sequence(answer('Received CLI command ["search","query=private thing"]\nError: Unexpected token\n')));
		const error = await backend.stat("ai").catch((e: unknown) => e);
		expect(error).toBeInstanceOf(BackendError);
		expect((error as BackendError).kind).toBe("eval-failed");
		expect((error as BackendError).message).not.toContain("private thing");
		expect((error as BackendError).message).not.toContain("Unexpected token");
		expect(await leftovers()).toEqual([]);
	});

	it("fails when the result file is not a valid envelope", async () => {
		const { backend } = backendWith(async (_bin, argv) => {
			await fs.writeFile(snippetArgs(argv)["out"] as string, '{"ok":"yes"');
			return answer("=> x\n");
		});
		await expect(backend.stat("ai")).rejects.toMatchObject({ kind: "eval-failed" });
		expect(await leftovers()).toEqual([]);
	});

	it("says why when the snippet never ran: CLI not enabled, not running, timeout", async () => {
		await expect(backendWith(sequence(NOT_ENABLED)).backend.stat("ai")).rejects.toMatchObject({ kind: "cli-not-enabled" });
		await expect(backendWith(sequence(NOT_RUNNING)).backend.stat("ai")).rejects.toMatchObject({ kind: "obsidian-not-running" });
		await expect(
			backendWith(sequence(answer("", { code: null, killed: "timeout" }))).backend.stat("ai"),
		).rejects.toMatchObject({ kind: "timeout" });
	});

	it("retries a snippet while the vault is loading", async () => {
		let n = 0;
		const ready = evalRunner({ ok: true, value: "notes/Target.md" });
		const { backend, calls } = backendWith(async (bin, argv, options) =>
			n++ < 2 ? answer('Error: Command "eval" not found. It may require a plugin to be enabled.\n') : ready(bin, argv, options),
		);
		expect(await backend.resolveLinkpath("Target")).toBe("notes/Target.md");
		expect(calls).toHaveLength(3);
		expect(await leftovers()).toEqual([]);
	});

	it("uses the result of a client that hung after the snippet finished", async () => {
		const { backend } = backendWith(async (bin, argv, options) => ({
			...(await evalRunner({ ok: true, value: null })(bin, argv, options)),
			code: null,
			killed: "settled",
		}));
		expect(await backend.resolveLinkpath("Nothing")).toBeNull();
	});

	it("reports an exception inside the snippet as a failure", async () => {
		const { backend } = backendWith(evalRunner({ ok: false, error: "exception", message: "boom" }));
		await expect(backend.outlinks("ai/Note.md")).rejects.toMatchObject({ kind: "eval-failed" });
	});

	it("outlinks returns both lists, and reports a missing note as not found", async () => {
		const found = backendWith(evalRunner({ ok: true, value: { resolved: ["ai/B.md"], unresolved: ["Missing"] } }));
		expect(await found.backend.outlinks("ai/A.md")).toEqual({ resolved: ["ai/B.md"], unresolved: ["Missing"] });
		const missing = backendWith(evalRunner({ ok: false, error: "not-found" }));
		await expect(missing.backend.outlinks("ai/Nope.md")).rejects.toMatchObject({ kind: "not-found" });
	});

	it("rejects a result of the wrong shape", async () => {
		await expect(backendWith(evalRunner({ ok: true, value: { kind: "socket", path: "x" } })).backend.stat("x")).rejects.toMatchObject({ kind: "eval-failed" });
		await expect(backendWith(evalRunner({ ok: true, value: 7 })).backend.resolveLinkpath("x")).rejects.toMatchObject({ kind: "eval-failed" });
		await expect(backendWith(evalRunner({ ok: true, value: {} }, "text")).backend.readNote("x")).rejects.toMatchObject({ kind: "eval-failed" });
	});
});

describe("toRegexQuery", () => {
	it("wraps the pattern in slashes and escapes the ones inside it", () => {
		expect(toRegexQuery("needle")).toBe("/needle/");
		expect(toRegexQuery("a/b")).toBe("/a\\/b/");
		expect(toRegexQuery("a\\/b")).toBe("/a\\/b/");
		expect(toRegexQuery("\\d+/\\w")).toBe("/\\d+\\/\\w/");
		expect(toRegexQuery("a\\\\/b")).toBe("/a\\\\\\/b/");
	});
});

describe("realpathAllowMissing", () => {
	it("resolves symlinks, also for a path whose end does not exist yet", async () => {
		const real = await fs.realpath(tmpDir);
		await fs.mkdir(path.join(tmpDir, "target/sub"), { recursive: true });
		await fs.writeFile(path.join(tmpDir, "target/sub/Note.md"), "x");
		await fs.symlink(path.join(tmpDir, "target"), path.join(tmpDir, "link"));

		expect(await realpathAllowMissing(path.join(tmpDir, "link/sub/Note.md"))).toBe(path.join(real, "target/sub/Note.md"));
		expect(await realpathAllowMissing(path.join(tmpDir, "link/sub/New.md"))).toBe(path.join(real, "target/sub/New.md"));
		expect(await realpathAllowMissing(path.join(tmpDir, "link/new-folder/New.md"))).toBe(path.join(real, "target/new-folder/New.md"));
		expect(await realpathAllowMissing(path.join(tmpDir, "plain/New.md"))).toBe(path.join(real, "plain/New.md"));
	});
});
