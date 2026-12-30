// The real `VaultBackend`: the official Obsidian CLI, plus a few fixed `eval`
// snippets where the CLI's own commands are not exact enough.
//
// What every call here does, and why (spikes 01, 02, 03, 10):
// - passes `vault=<name>`: without it the CLI picks whichever vault is focused
// - is bounded and killed with SIGKILL, never waited on (see `cli-runner.ts`)
// - is judged by its output, never by its exit code (see `cli-parse.ts`)
// - gets its `eval` answer from a result file, never from stdout
// - is retried for a few seconds while the vault answers `Command "…" not found`,
//   which is what a vault that is still loading says. That answer means the command
//   did not run, so a retry is safe for a write too.
// - for a write, never sends it a second time to find out whether the first one
//   happened: an unconfirmed write is settled by reading the note again.

import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	CLI_UNREACHABLE_MESSAGE, classifyEvalWithoutResult, classifyResult, parseBacklinks, parseProperties, parseSearch, parseVaultInfo,
} from "./cli-parse.js";
import { obsidianProcessRunning } from "./app-process.js";
import { runCli, type CliResult, type CliRunner } from "./cli-runner.js";
import { APPLY, CREATE, fillSnippet, LINK_SETTING, LIST, MOVE, MOVE_STATE, OUTLINKS, READ_NOTE, RESOLVE_LINKPATH, STAT } from "./snippets.js";
import {
	BackendError, type ApplyResult, type BackendErrorKind, type CreateResult, type FileEntry, type FolderListing,
	type MoveResult, type NoteContent, type Outlinks, type PathStat, type SearchHit, type VaultBackend,
} from "./types.js";
import { silentLog, type Logger } from "../log.js";

export interface ObsidianCliOptions {
	/** Absolute path of the CLI client. */
	bin: string;
	/** Vault name. */
	vault: string;
	/** Overall limit for one CLI call. */
	timeoutMs?: number;
	/** Quiet time after the first output before a client that has not exited is killed. */
	settleMs?: number;
	/** How long to keep retrying while the vault says it is still loading. */
	loadingRetryMs?: number;
	/** Pause between those retries. */
	loadingRetryIntervalMs?: number;
	/** Where temp files go. Never inside the vault. */
	tmpDir?: string;
	/**
	 * How long a move may take before its outcome is settled from the two paths. Fixed,
	 * not scaled by the number of backlinks: 614 of them take about 4.3 s (spike 08:
	 * about 7 ms per rewritten file; decided 2026-12-30).
	 */
	moveTimeoutMs?: number;
	/** Pause between looks for a move's result file after the client has gone. */
	movePollMs?: number;
	run?: CliRunner;
	log?: Logger;
	/** Is Obsidian's process running? Asked when the client says it cannot find Obsidian. */
	appRunning?: (bin: string) => Promise<boolean>;
}

interface Envelope {
	ok: boolean;
	error?: string;
	message?: string;
	value?: unknown;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A snippet's envelope from its result file, or null when there is none or it is not one. */
async function readEnvelope(file: string): Promise<Envelope | null> {
	try {
		const parsed: unknown = JSON.parse(await fs.readFile(file, "utf8"));
		if (typeof parsed === "object" && parsed !== null && typeof (parsed as Envelope).ok === "boolean") return parsed as Envelope;
	} catch {
		// No result file, or not JSON.
	}
	return null;
}

/**
 * Answers after which the command certainly did not run: the client never reached
 * Obsidian, or Obsidian refused it before running anything. Only these let a move be
 * sent again.
 */
const NOT_RUN: readonly BackendErrorKind[] = ["obsidian-not-running", "cli-not-enabled", "vault-unknown", "vault-loading"];

const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === "string");

/**
 * Is a path below a folder, by whole segments? The CLI's `path=` filter is applied
 * again here, so that a folder never brings in a sibling whose name only starts the
 * same way (`ai` and `ai-old`), however the CLI matches it.
 */
const below = (folder: string) => (p: string) => folder === "" || p.startsWith(`${folder}/`);

/**
 * Escape a regular expression for Obsidian's `/…/` query form: a `/` that is not
 * already escaped would end the pattern early.
 */
