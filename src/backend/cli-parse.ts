// Turning raw CLI output into data or a `BackendError`.
//
// The CLI reports almost every failure in-band: on stdout, with exit code 0, and not
// always as an `Error:` line (spikes 01 and 10). So nothing here looks at the exit code
// except for the one failure that is not in-band, "Obsidian is not running".
//
// Two layers:
//   1. `classifyResult` recognises the answers any command can get: not running, CLI
//      not enabled, unknown vault, vault still loading, nothing at all.
//   2. One parser per command for its own sentences and its data.

import { BackendError, type SearchHit } from "./types.js";
import type { CliResult } from "./cli-runner.js";

export const NOT_RUNNING_MESSAGE =
	"Obsidian is not running, so the vault cannot be reached. Start Obsidian and try again. " +
	"notor-mcp does not fall back to reading the vault's files directly.";

export const NOT_ENABLED_MESSAGE =
	"Obsidian's command line interface is switched off. Turn it on in Obsidian under " +
	"Settings > General > Command line interface, then try again.";

export const vaultUnknownMessage = (vault: string) =>
	`Obsidian does not know a vault named "${vault}". Check "vault" in the notor-mcp config: ` +
	"it must be the vault's name as Obsidian shows it.";

export const VAULT_LOADING_MESSAGE =
	"The vault is still loading in Obsidian. Try again in a few seconds.";

const NOT_RUNNING = /unable to find Obsidian/i;
const NOT_ENABLED_PREFIX = "Command line interface is not enabled";
const VAULT_NOT_FOUND = "Vault not found.";
const COMMAND_NOT_FOUND = /^Error: Command "[^"]*" not found/;
const ERROR_PREFIX = "Error: ";

const isOneLine = (text: string) => !text.includes("\n");

/** The first line of `text`, cut to a length that is safe to show. */
function firstLine(text: string, max = 300): string {
	const line = text.split("\n", 1)[0] ?? "";
	return line.length > max ? `${line.slice(0, max)}…` : line;
}

export interface ClassifyOptions {
	/** Command name, for messages. */
	command: string;
	vault: string;
	/** True for a command that prints something on every successful call. */
	alwaysPrints: boolean;
}

/**
 * Recognise the answers that are not about the command itself. Returns stdout when the
 * call got through, and throws a `BackendError` otherwise.
 *
 * `vault-loading` is thrown for `Error: Command "…" not found`. Every command the
 * backend sends exists, so that answer means the vault's part of the CLI is not
 * registered yet (spike 10). The caller retries it for a few seconds.
 */
export function classifyResult(result: CliResult, options: ClassifyOptions): string {
	const { command, vault, alwaysPrints } = options;

	// The one failure that is not in-band: stderr and a non-zero exit code.
	if (result.code !== null && result.code !== 0) {
		if (NOT_RUNNING.test(result.stderr)) throw new BackendError("obsidian-not-running", NOT_RUNNING_MESSAGE);
		if (result.stdout.trim() === "") {
			throw new BackendError(
				"unexpected-output",
				`The Obsidian CLI failed on "${command}" with exit code ${result.code}: ${firstLine(result.stderr.trim()) || "no message"}`,
			);
		}
	}

	const text = result.stdout.trim();
	// Each of these is the whole answer, on one line. Requiring that keeps a listing
	// whose first entry happens to start the same way from being misread.
	if (isOneLine(text)) {
		if (text.startsWith(NOT_ENABLED_PREFIX)) throw new BackendError("cli-not-enabled", NOT_ENABLED_MESSAGE);
		if (text === VAULT_NOT_FOUND) throw new BackendError("vault-unknown", vaultUnknownMessage(vault));
		if (COMMAND_NOT_FOUND.test(text)) throw new BackendError("vault-loading", VAULT_LOADING_MESSAGE);
	}

	if (text === "") {
		if (result.killed === "timeout") {
			throw new BackendError("timeout", `Obsidian did not answer "${command}" in time. Try again.`);
		}
		// A dropped connection looks like this: no output, exit code 0 (spike 10).
		if (alwaysPrints) {
			throw new BackendError(
				"empty-answer",
				`Obsidian returned an empty answer to "${command}", which should always print something. ` +
					"The connection may have dropped. Try again.",
			);
		}
	}
	return result.stdout;
}

/** The message of a one-line `Error: …` answer, or null. */
function errorLine(stdout: string): string | null {
	const text = stdout.trim();
	return text.startsWith(ERROR_PREFIX) && isOneLine(text) ? text.slice(ERROR_PREFIX.length) : null;
}

const NOT_FOUND_ERROR = /^(File|Folder) ".*" not found\.?$/;

/** Throw for a one-line `Error: …` answer. `not found` gets its own kind. */
function throwOnErrorLine(stdout: string, command: string): void {
	const message = errorLine(stdout);
	if (message === null) return;
	if (NOT_FOUND_ERROR.test(message)) throw new BackendError("not-found", message);
	throw new BackendError("cli-error", `Obsidian refused "${command}": ${firstLine(message)}`);
}

/**
 * Parse JSON output. Output that does not parse was cut short (a killed client) or is
 * something this parser has never seen. Either way it is a failure, and the raw text is
 * not passed on: it can hold note text.
 */
