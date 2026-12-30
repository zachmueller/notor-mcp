#!/usr/bin/env node
// notor-mcp entry point.
//   notor-mcp [--config <path>]   -> stdio MCP server (what Claude Code launches)
//   notor-mcp review <id> [--config <path>]
//                                 -> serve a pending review in the browser, apply what the
//                                    user confirms (or drop it at Discard), and exit (what
//                                    submit_for_review starts)
//   notor-mcp review [--config <path>]
//                                 -> list the pending reviews (on stdout)
//   notor-mcp review --discard <id> [--config <path>]
//                                 -> discard a pending review without opening it
//
// In the server, stdout belongs to the MCP protocol and everything else goes to stderr.
// The review command never speaks MCP; its list and discard report go to stdout.

import { randomBytes } from "node:crypto";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ObsidianCliBackend } from "./backend/obsidian-cli.js";
import { FileChangeLog } from "./change-log.js";
import { ConfigError, loadConfig, resolveConfigPath } from "./config.js";
import { PathGate } from "./gate.js";
import { stderrLog as log } from "./log.js";
import { ProcessReviewLauncher } from "./review/launch.js";
import { runReviewCommand } from "./review/command.js";
import { createServer, serverInstructions } from "./server.js";
import { checkStartup } from "./startup.js";
import { newWriteState } from "./tools/context.js";

async function main(): Promise<void> {
	const argv = process.argv.slice(2);
	if (argv[0] === "review") {
		// Exit explicitly: nothing the review process started may keep it alive (design
		// note: "Nothing is left running in the background").
		const code = await runReviewCommand(argv, process.env, log);
		process.stderr.write("", () => process.exit(code));
		return;
	}

	const configPath = resolveConfigPath(argv, process.env);
	const config = await loadConfig(configPath);

	const backend = new ObsidianCliBackend({ bin: config.obsidianBin, vault: config.vault, log });
	const gate = new PathGate(config, backend);
	// One server process serves one Claude Code session, so its id names the session in
	// the change log.
	const session = `s-${randomBytes(4).toString("hex")}`;
	const writes = newWriteState(new FileChangeLog(config.changeLog, session));
	const reviews = new ProcessReviewLauncher({
		dir: config.reviewsDir,
		session,
		vault: config.vault,
		configPath,
		opensBrowser: config.review.openBrowser,
		log,
	});
	const server = createServer(
		{ backend, gate, log, writes, reviews, repoNotes: config.repoNotes },
		{ instructions: serverInstructions(config.autoApprovePaths.map((p) => p.display)) },
	);

	// Connect first: the handshake must not wait for Obsidian. The check only reports.
	// Each tool call finds out for itself whether Obsidian can be reached.
	await server.connect(new StdioServerTransport());
	log(`serving vault "${config.vault}" (config: ${configPath}, session ${session})`);
	// Old finished reviews go now, in the background, so the start never waits for it.
	void reviews.prune();

	const startup = await checkStartup({ bin: config.obsidianBin, vault: config.vault });
	log(
		startup.verdict === "ready"
			? "startup check: ready"
			: `startup check: ${startup.verdict}. ${startup.message} Tools will report this until it is fixed.`,
	);
	// An early warning only: the move snippet checks the setting again before every move.
	if (startup.verdict === "ready") {
		try {
			if (!(await backend.linkUpdatesOn())) {
				log(`startup check: Obsidian's "Automatically update internal links" is off, so move_note refuses every move until it is turned on (Settings → Files and links).`);
			}
		} catch (e) {
			log(`startup check: could not read the link setting: ${(e as Error).message}`);
		}
	}
}

main().catch((e: unknown) => {
	if (e instanceof ConfigError) log(`config error: ${e.message}`);
	else log(`fatal: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
	process.exit(1);
});
