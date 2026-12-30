// Which notes pending reviews hold (design note, "Submit freezes a batch": a gated edit
// to a note in any pending review on disk is refused, from any session, so two reviews
// never fight over one note).
//
// The check reads the reviews folder on every write and every read, and a review file
// holds note text, often several MB. So each server process keeps, per file, only its
// status, vault and note paths, under the file's inode and mtime, and parses a file
// again only when those changed. A check is then one folder listing and a stat per file.
//
// Paths are compared folded (NFC, lower case), as the gate compares them: on the
// case-insensitive volume a vault lives on, `A.md` and `a.md` are one file.
//
// A file that can't be read is skipped, and logged once per version of it: its notes
// are unknown, and refusing every edit because of one damaged file would block all
// staging (decided 2026-12-30). `list_staged` and `notor-mcp review` name such files.
// A folder that can't be listed is an error, so a write is refused (fails closed).

import { promises as fs } from "node:fs";
import path from "node:path";
import type { Logger } from "../log.js";
import { fold } from "../paths.js";
import { readReview, REVIEW_ID } from "./store.js";

interface Entry {
	stamp: string;
	/** Null when the file could not be read. */
	summary: { status: string; vault: string; paths: string[] } | null;
}

/** A pending review that holds a note. */
export interface Holder {
	id: string;
	/** The note's path as the review has it. */
	path: string;
}

export class PendingNotes {
	private readonly cache = new Map<string, Entry>();

	/** The pending reviews of `vault` that hold the note at `notePath`, in id order. */
	async holders(dir: string, vault: string, notePath: string, log: Logger = () => {}): Promise<Holder[]> {
		const wanted = fold(notePath);
		const out: Holder[] = [];
		for (const [id, summary] of await this.pending(dir, vault, log)) {
			const hit = summary.find((p) => fold(p) === wanted);
			if (hit !== undefined) out.push({ id, path: hit });
		}
		return out;
	}

	/** Every pending review of `vault`, with its note paths. */
	async pending(dir: string, vault: string, log: Logger = () => {}): Promise<Map<string, string[]>> {
		let names: string[];
		try {
			names = await fs.readdir(dir);
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code === "ENOENT") return new Map();
			throw e;
		}
		const seen = new Set<string>();
		const out = new Map<string, string[]>();
		for (const name of names.sort()) {
			const id = /^(r-[0-9a-z]+)\.json$/.exec(name)?.[1];
			if (id === undefined || !REVIEW_ID.test(id)) continue;
			seen.add(id);
			const entry = await this.entry(dir, id, log);
			if (entry?.summary && entry.summary.status === "pending" && entry.summary.vault === vault) out.set(id, entry.summary.paths);
		}
		for (const id of this.cache.keys()) if (!seen.has(id)) this.cache.delete(id);
		return out;
	}

	private async entry(dir: string, id: string, log: Logger): Promise<Entry | null> {
		let stamp: string;
		try {
			const st = await fs.stat(path.join(dir, `${id}.json`));
			stamp = `${st.ino}:${st.mtimeMs}:${st.size}`;
		} catch {
			// Gone between the listing and now.
			this.cache.delete(id);
			return null;
		}
		const cached = this.cache.get(id);
		if (cached?.stamp === stamp) return cached;
		let entry: Entry;
		try {
			const review = await readReview(dir, id);
			// A proposed move holds its new path too, so no session creates a note there meanwhile.
			const paths = review?.notes.flatMap((n) => (n.move ? [n.path, n.move.to] : [n.path])) ?? [];
			entry = { stamp, summary: review && { status: review.status, vault: review.vault, paths } };
		} catch (e) {
			log(`review ${id} could not be read, so the notes it holds are not known: ${(e as Error).message}`);
			entry = { stamp, summary: null };
		}
		this.cache.set(id, entry);
		return entry;
	}
}