export function toRegexQuery(pattern: string): string {
	let out = "";
	for (let i = 0; i < pattern.length; i++) {
		const ch = pattern[i];
		if (ch === "\\" && i + 1 < pattern.length) {
			out += ch + pattern[i + 1];
			i++;
		} else if (ch === "/") {
			out += "\\/";
		} else {
			out += ch;
		}
	}
	return `/${out}/`;
}

/**
 * `fs.realpath` for a path that may not exist yet: the part that exists is resolved
 * and the rest is appended unchanged.
 */
export async function realpathAllowMissing(absolute: string): Promise<string> {
	try {
		return await fs.realpath(absolute);
	} catch (e) {
		const code = (e as NodeJS.ErrnoException).code;
		if (code !== "ENOENT" && code !== "ENOTDIR") throw e;
		const parent = path.dirname(absolute);
		if (parent === absolute) return absolute;
		return path.join(await realpathAllowMissing(parent), path.basename(absolute));
	}
}

export class ObsidianCliBackend implements VaultBackend {
	private readonly bin: string;
	private readonly vault: string;
	private readonly timeoutMs: number;
	private readonly settleMs: number;
	private readonly loadingRetryMs: number;
	private readonly loadingRetryIntervalMs: number;
	private readonly tmpDir: string;
	private readonly moveTimeoutMs: number;
	private readonly movePollMs: number;
	private readonly run: CliRunner;
	private readonly log: Logger;
	private readonly appRunning: (bin: string) => Promise<boolean>;
	private root: string | undefined;

	constructor(options: ObsidianCliOptions) {
		this.bin = options.bin;
		this.vault = options.vault;
		this.timeoutMs = options.timeoutMs ?? 30_000;
		this.settleMs = options.settleMs ?? 1_000;
		this.loadingRetryMs = options.loadingRetryMs ?? 8_000;
		this.loadingRetryIntervalMs = options.loadingRetryIntervalMs ?? 300;
		this.tmpDir = options.tmpDir ?? os.tmpdir();
		this.moveTimeoutMs = options.moveTimeoutMs ?? 30_000;
		this.movePollMs = options.movePollMs ?? 100;
		this.run = options.run ?? runCli;
		this.log = options.log ?? silentLog;
		this.appRunning = options.appRunning ?? obsidianProcessRunning;
	}

	// ── Plumbing ───────────────────────────────────────────────────────────────────

	/** One bounded CLI call. Throws `spawn-failed` when the binary cannot be started. */
	private async exec(args: readonly string[], timeoutMs = this.timeoutMs): Promise<CliResult> {
		let result: CliResult;
		try {
			result = await this.run(this.bin, [`vault=${this.vault}`, ...args], {
				timeoutMs,
				settleMs: this.settleMs,
			});
		} catch (e) {
			throw new BackendError(
				"spawn-failed",
				`Cannot run the Obsidian CLI at ${this.bin}: ${(e as Error).message}. Check "obsidianBin" in the notor-mcp config.`,
			);
		}
		if (result.killed === "settled") {
			this.log(`the CLI client did not exit after "${args[0]}" and was killed; its output was kept`);
		}
		return result;
	}

	/**
	 * Run `attempt` again while it reports that the vault is still loading, or that the
	 * client cannot find Obsidian although its process is running (a start takes about a
	 * second). Neither answer means that the command ran, so a retry is safe. If
	 * Obsidian's process is running and the client still cannot find it at the end, the
	 * socket is gone, and the error says to restart Obsidian.
	 */
	private async whileLoading<T>(attempt: () => Promise<T>): Promise<T> {
		const deadline = Date.now() + this.loadingRetryMs;
		for (;;) {
			try {
				return await attempt();
			} catch (e) {
				if (!(e instanceof BackendError)) throw e;
				if (e.kind === "obsidian-not-running") {
					if (!(await this.appRunning(this.bin))) throw e;
					if (Date.now() >= deadline) throw new BackendError("cli-unreachable", CLI_UNREACHABLE_MESSAGE);
				} else if (e.kind !== "vault-loading" || Date.now() >= deadline) {
					throw e;
				}
				await sleep(this.loadingRetryIntervalMs);
			}
		}
	}