function parseJson(stdout: string, result: Pick<CliResult, "killed">, command: string): unknown {
	try {
		return JSON.parse(stdout);
	} catch {
		if (result.killed === "timeout") {
			throw new BackendError("timeout", `Obsidian did not finish answering "${command}" in time. Try again.`);
		}
		throw new BackendError(
			"unexpected-output",
			`Obsidian's answer to "${command}" was not the expected JSON (${stdout.length} characters).`,
		);
	}
}

const unexpectedShape = (command: string) =>
	new BackendError("unexpected-output", `Obsidian's answer to "${command}" did not have the expected shape.`);

/** `vault info=name` and `vault info=path`: one line holding the value. */
export function parseVaultInfo(stdout: string): string {
	throwOnErrorLine(stdout, "vault");
	const text = stdout.trim();
	if (!isOneLine(text)) throw unexpectedShape("vault");
	return text;
}

/**
 * A listing with one path per line (`files`, `folders`).
 *
 * A complete listing ends in a newline, so one that does not was cut short. A listing
 * of exactly one entry whose name starts with `Error: ` is read as an error. That
 * cannot be told apart from the CLI's own error line, and it fails safe.
 */
function parseLines(stdout: string, result: Pick<CliResult, "killed">, command: string): string[] {
	throwOnErrorLine(stdout, command);
	if (stdout === "") return [];
	if (!stdout.endsWith("\n") || result.killed === "timeout") {
		throw new BackendError("timeout", `Obsidian did not finish answering "${command}" in time. Try again.`);
	}
	return stdout.split("\n").filter((line) => line !== "");
}

/**
 * `files folder=…`: every file below the folder. A missing folder prints nothing, the
 * same as an empty one, so this cannot tell them apart. `folders` can.
 */
export function parseFiles(stdout: string, result: Pick<CliResult, "killed">): string[] {
	return parseLines(stdout, result, "files");
}

/**
 * `folders folder=…`: the folder itself and every folder below it, or null when the
 * folder does not exist. The vault root is listed as `/`. Both are left out of the
 * result.
 */
export function parseFolders(stdout: string, result: Pick<CliResult, "killed">, folder: string): string[] | null {
	let lines: string[];
	try {
		lines = parseLines(stdout, result, "folders");
	} catch (e) {
		if (e instanceof BackendError && e.kind === "not-found") return null;
		throw e;
	}
	return lines.filter((line) => line !== "/" && line !== folder);
}

/**
 * `search:context query=… format=json`: `[{file, matches: [{line, text}]}]`, or the
 * sentence `No matches found.` (also for a folder that does not exist).
 */
export function parseSearch(stdout: string, result: Pick<CliResult, "killed">): SearchHit[] {
	const text = stdout.trim();
	if (text === "No matches found.") return [];
	const message = errorLine(stdout);
	if (message !== null && message.startsWith("Failed to parse regular expression")) {
		// "Failed to parse regular expression. Invalid regular expression: /x(/: Unterminated group"
		const detail = message.replace(/^Failed to parse regular expression\.?\s*/, "");
		throw new BackendError("invalid-query", `Invalid search pattern. ${firstLine(detail)}`);
	}
	throwOnErrorLine(stdout, "search:context");

	const data = parseJson(stdout, result, "search:context");
	if (!Array.isArray(data)) throw unexpectedShape("search:context");
	return data.map((hit: unknown): SearchHit => {
		if (typeof hit !== "object" || hit === null) throw unexpectedShape("search:context");
		const { file, matches } = hit as { file?: unknown; matches?: unknown };
		if (typeof file !== "string" || !Array.isArray(matches)) throw unexpectedShape("search:context");
		return {
			file,
			matches: matches.map((m: unknown) => {
				const { line, text: lineText } = (m ?? {}) as { line?: unknown; text?: unknown };
				if (typeof line !== "number" || typeof lineText !== "string") throw unexpectedShape("search:context");
				return { line, text: lineText };
			}),
		};
	});
}

/**
 * `backlinks path=… format=json`: `[{file}]`, or the sentence `No backlinks found.`.
 * A missing note is `Error: File "…" not found.`.
 */
export function parseBacklinks(stdout: string, result: Pick<CliResult, "killed">): string[] {
	if (stdout.trim() === "No backlinks found.") return [];
	throwOnErrorLine(stdout, "backlinks");
	const data = parseJson(stdout, result, "backlinks");
	if (!Array.isArray(data)) throw unexpectedShape("backlinks");
	return data.map((row: unknown) => {
		const file = (row as { file?: unknown } | null)?.file;
		if (typeof file !== "string") throw unexpectedShape("backlinks");
		return file;
	});
}

/**
 * `properties path=… format=json`: an object, or the sentence `No frontmatter found.`
 * (returned as null). A missing note is `Error: File "…" not found.`.
 */
export function parseProperties(stdout: string, result: Pick<CliResult, "killed">): Record<string, unknown> | null {
	if (stdout.trim() === "No frontmatter found.") return null;
	throwOnErrorLine(stdout, "properties");
	const data = parseJson(stdout, result, "properties");
	if (typeof data !== "object" || data === null || Array.isArray(data)) throw unexpectedShape("properties");
	return data as Record<string, unknown>;
}

/**
 * For an `eval` call that left no result file: say why, when the answer is one of the
 * sentences any command can get. Returns normally when it is none of them.
 *
 * This looks at `eval` stdout only to recognise those whole-output sentences, which
 * mean the snippet never ran. Nothing from that stdout is ever passed on.
 */
export function classifyEvalWithoutResult(result: CliResult, vault: string): void {
	classifyResult(result, { command: "eval", vault, alwaysPrints: true });
}
