import { describe, expect, it } from "vitest";
import { FakeVaultBackend } from "../backend/fake.js";
import { MemoryChangeLog } from "../change-log.js";
import { PathGate } from "../gate.js";
import { parsePrefix } from "../paths.js";
import { confirmMoves, confirmNotes, loadNotes } from "./confirm.js";
import type { Review, ReviewNote } from "./store.js";

// Confirm with proposed moves (step 7 part 2): every note's edits first, then the kept
// moves, then the aliases.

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
	const review: Review = { version: 1, id: "r-test", status: "pending", createdAt: "now", session: "s-x", vault: "v", notes, result: null };
	const disk = async (p: string) => (await backend.readNote(p))?.content;
	/** Load as the page does, then confirm with these finals (default: as proposed) and keep flags. */
	const confirm = async (finals?: (proposed: string, i: number) => string, keep?: boolean[]) => {
		const loaded = await loadNotes(backend, review);
		const texts = loaded.map((l, i) => (finals ? finals(l.proposed, i) : l.proposed));
		const results = await confirmNotes(deps, review, loaded, texts);
		await confirmMoves(deps, review, loaded, texts, keep ?? loaded.map(() => true), results);
		return results;
	};
	return { backend, changeLog, deps, review, disk, log, confirm };
}

const PLAN = "# Plan\n\nThe plan.\n";
const LINKS = "See [[Plan]].\n";
const moveOnly = (path: string, base: string, to: string, addAlias = false): ReviewNote => ({
	path, baseContent: base, baseHash: null, proposedContent: base, move: { to, addAlias },
});

