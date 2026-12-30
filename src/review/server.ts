// The review page's HTTP server, run by the review process (`notor-mcp review <id>`).
//
// Shaped like the loopback server of spike 06 (design note, "Review server exposure"):
// - bound to 127.0.0.1 only, on a random port
// - a per-process token as the first path segment (`/r/<token>/…`), so the page's
//   relative URLs carry it and one check covers every route; anything else is 404
// - the `Host` header must be exactly `127.0.0.1:<port>` (DNS rebinding); 403 otherwise
// - a strict Content-Security-Policy with no `unsafe-inline`. CodeMirror's styles get a
//   per-response nonce, passed to the page in `data-nonce`
// - `Referrer-Policy: no-referrer`, `nosniff`, `no-store`
// - the two POSTs (Confirm, Discard) must be JSON and, when the browser sends an
//   `Origin`, come from the page's own origin
// - both read the review file again first, and refuse unless it is still pending, so a
//   review discarded from the command line can't be confirmed from a page loaded just
//   before
//
// Routes, all under the token:
//   GET  ""                the page
//   GET  page.js, page.css, review-bundle.js
//   GET  review.json       the notes, read from disk now (a note that changed since
//                          staging is merged with the disk again), with a `loadId`
//   POST confirm           {loadId, finals: string[], moves?: boolean[]}: write, move
//                          (`moves[i]` false rejects note i's move), save the result,
//                          finish
//   POST discard           {loadId, comment?}: mark the review discarded, write nothing,
//                          finish
//
// Confirm also takes `comments` (one per note, "" for none) and `comment` (on the whole
// review), plain text, at most 2,000 and 4,000 characters; they go into the result.
//   POST heartbeat         {loadId}: the page is still open (every 15 s)
//   POST closing           {loadId}: the page is going away (closed, reloaded, navigated)
//
// When the page is gone, the server says so through `idle` (design note: the process
// exits "about a minute after the page is closed"; decided 2026-12-30). Browsers run a
// background tab's timers only about once a minute, so a missed heartbeat alone can't
// mean "closed":
// - `closing`, then no heartbeat or load for `closeGraceMs` (60 s): closed. A reload
//   or a second tab sends a heartbeat or a load in that time.
// - no heartbeat or load for `silenceMs` (5 min): the tab or browser was killed.
// - no page loaded within `firstLoadMs` (10 min) of the start: the browser never
//   opened it.
// Never while Confirm or Discard runs.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { promises as fs } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BackendError } from "../backend/types.js";
import { confirmMoves, confirmNotes, loadNotes, unresolved, type ConfirmDeps, type LoadedNote } from "./confirm.js";
import { MARKER_DISK, MARKER_PROPOSED } from "./merge.js";
import {
	discardReview, NOTE_COMMENT_MAX, readReview, REVIEW_COMMENT_MAX, saveReview, type NoteResult, type Review,
} from "./store.js";

export const REVIEW_HOST = "127.0.0.1";

/** The page's files. Two folders up from this module, in `src/` and in `dist/` alike. */
export const DEFAULT_ASSETS_DIR = fileURLToPath(new URL("../../review-ui/", import.meta.url));

/** Largest Confirm body. A batch of a few large notes is a few MB at most. */
export const MAX_CONFIRM_BYTES = 32 * 1024 * 1024;

const ASSETS: Record<string, { file: string; type: string }> = {
	"": { file: "page.html", type: "text/html; charset=utf-8" },
	"page.js": { file: "page.js", type: "text/javascript; charset=utf-8" },
	"page.css": { file: "page.css", type: "text/css; charset=utf-8" },
	"review-bundle.js": { file: "review-bundle.js", type: "text/javascript; charset=utf-8" },
};

export interface ReviewServerOptions {
	review: Review;
	reviewsDir: string;
	deps: ConfirmDeps;
	assetsDir?: string;
	/** For tests. A fresh random token otherwise. */
	token?: string;
	maxConfirmBytes?: number;
	/** How long the server waits before it reports the page gone. */
	timing?: Partial<PageTiming>;
}

