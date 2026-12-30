import { describe, expect, it } from "vitest";
import { FakeVaultBackend } from "../backend/fake.js";
import { BackendError } from "../backend/types.js";
import { MemoryChangeLog } from "../change-log.js";
import { PathGate } from "../gate.js";
import { parsePrefix } from "../paths.js";
import { confirmNotes, loadNotes, statusOf, unresolved, type LoadedNote } from "./confirm.js";
import { MARKER_DISK, MARKER_PROPOSED } from "./merge.js";
import type { Review, ReviewNote } from "./store.js";

const note = (path: string, baseContent: string | null, proposedContent: string): ReviewNote => ({
	path, baseContent, baseHash: null, proposedContent,
});

function setup(notes: ReviewNote[], files: Record<string, string>, excludePaths: string[] = []) {
	const backend = new FakeVaultBackend({ files });
	const changeLog = new MemoryChangeLog();
	const log: string[] = [];
	const deps = {
		backend,
		gate: new PathGate({ autoApprovePaths: [parsePrefix("ai/")], excludePaths: excludePaths.map(parsePrefix) }, backend),
		changeLog,
		log: (m: string) => log.push(m),
	};
	const review: Review = {
		version: 1, id: "r-test", status: "pending", createdAt: "now", session: "s-x", vault: "v", notes, result: null,
	};
	const disk = async (p: string) => (await backend.readNote(p))?.content;
	return { backend, changeLog, deps, review, disk, log };
}

const loadedOf = (n: ReviewNote, over: Partial<LoadedNote> = {}): LoadedNote => ({
	note: n, disk: n.baseContent, original: n.baseContent ?? "", proposed: n.proposedContent, rebased: null, problem: null, ...over,
});

describe("statusOf", () => {
	it("compares the final text with the proposal and with the original the page showed", () => {
		const n = loadedOf(note("a.md", "old\n", "new\n"));
		expect(statusOf(n, "new\n")).toBe("applied");
		expect(statusOf(n, "old\n")).toBe("rejected");
		expect(statusOf(n, "other\n")).toBe("modified");
		expect(statusOf(loadedOf(note("b.md", null, "x")), "")).toBe("rejected");
	});

	it("for a rebased note, compares with the merge and the disk; a conflicted one is never applied as shown", () => {
		const clean = loadedOf(note("a.md", "old\n", "new\n"), { original: "disk\n", proposed: "merged\n", rebased: { conflicts: 0 } });
		expect(statusOf(clean, "merged\n")).toBe("applied");
		expect(statusOf(clean, "disk\n")).toBe("rejected");
		expect(statusOf(clean, "new\n")).toBe("modified");
		const conflicted = loadedOf(note("a.md", "old\n", "new\n"), { original: "disk\n", proposed: "<markers>\n", rebased: { conflicts: 1 } });
		expect(statusOf(conflicted, "<markers>\n")).toBe("modified");
		expect(statusOf(conflicted, "disk\n")).toBe("rejected");
	});
});

describe("unresolved", () => {
	it("names the notes whose final text still has an opening or closing marker", () => {
		const a = loadedOf(note("a.md", "x", "y"));
		const b = loadedOf(note("b.md", "x", "y"));
		expect(unresolved([a, b], ["Title\n=======\n", `${MARKER_DISK}\nx\n=======\ny\n${MARKER_PROPOSED}\n`])).toEqual(["b.md"]);
		expect(unresolved([a], [`x\n${MARKER_PROPOSED}\r\n`])).toEqual(["a.md"]);
	});
});

describe("loadNotes", () => {
	it("says which notes cannot be written whatever the reviewer does", async () => {
		const { backend, review } = setup(
			[
				note("notes/Same.md", "same\n", "p"),
				note("notes/Changed.md", "before\n", "p"),
				note("notes/Gone.md", "gone\n", "p"),
				note("notes/New.md", null, "p"),
				note("notes/Taken.md", null, "p"),
			],
			{ "notes/Same.md": "same\n", "notes/Changed.md": "after\n", "notes/Taken.md": "someone else's\n" },
		);
		const loaded = await loadNotes(backend, review);
		expect(loaded.map((l) => [l.disk, l.problem?.slice(0, 40) ?? null, l.rebased])).toEqual([
			["same\n", null, null],
			["after\n", null, { conflicts: 1 }],
			[null, "The note is gone from the vault (deleted", null],
			[null, null, null],
			["someone else's\n", "A note at this path was created after th", null],
		]);
	});

	it("merges a note that changed on disk: compared against the disk now, the merge as the proposal", async () => {
		const { backend, review } = setup(
			[note("notes/A.md", "one\n\ntwo\n\nthree\n", "ONE\n\ntwo\n\nthree\n"), note("notes/B.md", "b\n", "B\n")],
			{ "notes/A.md": "one\n\ntwo\n\nTHREE (user)\n", "notes/B.md": "b (user)\n" },
		);
		const [a, b] = await loadNotes(backend, review);
		expect(a).toMatchObject({ original: "one\n\ntwo\n\nTHREE (user)\n", proposed: "ONE\n\ntwo\n\nTHREE (user)\n", rebased: { conflicts: 0 }, problem: null });
		expect(b).toMatchObject({
			original: "b (user)\n",
			proposed: `${MARKER_DISK}\nb (user)\n=======\nB\n${MARKER_PROPOSED}\n`,
			rebased: { conflicts: 1 },
			problem: null,
		});
	});
});