describe("confirmMoves", () => {
	it("moves a note with no edits, writes no text for it, logs the move, then adds the alias", async () => {
		const { confirm, disk, backend, changeLog } = setup([moveOnly("notes/Plan.md", PLAN, "notes/2026/Roadmap.md", true)], {
			"notes/Plan.md": PLAN, "notes/Links.md": LINKS,
		});
		const results = await confirm();
		expect(results).toEqual([
			{ path: "notes/Plan.md", status: "applied", moveOnly: true, move: { to: "notes/2026/Roadmap.md", status: "applied", rewritten: 1, alias: 'added "Plan"' } },
		]);
		expect(await disk("notes/Plan.md")).toBeUndefined();
		expect(await disk("notes/2026/Roadmap.md")).toBe("---\naliases:\n  - Plan\n---\n# Plan\n\nThe plan.\n");
		expect(await disk("notes/Links.md")).toBe("See [[Roadmap]].\n");
		// No apply of the note's text: the only write is the alias, after the move.
		expect(backend.writes.map((w) => w.path)).toEqual(["notes/2026/Roadmap.md"]);
		expect(changeLog.entries).toEqual([
			{ kind: "move", tool: "review", path: "notes/Plan.md", newPath: "notes/2026/Roadmap.md", content: PLAN, rewritten: ["notes/Links.md"], realPaths: {}, reviewId: "r-test" },
			{ tool: "review", path: "notes/2026/Roadmap.md", before: PLAN, after: "---\naliases:\n  - Plan\n---\n# Plan\n\nThe plan.\n", reviewId: "r-test" },
		]);
	});

	it("writes a note's edits before any move, so a note whose links a move rewrites is not stale", async () => {
		const { confirm, disk } = setup(
			[
				moveOnly("notes/Plan.md", PLAN, "notes/Roadmap.md"),
				{ path: "notes/Links.md", baseContent: LINKS, baseHash: null, proposedContent: "See [[Plan]] today.\n" },
			],
			{ "notes/Plan.md": PLAN, "notes/Links.md": LINKS },
		);
		const results = await confirm();
		expect(results.map((r) => [r.path, r.status, r.move?.status])).toEqual([["notes/Plan.md", "applied", "applied"], ["notes/Links.md", "applied", undefined]]);
		expect(await disk("notes/Links.md")).toBe("See [[Roadmap]] today.\n");
	});

	it("moves a note with its edits, and logs the edited text with the move", async () => {
		const { confirm, disk, changeLog } = setup(
			[{ path: "notes/Plan.md", baseContent: PLAN, baseHash: null, proposedContent: "# Plan\n\nBetter.\n", move: { to: "notes/Roadmap.md", addAlias: false } }],
			{ "notes/Plan.md": PLAN },
		);
		const [result] = await confirm((p) => p.replace("Better", "Best"));
		expect(result).toMatchObject({ status: "modified", move: { status: "applied", rewritten: 0 } });
		expect(await disk("notes/Roadmap.md")).toBe("# Plan\n\nBest.\n");
		expect(changeLog.entries[1]).toMatchObject({ kind: "move", content: "# Plan\n\nBest.\n" });
	});

	it("leaves a rejected move alone, also when the edits are kept", async () => {
		const { confirm, disk, backend } = setup(
			[{ path: "notes/Plan.md", baseContent: PLAN, baseHash: null, proposedContent: "# Plan\n\nBetter.\n", move: { to: "notes/Roadmap.md", addAlias: true } }],
			{ "notes/Plan.md": PLAN },
		);
		const [result] = await confirm(undefined, [false]);
		expect(result).toEqual({ path: "notes/Plan.md", status: "applied", move: { to: "notes/Roadmap.md", status: "rejected" } });
		expect(await disk("notes/Plan.md")).toBe("# Plan\n\nBetter.\n");
		expect(backend.moves).toEqual([]);
	});

	it("does not move a note whose edits failed", async () => {
		const { confirm, backend } = setup(
			[{ path: "notes/Plan.md", baseContent: PLAN, baseHash: null, proposedContent: "# Plan\n\nBetter.\n", move: { to: "notes/Roadmap.md", addAlias: false } }],
			{ "notes/Plan.md": PLAN },
		);
		backend.beforeApply = (p) => backend.write(p, "changed meanwhile\n");
		const [result] = await confirm();
		expect(result?.status).toBe("failed");
		expect(result?.move).toEqual({ to: "notes/Roadmap.md", status: "failed", reason: "Its edits were not written, so it was not moved either." });
		expect(backend.moves).toEqual([]);
	});

	it("fails a move whose new path exists by now, whose new path is excluded by now, or with the link setting off", async () => {
		const exists = setup([moveOnly("notes/Plan.md", PLAN, "notes/Roadmap.md")], { "notes/Plan.md": PLAN, "notes/roadmap.md": "theirs\n" });
		expect((await exists.confirm())[0]?.move).toEqual({ to: "notes/Roadmap.md", status: "failed", reason: "notes/roadmap.md exists now, so the note was not moved." });

		const excluded = setup([moveOnly("notes/Plan.md", PLAN, "shared/Plan.md")], { "notes/Plan.md": PLAN }, ["shared/"]);
		expect((await excluded.confirm())[0]?.move).toMatchObject({ status: "failed", reason: expect.stringMatching(/excludePaths/) });

		const off = setup([moveOnly("notes/Plan.md", PLAN, "notes/Roadmap.md")], { "notes/Plan.md": PLAN });
		off.backend.linkUpdates = false;
		expect((await off.confirm())[0]?.move).toMatchObject({ status: "failed", reason: expect.stringMatching(/"Automatically update internal links" is off/) });
		expect([exists, excluded, off].every((s) => s.backend.moves.length === 0)).toBe(true);
	});

	it("fails the move of a note that is gone", async () => {
		const { confirm } = setup([moveOnly("notes/Plan.md", PLAN, "notes/Roadmap.md")], {});
		expect((await confirm())[0]).toMatchObject({ status: "failed", move: { status: "failed", reason: "Its edits were not written, so it was not moved either." } });
	});

	it("says when the alias could not be added after the move", async () => {
		const { confirm, backend } = setup([moveOnly("notes/Plan.md", PLAN, "notes/Roadmap.md", true)], { "notes/Plan.md": PLAN });
		backend.beforeApply = (p) => backend.write(p, "---\nbad: [\n---\n");
		const [result] = await confirm();
		expect(result?.move).toMatchObject({ status: "applied", alias: expect.stringMatching(/^failed: The note's frontmatter is not valid YAML/) });
	});
});
