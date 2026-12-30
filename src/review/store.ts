// Submitted reviews on disk: `<reviewsDir>/<id>.json`, one file per batch (design note,
// "Staging is in-memory. Submitted reviews are on disk.").
//
// A review file is self-contained: the notes' paths, base and proposed content, its
// status, and once confirmed the result per note. It outlives the session that wrote
// it, so any later process can serve, apply or read it.
//
// - Ids are `r-` and four characters from [0-9a-z] (`r-7k2f`). They are unique across
//   sessions because a new file is put in place with `link`, which fails when the name
//   is taken, and a taken name is simply drawn again.
// - Every write is atomic: the content goes to a temp file in the same folder first,
//   which is then linked (new review) or renamed (update) into place. A reader never
//   sees half a file.
// - The files hold note text, so the folder is 0700 and the files are 0600, like the
//   change log.

import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

export const REVIEW_FILE_VERSION = 1;

/** A review id as `submit_for_review` makes them. Checked before any id becomes a path. */
export const REVIEW_ID = /^r-[0-9a-z]{4,12}$/;

/** A proposed move of a note (step 7). Optional, so the file stays version 1. */
export interface ReviewMove {
	/** The new path, canonical, ending in `.md`. */
	to: string;
	/** Add the old name to the note's `aliases` after the move. */
	addAlias: boolean;
}

export interface ReviewNote {
	/** Vault path in the indexed case. */
	path: string;
	/** The note on disk when its first edit was staged, or null for a create. */
	baseContent: string | null;
	baseHash: string | null;
	proposedContent: string;
	/** A proposed move, applied after every note's edits. */
	move?: ReviewMove;
}

/**
 * Per note, what Confirm did (design note, "Review result returned to Claude is per
 * note"): `applied` as proposed, `modified` after the reviewer rejected or edited part
 * of it, `rejected` with nothing written, `failed` with a reason.
 */
export type NoteStatus = "applied" | "modified" | "rejected" | "failed";

export interface NoteResult {
	path: string;
	status: NoteStatus;
	/** Why a note failed. */
	reason?: string;
	/** For `modified`: a unified diff from the proposed text to what was written. */
	diff?: string;
	/** Something to know about a note that was written (its change-log line is missing). */
	warning?: string;
	/** The note changed on disk after staging, and the proposal was merged with it. */
	rebased?: boolean;
	/** `applied` with nothing to write: the disk already had every proposed change. */
	unchanged?: boolean;
	/** The note had only a move, no edits: no text was written. */
	moveOnly?: boolean;
	/** What happened to the note's proposed move, when it had one. */
	move?: MoveOutcome;
	/** The reviewer's comment on this note, when there is one (step 7). */
	comment?: string;
}

/** A proposed move at Confirm: its own `applied` / `rejected` / `failed`. */
export interface MoveOutcome {
	to: string;
	status: "applied" | "rejected" | "failed";
	/** Why a move failed. */
	reason?: string;
	/** How many files Obsidian rewrote the links in, or null when that is not known. */
	rewritten?: number | null;
	/** What happened to the alias, when one was asked for: "added", "already there", "not needed" or "failed: …". */
	alias?: string;
	/** Something to know about a move that happened (its change-log line is missing). */
	warning?: string;
}

export interface ReviewResult {
	confirmedAt: string;
	notes: NoteResult[];
	/** The reviewer's comment on the whole review, when there is one (step 7). */
	comment?: string;
}

/** The longest comment on one note, and on a whole review (decided 2026-12-30). */
export const NOTE_COMMENT_MAX = 2_000;
export const REVIEW_COMMENT_MAX = 4_000;

export type ReviewStatus = "pending" | "confirmed" | "discarded";

/** Who discarded a review: the page's Discard button, or `notor-mcp review --discard`. */
export interface Discarded {
	at: string;
	by: "page" | "command";
	/** The reviewer's comment on the whole review, given on the page. */
	comment?: string;
}

export interface Review {
	version: typeof REVIEW_FILE_VERSION;
	id: string;
	status: ReviewStatus;
	createdAt: string;
	/** The server process (session) that submitted it. */
	session: string;
	/** The vault the paths belong to. */
	vault: string;
	notes: ReviewNote[];
	/** Null until Confirm. A discarded review has none. */
	result: ReviewResult | null;
	/** When and how a discarded review was discarded. Only on a discarded review. */
	discarded?: Discarded;
}

