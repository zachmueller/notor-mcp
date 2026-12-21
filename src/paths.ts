// Lexical path handling: turning what a tool was given into one canonical
// vault-relative path, and matching that path against configured prefixes.
//
// This file does everything that needs no vault. The steps that do (name resolution,
// symlinks, the indexed case) are in `gate.ts`. See "Path normalisation" in the design
// note for the full list of rules.
//
// The segment-boundary prefix match follows Notor's `vaultPathMatchesPrefix`
// (src/tool-config/path-enforcer.ts), with case folding and NFC added.

/** Why a path was refused before any lookup. */
export type LexicalRefusal =
	| "empty"
	| "invalid-characters"
	| "absolute"
	| "parent-segment"
	| "dot-segment";

export type Canonical =
	| {
			ok: true;
			/** Canonical vault-relative path. For a note it ends in `.md`. `""` is the vault root. */
			path: string;
			/** The same path before `.md` was appended. Equal to `path` when nothing was appended. */
			bare: string;
	  }
	| { ok: false; reason: LexicalRefusal; message: string };

/**
 * Form used for every comparison. APFS treats NFC and NFD names as one file and, on the
 * default volume format, ignores case, so `AI/x.md` and `ai/x.md` are the same note.
 */
export function fold(s: string): string {
	return s.normalize("NFC").toLowerCase();
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const WINDOWS_DRIVE = /^[A-Za-z]:\//;

const hasMarkdownExtension = (p: string) => p.toLowerCase().endsWith(".md");

/**
 * Canonicalise a path as far as the text alone allows.
 *
 * - backslashes become `/`, the result is NFC, empty and `.` segments are dropped
 * - an absolute path, a `..` segment, or a dot-prefixed segment is refused
 * - a note path gets `.md` unless it already ends in it
 *
 * `..` is refused outright instead of being collapsed: a path that needs it was not
 * written as a vault-relative path in the first place.
 */
export function canonicalise(input: string, kind: "note" | "folder"): Canonical {
	const refuse = (reason: LexicalRefusal, message: string): Canonical => ({ ok: false, reason, message });
	const shown = JSON.stringify(input);

	if (CONTROL_CHARS.test(input)) {
		return refuse("invalid-characters", `Path ${shown} contains a control character.`);
	}
	const text = input.trim().replace(/\\/g, "/").normalize("NFC");
	if (text.startsWith("/") || text === "~" || text.startsWith("~/") || WINDOWS_DRIVE.test(text)) {
		return refuse(
			"absolute",
			`Path ${shown} is absolute. Use a path relative to the vault root, such as "folder/Note.md".`,
		);
	}

	const segments: string[] = [];
	for (const segment of text.split("/")) {
		if (segment === "" || segment === ".") continue;
		if (segment === "..") {
			return refuse("parent-segment", `Path ${shown} contains "..". Use a path relative to the vault root.`);
		}
		if (segment.startsWith(".")) {
			return refuse(
				"dot-segment",
				`Path ${shown} has a segment that starts with a dot ("${segment}"). Obsidian does not index such files, and notor-mcp does not touch them.`,
			);
		}
		segments.push(segment);
	}

	const bare = segments.join("/");
	if (kind === "folder") return { ok: true, path: bare, bare };
	if (bare === "") return refuse("empty", "The path is empty. Give the note's path relative to the vault root.");
	return { ok: true, path: hasMarkdownExtension(bare) ? bare : `${bare}.md`, bare };
}

/** A configured prefix, normalised once so that matching is a segment comparison. */
export interface Prefix {
	/** As it is shown in messages: NFC, no leading slash, one trailing slash. */
	display: string;
	/** Folded segments. */
	segments: readonly string[];
}

/**
 * Normalise a prefix from the config (`"ai/"`, `"shared"`, `"ai/project/"`).
 * Throws with a plain message when it cannot be a vault-relative folder.
 */
export function parsePrefix(raw: string): Prefix {
	const c = canonicalise(raw, "folder");
	if (!c.ok) {
		// A dot-prefixed folder can never match anything the gate lets through, but it
		// is harmless in a list, so only the other refusals are errors.
		if (c.reason !== "dot-segment") throw new Error(c.message);
		const text = raw.trim().replace(/\\/g, "/").normalize("NFC");
		const segments = text.split("/").filter((s) => s !== "" && s !== ".");
		return { display: `${segments.join("/")}/`, segments: segments.map(fold) };
	}
	if (c.path === "") {
		throw new Error(`Path ${JSON.stringify(raw)} names the vault root. Give a folder inside the vault.`);
	}
	return { display: `${c.path}/`, segments: c.path.split("/").map(fold) };
}

/**
 * The first prefix that `path` is under, or null. A prefix matches whole path segments,
 * so `ai/` matches `ai/x.md` and `ai` itself, but not `ai-old/x.md`. Case and Unicode
 * form are ignored.
 */
export function matchPrefix(path: string, prefixes: readonly Prefix[]): Prefix | null {
	if (prefixes.length === 0) return null;
	const segments = fold(path).split("/");
	for (const prefix of prefixes) {
		if (prefix.segments.length > segments.length) continue;
		if (prefix.segments.every((s, i) => s === segments[i])) return prefix;
	}
	return null;
}

/** Parent folder of a vault-relative path. `""` for a top-level entry. */
export function parentOf(path: string): string {
	const i = path.lastIndexOf("/");
	return i < 0 ? "" : path.slice(0, i);
}
