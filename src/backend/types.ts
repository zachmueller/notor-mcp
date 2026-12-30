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

/**
 * What the guarded compare-and-swap did. Nothing was written unless `status` is
 * `applied`.
 */
export type ApplyResult =
	| {
			status: "applied";
			/** An open view of the note had no boolean `view.dirty`, so its buffer decided. */
			dirtyFlagMissing: boolean;
	  }
	/** The note on disk no longer equals the base the edit was computed from. */
	| { status: "stale"; dirtyFlagMissing: boolean }
	/**
	 * An open editor has unsaved typing that the edit would land on: the lines the edit
	 * replaces overlap or touch the typed lines (`overlap`), or the note has CRLF line
	 * endings and has unsaved typing anywhere (`crlf`).
	 */
	| { status: "open-and-dirty"; reason: "overlap" | "crlf"; dirtyFlagMissing: boolean }
	/** The index has no note at that exact path. */
	| { status: "not-found" };

/** What a create did. Nothing was written unless `status` is `created`. */
export type CreateResult =
	| { status: "created" }
	/** A file or folder already exists at the path, ignoring case. */
	| { status: "exists"; path: string };

/**
 * What a move did. Nothing was moved unless `status` is `moved`.
 *
 * A move runs in Obsidian, not in the CLI client, and is all or nothing: the note and
 * every link to it, or neither (spike 08). When Obsidian left no result, the backend
 * settles the outcome from the two paths and never runs the move again: then
 * `rewritten` is null, because which links were rewritten is not known.
 */
export type MoveResult =
	| {
			status: "moved";
			/** Files whose text Obsidian changed to follow the move, or null when not known. */
			rewritten: string[] | null;
			/**
			 * Files that linked to the note and were not changed by the time the move returned
			 * (a move that keeps the name changes no shortest-path link). A canvas is saved
			 * again during the rename, so it is usually in `rewritten`, but it gets the new
			 * path only about half a second after the move returns (spike 08).
			 */
			unchanged: string[];
	  }
	/** Obsidian's "Automatically update internal links" is off. A move would open a dialog. */
	| { status: "links-setting-off" }
	/** The index has no note at that exact path. */
	| { status: "not-found" }
	/** The destination is the source. */
	| { status: "same-path" }
	/** The destination differs from the source only in case: Obsidian refuses that rename. */
	| { status: "case-only" }
	/** A file or folder exists at the destination, ignoring case. */
	| { status: "exists"; path: string };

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

	/**
	 * Replace a note's text with `next`, only if it still equals `base` exactly and no
	 * open editor has unsaved typing where the edit lands. The one write path for every
	 * change to an existing note. `path` must be the indexed path.
	 */
	applyNote(path: string, base: string, next: string): Promise<ApplyResult>;

	/**
	 * Create a note that must not exist yet, with any missing parent folders. A path
	 * that exists in another case counts as existing.
	 */
	createNote(path: string, content: string): Promise<CreateResult>;

	/**
	 * Move or rename a note with Obsidian's own rename, which rewrites every link to it
	 * across the vault. `from` must be the indexed path; `to` is used exactly as given
	 * (a full path ending in `.md`), and its missing folders are created. Checks the
	 * link setting in the app right before the rename.
	 */
	moveNote(from: string, to: string): Promise<MoveResult>;

	/** Whether Obsidian's "Automatically update internal links" is on. */
	linkUpdatesOn(): Promise<boolean>;
}

export type BackendErrorKind =
	/** The CLI client could not reach Obsidian (stderr, exit code 1), and its process is not running. */
	| "obsidian-not-running"
	/** The same answer from the client, while Obsidian's process is running: its socket is gone. */
	| "cli-unreachable"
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
	/**
	 * A write was sent and Obsidian did not confirm it, and reading the note again
	 * could not settle whether it happened.
	 */
	| "write-unknown"
	/**
	 * A move was sent, Obsidian did not confirm it, and the two paths do not say
	 * whether it happened (both there, or neither).
	 */
	| "move-unknown"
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
	"obsidian-not-running", "cli-unreachable", "cli-not-enabled", "vault-unknown", "vault-loading",
];
