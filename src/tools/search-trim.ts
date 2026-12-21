// Trimming `search_vault` output (spike 07).
//
// `search:context` returns one entry per match, each with the whole line, and in real
// notes a paragraph is one line. A search that hit three files came back as 11 KB. So:
// each line is reported once, and a long line is cut to a window around its first
// match.

import type { SearchHit } from "../backend/types.js";

export interface FileMatches {
	file: string;
	/** Matches in the file, counting every match on a line. */
	matchCount: number;
	/** One entry per matching line, in line order. */
	lines: Array<{ line: number; text: string; matches: number }>;
}

/** Fold the per-match entries of one file into one entry per line. */
export function groupByLine(hit: SearchHit): FileMatches {
	const byLine = new Map<number, { line: number; text: string; matches: number }>();
	for (const match of hit.matches) {
		const seen = byLine.get(match.line);
		if (seen) seen.matches++;
		else byLine.set(match.line, { line: match.line, text: match.text, matches: 1 });
	}
	return {
		file: hit.file,
		matchCount: hit.matches.length,
		lines: [...byLine.values()].sort((a, b) => a.line - b.line),
	};
}

/** Where the pattern first matches in a line, or 0 when that cannot be found out. */
function firstMatchIndex(text: string, pattern: string): number {
	try {
		return Math.max(0, text.search(new RegExp(pattern, "i")));
	} catch {
		return 0;
	}
}

/**
 * Cut a long line to a window that contains its first match. `…` marks each side that
 * was cut. A line that fits is returned as it is, without trailing whitespace.
 */
export function windowLine(text: string, pattern: string, maxChars: number, leadChars: number): string {
	const line = text.trimEnd();
	if (line.length <= maxChars) return line;
	const at = firstMatchIndex(line, pattern);
	let start = Math.max(0, at - leadChars);
	const end = Math.min(line.length, start + maxChars);
	// A match near the end of the line: use the room on the left instead.
	start = Math.max(0, end - maxChars);
	return `${start > 0 ? "…" : ""}${line.slice(start, end)}${end < line.length ? "…" : ""}`;
}
