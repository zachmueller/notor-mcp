import { describe, expect, it } from "vitest";
import { pageLines, splitLines } from "./paging.js";

describe("splitLines", () => {
	it("keeps every line ending, so the lines put together are the text", () => {
		for (const text of ["a\nb\n", "a\nb", "a\r\nb\r\n", "\n\n", "one", "a\n\nb\n", "\uFEFFa\n"]) {
			expect(splitLines(text).join("")).toBe(text);
		}
	});

	it("counts a last line without a newline as a line, and the empty text as none", () => {
		expect(splitLines("a\nb\n")).toEqual(["a\n", "b\n"]);
		expect(splitLines("a\nb")).toEqual(["a\n", "b"]);
		expect(splitLines("\n")).toEqual(["\n"]);
		expect(splitLines("")).toEqual([]);
	});
});

const numbered = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}\n`).join("");

describe("pageLines", () => {
	it("returns a short note whole, with nothing to continue", () => {
		const text = "# Title\n\nbody without a final newline";
		expect(pageLines(text, { offset: 1, limit: undefined, maxBytes: 1000 })).toEqual({
			text, firstLine: 1, lastLine: 3, totalLines: 3, nextOffset: null, cutLine: null,
		});
	});

	it("stops at the byte limit on a line boundary and says where to continue", () => {
		const text = numbered(100);
		const page = pageLines(text, { offset: 1, limit: undefined, maxBytes: 100 });
		expect(Buffer.byteLength(page.text)).toBeLessThanOrEqual(100);
		expect(page.text.endsWith("\n")).toBe(true);
		expect(page.firstLine).toBe(1);
		expect(page.nextOffset).toBe(page.lastLine + 1);
		expect(page.totalLines).toBe(100);
	});

	it("gives back the whole text when the pages are read one after another", () => {
		const text = `${numbered(250)}last line, no newline`;
		let offset: number | null = 1;
		let joined = "";
		let pages = 0;
		while (offset !== null) {
			const page = pageLines(text, { offset, limit: undefined, maxBytes: 300 });
			joined += page.text;
			offset = page.nextOffset;
			pages++;
		}
		expect(joined).toBe(text);
		expect(pages).toBeGreaterThan(5);
	});

	it("honours offset and limit", () => {
		const page = pageLines(numbered(10), { offset: 4, limit: 3, maxBytes: 1000 });
		expect(page).toMatchObject({ text: "line 4\nline 5\nline 6\n", firstLine: 4, lastLine: 6, nextOffset: 7 });
		expect(pageLines(numbered(10), { offset: 8, limit: 5, maxBytes: 1000 })).toMatchObject({
			text: "line 8\nline 9\nline 10\n", lastLine: 10, nextOffset: null,
		});
	});

	it("gives an empty page for an offset past the end", () => {
		expect(pageLines(numbered(3), { offset: 4, limit: undefined, maxBytes: 1000 })).toMatchObject({
			text: "", firstLine: 0, lastLine: 0, totalLines: 3, nextOffset: null,
		});
		expect(pageLines("", { offset: 1, limit: undefined, maxBytes: 1000 })).toMatchObject({ text: "", totalLines: 0 });
	});

	it("counts bytes, not characters", () => {
		// Each line is 4 characters and 10 bytes.
		const text = "\u65e5\u672c\u8a9e\n".repeat(10);
		const page = pageLines(text, { offset: 1, limit: undefined, maxBytes: 35 });
		expect(page.lastLine).toBe(3);
		expect(Buffer.byteLength(page.text)).toBe(30);
	});

	it("cuts a line that is longer than a page, makes progress, and says so", () => {
		const long = "x".repeat(500);
		const text = `short\n${long}\nafter\n`;
		const first = pageLines(text, { offset: 1, limit: undefined, maxBytes: 100 });
		expect(first).toMatchObject({ text: "short\n", lastLine: 1, nextOffset: 2, cutLine: null });
		const second = pageLines(text, { offset: 2, limit: undefined, maxBytes: 100 });
		expect(second.text).toBe("x".repeat(100));
		expect(second).toMatchObject({ firstLine: 2, lastLine: 2, nextOffset: 3 });
		expect(second.cutLine).toEqual({ line: 2, shownChars: 100, totalChars: 501 });
		expect(pageLines(text, { offset: 3, limit: undefined, maxBytes: 100 })).toMatchObject({ text: "after\n", nextOffset: null });
	});

	it("never cuts inside a character", () => {
		const text = "\ud83d\ude00".repeat(50); // 4 bytes and 2 UTF-16 units each
		const page = pageLines(text, { offset: 1, limit: undefined, maxBytes: 10 });
		expect(page.text).toBe("\ud83d\ude00\ud83d\ude00");
		expect(page.cutLine).toMatchObject({ shownChars: 4, totalChars: 100 });
	});
});
