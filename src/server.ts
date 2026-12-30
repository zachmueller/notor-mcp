// The MCP server: the read tools, get_note_context, the write tools, move_note, list_staged, discard_staged,
// submit_for_review and get_review_result, registered on an `McpServer`, with the
// staging contract in the server's `instructions`.
//
// The write tools apply under `autoApprovePaths` and stage everywhere else. While
// anything is staged, every response ends with a reminder block, so that a staged edit
// is never mistaken for a done one. Once a review this session submitted is confirmed
// or discarded, every response carries a notice before that reminder, until its result
// is read.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ZodRawShape } from "zod";
import { finishedNotice } from "./review/watch.js";
import { stagedReminder } from "./staging.js";
import { notice, runTool, type ToolContext, type ToolResult } from "./tools/context.js";
import * as discardStaged from "./tools/discard-staged.js";
import * as getBacklinks from "./tools/get-backlinks.js";
import * as getNoteContext from "./tools/get-note-context.js";
import * as getOutlinks from "./tools/get-outlinks.js";
import * as getReviewResult from "./tools/get-review-result.js";
import * as listStaged from "./tools/list-staged.js";
import * as listVault from "./tools/list-vault.js";
import * as moveNote from "./tools/move-note.js";
import * as readFrontmatter from "./tools/read-frontmatter.js";
import * as readNote from "./tools/read-note.js";
import * as replaceInNote from "./tools/replace-in-note.js";
import * as searchVault from "./tools/search-vault.js";
import * as submitForReview from "./tools/submit-for-review.js";
import * as updateFrontmatter from "./tools/update-frontmatter.js";
import * as writeNote from "./tools/write-note.js";

export const SERVER_NAME = "notor-mcp";
export const SERVER_VERSION = "0.0.0";

interface Tool<Args> {
	name: string;
	description: string;
	inputSchema: ZodRawShape;
	run(ctx: ToolContext, args: Args): Promise<ToolResult>;
}

/**
 * What Claude Code shows at the start of a session even while the tools' schemas are
 * not loaded (spike 07; design note, "The server also sends MCP `instructions`"). Keep
 * it in step with the `CLAUDE.md` policy.
 */
export function serverInstructions(autoApprovePaths: readonly string[]): string {
	const approved = autoApprovePaths.length > 0 ? autoApprovePaths.map((p) => `"${p}"`).join(", ") : "(none)";
	return [
		"notor-mcp is the only way to change notes in the user's Obsidian vault.",
		"- get_note_context, with your working directory as cwd, says which notes belong to the repository you are working in.",
		`- Writes (write_note, replace_in_note, update_frontmatter) under ${approved} apply at once. Writes to any other note are STAGED: they are NOT applied, nothing is written to the vault, and the result says "NOT applied". A staged edit is not done until the user confirms it.`,
		`- move_note applies at once when the note and its new path are both under ${approved}; any other move is STAGED like an edit, and the note keeps its old path until the user confirms it. Obsidian rewrites the links to a moved note across the vault.`,
		"- When the staged edits are ready, call submit_for_review. The user then reviews them in the browser and decides what is written. Staged edits that are not submitted are lost when the MCP restarts.",
		"- Once the user confirms a review, a later notor-mcp response says so. Then call get_review_result once with its id, to see per note what was applied, modified, rejected or failed. Don't poll it before that.",
		"- read_note returns a note with staged edits as the edits leave it, with a separate warning; raw=true returns the file on disk.",
		"- Never write to the vault with Bash (sed -i, cat >, cp, mv, rm) or any other tool, and never open, confirm or discard a review yourself.",
	].join("\n");
}

export interface ServerOptions {
	/** The `instructions` the server sends. */
	instructions?: string;
}

const toContent = (result: ToolResult) => ({
	content: result.blocks.map((text) => ({ type: "text" as const, text })),
	...(result.isError ? { isError: true } : {}),
});

/** Build the server. The caller connects it to a transport. */
export function createServer(ctx: ToolContext, options: ServerOptions = {}): McpServer {
	const server = new McpServer(
		{ name: SERVER_NAME, version: SERVER_VERSION },
		options.instructions === undefined ? {} : { instructions: options.instructions },
	);

	// After the tool has run, so that a get_review_result call has already ended the
	// notice for the review it read.
	const withReminders = async (result: ToolResult): Promise<ToolResult> => {
		const extra: string[] = [];
		const finished = await finishedReviews();
		if (finished.length > 0) extra.push(notice([finishedNotice(finished)]));
		const staged = ctx.writes.staging.size;
		if (staged > 0) extra.push(notice([stagedReminder(staged)]));
		return extra.length === 0 ? result : { ...result, blocks: [...result.blocks, ...extra] };
	};
	const finishedReviews = async () => {
		if (ctx.writes.submitted.size === 0) return [];
		try {
			return await ctx.writes.submitted.finished(ctx.reviews.dir);
		} catch (e) {
			ctx.log(`could not check the submitted reviews: ${(e as Error).message}`);
			return [];
		}
	};

	// The SDK validates the arguments against `inputSchema` before the handler runs,
	// so `args` has the shape the tool's `run` declares.
	const register = <Args>(tool: Tool<Args>) => {
		server.registerTool(
			tool.name,
			{ description: tool.description, inputSchema: tool.inputSchema },
			async (args: unknown) => toContent(await withReminders(await runTool(ctx, tool.name, () => tool.run(ctx, args as Args)))),
		);
	};

	register(readNote);
	register(searchVault);
	register(listVault);
	register(readFrontmatter);
	register(getBacklinks);
	register(getOutlinks);
	register(getNoteContext);
	register(writeNote);
	register(replaceInNote);
	register(updateFrontmatter);
	register(moveNote);
	register(listStaged);
	register(discardStaged);
	register(submitForReview);
	register(getReviewResult);
	return server;
}
