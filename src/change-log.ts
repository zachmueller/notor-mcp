// The change log: one JSONL line per applied write, outside the vault (design note,
// "Change log, no git commits"). Default `~/.notor-mcp/changes.jsonl`.
//
// Each line has the time, the session, the tool, the path, the SHA-256 of the note
// before and after (`null` before a create), the review it came from (`null` for an
// immediate write), and a unified diff. Each line is written with one append call, so
// concurrent sessions and review processes do not interleave. The file holds note
// text, so it is created with mode 0600.
//
// A move is one line of its own (decided 2026-12-30): the old and the new path, the
// moved note's hash (a move doesn't change its text), the files whose links Obsidian
// rewrote (`null` when that is not known), and the real location of any of them that
// lives outside the vault, under a symlinked folder. No diffs of the rewrites: Obsidian
// makes them, and git and File Recovery cover them. An alias added after the move is
// an ordinary line of its own.

import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { createTwoFilesPatch } from "diff";

export interface ChangeEntry {
	tool: string;
	/** Vault-relative path, in the indexed case. */
	path: string;
	/** The note before the write, or null for a create. */
	before: string | null;
	after: string;
	/** The review whose Confirm applied it, or absent for an immediate write. */
	reviewId?: string;
}

/** A move or rename. */
export interface MoveEntry {
	kind: "move";
	tool: string;
	/** The note's path before the move. */
	path: string;
	newPath: string;
	/** The note's text, which the move does not change; null when it could not be read as text. */
	content: string | null;
	/** Files whose links Obsidian rewrote, or null when not known. */
	rewritten: string[] | null;
	/** Vault path → real location, for rewritten files that live outside the vault. */
	realPaths: Record<string, string>;
	reviewId?: string;
}

export interface ChangeLog {
	append(entry: ChangeEntry | MoveEntry): Promise<void>;
}

export const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/** The line that goes into the log for one write, without the trailing newline. */
export function changeLine(entry: ChangeEntry | MoveEntry, session: string, time: Date): string {
	if ("kind" in entry) {
		return JSON.stringify({
			time: time.toISOString(),
			session,
			tool: entry.tool,
			path: entry.path,
			newPath: entry.newPath,
			hash: entry.content === null ? null : sha256(entry.content),
			rewritten: entry.rewritten,
			realPaths: entry.realPaths,
			reviewId: entry.reviewId ?? null,
		});
	}
	const diff = createTwoFilesPatch(
		entry.before === null ? "/dev/null" : `a/${entry.path}`,
		`b/${entry.path}`,
		entry.before ?? "",
		entry.after,
		undefined,
		undefined,
		{ context: 3 },
	);
	return JSON.stringify({
		time: time.toISOString(),
		session,
		tool: entry.tool,
		path: entry.path,
		beforeHash: entry.before === null ? null : sha256(entry.before),
		afterHash: sha256(entry.after),
		reviewId: entry.reviewId ?? null,
		diff,
	});
}

export class FileChangeLog implements ChangeLog {
	constructor(
		private readonly file: string,
		private readonly session: string,
		private readonly now: () => Date = () => new Date(),
	) {}

	async append(entry: ChangeEntry | MoveEntry): Promise<void> {
		const line = `${changeLine(entry, this.session, this.now())}\n`;
		await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
		await fs.appendFile(this.file, line, { encoding: "utf8", mode: 0o600 });
	}
}

/** A change log in memory, for tests. */
export class MemoryChangeLog implements ChangeLog {
	readonly entries: Array<ChangeEntry | MoveEntry> = [];
	/** Set to make the next append fail. */
	failNext: Error | null = null;

	async append(entry: ChangeEntry | MoveEntry): Promise<void> {
		const failure = this.failNext;
		this.failNext = null;
		if (failure) throw failure;
		this.entries.push(entry);
	}
}