	/** Run a CLI command and hand its output to that command's parser. */
	private command<T>(
		args: readonly string[],
		alwaysPrints: boolean,
		parse: (stdout: string, result: CliResult) => T,
	): Promise<T> {
		return this.whileLoading(async () => {
			const result = await this.exec(args);
			const stdout = classifyResult(result, { command: args[0] ?? "", vault: this.vault, alwaysPrints });
			return parse(stdout, result);
		});
	}

	/**
	 * Run a fixed snippet and read its envelope from the result file. With `content`,
	 * the snippet also writes a file of its own (`A.tmp`), which is returned as text.
	 * With `input`, that text is written to a file first and passed as `A.input`: this
	 * is how note content reaches a write snippet, never inside the code.
	 */
	private evalSnippet(
		snippet: string,
		args: Readonly<Record<string, string>>,
		content = false,
		input?: string,
	): Promise<{ envelope: Envelope; content: string | null }> {
		return this.whileLoading(async () => {
			const base = path.join(this.tmpDir, `notor-mcp-${randomBytes(8).toString("hex")}`);
			const out = `${base}.result`;
			const tmp = `${base}.content`;
			const inputFile = `${base}.input`;
			try {
				const all: Record<string, string> = { ...args, out };
				if (content) all["tmp"] = tmp;
				if (input !== undefined) {
					await fs.writeFile(inputFile, input, { encoding: "utf8", mode: 0o600, flag: "wx" });
					all["input"] = inputFile;
				}
				const code = fillSnippet(snippet, all);
				const result = await this.exec(["eval", `code=${code}`]);

				const envelope = await readEnvelope(out);
				if (envelope === null) {
					// Throws when the answer is one that any command can get.
					classifyEvalWithoutResult(result, this.vault);
					if (result.killed === "timeout") {
						throw new BackendError("timeout", "Obsidian did not answer in time. Try again.");
					}
					throw new BackendError("eval-failed", "Obsidian ran the request but returned no result. Try again.");
				}
				if (!envelope.ok && envelope.error === "exception") {
					throw new BackendError("eval-failed", `Obsidian reported an error: ${envelope.message ?? "unknown"}`);
				}
				return { envelope, content: content && envelope.ok ? await fs.readFile(tmp, "utf8") : null };
			} finally {
				await Promise.all([out, `${out}.part`, tmp, inputFile].map((file) => fs.rm(file, { force: true })));
			}
		});
	}

	/**
	 * Run a write snippet. When Obsidian leaves no envelope (the client hung and was
	 * killed, or the result file is missing), the write may or may not have happened,
	 * so `settle` reads the note again to find out. A write is never sent twice to find
	 * out (design note: "A write whose outcome is unknown is checked by reading the note
	 * again").
	 */
	private async writeSnippet<T>(
		snippet: string,
		vaultPath: string,
		input: string,
		settle: (now: NoteContent | null) => T | null,
	): Promise<{ envelope: Envelope } | { settled: T }> {
		try {
			const { envelope } = await this.evalSnippet(snippet, { path: vaultPath }, false, input);
			return { envelope };
		} catch (e) {
			if (!(e instanceof BackendError) || (e.kind !== "timeout" && e.kind !== "eval-failed")) throw e;
			let now: NoteContent | null;
			try {
				now = await this.readNote(vaultPath);
			} catch {
				throw new BackendError(
					"write-unknown",
					`Obsidian did not confirm the write to ${vaultPath}, and the note could not be read to check. Read it again before you change it.`,
				);
			}
			const settled = settle(now);
			if (settled !== null) {
				this.log(`a write to ${vaultPath} was not confirmed; reading the note again showed it ${JSON.stringify(settled)}`);
				return { settled };
			}
			throw new BackendError(
				"write-unknown",
				`Obsidian did not confirm the write to ${vaultPath}, and the note is now different from both the old and the new text. Read it again before you change it.`,
			);
		}
	}

	// ── VaultBackend ───────────────────────────────────────────────────────────────

