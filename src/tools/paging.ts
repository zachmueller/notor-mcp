// Line paging for `read_note`.
//
// A page is a run of whole lines, returned exactly as they are in the note: line
// endings are kept, and nothing is added at the end. So the pages of a note, put
// together, are the note byte for byte. A page never exceeds `maxBytes`, which keeps
// the result under Claude Code's MCP output cap (see `limits.ts`).

export interface Page {
	/** The lines of this page, exactly as in the note. */
	text: string;
	/** 1-based number of the first and last line on the page. 0 when the page is empty. */
	firstLine: number;
	lastLine: number;
	totalLines: number;
	/** The `offset` that continues after this page, or null at the end of the note. */
	nextOffset: number | null;
	/**
	 * Set when one line is longer than a whole page and was cut. Line paging cannot
	 * return the rest of such a line.
	 */
	cutLine: { line: number; shownChars: number; totalChars: number } | null;
}

export interface PageOptions {
	/** 1-based line to start at. */
	offset: number;
	/** Most lines to return, or undefined for as many as fit. */
	limit: number | undefined;
	maxBytes: number;
}

/**
 * Split text into lines, each with its line ending. A final line without a newline is
 * a line too. The empty string has no lines.
 */
export function splitLines(text: string): string[] {
	const lines: string[] = [];
	let start = 0;
	for (;;) {
		const end = text.indexOf("\n", start);
		if (end < 0) break;
		lines.push(text.slice(start, end + 1));
		start = end + 1;
	}
	if (start < text.length) lines.push(text.slice(start));
	return lines;
}

/** The longest prefix of `text` that fits in `maxBytes` of UTF-8, on a character boundary. */
function cutToBytes(text: string, maxBytes: number): string {
	let bytes = 0;
	let end = 0;
	for (const char of text) {
		const size = Buffer.byteLength(char, "utf8");
		if (bytes + size > maxBytes) break;
		bytes += size;
		end += char.length;
	}
	return text.slice(0, end);
}

/** Take one page of lines. `offset` past the end gives an empty page. */
export function pageLines(text: string, { offset, limit, maxBytes }: PageOptions): Page {
	const lines = splitLines(text);
	const totalLines = lines.length;
	const start = offset - 1;
	if (start >= totalLines) {
		return { text: "", firstLine: 0, lastLine: 0, totalLines, nextOffset: null, cutLine: null };
	}

	const taken: string[] = [];
	let bytes = 0;
	let cutLine: Page["cutLine"] = null;
	for (let i = start; i < totalLines; i++) {
		if (limit !== undefined && taken.length >= limit) break;
		const line = lines[i] ?? "";
		const size = Buffer.byteLength(line, "utf8");
		if (bytes + size > maxBytes) {
			if (taken.length > 0) break;
			// One line that is longer than a page. Return its start, so that the call
			// still makes progress, and say so.
			const shown = cutToBytes(line, maxBytes);
			taken.push(shown);
			cutLine = { line: i + 1, shownChars: shown.length, totalChars: line.length };
			break;
		}
		taken.push(line);
		bytes += size;
	}

	const lastLine = start + taken.length;
	return {
		text: taken.join(""),
		firstLine: start + 1,
		lastLine,
		totalLines,
		nextOffset: lastLine < totalLines ? lastLine + 1 : null,
		cutLine,
	};
}
