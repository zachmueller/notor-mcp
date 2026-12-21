// list_vault. Name, description and parameters follow Notor
// (src/extensions/builtin-tool-scaffolds/list-vault.ts), including its default order:
// last modified first.
//
// Backed by a fixed `eval` that returns every folder and file below the folder, with
// each file's modified time and size. The result is text, one item per line, not
// Notor's JSON: a folder as `path/`, a file as `path  (modified, size)`.
//
// Two things differ from Notor. A page also ends early at `LIST_MAX_CHARS`, so that it
// stays under Claude Code's output cap. And a recursive listing with a date filter
// holds files only: every folder below the start would otherwise follow the few files
// that matched (in a real vault, about 460 files and then 4,230 folders).

import { z } from "zod";
import type { FileEntry } from "../backend/types.js";
import { LIST_DEFAULT_LIMIT, LIST_MAX_CHARS, LIST_MAX_LIMIT } from "../limits.js";
import { fold, parentOf } from "../paths.js";
import { clamp, existingFolder, fail, fitLines, isResult, ok, type ToolContext, type ToolResult } from "./context.js";
import { isoTime, parseTimeBounds, withinBounds } from "./time-bound.js";

export const name = "list_vault";
export const description = "List the folder and note structure of the vault or a subdirectory.";

export const inputSchema = {
	path: z.string().default("").describe("Directory to list, relative to vault root."),
	recursive: z.boolean().default(false).describe("Whether to list contents recursively."),
	limit: z.number().default(LIST_DEFAULT_LIMIT).describe("Maximum number of items to return."),
	offset: z.number().default(0).describe("Number of items to skip for pagination."),
	sort_by: z
		.enum(["last_modified", "alphabetical"])
		.default("last_modified")
		.describe("Sort order: 'last_modified' or 'alphabetical'."),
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
};

export interface ListVaultArgs {
	path?: string | undefined;
	recursive?: boolean | undefined;
	limit?: number | undefined;
	offset?: number | undefined;
	sort_by?: "last_modified" | "alphabetical" | undefined;
	modified_after?: string | undefined;
	modified_before?: string | undefined;
}

const byName = (a: string, b: string) => {
	const fa = fold(a);
	const fb = fold(b);
	return fa < fb ? -1 : fa > fb ? 1 : 0;
};

const fileLine = (file: FileEntry) => `${file.path}  (${isoTime(file.mtime)}, ${file.size} bytes)`;

export async function run(ctx: ToolContext, args: ListVaultArgs, now: number = Date.now()): Promise<ToolResult> {
	const limit = clamp(args.limit, LIST_DEFAULT_LIMIT, 1, LIST_MAX_LIMIT);
	const offset = clamp(args.offset, 0, 0, Number.MAX_SAFE_INTEGER);
	const bounds = parseTimeBounds(args.modified_after, args.modified_before, now);
	if (typeof bounds === "string") return fail(bounds);

	const folder = await existingFolder(ctx, args.path ?? "");
	if (isResult(folder)) return folder;

	const listing = await ctx.backend.list(folder.path);
	if (listing === null) return fail(`Folder not found: ${folder.path}`);

	// The backend lists everything below the folder. Keep direct children unless asked.
	const wanted = (p: string) => (args.recursive || parentOf(p) === folder.path) && !ctx.gate.isExcluded(p);
	const filtered = bounds.after !== null || bounds.before !== null;
	// As in Notor, a date filter applies to files. Folders have no date: the direct
	// children stay, to show where to look further, and a recursive listing drops them.
	const folders = filtered && args.recursive ? [] : listing.folders.filter(wanted).sort(byName);
	const files = listing.files.filter((file) => wanted(file.path) && withinBounds(file.mtime, bounds));

	// last_modified: newest first, then the folders. alphabetical: folders first.
	const items =
		args.sort_by === "alphabetical"
			? [...folders.map((p) => `${p}/`), ...files.sort((a, b) => byName(a.path, b.path)).map(fileLine)]
			: [
					...files.sort((a, b) => b.mtime - a.mtime || byName(a.path, b.path)).map(fileLine),
					...folders.map((p) => `${p}/`),
				];

	const where = folder.path === "" ? "The vault root" : `${folder.path}/`;
	if (items.length === 0) return ok(filtered ? `${where} has nothing modified in that time.` : `${where} is empty.`);
	const upToLimit = items.slice(offset, offset + limit);
	if (upToLimit.length === 0) return ok(`${where} has ${items.length} items. offset=${offset} is past the last one.`);
	const page = upToLimit.slice(0, fitLines(upToLimit, LIST_MAX_CHARS));
	const rest = items.length - offset - page.length;
	const footer = rest > 0 ? `\n(${rest} more not shown. Continue with offset=${offset + page.length}.)` : "";
	return ok(page.join("\n") + footer);
}