	async vaultRoot(): Promise<string> {
		if (this.root !== undefined) return this.root;
		const root = await this.command(["vault", "info=path"], true, parseVaultInfo);
		if (!path.isAbsolute(root)) {
			throw new BackendError("unexpected-output", `Obsidian did not return the vault's folder for "${this.vault}".`);
		}
		this.root = root;
		return root;
	}

	async stat(vaultPath: string): Promise<PathStat> {
		const { envelope } = await this.evalSnippet(STAT, { path: vaultPath });
		const value = envelope.value as Partial<PathStat> | undefined;
		if (
			!envelope.ok || !value || typeof value.path !== "string" ||
			(value.kind !== "file" && value.kind !== "folder" && value.kind !== "missing")
		) {
			throw new BackendError("eval-failed", "Obsidian returned an unexpected result for a path lookup.");
		}
		return { kind: value.kind, path: value.path };
	}

	async resolveLinkpath(name: string): Promise<string | null> {
		const { envelope } = await this.evalSnippet(RESOLVE_LINKPATH, { name });
		const value = envelope.value;
		if (!envelope.ok || (value !== null && typeof value !== "string")) {
			throw new BackendError("eval-failed", "Obsidian returned an unexpected result for a name lookup.");
		}
		return value;
	}

	async realpath(vaultPath: string): Promise<string> {
		const root = await this.vaultRoot();
		return realpathAllowMissing(vaultPath === "" ? root : path.join(root, vaultPath));
	}

	async readNote(vaultPath: string): Promise<NoteContent | null> {
		const { envelope, content } = await this.evalSnippet(READ_NOTE, { path: vaultPath }, true);
		if (!envelope.ok) {
			if (envelope.error === "not-found") return null;
			throw new BackendError("eval-failed", "Obsidian returned an unexpected result for a read.");
		}
		const validUtf8 = (envelope.value as { validUtf8?: unknown } | undefined)?.validUtf8;
		if (content === null || typeof validUtf8 !== "boolean") {
			throw new BackendError("eval-failed", "Obsidian returned an unexpected result for a read.");
		}
		return { content, validUtf8 };
	}

	async list(folder: string): Promise<FolderListing | null> {
		const { envelope } = await this.evalSnippet(LIST, { path: folder });
		const unexpected = () => new BackendError("eval-failed", "Obsidian returned an unexpected result for a listing.");
		if (!envelope.ok) {
			if (envelope.error === "not-found") return null;
			throw unexpected();
		}
		const value = envelope.value as { folders?: unknown; files?: unknown } | undefined;
		if (!value || !Array.isArray(value.folders) || !Array.isArray(value.files)) throw unexpected();
		const folders = value.folders.map((f: unknown) => {
			if (typeof f !== "string") throw unexpected();
			return f;
		});
		const files = value.files.map((f: unknown): FileEntry => {
			if (!Array.isArray(f)) throw unexpected();
			const [path_, mtime, size] = f as unknown[];
			if (typeof path_ !== "string" || typeof mtime !== "number" || typeof size !== "number") throw unexpected();
			return { path: path_, mtime, size };
		});
		return { folders, files };
	}

	async search(pattern: string, folder: string): Promise<SearchHit[]> {
		// No `limit=`: the CLI's limit counts files before `excludePaths` is applied.
		const args = ["search:context", `query=${toRegexQuery(pattern)}`, "format=json"];
		if (folder !== "") args.push(`path=${folder}`);
		const hits = await this.command(args, true, parseSearch);
		const inFolder = below(folder);
		return hits.filter((hit) => inFolder(hit.file));
	}

	properties(vaultPath: string): Promise<Record<string, unknown> | null> {
		return this.command(["properties", `path=${vaultPath}`, "format=json"], true, parseProperties);
	}

	backlinks(vaultPath: string): Promise<string[]> {
		return this.command(["backlinks", `path=${vaultPath}`, "format=json"], true, parseBacklinks);
	}

