// The MCP server: the read tools and the write tools, registered on an `McpServer`.
//
// The write tools apply under `autoApprovePaths` only, and refuse everywhere else.
// Staging and review come in later steps.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ZodRawShape } from "zod";
import { runTool, type ToolContext, type ToolResult } from "./tools/context.js";
import * as getBacklinks from "./tools/get-backlinks.js";
import * as getOutlinks from "./tools/get-outlinks.js";
import * as listVault from "./tools/list-vault.js";
import * as readFrontmatter from "./tools/read-frontmatter.js";
import * as readNote from "./tools/read-note.js";
import * as replaceInNote from "./tools/replace-in-note.js";
import * as searchVault from "./tools/search-vault.js";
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

const toContent = (result: ToolResult) => ({
	content: result.blocks.map((text) => ({ type: "text" as const, text })),
	...(result.isError ? { isError: true } : {}),
});

/** Build the server. The caller connects it to a transport. */
export function createServer(ctx: ToolContext): McpServer {
	const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

	// The SDK validates the arguments against `inputSchema` before the handler runs,
	// so `args` has the shape the tool's `run` declares.
	const register = <Args>(tool: Tool<Args>) => {
		server.registerTool(
			tool.name,
			{ description: tool.description, inputSchema: tool.inputSchema },
			async (args: unknown) => toContent(await runTool(ctx, tool.name, () => tool.run(ctx, args as Args))),
		);
	};

	register(readNote);
	register(searchVault);
	register(listVault);
	register(readFrontmatter);
	register(getBacklinks);
	register(getOutlinks);
	register(writeNote);
	register(replaceInNote);
	register(updateFrontmatter);
	return server;
}
