import { describe, expect, it } from "vitest";
import { hasConflictMarkers, MARKER_DISK, MARKER_PROPOSED, mergeNote, splitLines } from "./merge.js";

const block = (disk: string, proposed: string, eol = "\n") =>
	`${MARKER_DISK}${eol}${disk}=======${eol}${proposed}${MARKER_PROPOSED}${eol}`;

describe("splitLines", () => {
	it("keeps each line's ending, and a last line without one", () => {
		expect(splitLines("a\nb\r\n\nc")).toEqual(["a\n", "b\r\n", "\n", "c"]);
		expect(splitLines("")).toEqual([]);
	});
});

describe("mergeNote", () => {
	it("merges changes to different paragraphs cleanly", () => {
		const base = "# T\n\nOne.\n\nTwo.\n\nThree.\n";
		const disk = "# T\n\nOne, by the user.\n\nTwo.\n\nThree.\n";
		const proposed = "# T\n\nOne.\n\nTwo.\n\nThree, by Claude.\n\nFour.\n";
		expect(mergeNote(base, disk, proposed)).toEqual({ status: "clean", text: "# T\n\nOne, by the user.\n\nTwo.\n\nThree, by Claude.\n\nFour.\n" });
	});

	it("turns changes to the same paragraph into one marker block, disk side first", () => {
		const base = "A.\n\nB.\n\nC.\n";
		const disk = "A.\n\nB, user.\n\nC.\n";
		const proposed = "A, Claude.\n\nB, Claude.\n\nC.\n";
		expect(mergeNote(base, disk, proposed)).toEqual({
			status: "conflict",
			text: `A, Claude.\n\n${block("B, user.\n", "B, Claude.\n")}\nC.\n`,
			conflicts: 1,
		});
	});

	it("counts each overlapping block", () => {
		const r = mergeNote("a\n\nb\n\nc\n", "a1\n\nb\n\nc1\n", "a2\n\nb\n\nc2\n");
		expect(r).toMatchObject({ status: "conflict", conflicts: 2 });
	});

	it("takes the same change made on both sides as merged, not as a conflict", () => {
		expect(mergeNote("a\nb\n", "a\nB\n", "a\nB\n")).toEqual({ status: "clean", text: "a\nB\n" });
	});

	it("gives a clean merge equal to the disk when the disk already has the proposal", () => {
		expect(mergeNote("a\n\nb\n", "A\n\nb\nmore\n", "A\n\nb\n")).toEqual({ status: "clean", text: "A\n\nb\nmore\n" });
	});

	it("uses CRLF for the markers in a CRLF note, and ends a side that has no line ending", () => {
		const r = mergeNote("x\r\ny", "x\r\ny user", "x\r\ny claude");
		expect(r).toEqual({ status: "conflict", text: `x\r\n${block("y user\r\n", "y claude\r\n", "\r\n")}`, conflicts: 1 });
	});

	it("handles an empty base, disk or proposal", () => {
		expect(mergeNote("", "", "new\n")).toEqual({ status: "clean", text: "new\n" });
		expect(mergeNote("a\n", "", "a\n")).toEqual({ status: "clean", text: "" });
		expect(mergeNote("a\n", "", "b\n")).toMatchObject({ status: "conflict", conflicts: 1 });
	});
});

describe("hasConflictMarkers", () => {
	it("finds the opening or closing marker line, with either line ending", () => {
		expect(hasConflictMarkers(block("a\n", "b\n"))).toBe(true);
		expect(hasConflictMarkers(`text\n${MARKER_DISK}\n`)).toBe(true);
		expect(hasConflictMarkers(`text\r\n${MARKER_PROPOSED}\r\nmore`)).toBe(true);
		expect(hasConflictMarkers(MARKER_PROPOSED)).toBe(true);
	});

	it("never matches a setext heading underlined with seven =, a bare separator, or git's own markers", () => {
		expect(hasConflictMarkers("Heading\n=======\n\ntext\n")).toBe(false);
		expect(hasConflictMarkers("=======")).toBe(false);
		expect(hasConflictMarkers("<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> branch\n")).toBe(false);
		expect(hasConflictMarkers(`quoted: ${MARKER_DISK}\n`)).toBe(false);
		expect(hasConflictMarkers(`${MARKER_DISK} and more\n`)).toBe(false);
	});
});
