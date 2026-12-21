import { describe, expect, it } from "vitest";
import { sha256 } from "./change-log.js";
import { stagedReminder, StagingArea } from "./staging.js";

describe("StagingArea", () => {
	it("records the base once and keeps the latest proposal", () => {
		const area = new StagingArea();
		area.stage("notes/A.md", "one\n", "two\n");
		const again = area.stage("notes/A.md", "two\n", "three\n");
		expect(again).toEqual({
			status: "staged",
			overlay: { path: "notes/A.md", baseContent: "one\n", baseHash: sha256("one\n"), proposedContent: "three\n", edits: 2 },
		});
		expect(area.size).toBe(1);
	});

	it("drops an overlay whose proposal is back to the base, and never stages a no-op", () => {
		const area = new StagingArea();
		area.stage("notes/A.md", "one\n", "two\n");
		expect(area.stage("notes/A.md", "two\n", "one\n")).toEqual({ status: "dropped" });
		expect(area.size).toBe(0);
		expect(area.stage("notes/B.md", "same", "same")).toEqual({ status: "dropped" });
		expect(area.size).toBe(0);
	});

	it("keeps a create (no base) even when its text is empty", () => {
		const area = new StagingArea();
		expect(area.stage("notes/New.md", null, "")).toMatchObject({ status: "staged", overlay: { baseContent: null, baseHash: null } });
		expect(area.size).toBe(1);
	});

	it("finds a staged create by a path in another case, but an existing note only by its indexed path", () => {
		const area = new StagingArea();
		area.stage("notes/New.md", null, "x");
		area.stage("notes/Old.md", "a", "b");
		expect(area.get("NOTES/new.md")?.path).toBe("notes/New.md");
		expect(area.get("notes/old.md")).toBeUndefined();
		expect(area.get("notes/Old.md")?.proposedContent).toBe("b");
	});

	it("hands out all overlays as one batch, in staging order, and empties itself", () => {
		const area = new StagingArea();
		area.stage("b.md", "1", "2");
		area.stage("a.md", null, "x");
		const batch = area.takeAll();
		expect(batch.map((o) => o.path)).toEqual(["b.md", "a.md"]);
		expect(area.size).toBe(0);
		// The batch is a copy: staging the same note again starts a new overlay.
		area.stage("b.md", "2", "3");
		expect(batch[0]?.proposedContent).toBe("2");
		area.restore(batch);
		expect(area.get("b.md")?.proposedContent).toBe("3");
		expect(area.get("a.md")?.proposedContent).toBe("x");
	});

	it("words the reminder for one and for several notes", () => {
		expect(stagedReminder(1)).toMatch(/^1 note staged, not submitted: NOT applied/);
		expect(stagedReminder(3)).toMatch(/^3 notes staged, not submitted/);
	});
});