export interface PageTiming {
	/** After `closing`, with no heartbeat or load since. */
	closeGraceMs: number;
	/** With no heartbeat or load at all. */
	silenceMs: number;
	/** With no page loaded since the start. */
	firstLoadMs: number;
	/** How often the server looks. */
	checkEveryMs: number;
}

export const PAGE_TIMING: PageTiming = {
	closeGraceMs: 60_000,
	silenceMs: 5 * 60_000,
	firstLoadMs: 10 * 60_000,
	checkEveryMs: 1_000,
};

/** Why the server stopped waiting for a page. */
export type IdleReason = "closed" | "silent" | "never-loaded";

export interface RunningReview {
	/** The page's URL, with the token. */
	url: string;
	port: number;
	/** Resolves with the confirmed or discarded review, after the response has been sent. */
	done: Promise<Review>;
	/** Resolves when no page is open any more (see the top of this file). Never after `done`. */
	idle: Promise<IdleReason>;
	close(): Promise<void>;
}

class HttpError extends Error {
	constructor(readonly status: number, message: string) {
		super(message);
	}
}

const securityHeaders = (nonce: string | null) => ({
	"Cache-Control": "no-store",
	"X-Content-Type-Options": "nosniff",
	"Referrer-Policy": "no-referrer",
	"Content-Security-Policy":
		`default-src 'none'; script-src 'self'; style-src 'self'${nonce ? ` 'nonce-${nonce}'` : ""}; ` +
		"connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
});

/** The page's view of the notes. */
export interface PageNote {
	path: string;
	/** What the editor compares against: the note on disk now, or "" for a new note. */
	original: string;
	/** What the editor starts with: the staged version, or its merge with the disk. */
	proposed: string;
	isNew: boolean;
	/** Set when the note changed on disk after staging and was merged: how many conflicts. */
	rebased: { conflicts: number } | null;
	/** Why Confirm will not write this note, or null. */
	problem: string | null;
	/** The note's proposed move, with the files that link to it as the page loads. */
	move?: PageMove;
}

export interface PageMove {
	to: string;
	/** The old name that goes into `aliases`, or null when no alias was asked for. */
	alias: string | null;
	/**
	 * Every file that links to the note now, excluded ones too (the page is for the user),
	 * with its real location when it lives outside the vault. Null when it could not be
	 * read. Obsidian rewrites these links at Confirm; the list can change before then.
	 */
	backlinks: Array<{ path: string; real?: string }> | null;
	/** Why the move would fail if confirmed now, or null. */
	problem: string | null;
}