describe("confirmNotes", () => {
	it("writes applied and modified notes, skips rejected ones, and logs each write with the review id", async () => {
		const { deps, review, disk, changeLog, backend } = setup(
			[note("notes/A.md", "a\n", "A\n"), note("notes/B.md", "b1\nb2\n", "B1\nB2\n"), note("notes/C.md", "c\n", "C\n"), note("notes/New.md", null, "new\n")],
			{ "notes/A.md": "a\n", "notes/B.md": "b1\nb2\n", "notes/C.md": "c\n" },
		);
		const loaded = await loadNotes(backend, review);
		const results = await confirmNotes(deps, review, loaded, ["A\n", "B1\nb2\n", "c\n", "new\n"]);
		expect(results.map(({ path, status }) => [path, status])).toEqual([
			["notes/A.md", "applied"], ["notes/B.md", "modified"], ["notes/C.md", "rejected"], ["notes/New.md", "applied"],
		]);
		expect(results[1]?.diff).toContain("--- proposed/notes/B.md\n+++ final/notes/B.md");
		expect(results[1]?.diff).toContain("-B2\n+b2");
		expect(await disk("notes/A.md")).toBe("A\n");
		expect(await disk("notes/B.md")).toBe("B1\nb2\n");
		expect(await disk("notes/C.md")).toBe("c\n");
		expect(await disk("notes/New.md")).toBe("new\n");
		expect(changeLog.entries).toEqual([
			{ tool: "review", path: "notes/A.md", before: "a\n", after: "A\n", reviewId: "r-test" },
			{ tool: "review", path: "notes/B.md", before: "b1\nb2\n", after: "B1\nb2\n", reviewId: "r-test" },
			{ tool: "review", path: "notes/New.md", before: null, after: "new\n", reviewId: "r-test" },
		]);
	});

	it("writes a cleanly rebased note over the disk the page loaded, marked rebased, with the diff from Claude's proposal", async () => {
		const base = "one\n\ntwo\n";
		const { deps, review, disk, backend, changeLog } = setup([note("notes/A.md", base, "ONE\n\ntwo\n")], { "notes/A.md": "one\n\ntwo (user)\n" });
		const loaded = await loadNotes(backend, review);
		const results = await confirmNotes(deps, review, loaded, ["ONE\n\ntwo (user)\n"]);
		expect(results[0]).toMatchObject({ path: "notes/A.md", status: "applied", rebased: true });
		expect(results[0]?.diff).toContain("-two\n+two (user)");
		expect(await disk("notes/A.md")).toBe("ONE\n\ntwo (user)\n");
		expect(changeLog.entries).toEqual([{ tool: "review", path: "notes/A.md", before: "one\n\ntwo (user)\n", after: "ONE\n\ntwo (user)\n", reviewId: "r-test" }]);
	});

	it("rejects a rebased note left as the disk, and fails one whose disk changed again after the page loaded", async () => {
		const { deps, review, disk, backend } = setup(
			[note("notes/A.md", "a\n\nb\n", "A\n\nb\n"), note("notes/B.md", "x\n\ny\n", "X\n\ny\n")],
			{ "notes/A.md": "a\n\nb (user)\n", "notes/B.md": "x\n\ny (user)\n" },
		);
		const loaded = await loadNotes(backend, review);
		backend.write("notes/B.md", "typed again\n");
		const results = await confirmNotes(deps, review, loaded, ["a\n\nb (user)\n", "X\n\ny (user)\n"]);
		expect(results[0]).toEqual({ path: "notes/A.md", status: "rejected", rebased: true });
		expect(results[1]).toMatchObject({ status: "failed", rebased: true, reason: expect.stringMatching(/changed on disk after the review page was opened/) });
		expect(await disk("notes/B.md")).toBe("typed again\n");
	});

	it("reports a conflicted note resolved by the reviewer as modified, rebased", async () => {
		const { deps, review, disk, backend } = setup([note("notes/A.md", "a\n", "A\n")], { "notes/A.md": "a (user)\n" });
		const loaded = await loadNotes(backend, review);
		expect(loaded[0]?.rebased).toEqual({ conflicts: 1 });
		const results = await confirmNotes(deps, review, loaded, ["A (both)\n"]);
		expect(results[0]).toMatchObject({ status: "modified", rebased: true });
		expect(await disk("notes/A.md")).toBe("A (both)\n");
	});

	it("writes nothing for a rebased note whose disk already has every proposed change", async () => {
		const { deps, review, backend, changeLog } = setup([note("notes/A.md", "a\n\nb\n", "A\n\nb\n")], { "notes/A.md": "A\n\nb (user)\n" });
		const loaded = await loadNotes(backend, review);
		expect(loaded[0]).toMatchObject({ original: "A\n\nb (user)\n", proposed: "A\n\nb (user)\n", rebased: { conflicts: 0 } });
		const results = await confirmNotes(deps, review, loaded, ["A\n\nb (user)\n"]);
		expect(results).toEqual([{ path: "notes/A.md", status: "applied", unchanged: true, rebased: true }]);
		expect(backend.writes).toEqual([]);
		expect(changeLog.entries).toEqual([]);
	});

	it("fails a note that changed after the page loaded (the compare-and-swap loses), and goes on with the next", async () => {
		const { deps, review, disk, backend } = setup(
			[note("notes/A.md", "a\n", "A\n"), note("notes/B.md", "b\n", "B\n")],
			{ "notes/A.md": "a\n", "notes/B.md": "b\n" },
		);
		const loaded = await loadNotes(backend, review);
		backend.write("notes/A.md", "typed meanwhile\n");
		const results = await confirmNotes(deps, review, loaded, ["A\n", "B\n"]);
		expect(results.map((r) => r.status)).toEqual(["failed", "applied"]);
		expect(results[0]?.reason).toMatch(/changed on disk after the review page was opened/);
		expect(await disk("notes/A.md")).toBe("typed meanwhile\n");
		expect(await disk("notes/B.md")).toBe("B\n");
	});

	it("fails a note that is open with unsaved typing where the edit lands, and does not retry", async () => {
		const { deps, review, disk, backend } = setup([note("notes/A.md", "one\ntwo\n", "ONE\ntwo\n")], { "notes/A.md": "one\ntwo\n" });
		backend.openEditor("notes/A.md", "one typed\ntwo\n");
		const results = await confirmNotes(deps, review, await loadNotes(backend, review), ["ONE\ntwo\n"]);
		expect(results[0]).toMatchObject({ status: "failed", reason: expect.stringMatching(/unsaved typing where the edit lands/) });
		expect(await disk("notes/A.md")).toBe("one\ntwo\n");
		expect(backend.calls.filter((c) => c.startsWith("applyNote"))).toHaveLength(1);
	});

	it("fails a new note whose path was taken in the meantime", async () => {
		const { deps, review, disk, backend } = setup([note("notes/New.md", null, "mine\n")], {});
		const loaded = await loadNotes(backend, review);
		backend.write("notes/new.md", "theirs\n");
		const results = await confirmNotes(deps, review, loaded, ["mine\n"]);
		expect(results[0]).toMatchObject({ status: "failed", reason: "notes/new.md exists now, so the new note was not created." });
		expect(await disk("notes/new.md")).toBe("theirs\n");
	});

	it("fails a note that the config now excludes", async () => {
		const { deps, review, disk, backend } = setup([note("notes/A.md", "a\n", "A\n")], { "notes/A.md": "a\n" }, ["notes/"]);
		const results = await confirmNotes(deps, review, await loadNotes(backend, review), ["A\n"]);
		expect(results[0]).toMatchObject({ status: "failed", reason: expect.stringMatching(/excludePaths/) });
		expect(await disk("notes/A.md")).toBe("a\n");
	});

	it("turns a backend failure into a failed note with its message", async () => {
		const { deps, review, backend } = setup([note("notes/A.md", "a\n", "A\n"), note("notes/B.md", "b\n", "B\n")], { "notes/A.md": "a\n", "notes/B.md": "b\n" });
		const loaded = await loadNotes(backend, review);
		backend.failNextWrite = new BackendError("write-unknown", "Obsidian did not confirm the write.");
		const results = await confirmNotes(deps, review, loaded, ["A\n", "B\n"]);
		expect(results.map((r) => [r.status, r.reason ?? null])).toEqual([["failed", "Obsidian did not confirm the write."], ["applied", null]]);
	});

	it("does not stop the batch on an unexpected error in one note", async () => {
		const { deps, review, backend, log, disk } = setup([note("notes/A.md", "a\n", "A\n"), note("notes/B.md", "b\n", "B\n")], { "notes/A.md": "a\n", "notes/B.md": "b\n" });
		const loaded = await loadNotes(backend, review);
		const apply = backend.applyNote.bind(backend);
		backend.applyNote = async (p, base, next) => {
			if (p === "notes/A.md") throw new TypeError("boom");
			return apply(p, base, next);
		};
		const results = await confirmNotes(deps, review, loaded, ["A\n", "B\n"]);
		expect(results.map((r) => r.status)).toEqual(["failed", "applied"]);
		expect(results[0]?.reason).toMatch(/internal error.*Whether it was written is not known/);
		expect(log[0]).toMatch(/notes\/A\.md: TypeError: boom/);
		expect(await disk("notes/B.md")).toBe("B\n");
	});

	it("reports a missing change-log line on a note that was written", async () => {
		const { deps, review, changeLog, backend, log } = setup([note("notes/A.md", "a\n", "A\n")], { "notes/A.md": "a\n" });
		changeLog.failNext = new Error("disk full");
		const results = await confirmNotes(deps, review, await loadNotes(backend, review), ["A\n"]);
		expect(results[0]).toEqual({ path: "notes/A.md", status: "applied", warning: "Written, but its change-log entry could not be." });
		expect(log[0]).toMatch(/disk full/);
	});
});