export class ReviewFileError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ReviewFileError";
	}
}

const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";

/** A fresh id. Not checked against the folder: `createReview` does that. */
export function newReviewId(random: (n: number) => Buffer = randomBytes): string {
	// 252 is the largest multiple of 36 below 256: bytes above it are dropped, so every
	// character is equally likely.
	let id = "";
	while (id.length < 4) {
		for (const byte of random(8)) {
			if (byte < 252 && id.length < 4) id += ALPHABET[byte % 36];
		}
	}
	return `r-${id}`;
}

export const reviewFile = (dir: string, id: string): string => {
	if (!REVIEW_ID.test(id)) throw new ReviewFileError(`"${id}" is not a review id (they look like r-7k2f).`);
	return path.join(dir, `${id}.json`);
};

const tempName = (dir: string, id: string) => path.join(dir, `.${id}.${randomBytes(6).toString("hex")}.part`);

async function writeTemp(dir: string, id: string, review: Review): Promise<string> {
	await fs.mkdir(dir, { recursive: true, mode: 0o700 });
	const temp = tempName(dir, id);
	await fs.writeFile(temp, `${JSON.stringify(review, null, "\t")}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
	return temp;
}

/**
 * Save a new review under a fresh id and return it. `draft` is everything but the id.
 * Tries a few ids, in case one is taken.
 */
export async function createReview(
	dir: string,
	draft: Omit<Review, "id">,
	makeId: () => string = () => newReviewId(),
): Promise<Review> {
	for (let attempt = 0; attempt < 20; attempt++) {
		const review: Review = { ...draft, id: makeId() };
		const temp = await writeTemp(dir, review.id, review);
		try {
			await fs.link(temp, reviewFile(dir, review.id));
			return review;
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
		} finally {
			await fs.rm(temp, { force: true });
		}
	}
	throw new ReviewFileError(`Could not find a free review id in ${dir}.`);
}

/** Replace a review file with a new version of the same review. */
export async function saveReview(dir: string, review: Review): Promise<void> {
	const temp = await writeTemp(dir, review.id, review);
	try {
		await fs.rename(temp, reviewFile(dir, review.id));
	} finally {
		await fs.rm(temp, { force: true });
	}
}

const isString = (v: unknown): v is string => typeof v === "string";
const isStringOrNull = (v: unknown): v is string | null => v === null || typeof v === "string";

/** Read and check a review file. A missing file is null. */
export async function readReview(dir: string, id: string): Promise<Review | null> {
	const file = reviewFile(dir, id);
	let text: string;
	try {
		text = await fs.readFile(file, "utf8");
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw e;
	}
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch (e) {
		throw new ReviewFileError(`${file} is not valid JSON: ${(e as Error).message}`);
	}
	return checkReview(raw, file, id);
}

function checkReview(raw: unknown, file: string, id: string): Review {
	const bad = (what: string): never => {
		throw new ReviewFileError(`${file} is not a notor-mcp review file: ${what}.`);
	};
	if (typeof raw !== "object" || raw === null) return bad("not an object");
	const r = raw as Record<string, unknown>;
	if (r["version"] !== REVIEW_FILE_VERSION) return bad(`version ${String(r["version"])}, expected ${REVIEW_FILE_VERSION}`);
	if (r["id"] !== id) return bad(`its id is ${String(r["id"])}`);
	if (r["status"] !== "pending" && r["status"] !== "confirmed" && r["status"] !== "discarded") {
		return bad(`unknown status ${String(r["status"])}`);
	}
	if (!isString(r["createdAt"]) || !isString(r["session"]) || !isString(r["vault"])) return bad("createdAt, session or vault is missing");
	const notes = r["notes"];
	if (!Array.isArray(notes) || notes.length === 0) return bad("it has no notes");
	for (const [i, n] of notes.entries()) {
		const note = n as Record<string, unknown>;
		if (typeof n !== "object" || n === null || !isString(note["path"]) || !isStringOrNull(note["baseContent"]) ||
			!isStringOrNull(note["baseHash"]) || !isString(note["proposedContent"])) {
			bad(`note ${i + 1} is incomplete`);
		}
		const move = note["move"] as Record<string, unknown> | undefined;
		if (move !== undefined && (typeof move !== "object" || move === null || !isString(move["to"]) || typeof move["addAlias"] !== "boolean")) {
			bad(`note ${i + 1} has a malformed move`);
		}
	}
	if (r["result"] !== null && (typeof r["result"] !== "object" || !Array.isArray((r["result"] as Record<string, unknown>)["notes"]))) {
		bad("its result is malformed");
	}
	if (r["status"] === "discarded") {
		const d = r["discarded"] as Record<string, unknown> | undefined;
		if (typeof d !== "object" || d === null || !isString(d["at"]) || (d["by"] !== "page" && d["by"] !== "command")) {
			bad("it is discarded, but does not say when or how");
		}
	}
	return raw as Review;
}

/**
 * Mark a pending review discarded. Its notes are released: no gated edit is refused
 * for them any more. The file stays, with the note text, until it is pruned.
 */
export async function discardReview(
	dir: string,
	id: string,
	by: Discarded["by"],
	now: Date = new Date(),
	comment?: string,
): Promise<{ status: "discarded"; review: Review } | { status: "missing" } | { status: "not-pending"; review: Review }> {
	const review = await readReview(dir, id);
	if (review === null) return { status: "missing" };
	if (review.status !== "pending") return { status: "not-pending", review };
	const discarded: Review = { ...review, status: "discarded", discarded: { at: now.toISOString(), by, ...(comment ? { comment } : {}) } };
	await saveReview(dir, discarded);
	return { status: "discarded", review: discarded };
}

/** A review file that could not be read, while listing. */
export interface UnreadableReview {
	id: string;
	error: string;
}

/**
 * Every review in the folder, oldest first, and the files that could not be read. A
 * folder that does not exist holds none.
 */
export async function listReviews(dir: string): Promise<{ reviews: Review[]; unreadable: UnreadableReview[] }> {
	let names: string[];
	try {
		names = await fs.readdir(dir);
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return { reviews: [], unreadable: [] };
		throw e;
	}
	const reviews: Review[] = [];
	const unreadable: UnreadableReview[] = [];
	for (const name of names.sort()) {
		const m = /^(r-[0-9a-z]+)\.json$/.exec(name);
		if (!m?.[1] || !REVIEW_ID.test(m[1])) continue;
		try {
			const review = await readReview(dir, m[1]);
			if (review) reviews.push(review);
		} catch (e) {
			unreadable.push({ id: m[1], error: (e as Error).message });
		}
	}
	reviews.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
	return { reviews, unreadable };
}

// ── Which process serves a review ─────────────────────────────────────────────────
//
// While a review process serves a review, `<id>.serving.json` says where: its pid and
// the page's URL (with the token). It is created exclusively, so two processes never
// serve one review, and removed when the process exits. It is how `submit_for_review`
// learns that the page is up, and how a test finds the URL without a browser.

export interface Serving {
	pid: number;
	url: string;
	startedAt: string;
}

export const servingFile = (dir: string, id: string) => reviewFile(dir, id).replace(/\.json$/, ".serving.json");

/** The process serving a review, or null. A record left by a process that is gone is removed. */
export async function readServing(dir: string, id: string, alive: (pid: number) => boolean = pidAlive): Promise<Serving | null> {
	const file = servingFile(dir, id);
	let serving: Serving;
	try {
		serving = JSON.parse(await fs.readFile(file, "utf8")) as Serving;
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
		// Half written by a process that is starting, or damaged: treat as not serving.
		return null;
	}
	if (typeof serving.pid !== "number" || !alive(serving.pid)) {
		await fs.rm(file, { force: true });
		return null;
	}
	return serving;
}

/** Claim a review for this process. False when a live process already serves it. */
export async function claimServing(dir: string, id: string, serving: Serving): Promise<boolean> {
	for (let attempt = 0; attempt < 2; attempt++) {
		const temp = tempName(dir, id);
		await fs.mkdir(dir, { recursive: true, mode: 0o700 });
		await fs.writeFile(temp, JSON.stringify(serving), { encoding: "utf8", mode: 0o600, flag: "wx" });
		try {
			await fs.link(temp, servingFile(dir, id));
			return true;
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
		} finally {
			await fs.rm(temp, { force: true });
		}
		// Taken. If its process is gone, `readServing` removes the record; then try once more.
		if (await readServing(dir, id)) return false;
	}
	return false;
}

export async function releaseServing(dir: string, id: string): Promise<void> {
	await fs.rm(servingFile(dir, id), { force: true });
}

export function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === "EPERM";
	}
}
