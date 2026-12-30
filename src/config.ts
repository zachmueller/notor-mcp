// Config loading and validation. The shape is the design note's "Config sketch".
//
// The file is JSON, and `//` and `/* */` comments are allowed, because the sketch in
// the note has one. Every problem is reported as a `ConfigError` whose message names
// the file and the key, so a broken config says what to fix.

import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { canonicalise, parsePrefix, type Prefix } from "./paths.js";

export const DEFAULT_OBSIDIAN_BIN = "/Applications/Obsidian.app/Contents/MacOS/obsidian-cli";
export const DEFAULT_CONFIG_PATH = "~/.notor-mcp/config.json";
export const CONFIG_ENV = "NOTOR_MCP_CONFIG";

export interface Config {
	/** The one vault this server works on. Passed as `vault=` on every CLI call. */
	vault: string;
	/** Absolute path of the Obsidian CLI client. */
	obsidianBin: string;
	/** Folders where writes apply at once. */
	autoApprovePaths: readonly Prefix[];
	/** Folders the server acts as if do not exist. They win over `autoApprovePaths`. */
	excludePaths: readonly Prefix[];
	/** Absolute repo path → vault folders and notes that describe it. */
	repoNotes: Readonly<Record<string, readonly string[]>>;
	/** Absolute path of the JSONL change log. */
	changeLog: string;
	/** Absolute path of the folder that holds submitted reviews. */
	reviewsDir: string;
	review: { openBrowser: boolean };
}

export class ConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ConfigError";
	}
}

const KNOWN_KEYS = [
	"vault", "obsidianBin", "autoApprovePaths", "excludePaths", "repoNotes", "changeLog", "reviewsDir", "review",
] as const;

/** Expand a leading `~` to the home folder. */
export function expandHome(p: string, home: string = os.homedir()): string {
	if (p === "~") return home;
	if (p.startsWith("~/")) return path.join(home, p.slice(2));
	return p;
}

/**
 * Remove `//` and `/* *\/` comments that are outside strings. Line breaks are kept, so
 * the positions in a later JSON syntax error still point at the right line.
 */
export function stripJsonComments(text: string): string {
	let out = "";
	let i = 0;
	while (i < text.length) {
		const ch = text[i];
		const next = text[i + 1];
		if (ch === '"') {
			const start = i;
			i++;
			while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
			i++;
			out += text.slice(start, i);
		} else if (ch === "/" && next === "/") {
			while (i < text.length && text[i] !== "\n") i++;
		} else if (ch === "/" && next === "*") {
			const end = text.indexOf("*/", i + 2);
			const comment = text.slice(i, end < 0 ? text.length : end + 2);
			out += comment.replace(/[^\n]/g, "");
			i += comment.length;
		} else {
			out += ch;
			i++;
		}
	}
	return out;
}

