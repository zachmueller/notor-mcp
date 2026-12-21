// search_vault. Name, description and the parameters it has follow Notor
// (src/extensions/builtin-tool-scaffolds/search-vault.ts).
//
// Backed by the CLI's `search:context`, which searches the files on disk and returns
// matching lines only. So Notor's `context_lines`, `file_pattern`, `modified_after`,
// `modified_before` and the `backlinks` / `modified` sort orders are not offered:
// a parameter that is accepted and ignored would be worse than one that is absent.
// Files are ordered by match count, which is Notor's default.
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

export const name = "search_vault";
export const description = "Search across notes in the vault using regex or text patterns.";

export const inputSchema = {
	query: z.string().describe("Regex pattern or text string to search for. Matching ignores case."),
	path: z.string().default("").describe("Directory to search within, relative to vault root."),
	limit: z.number().default(SEARCH_DEFAULT_LIMIT).describe("Maximum number of files to return."),
	offset: z.number().default(0).describe("Number of files to skip for pagination."),
};

export interface SearchVaultArgs {
	query: string;
	path?: string | undefined;
	limit?: number | undefined;
	offset?: number | undefined;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export async function run(ctx: ToolContext, args: SearchVaultArgs): Promise<ToolResult> {
	if (args.query.trim() === "") return fail("Missing required parameter: query");
	const limit = clamp(args.limit, SEARCH_DEFAULT_LIMIT, 1, SEARCH_MAX_LIMIT);
	const offset = clamp(args.offset, 0, 0, Number.MAX_SAFE_INTEGER);

	const folder = await existingFolder(ctx, args.path ?? "");
	if (isResult(folder)) return folder;

	const hits = await ctx.backend.search(args.query, folder.path);
	const files = hits
		.filter((hit) => !ctx.gate.isExcluded(hit.file))
		.map(groupByLine)
		.sort((a, b) => b.matchCount - a.matchCount || (fold(a.file) < fold(b.file) ? -1 : 1));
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
		const part = `${file.file} (${plural(file.matchCount, "match", "matches")})\n${lines.join("\n")}`;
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
