import { promises as fs } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FakeVaultBackend } from "../backend/fake.js";
import { BackendError } from "../backend/types.js";
import { MemoryChangeLog } from "../change-log.js";
import { PathGate } from "../gate.js";
import { parsePrefix } from "../paths.js";
import { startReviewServer, type IdleReason, type PageTiming, type RunningReview } from "./server.js";
import { MARKER_DISK, MARKER_PROPOSED } from "./merge.js";
import { createReview, discardReview, readReview, type Review } from "./store.js";

// The review server over real HTTP on loopback, without a browser.

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const c of cleanups.splice(0).reverse()) await c();
});

const TOKEN = "t".repeat(32);

async function setup(options: { maxConfirmBytes?: number; timing?: Partial<PageTiming> } = {}) {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "notor-mcp-review-server-test-"));
	cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
	const reviewsDir = path.join(root, "reviews");
	const backend = new FakeVaultBackend({ files: { "notes/A.md": "one\ntwo\nthree\n", "notes/B.md": "b\n" } });
	const changeLog = new MemoryChangeLog();
	const review = await createReview(reviewsDir, {
		version: 1, status: "pending", createdAt: "2026-12-21T12:00:00.000Z", session: "s-test", vault: "test-vault", result: null,
		notes: [
			{ path: "notes/A.md", baseContent: "one\ntwo\nthree\n", baseHash: null, proposedContent: "ONE\ntwo\nTHREE\n" },
			{ path: "notes/B.md", baseContent: "b\n", baseHash: null, proposedContent: "B\n" },
			{ path: "notes/New.md", baseContent: null, baseHash: null, proposedContent: "# New\n" },
		],
	});
	const deps = {
		backend,
		gate: new PathGate({ autoApprovePaths: [], excludePaths: [] }, backend),
		changeLog,
		log: () => {},
	};
	const running: RunningReview = await startReviewServer({ review, reviewsDir, deps, token: TOKEN, ...options });
	cleanups.push(() => running.close());
	const host = `127.0.0.1:${running.port}`;
	const request = (
		pathname: string,
		{ method = "GET", headers = {}, body }: { method?: string; headers?: Record<string, string>; body?: string } = {},
	) =>
		new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
			const req = http.request({ host: "127.0.0.1", port: running.port, path: pathname, method, headers: { Host: host, ...headers } }, (res) => {
				let data = "";
				res.setEncoding("utf8");
				res.on("data", (d: string) => { data += d; });
				res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: data }));
			});
			req.on("error", reject);
			req.end(body);
		});
	const prefix = `/r/${TOKEN}/`;
	const json = (body: unknown) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
	const load = async () => JSON.parse((await request(`${prefix}review.json`)).body) as { loadId: string; notes: Array<Record<string, unknown>> };
	return { running, request, prefix, json, load, review, reviewsDir, backend, changeLog, host };
}

const refused = (host: string, port: number) =>
	new Promise<boolean>((resolve) => {
		const socket = net.connect({ host, port });
		socket.once("connect", () => { socket.destroy(); resolve(false); });
		socket.once("error", () => resolve(true));
	});

