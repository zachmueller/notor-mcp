// list_vault. Name, description and the parameters it has follow Notor
// (src/extensions/builtin-tool-scaffolds/list-vault.ts).
//
// Backed by the CLI's `files` and `folders`, which return paths and nothing else. So
// Notor's `sort_by` (its default is last modified), `modified_after` and
// `modified_before` are not offered, and items carry no size or date. The order is
// folders first, then files, each alphabetical.

import { z } from "zod";
import { LIST_DEFAULT_LIMIT, LIST_MAX_LIMIT } from "../limits.js";
import { fold, parentOf } from "../paths.js";
import { clamp, existingFolder, fail, isResult, ok, type ToolContext, type ToolResult } from "./context.js";

export const name = "list_vault";
export const description = "List the folder and note structure of the vault or a subdirectory.";

export const inputSchema = {
	path: z.string().default("").describe("Directory to list, relative to vault root."),
	recursive: z.boolean().default(false).describe("Whether to list contents recursively."),
	limit: z.number().default(LIST_DEFAULT_LIMIT).describe("Maximum number of items to return."),
	offset: z.number().default(0).describe("Number of items to skip for pagination."),
};

export interface ListVaultArgs {
	path?: string | undefined;
	recursive?: boolean | undefined;
	limit?: number | undefined;
	offset?: number | undefined;
}

const byName = (a: string, b: string) => {
	const fa = fold(a);
	const fb = fold(b);
	return fa < fb ? -1 : fa > fb ? 1 : 0;
};

export async function run(ctx: ToolContext, args: ListVaultArgs): Promise<ToolResult> {
	const limit = clamp(args.limit, LIST_DEFAULT_LIMIT, 1, LIST_MAX_LIMIT);
	const offset = clamp(args.offset, 0, 0, Number.MAX_SAFE_INTEGER);

	const folder = await existingFolder(ctx, args.path ?? "");
	if (isResult(folder)) return folder;

	const listing = await ctx.backend.list(folder.path);
	if (listing === null) return fail(`Folder not found: ${folder.path}`);

	// The CLI lists everything below the folder. Keep direct children unless asked.
	const wanted = (p: string) => (args.recursive || parentOf(p) === folder.path) && !ctx.gate.isExcluded(p);
	const items = [
		...listing.folders.filter(wanted).sort(byName).map((p) => `${p}/`),
		...listing.files.filter(wanted).sort(byName),
	];

	const where = folder.path === "" ? "The vault root" : `${folder.path}/`;
	if (items.length === 0) return ok(`${where} is empty.`);
	const page = items.slice(offset, offset + limit);
	if (page.length === 0) return ok(`${where} has ${items.length} items. offset=${offset} is past the last one.`);
	const rest = items.length - offset - page.length;
	const footer = rest > 0 ? `\n(${rest} more not shown. Continue with offset=${offset + page.length}.)` : "";
	return ok(page.join("\n") + footer);
}
