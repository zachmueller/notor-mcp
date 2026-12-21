import { describe, expect, it } from "vitest";
import { groupByLine, windowLine } from "./search-trim.js";

describe("groupByLine", () => {
	it("reports a line once however many matches it has, and counts them", () => {
		const grouped = groupByLine({
			file: "ai/A.md",
			matches: [
				{ line: 12, text: "needle needle needle" },
				{ line: 3, text: "one needle" },
				{ line: 12, text: "needle needle needle" },
				{ line: 12, text: "needle needle needle" },
			],
		});
		expect(grouped).toEqual({
			file: "ai/A.md",
			matchCount: 4,
			lines: [
				{ line: 3, text: "one needle", matches: 1 },
				{ line: 12, text: "needle needle needle", matches: 3 },
			],
		});
	});
});

describe("windowLine", () => {
	const filler = (n: number) => "lorem ipsum ".repeat(Math.ceil(n / 12)).slice(0, n);

	it("returns a line that fits as it is, without trailing whitespace", () => {
		expect(windowLine("a short needle line  \r", "needle", 240, 80)).toBe("a short needle line");
	});

	it("cuts a long line to a window that contains the match", () => {
		const line = `${filler(500)}NEEDLE${filler(500)}`;
		const cut = windowLine(line, "needle", 240, 80);
		expect(cut).toContain("NEEDLE");
		expect(cut.startsWith("…")).toBe(true);
		expect(cut.endsWith("…")).toBe(true);
		expect(cut.length).toBe(242);
		expect(cut.indexOf("NEEDLE")).toBe(81);
	});

	it("does not mark the start when the match is near it", () => {
		const cut = windowLine(`needle ${filler(1000)}`, "needle", 240, 80);
		expect(cut.startsWith("needle")).toBe(true);
		expect(cut.endsWith("…")).toBe(true);
		expect(cut.length).toBe(241);
	});

	it("uses the room on the left when the match is near the end", () => {
		const cut = windowLine(`${filler(1000)} needle`, "needle", 240, 80);
		expect(cut.startsWith("…")).toBe(true);
		expect(cut.endsWith("needle")).toBe(true);
		expect(cut.length).toBe(241);
	});

	it("windows around the first match of a regular expression", () => {
		const line = `${filler(400)}item 42 here${filler(400)}`;
		expect(windowLine(line, "item \\d+", 100, 20)).toContain("item 42");
	});

	it("falls back to the start of the line for a pattern it cannot use", () => {
		const line = filler(600);
		expect(windowLine(line, "fo(", 100, 20)).toBe(`${line.slice(0, 100)}…`);
		expect(windowLine(line, "zzz", 100, 20)).toBe(`${line.slice(0, 100)}…`);
	});
});