/** Where the config file is: `--config <path>`, then `NOTOR_MCP_CONFIG`, then the default. */
export function resolveConfigPath(
	argv: readonly string[],
	env: Readonly<Record<string, string | undefined>>,
	home: string = os.homedir(),
): string {
	const i = argv.indexOf("--config");
	if (i >= 0) {
		const value = argv[i + 1];
		if (!value) throw new ConfigError("--config needs a path.");
		return path.resolve(expandHome(value, home));
	}
	const fromEnv = env[CONFIG_ENV];
	if (fromEnv) return path.resolve(expandHome(fromEnv, home));
	return expandHome(DEFAULT_CONFIG_PATH, home);
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
	typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Validate a parsed config and fill in the defaults. `source` is only used in messages.
 */
export function parseConfig(raw: unknown, source: string, home: string = os.homedir()): Config {
	const fail = (message: string): never => {
		throw new ConfigError(`${source}: ${message}`);
	};
	if (!isRecord(raw)) return fail("the config must be a JSON object.");

	for (const key of Object.keys(raw)) {
		if (!(KNOWN_KEYS as readonly string[]).includes(key)) {
			fail(`unknown key "${key}". Known keys: ${KNOWN_KEYS.join(", ")}.`);
		}
	}

	const str = (key: string, fallback?: string): string => {
		const v = raw[key];
		if (v === undefined) {
			if (fallback !== undefined) return fallback;
			return fail(`"${key}" is required.`);
		}
		if (typeof v !== "string" || v.trim() === "") return fail(`"${key}" must be a non-empty string.`);
		return v;
	};

	const prefixes = (key: string, fallback: string[]): Prefix[] => {
		const v = raw[key] ?? fallback;
		if (!Array.isArray(v)) return fail(`"${key}" must be a list of vault folders, such as ["ai/"].`);
		return v.map((item, i) => {
			if (typeof item !== "string") return fail(`"${key}[${i}]" must be a string.`);
			try {
				return parsePrefix(item);
			} catch (e) {
				return fail(`"${key}[${i}]": ${(e as Error).message}`);
			}
		});
	};

	const absolute = (key: string, fallback: string): string => {
		const v = expandHome(str(key, fallback), home);
		if (!path.isAbsolute(v)) return fail(`"${key}" must be an absolute path (a leading "~" is allowed), got "${v}".`);
		return path.normalize(v);
	};

	const vault = str("vault");
	if (/[\r\n]/.test(vault)) fail(`"vault" must be the vault's name, on one line.`);
	if (vault.includes("/")) {
		fail(`"vault" must be the vault's name as Obsidian shows it (its folder name), not a path: "${vault}".`);
	}

	const repoNotesRaw = raw["repoNotes"] ?? {};
	if (!isRecord(repoNotesRaw)) return fail(`"repoNotes" must be an object that maps a repo path to a list of vault paths.`);
	const repoNotes: Record<string, string[]> = {};
	for (const [repo, notes] of Object.entries(repoNotesRaw)) {
		const repoPath = expandHome(repo, home);
		if (!path.isAbsolute(repoPath)) fail(`"repoNotes": the key "${repo}" must be an absolute path.`);
		if (!Array.isArray(notes) || notes.some((n) => typeof n !== "string" || n.trim() === "")) {
			fail(`"repoNotes["${repo}"]" must be a list of vault paths.`);
		}
		// The gate's lexical checks, so a bad path fails at start rather than at the first
		// get_note_context (decided 2026-12-30). Whether it exists is checked at call time.
		for (const [i, n] of (notes as string[]).entries()) {
			const lexical = canonicalise(n, "folder");
			if (!lexical.ok) fail(`"repoNotes["${repo}"][${i}]": ${lexical.message}`);
		}
		repoNotes[path.normalize(repoPath)] = notes as string[];
	}

	const reviewRaw = raw["review"] ?? {};
	if (!isRecord(reviewRaw)) return fail(`"review" must be an object, such as {"openBrowser": true}.`);
	for (const key of Object.keys(reviewRaw)) {
		if (key !== "openBrowser") fail(`unknown key "review.${key}". Known keys: openBrowser.`);
	}
	const openBrowser = reviewRaw["openBrowser"] ?? true;
	if (typeof openBrowser !== "boolean") return fail(`"review.openBrowser" must be true or false.`);

	return {
		vault,
		obsidianBin: absolute("obsidianBin", DEFAULT_OBSIDIAN_BIN),
		autoApprovePaths: prefixes("autoApprovePaths", ["ai/"]),
		excludePaths: prefixes("excludePaths", []),
		repoNotes,
		changeLog: absolute("changeLog", "~/.notor-mcp/changes.jsonl"),
		reviewsDir: absolute("reviewsDir", "~/.notor-mcp/reviews"),
		review: { openBrowser },
	};
}

/** Read, parse and validate the config file. */
export async function loadConfig(file: string, home: string = os.homedir()): Promise<Config> {
	let text: string;
	try {
		text = await fs.readFile(file, "utf8");
	} catch (e) {
		const code = (e as NodeJS.ErrnoException).code;
		if (code === "ENOENT") {
			throw new ConfigError(
				`No config file at ${file}. Create it with at least {"vault": "<vault name>"}, ` +
					`or point to another file with --config <path> or ${CONFIG_ENV}.`,
			);
		}
		throw new ConfigError(`Cannot read ${file}: ${(e as Error).message}`);
	}
	let raw: unknown;
	try {
		raw = JSON.parse(stripJsonComments(text));
	} catch (e) {
		throw new ConfigError(`${file} is not valid JSON: ${(e as Error).message}`);
	}
	return parseConfig(raw, file, home);
}
