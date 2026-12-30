// What this session has seen of each note, so that `write_note` never replaces text the
// model has not read.
//
// Notor keeps the same record (src/chat/stale-tracker.ts) and refuses a write when the
// note has changed since it was last read. notor-mcp is stricter in two ways (as built
// in step 4, to confirm): an overwrite of a note that was never read is refused too,
// and the comparison is of the whole text, so a change to the frontmatter alone also
// counts.
//
// Keys are vault paths in the indexed case. The record lives as long as the server
// process, which is as long as the session.

export class ReadTracker {
	private readonly seen = new Map<string, string>();

	/** `read_note` returned (part of) this text. */
	record(path: string, content: string): void {
		this.seen.set(path, content);
	}

	/** Forget what the session saw of a note, after its staged edits were discarded. */
	forget(path: string): void {
		this.seen.delete(path);
	}

	/** The text last read or written through this session, or undefined. */
	get(path: string): string | undefined {
		return this.seen.get(path);
	}

	/** The note moved: what the session saw of it now belongs to the new path. */
	move(from: string, to: string): void {
		const seen = this.seen.get(from);
		this.seen.delete(from);
		if (seen !== undefined) this.seen.set(to, seen);
	}

	/**
	 * A write changed the note from `base` to `next`. The session knows the result only
	 * if it knew the note as it was: if what it last saw differs from `base`, someone
	 * else changed the note in the meantime, and the old record stays, so that a later
	 * overwrite is refused until the note is read again.
	 */
	afterWrite(path: string, base: string | null, next: string): void {
		if (base === null || this.seen.get(path) === base) this.seen.set(path, next);
	}
}