	async outlinks(vaultPath: string): Promise<Outlinks> {
		const { envelope } = await this.evalSnippet(OUTLINKS, { path: vaultPath });
		if (!envelope.ok) {
			if (envelope.error === "not-found") throw new BackendError("not-found", `File "${vaultPath}" not found.`);
			throw new BackendError("eval-failed", "Obsidian returned an unexpected result for a link lookup.");
		}
		const value = envelope.value as Partial<Outlinks> | undefined;
		if (!value || !strings(value.resolved) || !strings(value.unresolved)) {
			throw new BackendError("eval-failed", "Obsidian returned an unexpected result for a link lookup.");
		}
		return { resolved: value.resolved, unresolved: value.unresolved };
	}

	async applyNote(vaultPath: string, base: string, next: string): Promise<ApplyResult> {
		const nothingWritten = new BackendError(
			"eval-failed",
			`Obsidian did not confirm the write to ${vaultPath}. The note is unchanged: nothing was written. Try again.`,
		);
		const outcome = await this.writeSnippet<ApplyResult>(APPLY, vaultPath, JSON.stringify({ base, next }), (now) => {
			if (now?.content === next) return { status: "applied", dirtyFlagMissing: false };
			if (now?.content === base) throw nothingWritten;
			return null;
		});
		if ("settled" in outcome) return outcome.settled;
		const { envelope } = outcome;
		const dirtyFlagMissing = (envelope as { dirtyFlag?: unknown }).dirtyFlag === "missing";
		if (envelope.ok) return { status: "applied", dirtyFlagMissing };
		switch (envelope.error) {
			case "stale":
				return { status: "stale", dirtyFlagMissing };
			case "not-found":
				return { status: "not-found" };
			case "open-and-dirty": {
				const reason = (envelope as { reason?: unknown }).reason;
				if (reason === "overlap" || reason === "crlf") return { status: "open-and-dirty", reason, dirtyFlagMissing };
				break;
			}
		}
		throw new BackendError("eval-failed", "Obsidian returned an unexpected result for a write.");
	}

	async createNote(vaultPath: string, content: string): Promise<CreateResult> {
		const outcome = await this.writeSnippet<CreateResult>(CREATE, vaultPath, JSON.stringify({ content }), (now) => {
			if (now === null) {
				throw new BackendError(
					"eval-failed",
					`Obsidian did not confirm the creation of ${vaultPath}, and there is no note there: nothing was written. Try again.`,
				);
			}
			return now.content === content ? { status: "created" } : { status: "exists", path: vaultPath };
		});
		if ("settled" in outcome) return outcome.settled;
		const { envelope } = outcome;
		if (envelope.ok) return { status: "created" };
		const existing = (envelope as { path?: unknown }).path;
		if (envelope.error === "exists" && typeof existing === "string") return { status: "exists", path: existing };
		throw new BackendError("eval-failed", "Obsidian returned an unexpected result for a create.");
	}
	async linkUpdatesOn(): Promise<boolean> {
		const { envelope } = await this.evalSnippet(LINK_SETTING, {});
		if (!envelope.ok || typeof envelope.value !== "boolean") {
			throw new BackendError("eval-failed", "Obsidian returned an unexpected result for the link setting.");
		}
		return envelope.value;
	}

