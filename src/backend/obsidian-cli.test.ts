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

function backendWith(run: CliRunner, log: string[] = [], appRunning = false) {
	const calls: string[][] = [];
	const backend = new ObsidianCliBackend({
		appRunning: async () => appRunning,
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

	it("search keeps only what is below the folder by whole segments, however the CLI filters", async () => {
		const hits = JSON.stringify([
			{ file: "ai/A.md", matches: [{ line: 1, text: "needle" }] },
			{ file: "ai-old/B.md", matches: [{ line: 1, text: "needle" }] },
			{ file: "notes/ai/C.md", matches: [{ line: 1, text: "needle" }] },
		]);
		const { backend } = backendWith(sequence(answer(hits)));
		expect((await backend.search("needle", "ai")).map((h) => h.file)).toEqual(["ai/A.md"]);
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

	it("list returns folders, and files with their modified time and size", async () => {
		const value = { folders: ["ai/sub"], files: [["ai/A.md", 1767225600000, 120], ["ai/sub/B.md", 1767225660000, 0]] };
		const { backend, calls } = backendWith(evalRunner({ ok: true, value }));
		expect(await backend.list("ai")).toEqual({
			folders: ["ai/sub"],
			files: [
				{ path: "ai/A.md", mtime: 1767225600000, size: 120 },
				{ path: "ai/sub/B.md", mtime: 1767225660000, size: 0 },
			],
		});
		expect(snippetArgs(calls[0] ?? [])["path"]).toBe("ai");
		// One call, and it is an eval: the CLI's `files` and `folders` are not used.
		expect(calls).toHaveLength(1);
		expect(calls[0]?.[1]).toBe("eval");
	});

	it("list passes the empty path for the vault root, and returns null for a missing folder", async () => {
		const root = backendWith(evalRunner({ ok: true, value: { folders: [], files: [] } }));
		expect(await root.backend.list("")).toEqual({ folders: [], files: [] });
		expect(snippetArgs(root.calls[0] ?? [])["path"]).toBe("");
		const missing = backendWith(evalRunner({ ok: false, error: "not-found" }));
		expect(await missing.backend.list("ai/nope")).toBeNull();
	});

	it("list rejects a result of the wrong shape", async () => {
		for (const value of [{ folders: [1], files: [] }, { folders: [], files: [["a.md", "now", 1]] }, { folders: [], files: ["a.md"] }, { files: [] }]) {
			await expect(backendWith(evalRunner({ ok: true, value })).backend.list("ai")).rejects.toMatchObject({ kind: "eval-failed" });
		}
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

describe("ObsidianCliBackend: writes", () => {
	/**
	 * Plays Obsidian for the write snippets and for the read that settles an unconfirmed
	 * write. `onWrite` gets the snippet's input and returns the envelope to leave, or
	 * null to leave none (a client that was killed before the result was written).
	 */
	const writeRunner = (
		disk: { content: string | null },
		onWrite: (input: Record<string, string>, code: string) => unknown | null,
		killed: CliResult["killed"] = "no",
	): CliRunner => async (_bin, argv) => {
		const args = snippetArgs(argv);
		const code = argv.find((a) => a.startsWith("code=")) ?? "";
		if (code.includes("adapter.read(A.path)")) {
			if (disk.content === null) await fs.writeFile(args["out"] as string, JSON.stringify({ ok: false, error: "not-found" }));
			else {
				await fs.writeFile(args["tmp"] as string, disk.content);
				await fs.writeFile(args["out"] as string, JSON.stringify({ ok: true, value: { validUtf8: true } }));
			}
			return answer("=> done\n");
		}
		const input = JSON.parse(await fs.readFile(args["input"] as string, "utf8")) as Record<string, string>;
		const envelope = onWrite(input, code);
		if (envelope !== null) await fs.writeFile(args["out"] as string, JSON.stringify(envelope));
		return envelope === null ? answer("", { code: null, killed }) : answer("=> done\n");
	};

	it("applyNote passes base and next through a temp file, not in the code, and removes it", async () => {
		const seen: Array<Record<string, string>> = [];
		const { backend, calls } = backendWith(writeRunner({ content: "old" }, (input) => {
			seen.push(input);
			return { ok: true };
		}));
		const secret = "note text that must not be in argv";
		expect(await backend.applyNote("ai/n.md", "old", secret)).toEqual({ status: "applied", dirtyFlagMissing: false });
		expect(seen).toEqual([{ base: "old", next: secret }]);
		expect(calls[0]?.join(" ")).not.toContain(secret);
		expect(calls[0]?.join(" ")).toContain("vault.process");
		expect(await leftovers()).toEqual([]);
	});

	it("applyNote maps every envelope", async () => {
		const result = (envelope: unknown) => backendWith(writeRunner({ content: "x" }, () => envelope)).backend.applyNote("ai/n.md", "a", "b");
		expect(await result({ ok: false, error: "stale" })).toEqual({ status: "stale", dirtyFlagMissing: false });
		expect(await result({ ok: false, error: "not-found" })).toEqual({ status: "not-found" });
		expect(await result({ ok: false, error: "open-and-dirty", reason: "overlap", dirtyFlag: "missing" })).toEqual({
			status: "open-and-dirty", reason: "overlap", dirtyFlagMissing: true,
		});
		expect(await result({ ok: false, error: "open-and-dirty", reason: "crlf" })).toEqual({ status: "open-and-dirty", reason: "crlf", dirtyFlagMissing: false });
		expect(await result({ ok: true, dirtyFlag: "missing" })).toEqual({ status: "applied", dirtyFlagMissing: true });
		await expect(result({ ok: false, error: "open-and-dirty" })).rejects.toMatchObject({ kind: "eval-failed" });
		await expect(result({ ok: false, error: "something-else" })).rejects.toMatchObject({ kind: "eval-failed" });
	});

	it("an unconfirmed apply is settled by reading the note, never by sending it again", async () => {
		const disk = { content: "old" as string | null };
		let writes = 0;
		const killedAfterWriting = backendWith(writeRunner(disk, (input) => {
			writes++;
			disk.content = input["next"] ?? null;
			return null;
		}, "timeout"));
		expect(await killedAfterWriting.backend.applyNote("ai/n.md", "old", "new")).toEqual({ status: "applied", dirtyFlagMissing: false });
		expect(writes).toBe(1);

		disk.content = "old";
		const killedBeforeWriting = backendWith(writeRunner(disk, () => null, "timeout"));
		await expect(killedBeforeWriting.backend.applyNote("ai/n.md", "old", "new")).rejects.toMatchObject({
			kind: "eval-failed", message: expect.stringMatching(/nothing was written/),
		});

		disk.content = "someone else's";
		const changed = backendWith(writeRunner(disk, () => null, "timeout"));
		await expect(changed.backend.applyNote("ai/n.md", "old", "new")).rejects.toMatchObject({ kind: "write-unknown" });
		expect(await leftovers()).toEqual([]);
	});

	it("does not settle by reading when the write never ran (Obsidian not running)", async () => {
		const { backend, calls } = backendWith(sequence(NOT_RUNNING));
		await expect(backend.applyNote("ai/n.md", "a", "b")).rejects.toMatchObject({ kind: "obsidian-not-running" });
		expect(calls).toHaveLength(1);
	});

	it("createNote passes the content through a temp file and maps the envelope", async () => {
		const seen: unknown[] = [];
		const created = backendWith(writeRunner({ content: null }, (input, code) => {
			seen.push(input);
			expect(code).toContain("vault.create");
			return { ok: true };
		}));
		expect(await created.backend.createNote("ai/n.md", "hello")).toEqual({ status: "created" });
		expect(seen).toEqual([{ content: "hello" }]);
		const exists = backendWith(writeRunner({ content: null }, () => ({ ok: false, error: "exists", path: "ai/N.md" })));
		expect(await exists.backend.createNote("ai/n.md", "x")).toEqual({ status: "exists", path: "ai/N.md" });
		expect(await leftovers()).toEqual([]);
	});

	it("an unconfirmed create is settled by reading the path", async () => {
		const disk = { content: null as string | null };
		const wrote = backendWith(writeRunner(disk, (input) => {
			disk.content = input["content"] ?? null;
			return null;
		}, "timeout"));
		expect(await wrote.backend.createNote("ai/n.md", "hello")).toEqual({ status: "created" });

		disk.content = null;
		await expect(backendWith(writeRunner(disk, () => null, "timeout")).backend.createNote("ai/n.md", "x")).rejects.toMatchObject({
			kind: "eval-failed", message: expect.stringMatching(/nothing was written/),
		});

		disk.content = "another session's note";
		expect(await backendWith(writeRunner(disk, () => null, "timeout")).backend.createNote("ai/n.md", "x")).toEqual({
			status: "exists", path: "ai/n.md",
		});
	});
});

describe("ObsidianCliBackend: Obsidian running without a reachable CLI", () => {
	it("says Obsidian is not running when its process is not there, at once", async () => {
		const { backend, calls } = backendWith(sequence(NOT_RUNNING), [], false);
		await expect(backend.backlinks("ai/n.md")).rejects.toMatchObject({ kind: "obsidian-not-running" });
		expect(calls).toHaveLength(1);
	});

	it("waits while Obsidian is starting, then answers", async () => {
		const { backend, calls } = backendWith(sequence(NOT_RUNNING, NOT_RUNNING, answer("No backlinks found.\n")), [], true);
		expect(await backend.backlinks("ai/n.md")).toEqual([]);
		expect(calls).toHaveLength(3);
	});

	it("says to restart Obsidian when its process runs and the client never finds it", async () => {
		const { backend } = backendWith(sequence(NOT_RUNNING), [], true);
		await expect(backend.backlinks("ai/n.md")).rejects.toMatchObject({
			kind: "cli-unreachable", message: expect.stringMatching(/Obsidian is running.*restart Obsidian/),
		});
	});

	it("does the same for a write, which never ran", async () => {
		const { backend } = backendWith(sequence(NOT_RUNNING), [], true);
		await expect(backend.applyNote("ai/n.md", "a", "b")).rejects.toMatchObject({ kind: "cli-unreachable" });
	});
});

describe("ObsidianCliBackend: moves", () => {
	/**
	 * Plays Obsidian for `MOVE`, `MOVE_STATE` and `LINK_SETTING`. `onMove` returns the
	 * envelope to write (null for none) and how the client ends; `later` writes an
	 * envelope after the client has gone, as Obsidian does when a killed client's move
	 * finishes.
	 */
	const moveRunner = (
		state: { fromExists: boolean; toExists: boolean },
		onMove: () => { envelope: unknown | null; result?: CliResult; later?: { envelope: unknown; afterMs: number } },
	): CliRunner => async (_bin, argv) => {
		const args = snippetArgs(argv);
		const code = argv.find((a) => a.startsWith("code=")) ?? "";
		if (code.includes("renameFile")) {
			const { envelope, result, later } = onMove();
			if (envelope !== null) await fs.writeFile(args["out"] as string, JSON.stringify(envelope));
			if (later) setTimeout(() => void fs.writeFile(args["out"] as string, JSON.stringify(later.envelope)), later.afterMs);
			return result ?? (envelope === null ? answer("", { code: null, killed: "timeout" }) : answer("=> done\n"));
		}
		if (code.includes("fromExists: at(A.from)")) {
			await fs.writeFile(args["out"] as string, JSON.stringify({ ok: true, value: state }));
			return answer("=> done\n");
		}
		if (code.includes("getConfig('alwaysUpdateLinks') === true })")) {
			await fs.writeFile(args["out"] as string, JSON.stringify({ ok: true, value: false }));
			return answer("=> done\n");
		}
		throw new Error("unexpected snippet");
	};

	const moveBackend = (run: CliRunner, log: string[] = []) => {
		const calls: string[] = [];
		const backend = new ObsidianCliBackend({
			appRunning: async () => false, bin: "/opt/obsidian-cli", vault: "my-vault", tmpDir,
			loadingRetryMs: 400, loadingRetryIntervalMs: 5, moveTimeoutMs: 300, movePollMs: 10,
			log: (m) => log.push(m),
			run: (bin, argv, options) => {
				const code = argv.find((a) => a.startsWith("code=")) ?? "";
				calls.push(code.includes("renameFile") ? "move" : code.includes("fromExists: at(A.from)") ? "state" : "other");
				return run(bin, argv, options);
			},
		});
		return { backend, calls };
	};

	it("maps a confirmed move, passing the two paths as a JSON literal and no content", async () => {
		const log: string[] = [];
		let argv: readonly string[] = [];
		const { backend } = moveBackend(async (bin, a, o) => {
			argv = a;
			return moveRunner({ fromExists: false, toExists: true }, () => ({
				envelope: { ok: true, rewritten: ["ai/Index.md"], unchanged: ["board.canvas"], alsoModified: ["x.md"] },
			}))(bin, a, o);
		}, log);
		expect(await backend.moveNote("ai/Plan.md", "ai/Road map.md")).toEqual({
			status: "moved", rewritten: ["ai/Index.md"], unchanged: ["board.canvas"],
		});
		expect(snippetArgs(argv)).toMatchObject({ from: "ai/Plan.md", to: "ai/Road map.md" });
		expect(log).toEqual([expect.stringMatching(/also saw changes to 1 other file/)]);
		expect(await leftovers()).toEqual([]);
	});

	it("maps each refusal", async () => {
		const refusal = (envelope: unknown) => moveBackend(moveRunner({ fromExists: true, toExists: false }, () => ({ envelope }))).backend.moveNote("a.md", "b.md");
		expect(await refusal({ ok: false, error: "links-setting-off" })).toEqual({ status: "links-setting-off" });
		expect(await refusal({ ok: false, error: "not-found" })).toEqual({ status: "not-found" });
		expect(await refusal({ ok: false, error: "same-path" })).toEqual({ status: "same-path" });
		expect(await refusal({ ok: false, error: "case-only" })).toEqual({ status: "case-only" });
		expect(await refusal({ ok: false, error: "exists", path: "B.md" })).toEqual({ status: "exists", path: "B.md" });
		await expect(refusal({ ok: false, error: "rename-failed", message: "EACCES", fromExists: true, toExists: false })).rejects.toMatchObject({
			kind: "cli-error", message: "Obsidian could not move a.md: EACCES. Nothing was moved.",
		});
		await expect(refusal({ ok: false, error: "rename-failed", message: "boom", fromExists: false, toExists: true })).rejects.toMatchObject({
			kind: "move-unknown",
			message: "Obsidian reported an error while moving a.md to b.md (boom). Now there is no note at a.md and there is a note at b.md. Check the note and the links to it before you try again.",
		});
	});

	it("waits for a result file that arrives after the client has gone", async () => {
		const { backend, calls } = moveBackend(moveRunner({ fromExists: true, toExists: false }, () => ({
			envelope: null, later: { envelope: { ok: true, rewritten: [], unchanged: [] }, afterMs: 60 },
		})));
		expect(await backend.moveNote("a.md", "b.md")).toEqual({ status: "moved", rewritten: [], unchanged: [] });
		expect(calls).toEqual(["move"]);
	});

	it("settles a move with no result from the two paths, and never sends it again", async () => {
		const moved = moveBackend(moveRunner({ fromExists: false, toExists: true }, () => ({ envelope: null })));
		expect(await moved.backend.moveNote("a.md", "b.md")).toEqual({ status: "moved", rewritten: null, unchanged: [] });
		expect(moved.calls).toEqual(["move", "state"]);

		const notMoved = moveBackend(moveRunner({ fromExists: true, toExists: false }, () => ({ envelope: null })));
		await expect(notMoved.backend.moveNote("a.md", "b.md")).rejects.toMatchObject({
			kind: "eval-failed", message: "Obsidian did not confirm the move of a.md, and the note is still there: nothing was moved. Try again.",
		});
		expect(notMoved.calls).toEqual(["move", "state"]);

		const both = moveBackend(moveRunner({ fromExists: true, toExists: true }, () => ({ envelope: null })));
		await expect(both.backend.moveNote("a.md", "b.md")).rejects.toMatchObject({
			kind: "move-unknown",
			message: "Obsidian did not confirm the move of a.md to b.md. Now there is a note at a.md and there is a note at b.md. Look at both before you try again.",
		});
		expect(both.calls).toEqual(["move", "state"]);
	});

	it("settles from the paths after a snippet exception too", async () => {
		const { backend, calls } = moveBackend(moveRunner({ fromExists: false, toExists: true }, () => ({
			envelope: { ok: false, error: "exception", message: "x" },
		})));
		expect(await backend.moveNote("a.md", "b.md")).toEqual({ status: "moved", rewritten: null, unchanged: [] });
		expect(calls).toEqual(["move", "state"]);
	});

	it("sends the move again only after an answer that means it never ran", async () => {
		let n = 0;
		const { backend, calls } = moveBackend(moveRunner({ fromExists: true, toExists: false }, () =>
			n++ === 0 ? { envelope: null, result: LOADING } : { envelope: { ok: true, rewritten: [], unchanged: [] } },
		));
		expect(await backend.moveNote("a.md", "b.md")).toEqual({ status: "moved", rewritten: [], unchanged: [] });
		expect(calls).toEqual(["move", "move"]);
	});

	it("reads the link setting", async () => {
		const { backend } = moveBackend(moveRunner({ fromExists: true, toExists: false }, () => ({ envelope: null })));
		expect(await backend.linkUpdatesOn()).toBe(false);
	});
});
