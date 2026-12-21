// The one seam for vault access. Gate, tools, and (later) overlay, merge and review
// logic talk to a `VaultBackend` and never to Obsidian directly. The Obsidian CLI
// implementation is the only real one; the in-memory fake is what the unit tests use.
//
// Every path that crosses this interface is vault-relative, uses `/`, and has no
// leading or trailing slash. `""` is the vault root.

/** What the index holds at a path. */
export interface PathStat {
	kind: "file" | "folder" | "missing";
	/**
	 * The path in the case Obsidian has indexed. For a missing path, the longest
	 * existing ancestor is in its indexed case and the rest is as given.
	 */
	path: string;
}

export interface NoteContent {
	/** Exactly what `app.vault.adapter.read` returns: no newline added, BOM kept. */
	content: string;
	/**
	 * False when the file holds bytes that are not valid UTF-8. Such a note cannot make
	 * a round trip through a string, so it must not be edited.
	 */
	validUtf8: boolean;
}

export interface FileEntry {
	path: string;
	/** Last modified, in milliseconds since the epoch. */
	mtime: number;
	/** Size in bytes. */
	size: number;
}

export interface FolderListing {
	/** Every folder below the listed one, at any depth. The folder itself is left out. */
	folders: string[];
	/** Every file below the listed folder, at any depth, of any type. */
	files: FileEntry[];
}

export interface SearchMatch {
	/** 1-based line number. */
	line: number;
	/** The whole matching line. */
	text: string;
}

export interface SearchHit {
	file: string;
	/** One entry per match, so a line with three matches appears three times. */
	matches: SearchMatch[];
}

export interface Outlinks {
	/** Paths of the files the note links to, of any type. */
	resolved: string[];
	/** Link text that resolves to nothing. */
	unresolved: string[];
}

export interface VaultBackend {
	/** Absolute path of the vault root on disk. */
	vaultRoot(): Promise<string>;

	/** Look a path up in the index, ignoring case. */
	stat(path: string): Promise<PathStat>;

	/**
	 * Resolve a name the way a wikilink is resolved (`Note`, `folder/Note`, `pic.png`).
	 * Returns the path of the file, of any type, or null.
	 */
	resolveLinkpath(name: string): Promise<string | null>;

	/**
	 * Where a vault path really is on disk, with symlinks followed. The path does not
	 * have to exist: the part that does is resolved and the rest is appended.
	 */
	realpath(path: string): Promise<string>;

	/** A note's exact text, or null when the index has no file at that exact path. */
	readNote(path: string): Promise<NoteContent | null>;

	/** Everything below a folder, or null when there is no such folder. */
	list(folder: string): Promise<FolderListing | null>;

	/**
	 * Search note text with a regular expression, ignoring case, in a folder (`""` for
	 * the whole vault). Reflects the files on disk.
	 */
	search(pattern: string, folder: string): Promise<SearchHit[]>;

	/** A note's frontmatter as data, or null when it has none. */
	properties(path: string): Promise<Record<string, unknown> | null>;

	/** Paths of the files that link to a note. */
	backlinks(path: string): Promise<string[]>;

	/** What a note links to. */
	outlinks(path: string): Promise<Outlinks>;
}

export type BackendErrorKind =
	/** The CLI client could not reach Obsidian (stderr, exit code 1). */
	| "obsidian-not-running"
	/** Obsidian answered that its command line interface is switched off. */
	| "cli-not-enabled"
	/** Obsidian has never seen a vault with the configured name. */
	| "vault-unknown"
	/** The vault's commands are not registered yet. Retried for a few seconds first. */
	| "vault-loading"
	/** No complete answer within the time allowed. */
	| "timeout"
	/** Nothing at all from a command that always prints something. */
	| "empty-answer"
	/** Output that is neither the expected data nor a known sentence. */
	| "unexpected-output"
	/** An `Error: …` line from the CLI that has no more specific kind. */
	| "cli-error"
	/** The CLI binary could not be started. */
	| "spawn-failed"
	/** A fixed `eval` snippet left no valid result. */
	| "eval-failed"
	/** The file or folder is not in the index. */
	| "not-found"
	/** The search pattern is not a valid regular expression. */
	| "invalid-query";

/**
 * A failure of the backend. `message` is written for the model and the user: it says
 * what is wrong and what to do, and never contains raw `eval` output.
 */
export class BackendError extends Error {
	constructor(
		readonly kind: BackendErrorKind,
		message: string,
	) {
		super(message);
		this.name = "BackendError";
	}
}

/** Kinds that mean "Obsidian cannot serve this vault right now", as opposed to a bad call. */
export const UNAVAILABLE_KINDS: readonly BackendErrorKind[] = [
	"obsidian-not-running", "cli-not-enabled", "vault-unknown", "vault-loading",
];