export async function startReviewServer(options: ReviewServerOptions): Promise<RunningReview> {
	const { reviewsDir, deps } = options;
	const assetsDir = options.assetsDir ?? DEFAULT_ASSETS_DIR;
	const token = options.token ?? randomBytes(24).toString("base64url");
	const maxBody = options.maxConfirmBytes ?? MAX_CONFIRM_BYTES;
	let review = options.review;
	if (review.status !== "pending") throw new Error(`Review ${review.id} is ${review.status}, not pending.`);

	// Read the page's files now, so a broken install fails before the page is offered.
	const assets = new Map<string, Buffer>();
	for (const [name, { file }] of Object.entries(ASSETS)) assets.set(name, await fs.readFile(path.join(assetsDir, file)));

	const loads = new Map<string, LoadedNote[]>();
	/** Confirm or Discard is running. */
	let busy = false;
	const timing: PageTiming = { ...PAGE_TIMING, ...options.timing };
	const startedAt = Date.now();
	/** The last load or heartbeat from any page, or null before the first load. */
	let lastSign: number | null = null;
	/** When a page last said it was going away, if nothing has been heard since. */
	let closingAt: number | null = null;
	let ended = false;
	let reportIdle: (r: IdleReason) => void = () => {};
	const idle = new Promise<IdleReason>((resolve) => { reportIdle = resolve; });
	const alive = () => { lastSign = Date.now(); closingAt = null; };
	const watch = setInterval(() => {
		if (ended || busy) return;
		const now = Date.now();
		let reason: IdleReason | null = null;
		if (lastSign === null) {
			if (now - startedAt >= timing.firstLoadMs) reason = "never-loaded";
		} else if (closingAt !== null && now - closingAt >= timing.closeGraceMs) {
			reason = "closed";
		} else if (now - lastSign >= timing.silenceMs) {
			reason = "silent";
		}
		if (reason !== null) {
			ended = true;
			clearInterval(watch);
			reportIdle(reason);
		}
	}, timing.checkEveryMs);
	let finish: (r: Review) => void = () => {};
	const done = new Promise<Review>((resolve) => {
		finish = (r) => {
			ended = true;
			clearInterval(watch);
			resolve(r);
		};
	});

	const server = http.createServer((req, res) => {
		handle(req, res).catch((e: unknown) => {
			// A backend error says in words what is wrong (Obsidian not running, …).
			const known = e instanceof HttpError ? e : e instanceof BackendError ? new HttpError(503, e.message) : null;
			if (!known) deps.log(`review ${review.id}: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
			if (!res.headersSent) {
				res.writeHead(known?.status ?? 500, { "Content-Type": "text/plain; charset=utf-8", ...securityHeaders(null) });
				res.end(known?.message ?? "Internal error. Details are in the review process's log.");
			} else {
				res.end();
			}
		});
	});

	const origin = () => `http://${REVIEW_HOST}:${(server.address() as { port: number }).port}`;

	async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		if (req.headers.host !== origin().slice("http://".length)) throw new HttpError(403, "Forbidden");
		const url = new URL(req.url ?? "/", origin());
		const segments = url.pathname.split("/");
		const given = segments[2] ?? "";
		const tokenOk =
			segments[1] === "r" && given.length === token.length && timingSafeEqual(Buffer.from(given), Buffer.from(token));
		if (!tokenOk) throw new HttpError(404, "Not found");
		if (segments.length === 3) {
			// `/r/<token>` without the slash: the page's relative URLs need it.
			res.writeHead(308, { Location: `/r/${token}/`, ...securityHeaders(null) });
			res.end();
			return;
		}
		const name = segments.slice(3).join("/");

		if (name === "confirm" || name === "discard") {
			if (req.method !== "POST") throw new HttpError(405, "Use POST");
			await (name === "confirm" ? confirm(req, res) : discard(req, res));
			return;
		}
		if (name === "heartbeat" || name === "closing") {
			if (req.method !== "POST") throw new HttpError(405, "Use POST");
			await postBody(req);
			if (name === "heartbeat") alive();
			else closingAt = Date.now();
			res.writeHead(204, securityHeaders(null));
			res.end();
			return;
		}
		if (req.method !== "GET") throw new HttpError(405, "Use GET");
		if (name === "review.json") {
			await sendJson(res, 200, await pageData());
			return;
		}
		const asset = ASSETS[name];
		const body = assets.get(name);
		if (!asset || !body) throw new HttpError(404, "Not found");
		const nonce = name === "" ? randomBytes(16).toString("base64") : null;
		const out = nonce ? Buffer.from(body.toString("utf8").replaceAll("__NONCE__", nonce)) : body;
		res.writeHead(200, { "Content-Type": asset.type, ...securityHeaders(nonce) });
		res.end(out);
	}

	async function pageData() {
		const loaded = await loadNotes(deps.backend, review);
		const loadId = randomBytes(8).toString("hex");
		loads.set(loadId, loaded);
		alive();
		const notes: PageNote[] = [];
		for (const { note, disk, original, proposed, rebased, problem } of loaded) {
			const page: PageNote = { path: note.path, original, proposed, isNew: note.baseContent === null, rebased, problem };
			if (note.move) page.move = await pageMove(note.path, note.move, disk !== null);
			notes.push(page);
		}
		// The page blocks Confirm while a note has an opening or closing marker line.
		const markers = { disk: MARKER_DISK, proposed: MARKER_PROPOSED };
		const limits = { noteComment: NOTE_COMMENT_MAX, reviewComment: REVIEW_COMMENT_MAX };
		return { id: review.id, createdAt: review.createdAt, loadId, markers, limits, notes };
	}

	/** What the page shows about a proposed move. Read errors are shown, not thrown. */
	async function pageMove(from: string, move: { to: string; addAlias: boolean }, exists: boolean): Promise<PageMove> {
		const alias = move.addAlias ? (from.split("/").pop() ?? from).replace(/\.md$/i, "") : null;
		let backlinks: PageMove["backlinks"] = null;
		let problem: string | null = null;
		try {
			if (exists) {
				const root = await deps.backend.realpath("");
				backlinks = [];
				for (const p of await deps.backend.backlinks(from)) {
					const real = await deps.backend.realpath(p);
					backlinks.push(real === root || real.startsWith(`${root}/`) ? { path: p } : { path: p, real });
				}
			}
			const there = await deps.backend.stat(move.to);
			if (there.kind !== "missing") problem = `${there.path} exists now, so this move will fail.`;
			else if (!(await deps.backend.linkUpdatesOn())) {
				problem = `Obsidian's "Automatically update internal links" is off, so this move will fail. Turn it on in Settings → Files and links before you confirm.`;
			}
		} catch (e) {
			deps.log(`review ${review.id}: could not look up the move of ${from}: ${(e as Error).message}`);
		}
		return { to: move.to, alias, backlinks, problem };
	}

	/** The checks both POSTs share. Returns the parsed body and the page load it names. */
	async function postBody(req: http.IncomingMessage): Promise<{ body: Record<string, unknown>; loaded: LoadedNote[] }> {
		if (!/^application\/json\b/.test(req.headers["content-type"] ?? "")) throw new HttpError(415, "Send JSON");
		if (req.headers.origin !== undefined && req.headers.origin !== origin()) throw new HttpError(403, "Forbidden");
		const text = await readBody(req, maxBody);
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch {
			throw new HttpError(400, "Not valid JSON");
		}
		const body = (typeof parsed === "object" && parsed !== null ? parsed : {}) as Record<string, unknown>;
		const loadId = body["loadId"];
		const loaded = typeof loadId === "string" ? loads.get(loadId) : undefined;
		if (!loaded) throw new HttpError(409, "This page is out of date. Reload it.");
		return { body, loaded };
	}

	/**
	 * Take the review for one Confirm or Discard: refuse unless it is still pending, in
	 * this process and on disk. `busy` is set before the disk is read, so two requests
	 * can't both get through. The caller clears it if it fails.
	 */
	async function claim(): Promise<void> {
		if (review.status !== "pending") throw new HttpError(409, `This review is ${review.status} already.`);
		if (busy) throw new HttpError(409, "Confirm or Discard is already running.");
		busy = true;
		try {
			const onDisk = await readReview(reviewsDir, review.id);
			if (onDisk === null) throw new HttpError(409, "This review's file is gone, so nothing was done.");
			if (onDisk.status !== "pending") throw new HttpError(409, `This review was ${onDisk.status} elsewhere, so nothing was done.`);
		} catch (e) {
			busy = false;
			throw e;
		}
	}

	async function discard(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		const { body } = await postBody(req);
		const comment = reviewComment(body["comment"]);
		await claim();
		let outcome: Awaited<ReturnType<typeof discardReview>>;
		try {
			outcome = await discardReview(reviewsDir, review.id, "page", new Date(), comment);
		} finally {
			busy = false;
		}
		if (outcome.status !== "discarded") throw new HttpError(409, "This review is no longer pending, so nothing was done.");
		review = outcome.review;
		await sendJson(res, 200, { discarded: review.discarded });
		finish(review);
	}

	async function confirm(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		const { body, loaded } = await postBody(req);
		const finals = body["finals"];
		if (!Array.isArray(finals) || finals.length !== loaded.length || !finals.every((f) => typeof f === "string")) {
			throw new HttpError(400, `Expected "finals": one string per note (${loaded.length}).`);
		}
		const comment = reviewComment(body["comment"]);
		const comments = body["comments"] ?? loaded.map(() => "");
		if (!Array.isArray(comments) || comments.length !== loaded.length || !comments.every((c) => typeof c === "string")) {
			throw new HttpError(400, `Expected "comments": one string per note (${loaded.length}).`);
		}
		const tooLong = comments.findIndex((c) => (c as string).length > NOTE_COMMENT_MAX);
		if (tooLong >= 0) throw new HttpError(400, `The comment on ${loaded[tooLong]?.note.path} is over ${NOTE_COMMENT_MAX} characters. Nothing was written.`);
		// Undecided means kept, as for a chunk.
		const moves = body["moves"] ?? loaded.map(() => true);
		if (!Array.isArray(moves) || moves.length !== loaded.length || !moves.every((m) => typeof m === "boolean")) {
			throw new HttpError(400, `Expected "moves": one true or false per note (${loaded.length}).`);
		}
		// The page never sends these; a backstop, so a marker is never written.
		const left = unresolved(loaded, finals as string[]);
		if (left.length > 0) throw new HttpError(400, `Conflict markers are left in ${left.join(", ")}. Nothing was written.`);
		await claim();

		let results: NoteResult[];
		try {
			results = await confirmNotes(deps, review, loaded, finals as string[]);
			await confirmMoves(deps, review, loaded, finals as string[], moves as boolean[], results);
		} catch (e) {
			// Nothing after the failing note was tried. Let the reviewer try again.
			busy = false;
			throw e;
		}
		for (const [i, r] of results.entries()) {
			const c = cleanComment(comments[i] as string);
			if (c) r.comment = c;
		}
		const confirmed: Review = {
			...review,
			status: "confirmed",
			result: { confirmedAt: new Date().toISOString(), notes: results, ...(comment ? { comment } : {}) },
		};
		let saveError: string | null = null;
		try {
			await saveReview(reviewsDir, confirmed);
		} catch (e) {
			saveError = `The notes were handled as shown, but the result could not be saved to the review file: ${(e as Error).message}`;
			deps.log(`review ${review.id}: ${saveError}`);
		}
		review = confirmed;
		await sendJson(res, 200, { notes: results, saveError });
		finish(confirmed);
	}

	async function sendJson(res: http.ServerResponse, status: number, value: unknown): Promise<void> {
		res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...securityHeaders(null) });
		await new Promise<void>((resolve) => res.end(JSON.stringify(value), () => resolve()));
	}

	await new Promise<void>((resolve, reject) => {
		server.once("error", (e) => {
			ended = true;
			clearInterval(watch);
			reject(e);
		});
		server.listen(0, REVIEW_HOST, () => resolve());
	});
	const port = (server.address() as { port: number }).port;
	return {
		url: `${origin()}/r/${token}/`,
		port,
		done,
		idle,
		close: () =>
			new Promise<void>((resolve) => {
				ended = true;
				clearInterval(watch);
				server.close(() => resolve());
				server.closeAllConnections();
			}),
	};
}

/** A comment as it is kept: trailing whitespace off, and nothing when that leaves it empty. */
const cleanComment = (c: string): string | undefined => {
	const t = c.replace(/\s+$/, "");
	return t.trim() === "" ? undefined : t;
};

/** The review comment of a Confirm or Discard body, checked. */
function reviewComment(raw: unknown): string | undefined {
	if (raw === undefined) return undefined;
	if (typeof raw !== "string") throw new HttpError(400, `Expected "comment" to be a string.`);
	if (raw.length > REVIEW_COMMENT_MAX) throw new HttpError(400, `The comment on the review is over ${REVIEW_COMMENT_MAX} characters. Nothing was done.`);
	return cleanComment(raw);
}

async function readBody(req: http.IncomingMessage, max: number): Promise<string> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of req) {
		size += (chunk as Buffer).length;
		if (size > max) throw new HttpError(413, "Too large");
		chunks.push(chunk as Buffer);
	}
	return Buffer.concat(chunks).toString("utf8");
}