	/**
	 * Move a note through the `MOVE` snippet. The move runs in Obsidian, so a client that
	 * hangs or is killed says nothing about the outcome, and a second run would answer
	 * "not found" if the first one worked (spike 08). So the move is sent again only
	 * after an answer that means it never ran (a loading vault, say). Otherwise the
	 * result file is awaited up to `moveTimeoutMs`, and without one the two paths decide.
	 */
	async moveNote(from: string, to: string): Promise<MoveResult> {
		const started = Date.now();
		const envelope = await this.whileLoading(() => this.sendMove(from, to, started));
		if (envelope === null) return this.settleMove(from, to);

		const unexpected = () => new BackendError("eval-failed", "Obsidian returned an unexpected result for a move.");
		const e = envelope as Envelope & Record<string, unknown>;
		if (envelope.ok) {
			if (!strings(e["rewritten"]) || !strings(e["unchanged"])) throw unexpected();
			if (strings(e["alsoModified"]) && e["alsoModified"].length > 0) {
				this.log(`while ${from} was moved, Obsidian also saw changes to ${e["alsoModified"].length} other file(s) (not counted as link rewrites)`);
			}
			return { status: "moved", rewritten: e["rewritten"], unchanged: e["unchanged"] };
		}
		switch (envelope.error) {
			case "links-setting-off":
			case "not-found":
			case "same-path":
			case "case-only":
				return { status: envelope.error };
			case "exists":
				if (typeof e["path"] === "string") return { status: "exists", path: e["path"] };
				throw unexpected();
			case "rename-failed": {
				const reason = typeof envelope.message === "string" ? envelope.message : "unknown";
				if (e["fromExists"] === true && e["toExists"] === false) {
					throw new BackendError("cli-error", `Obsidian could not move ${from}: ${reason}. Nothing was moved.`);
				}
				throw new BackendError(
					"move-unknown",
					`Obsidian reported an error while moving ${from} to ${to} (${reason}). ${this.bothPaths(from, to, e["fromExists"] === true, e["toExists"] === true)} ` +
						"Check the note and the links to it before you try again.",
				);
			}
			case "exception":
				// Thrown before or around the rename: what happened is not known from here.
				this.log(`the move snippet failed for ${from}: ${envelope.message ?? "unknown"}`);
				return this.settleMove(from, to);
		}
		throw unexpected();
	}

	/** One attempt to send a move. The envelope, or null when the outcome is unknown. */
	private async sendMove(from: string, to: string, started: number): Promise<Envelope | null> {
		const out = path.join(this.tmpDir, `notor-mcp-${randomBytes(8).toString("hex")}.result`);
		try {
			const code = fillSnippet(MOVE, { out, from, to });
			const result = await this.exec(["eval", `code=${code}`], Math.max(1_000, started + this.moveTimeoutMs - Date.now()));
			let envelope = await readEnvelope(out);
			if (envelope !== null) return envelope;
			try {
				classifyEvalWithoutResult(result, this.vault);
			} catch (e) {
				if (e instanceof BackendError && NOT_RUN.includes(e.kind)) throw e;
			}
			// The client is gone. Obsidian writes the result file itself, so it can still come.
			while (Date.now() < started + this.moveTimeoutMs) {
				await sleep(this.movePollMs);
				envelope = await readEnvelope(out);
				if (envelope !== null) return envelope;
			}
			this.log(`a move of ${from} left no result within ${this.moveTimeoutMs} ms; checking both paths`);
			return null;
		} finally {
			await Promise.all([out, `${out}.part`].map((file) => fs.rm(file, { force: true })));
		}
	}

	/** Decide an unconfirmed move from the two paths. Never sends the move again. */
	private async settleMove(from: string, to: string): Promise<MoveResult> {
		let state: { fromExists: boolean; toExists: boolean };
		try {
			const { envelope } = await this.evalSnippet(MOVE_STATE, { from, to });
			const value = envelope.value as { fromExists?: unknown; toExists?: unknown } | undefined;
			if (!envelope.ok || typeof value?.fromExists !== "boolean" || typeof value.toExists !== "boolean") throw new Error("unexpected result");
			state = { fromExists: value.fromExists, toExists: value.toExists };
		} catch {
			throw new BackendError(
				"move-unknown",
				`Obsidian did not confirm the move of ${from} to ${to}, and the two paths could not be checked. Look at both before you try again.`,
			);
		}
		if (state.fromExists && !state.toExists) {
			throw new BackendError("eval-failed", `Obsidian did not confirm the move of ${from}, and the note is still there: nothing was moved. Try again.`);
		}
		if (!state.fromExists && state.toExists) {
			this.log(`a move of ${from} to ${to} was not confirmed; both paths show that it happened`);
			return { status: "moved", rewritten: null, unchanged: [] };
		}
		throw new BackendError(
			"move-unknown",
			`Obsidian did not confirm the move of ${from} to ${to}. ${this.bothPaths(from, to, state.fromExists, state.toExists)} Look at both before you try again.`,
		);
	}

	private bothPaths(from: string, to: string, fromExists: boolean, toExists: boolean): string {
		const at = (p: string, there: boolean) => `${there ? "there is a" : "there is no"} note at ${p}`;
		return `Now ${at(from, fromExists)} and ${at(to, toExists)}.`;
	}
}
