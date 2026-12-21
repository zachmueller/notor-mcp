// search_vault. Name, description and the parameters it has follow Notor
// (src/extensions/builtin-tool-scaffolds/search-vault.ts).
//
// Backed by the CLI's `search:context`, which searches the files on disk and returns
// matching lines only. The query is always sent as a regular expression. Notor's
// `context_lines`, `file_pattern` and the `backlinks` sort order are not offered: a
// parameter that is accepted and ignored would be worse than one that is absent.
//
// Sorting or filtering by date needs each file's modified time, which the search does
// not return. Only then is the folder listed as well, to get the times.
//
// `excludePaths` is applied to the hits before the page is cut, so a page is never
// short because of files that were filtered out.

import { z } from "zod";
import {
	SEARCH_DEFAULT_LIMIT, SEARCH_LINE_LEAD_CHARS, SEARCH_LINE_MAX_CHARS, SEARCH_MAX_CHARS, SEARCH_MAX_LIMIT,
	SEARCH_MAX_LINES_PER_FILE,
} from "../limits.js";
import { fold } from "../paths.js";
import { clamp, existingFolder, fail, isResult, ok, type ToolContext, type ToolResult } from "./context.js";
import { groupByLine, windowLine } from "./search-trim.js";
import { isoTime, parseTimeBounds, withinBounds } from "./time-bound.js";

export const name = "search_vault";
export const description = "Search across notes in the vault using regex or text patterns.";

export const inputSchema = {
	query: z.string().describe("Regex pattern or text string to search for. Matching ignores case."),
	path: z.string().default("").describe("Directory to search within, relative to vault root."),
	sort_by: z
		.enum(["match_count", "modified"])
		.default("match_count")
		.describe("Sort order for results: 'match_count' or 'modified'."),
	modified_after: z
		.string()
		.default("")
		.describe(
			"Only include files modified after this time. Accepts ISO 8601 (e.g. '2026-05-01T00:00:00Z') or relative duration (e.g. '7d', '24h', '2h30m').",
		),
	modified_before: z
		.string()
		.default("")
		.describe("Only include files modified before this time. Accepts ISO 8601 or relative duration (e.g. '30d', '12h')."),
	limit: z.number().default(SEARCH_DEFAULT_LIMIT).describe("Maximum number of files to return."),
	offset: z.number().default(0).describe("Number of files to skip for pagination."),
};

export interface SearchVaultArgs {
	query: string;
	path?: string | undefined;
	sort_by?: "match_count" | "modified" | undefined;
	modified_after?: string | undefined;
	modified_before?: string | undefined;
	limit?: number | undefined;
	offset?: number | undefined;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export async function run(ctx: ToolContext, args: SearchVaultArgs, now: number = Date.now()): Promise<ToolResult> {
	if (args.query.trim() === "") return fail("Missing required parameter: query");
	const limit = clamp(args.limit, SEARCH_DEFAULT_LIMIT, 1, SEARCH_MAX_LIMIT);
	const offset = clamp(args.offset, 0, 0, Number.MAX_SAFE_INTEGER);
	const bounds = parseTimeBounds(args.modified_after, args.modified_before, now);
	if (typeof bounds === "string") return fail(bounds);
	const byDate = args.sort_by === "modified";
	const needTimes = byDate || bounds.after !== null || bounds.before !== null;

	const folder = await existingFolder(ctx, args.path ?? "");
	if (isResult(folder)) return folder;

	const hits = (await ctx.backend.search(args.query, folder.path)).filter((hit) => !ctx.gate.isExcluded(hit.file));

	// Modified times, only when the call needs them and there is something to look up.
	const mtimes = new Map<string, number>();
	if (needTimes && hits.length > 0) {
		const listing = await ctx.backend.list(folder.path);
		for (const file of listing?.files ?? []) mtimes.set(file.path, file.mtime);
	}
	// A hit whose time is unknown (the file appeared between the two calls) is kept
	// out of a date filter and sorts last.
	const mtime = (file: string) => mtimes.get(file) ?? null;
	const byPath = (a: string, b: string) => (fold(a) < fold(b) ? -1 : 1);

	const files = hits
		.filter((hit) => {
			if (bounds.after === null && bounds.before === null) return true;
			const time = mtime(hit.file);
			return time !== null && withinBounds(time, bounds);
		})
		.map(groupByLine)
		.sort((a, b) =>
			byDate
				? (mtime(b.file) ?? 0) - (mtime(a.file) ?? 0) || byPath(a.file, b.file)
				: b.matchCount - a.matchCount || byPath(a.file, b.file),
		);
	if (files.length === 0) return ok("No matches found.");

	const totalMatches = files.reduce((sum, file) => sum + file.matchCount, 0);
	const parts: string[] = [];
	let size = 0;
	let shown = 0;
	for (const file of files.slice(offset, offset + limit)) {
		const lines = file.lines.slice(0, SEARCH_MAX_LINES_PER_FILE).map(
			(l) => `  ${l.line}: ${windowLine(l.text, args.query, SEARCH_LINE_MAX_CHARS, SEARCH_LINE_LEAD_CHARS)}`,
		);
		const hidden = file.lines.length - lines.length;
		if (hidden > 0) lines.push(`  (${plural(hidden, "more matching line", "more matching lines")} in this file)`);
		const time = mtime(file.file);
		const when = time === null ? "" : `, modified ${isoTime(time)}`;
		const part = `${file.file} (${plural(file.matchCount, "match", "matches")}${when})\n${lines.join("\n")}`;
		// Stop before the result grows too large, but always return at least one file.
		if (shown > 0 && size + part.length > SEARCH_MAX_CHARS) break;
		parts.push(part);
		size += part.length;
		shown++;
	}

	const header = `${plural(totalMatches, "match", "matches")} in ${plural(files.length, "file", "files")}.`;
	if (shown === 0) {
		return ok(`${header} offset=${offset} is past the last file.`);
	}
	const rest = files.length - offset - shown;
	const footer =
		rest > 0
			? `\n\n(${plural(rest, "more file", "more files")} not shown. Continue with offset=${offset + shown}.)`
			: "";
	return ok(`${header}\n\n${parts.join("\n\n")}${footer}`);
}