describe("the review server", () => {
	it("listens on 127.0.0.1 only", async () => {
		const { running } = await setup();
		expect(running.url).toBe(`http://127.0.0.1:${running.port}/r/${TOKEN}/`);
		expect(await refused("::1", running.port)).toBe(true);
		const lan = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === "IPv4" && !i.internal);
		if (lan) expect(await refused(lan.address, running.port)).toBe(true);
	});

	it("refuses any Host header but 127.0.0.1:<port>, before looking at the token", async () => {
		const { request, prefix, running } = await setup();
		expect((await request(prefix, { headers: { Host: `evil.example:${running.port}` } })).status).toBe(403);
		expect((await request(prefix, { headers: { Host: `localhost:${running.port}` } })).status).toBe(403);
		expect((await request(prefix, { headers: { Host: "127.0.0.1" } })).status).toBe(403);
		expect((await request("/", { headers: { Host: "evil.example" } })).status).toBe(403);
	});

	it("answers 404 without the right token in the path", async () => {
		const { request } = await setup();
		for (const p of ["/", "/r/", `/r/${"x".repeat(32)}/`, `/r/${TOKEN.slice(1)}/`, `/?token=${TOKEN}`, `/x/${TOKEN}/`]) {
			expect([p, (await request(p)).status]).toEqual([p, 404]);
		}
	});

	it("serves the page with a strict CSP and a fresh nonce for CodeMirror's styles", async () => {
		const { request, prefix } = await setup();
		const one = await request(prefix);
		const two = await request(prefix);
		expect(one.status).toBe(200);
		expect(one.headers["content-type"]).toBe("text/html; charset=utf-8");
		const nonce = /data-nonce="([^"]+)"/.exec(one.body)?.[1] ?? "";
		expect(nonce).toMatch(/^[A-Za-z0-9+/=]{20,}$/);
		expect(one.headers["content-security-policy"]).toBe(
			`default-src 'none'; script-src 'self'; style-src 'self' 'nonce-${nonce}'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
		);
		expect(one.headers["content-security-policy"]).not.toContain("unsafe");
		expect(two.body).not.toContain(nonce);
		expect(one.headers["referrer-policy"]).toBe("no-referrer");
		expect(one.headers["x-content-type-options"]).toBe("nosniff");
		expect(one.headers["cache-control"]).toBe("no-store");
		for (const [name, type] of [["page.js", "text/javascript"], ["page.css", "text/css"], ["review-bundle.js", "text/javascript"]]) {
			const r = await request(`${prefix}${name}`);
			expect([name, r.status, r.headers["content-type"]]).toEqual([name, 200, `${type}; charset=utf-8`]);
		}
		expect((await request(`${prefix}review-bundle.js`)).body).toContain("NotorReview");
		expect((await request(`${prefix}../package.json`)).status).toBe(404);
		expect((await request(`${prefix}nope`)).status).toBe(404);
		expect((await request(prefix, { method: "POST" })).status).toBe(405);
	});

	it("redirects the page's address without its final slash, and says when Obsidian cannot be reached", async () => {
		const { request, prefix, backend } = await setup();
		const redirect = await request(prefix.slice(0, -1));
		expect([redirect.status, redirect.headers.location]).toEqual([308, prefix]);
		backend.unavailable = new BackendError("obsidian-not-running", "Obsidian is not running. Start it, then reload this page.");
		const r = await request(`${prefix}review.json`);
		expect([r.status, r.body]).toEqual([503, "Obsidian is not running. Start it, then reload this page."]);
	});

	it("gives the page each note's original and proposed text, merged where the disk changed, and the marker lines", async () => {
		const { load, backend } = await setup();
		backend.write("notes/B.md", "changed\n");
		const data = (await load()) as Awaited<ReturnType<typeof load>> & { markers: unknown };
		expect(data.loadId).toMatch(/^[0-9a-f]{16}$/);
		expect(data.markers).toEqual({ disk: MARKER_DISK, proposed: MARKER_PROPOSED });
		expect(data.notes).toEqual([
			{ path: "notes/A.md", original: "one\ntwo\nthree\n", proposed: "ONE\ntwo\nTHREE\n", isNew: false, rebased: null, problem: null },
			{
				path: "notes/B.md", original: "changed\n", proposed: `${MARKER_DISK}\nchanged\n=======\nB\n${MARKER_PROPOSED}\n`,
				isNew: false, rebased: { conflicts: 1 }, problem: null,
			},
			{ path: "notes/New.md", original: "", proposed: "# New\n", isNew: true, rebased: null, problem: null },
		]);
	});

	it("merges again on every load, against the disk of that moment", async () => {
		const { load, backend } = await setup();
		backend.write("notes/A.md", "one\ntwo\nthree\nfour\n");
		expect((await load()).notes[0]).toMatchObject({ original: "one\ntwo\nthree\nfour\n", rebased: { conflicts: 1 } });
		backend.write("notes/A.md", "one\ntwo\nthree\n");
		expect((await load()).notes[0]).toMatchObject({ original: "one\ntwo\nthree\n", proposed: "ONE\ntwo\nTHREE\n", rebased: null });
	});

	it("refuses a Confirm whose texts still hold conflict markers, and writes nothing", async () => {
		const { request, prefix, json, load, backend, review, reviewsDir } = await setup();
		backend.write("notes/B.md", "changed\n");
		const { loadId, notes } = await load();
		const finals = notes.map((n) => n["proposed"] as string);
		const r = await request(`${prefix}confirm`, json({ loadId, finals }));
		expect([r.status, r.body]).toEqual([400, "Conflict markers are left in notes/B.md. Nothing was written."]);
		expect(backend.writes).toEqual([]);
		expect((await readReview(reviewsDir, review.id))?.status).toBe("pending");
	});

	it("takes Confirm only as a JSON POST from its own origin, for the notes it loaded", async () => {
		const { request, prefix, json, load, running, backend } = await setup({ maxConfirmBytes: 1000 });
		const { loadId } = await load();
		const finals = ["ONE\ntwo\nTHREE\n", "B\n", "# New\n"];
		expect((await request(`${prefix}confirm`)).status).toBe(405);
		expect((await request(`${prefix}confirm`, { ...json({ loadId, finals }), headers: { "Content-Type": "text/plain" } })).status).toBe(415);
		expect((await request(`${prefix}confirm`, { ...json({ loadId, finals }), headers: { "Content-Type": "application/json", Origin: "http://evil.example" } })).status).toBe(403);
		expect((await request(`${prefix}confirm`, { ...json({ loadId, finals }), headers: { "Content-Type": "application/json", Origin: `http://localhost:${running.port}` } })).status).toBe(403);
		expect((await request(`${prefix}confirm`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{" })).status).toBe(400);
		expect((await request(`${prefix}confirm`, json({ loadId, finals: finals.slice(1) }))).status).toBe(400);
		expect((await request(`${prefix}confirm`, json({ loadId, finals: [1, 2, 3] }))).status).toBe(400);
		expect((await request(`${prefix}confirm`, json({ loadId: "stale", finals }))).status).toBe(409);
		expect((await request(`${prefix}confirm`, json({ loadId, finals: ["x".repeat(2000), "", ""] }))).status).toBe(413);
		expect(backend.writes).toEqual([]);
	});

	it("on Confirm writes what each editor shows, saves the result in the review file, and finishes", async () => {
		const { request, prefix, json, load, running, backend, changeLog, review, reviewsDir, host } = await setup();
		const { loadId } = await load();
		// A: one chunk rejected; B: accepted as proposed; New: rejected.
		const finals = ["ONE\ntwo\nthree\n", "B\n", ""];
		const r = await request(`${prefix}confirm`, { ...json({ loadId, finals }), headers: { "Content-Type": "application/json", Origin: `http://${host}` } });
		expect(r.status).toBe(200);
		const body = JSON.parse(r.body) as { notes: Array<{ path: string; status: string; diff?: string }>; saveError: string | null };
		expect(body.saveError).toBeNull();
		expect(body.notes.map((n) => [n.path, n.status])).toEqual([["notes/A.md", "modified"], ["notes/B.md", "applied"], ["notes/New.md", "rejected"]]);
		expect(body.notes[0]?.diff).toContain("-THREE\n+three");

		const confirmed = await running.done;
		expect(confirmed.status).toBe("confirmed");
		const saved = (await readReview(reviewsDir, review.id)) as Review;
		expect(saved.status).toBe("confirmed");
		expect(saved.result?.notes).toEqual(body.notes);
		expect(saved.notes).toEqual(review.notes);

		expect(backend.writes).toEqual([{ path: "notes/A.md", content: "ONE\ntwo\nthree\n" }, { path: "notes/B.md", content: "B\n" }]);
		expect(await backend.readNote("notes/New.md")).toBeNull();
		expect(changeLog.entries.map((e) => [e.path, e.reviewId])).toEqual([["notes/A.md", review.id], ["notes/B.md", review.id]]);

		expect((await request(`${prefix}confirm`, json({ loadId, finals }))).status).toBe(409);
		expect(backend.writes).toHaveLength(2);
	});

	it("takes Discard only as a JSON POST from its own origin, for a page it served", async () => {
		const { request, prefix, json, load, reviewsDir, review } = await setup();
		const { loadId } = await load();
		expect((await request(`${prefix}discard`)).status).toBe(405);
		expect((await request(`${prefix}discard`, { ...json({ loadId }), headers: { "Content-Type": "text/plain" } })).status).toBe(415);
		expect((await request(`${prefix}discard`, { ...json({ loadId }), headers: { "Content-Type": "application/json", Origin: "http://evil.example" } })).status).toBe(403);
		expect((await request(`${prefix}discard`, json({ loadId: "stale" }))).status).toBe(409);
		expect((await request(`/r/${"x".repeat(32)}/discard`, json({ loadId }))).status).toBe(404);
		expect((await readReview(reviewsDir, review.id))?.status).toBe("pending");
	});

	it("on Discard marks the review discarded by the page, writes nothing, and finishes", async () => {
		const { request, prefix, json, load, running, backend, changeLog, review, reviewsDir, host } = await setup();
		const { loadId } = await load();
		const r = await request(`${prefix}discard`, { ...json({ loadId }), headers: { "Content-Type": "application/json", Origin: `http://${host}` } });
		expect(r.status).toBe(200);
		const finished = await running.done;
		expect(finished.status).toBe("discarded");
		const saved = (await readReview(reviewsDir, review.id)) as Review;
		expect(saved).toMatchObject({ status: "discarded", result: null, discarded: { by: "page", at: expect.any(String) } });
		expect(saved.notes).toEqual(review.notes);
		expect(backend.writes).toEqual([]);
		expect(changeLog.entries).toEqual([]);
		// Nothing more is taken.
		expect((await request(`${prefix}confirm`, json({ loadId, finals: ["ONE\ntwo\nTHREE\n", "B\n", "# New\n"] }))).status).toBe(409);
		expect((await request(`${prefix}discard`, json({ loadId }))).status).toBe(409);
		expect(backend.writes).toEqual([]);
	});

	it("refuses Confirm and Discard for a review that was discarded on disk after the page loaded", async () => {
		const { request, prefix, json, load, backend, review, reviewsDir } = await setup();
		const { loadId } = await load();
		await discardReview(reviewsDir, review.id, "command");
		const c = await request(`${prefix}confirm`, json({ loadId, finals: ["ONE\ntwo\nTHREE\n", "B\n", "# New\n"] }));
		expect([c.status, c.body]).toEqual([409, "This review was discarded elsewhere, so nothing was done."]);
		expect((await request(`${prefix}discard`, json({ loadId }))).status).toBe(409);
		expect(backend.writes).toEqual([]);
		expect((await readReview(reviewsDir, review.id))?.discarded?.by).toBe("command");
	});

	it("lets only one of Confirm and Discard through when both arrive at once", async () => {
		const { request, prefix, json, load, backend, review, reviewsDir } = await setup();
		const { loadId } = await load();
		const [c, d] = await Promise.all([
			request(`${prefix}confirm`, json({ loadId, finals: ["ONE\ntwo\nTHREE\n", "B\n", "# New\n"] })),
			request(`${prefix}discard`, json({ loadId })),
		]);
		expect([c.status, d.status].sort()).toEqual([200, 409]);
		const saved = await readReview(reviewsDir, review.id);
		expect(saved?.status).toBe(c.status === 200 ? "confirmed" : "discarded");
		expect(backend.writes.length > 0).toBe(c.status === 200);
	});

	it("takes heartbeat and closing only as JSON POSTs for a page it served, and answers 204", async () => {
		const { request, prefix, json, load } = await setup();
		const { loadId } = await load();
		for (const route of ["heartbeat", "closing"]) {
			expect((await request(`${prefix}${route}`)).status).toBe(405);
			expect((await request(`${prefix}${route}`, { ...json({ loadId }), headers: { "Content-Type": "text/plain" } })).status).toBe(415);
			expect((await request(`${prefix}${route}`, { ...json({ loadId }), headers: { "Content-Type": "application/json", Origin: "http://evil.example" } })).status).toBe(403);
			expect((await request(`${prefix}${route}`, json({ loadId: "stale" }))).status).toBe(409);
			expect((await request(`/r/${"x".repeat(32)}/${route}`, json({ loadId }))).status).toBe(404);
			expect((await request(`${prefix}${route}`, json({ loadId }))).status).toBe(204);
		}
	});

	describe("knowing when the page is gone", () => {
		// Short timings, in real time.
		const timing = { closeGraceMs: 150, silenceMs: 400, firstLoadMs: 250, checkEveryMs: 10 };
		const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
		/** The idle reason, or "open" if there is none after `ms`. */
		const within = (running: RunningReview, ms: number) =>
			Promise.race([running.idle, sleep(ms).then(() => "open" as const)]) as Promise<IdleReason | "open">;

		it("reports never-loaded when no page loads in time", async () => {
			const { running } = await setup({ timing });
			expect(await within(running, 150)).toBe("open");
			expect(await within(running, 300)).toBe("never-loaded");
		});

		it("reports closed a grace period after closing, unless a heartbeat or a load comes in between", async () => {
			const { running, request, prefix, json, load } = await setup({ timing });
			const { loadId } = await load();
			await request(`${prefix}closing`, json({ loadId }));
			await sleep(60);
			// A reload: the new page loads before the grace period ends.
			const again = await load();
			expect(await within(running, 200)).toBe("open");
			await request(`${prefix}closing`, json({ loadId: again.loadId }));
			expect(await within(running, 120)).toBe("open");
			expect(await within(running, 200)).toBe("closed");
		});

		it("reports silent after a while with no heartbeat, and heartbeats keep it open", async () => {
			const { running, request, prefix, json, load } = await setup({ timing });
			const { loadId } = await load();
			for (let i = 0; i < 6; i++) {
				await sleep(100);
				await request(`${prefix}heartbeat`, json({ loadId }));
			}
			expect(await within(running, 10)).toBe("open");
			expect(await within(running, 600)).toBe("silent");
		});

		it("never reports idle once the review is confirmed", async () => {
			const { running, request, prefix, json, load } = await setup({ timing });
			const { loadId } = await load();
			await request(`${prefix}confirm`, json({ loadId, finals: ["ONE\ntwo\nTHREE\n", "B\n", "# New\n"] }));
			await running.done;
			expect(await within(running, 700)).toBe("open");
		});

		it("waits by default a minute after closing, five minutes of silence, and ten minutes for the first load", async () => {
			const { PAGE_TIMING } = await import("./server.js");
			expect(PAGE_TIMING).toEqual({ closeGraceMs: 60_000, silenceMs: 300_000, firstLoadMs: 600_000, checkEveryMs: 1_000 });
		});
	});

	it("refuses to serve a review that is not pending", async () => {
		const { review, reviewsDir, backend } = await setup();
		const deps = { backend, gate: new PathGate({ autoApprovePaths: [], excludePaths: [] }, backend), changeLog: new MemoryChangeLog(), log: () => {} };
		await expect(startReviewServer({ review: { ...review, status: "confirmed" }, reviewsDir, deps })).rejects.toThrow(/is confirmed, not pending/);
	});
});

describe("the review server: proposed moves", () => {
	async function moveSetup(linkUpdates = true) {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "notor-mcp-review-move-test-"));
		cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
		const reviewsDir = path.join(root, "reviews");
		const backend = new FakeVaultBackend({
			root: "/vault",
			files: { "notes/A.md": "a\n", "notes/Links.md": "[[A]]\n", "repo/Doc.md": "[[A]]\n", "notes/Taken.md": "t\n" },
			symlinks: { repo: "/work/repo" },
		});
		backend.linkUpdates = linkUpdates;
		const review = await createReview(reviewsDir, {
			version: 1, status: "pending", createdAt: "2026-12-30T12:00:00.000Z", session: "s-test", vault: "test-vault", result: null,
			notes: [
				{ path: "notes/A.md", baseContent: "a\n", baseHash: null, proposedContent: "a\n", move: { to: "notes/Moved.md", addAlias: true } },
				{ path: "notes/Links.md", baseContent: "[[A]]\n", baseHash: null, proposedContent: "[[A]] and more\n", move: { to: "notes/Taken.md", addAlias: false } },
			],
		});
		const deps = { backend, gate: new PathGate({ autoApprovePaths: [], excludePaths: [] }, backend), changeLog: new MemoryChangeLog(), log: () => {} };
		const running = await startReviewServer({ review, reviewsDir, deps, token: TOKEN });
		cleanups.push(() => running.close());
		const host = `127.0.0.1:${running.port}`;
		const call = (name: string, body?: unknown) =>
			new Promise<{ status: number; body: string }>((resolve, reject) => {
				const req = http.request(
					{
						host: "127.0.0.1", port: running.port, path: `/r/${TOKEN}/${name}`, method: body === undefined ? "GET" : "POST",
						headers: { Host: host, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
					},
					(res) => {
						let data = "";
						res.setEncoding("utf8");
						res.on("data", (d: string) => { data += d; });
						res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
					},
				);
				req.on("error", reject);
				req.end(body === undefined ? undefined : JSON.stringify(body));
			});
		return { call, backend, reviewsDir, review, running };
	}

	it("shows each move with its alias, the files that link to the note (real path outside the vault), and what would fail", async () => {
		const { call } = await moveSetup();
		const data = JSON.parse((await call("review.json")).body) as { notes: Array<{ move?: unknown }> };
		expect(data.notes[0]?.move).toEqual({
			to: "notes/Moved.md", alias: "A",
			backlinks: [{ path: "notes/Links.md" }, { path: "repo/Doc.md", real: "/work/repo/Doc.md" }],
			problem: null,
		});
		expect(data.notes[1]?.move).toEqual({ to: "notes/Taken.md", alias: null, backlinks: [], problem: "notes/Taken.md exists now, so this move will fail." });
	});

	it("says on the page that the moves will fail while the link setting is off", async () => {
		const { call } = await moveSetup(false);
		const data = JSON.parse((await call("review.json")).body) as { notes: Array<{ move?: { problem: string | null } }> };
		expect(data.notes[0]?.move?.problem).toMatch(/"Automatically update internal links" is off, so this move will fail/);
	});

	it("runs the kept moves after the edits, leaves a rejected one, and saves both outcomes", async () => {
		const { call, backend, reviewsDir, review, running } = await moveSetup();
		const { loadId } = JSON.parse((await call("review.json")).body) as { loadId: string };
		expect((await call("confirm", { loadId, finals: ["a\n", "[[A]] and more\n"], moves: [true] })).status).toBe(400);
		const res = await call("confirm", { loadId, finals: ["a\n", "[[A]] and more\n"], moves: [true, false] });
		expect(res.status).toBe(200);
		await running.done;
		expect(backend.moves).toEqual([{ from: "notes/A.md", to: "notes/Moved.md" }]);
		expect((await backend.readNote("notes/Links.md"))?.content).toBe("[[Moved]] and more\n");
		const saved = await readReview(reviewsDir, review.id);
		expect(saved?.result?.notes.map((n) => n.move)).toEqual([
			{ to: "notes/Moved.md", status: "applied", rewritten: 2, alias: 'added "A"' },
			{ to: "notes/Taken.md", status: "rejected" },
		]);
	});
});

describe("the review server: comments", () => {
	const FINALS = ["ONE\ntwo\nTHREE\n", "b\n", "# New\n"];

	it("saves a comment per note and one on the review with the result, trailing space off, empty ones left out", async () => {
		const { request, prefix, json, load, reviewsDir, review, running } = await setup();
		const { loadId } = await load();
		expect((await load() as unknown as { limits: unknown }).limits).toEqual({ noteComment: 2000, reviewComment: 4000 });
		const res = await request(`${prefix}confirm`, json({ loadId, finals: FINALS, comments: ["Keep it short.\n\n", "  ", "Why a new note?"], comment: "Mostly fine.\nSee the notes. " }));
		expect(res.status).toBe(200);
		await running.done;
		const saved = await readReview(reviewsDir, review.id);
		expect(saved?.result?.comment).toBe("Mostly fine.\nSee the notes.");
		expect(saved?.result?.notes.map((n) => [n.path, n.status, n.comment])).toEqual([
			["notes/A.md", "applied", "Keep it short."], ["notes/B.md", "rejected", undefined], ["notes/New.md", "applied", "Why a new note?"],
		]);
	});

	it("refuses a comment over its cap, or of the wrong shape, and writes nothing", async () => {
		const { request, prefix, json, load, backend } = await setup();
		const { loadId } = await load();
		const send = (extra: object) => request(`${prefix}confirm`, json({ loadId, finals: FINALS, ...extra }));
		expect((await send({ comments: ["x".repeat(2001), "", ""] })).body).toBe("The comment on notes/A.md is over 2000 characters. Nothing was written.");
		expect((await send({ comment: "x".repeat(4001) })).status).toBe(400);
		expect((await send({ comments: ["", ""] })).status).toBe(400);
		expect((await send({ comment: 3 })).status).toBe(400);
		expect((await send({ comments: ["x".repeat(2000), "", ""], comment: "y".repeat(4000) })).status).toBe(200);
		expect(backend.writes.map((w) => w.path)).toEqual(["notes/A.md", "notes/New.md"]);
	});

	it("keeps the review's comment on Discard", async () => {
		const { request, prefix, json, load, reviewsDir, review, running } = await setup();
		const { loadId } = await load();
		expect((await request(`${prefix}discard`, json({ loadId, comment: "Not now." }))).status).toBe(200);
		await running.done;
		expect((await readReview(reviewsDir, review.id))?.discarded).toMatchObject({ by: "page", comment: "Not now." });
	});
});
