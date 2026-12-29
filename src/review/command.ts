// `notor-mcp review <id> [--config <path>]`: serve one pending review in the browser,
// apply what the reviewer confirms, save the result in the review file, and exit.
//
// `submit_for_review` starts this command detached, with no stdio. Run by hand, it
// opens a pending review again. Its log goes to stderr, which is nowhere when it was
// started detached; what matters ends up in the review file.
//
// Step 5 exits on Confirm. Closing the tab without confirming leaves the process
// running until `MAX_SERVE_MS` after it started (one hour, decided 2026-12-30; the
// heartbeat exit is step 6). The review stays pending either way, and the same command
// opens it again.

import { spawn } from "node:child_process";
import { ObsidianCliBackend } from "../backend/obsidian-cli.js";
import { FileChangeLog } from "../change-log.js";
import { loadConfig, resolveConfigPath } from "../config.js";
import { PathGate } from "../gate.js";
import type { Logger } from "../log.js";
import { startReviewServer } from "./server.js";
import { claimServing, readReview, readServing, releaseServing, REVIEW_ID } from "./store.js";

/** The longest a review process serves a page, counted from its start, if nobody confirms it. */
export const MAX_SERVE_MS = 60 * 60 * 1000;

const USAGE = "usage: notor-mcp review <id> [--config <path>]   (ids look like r-7k2f)";

/** Open a URL in the default browser. macOS only; elsewhere the URL is logged. */
function openBrowser(url: string, log: Logger): void {
	if (process.platform !== "darwin") {
		log(`open this page in a browser: ${url}`);
		return;
	}
	const child = spawn("/usr/bin/open", [url], { detached: true, stdio: "ignore" });
	child.on("error", (e) => log(`could not open the browser: ${e.message}. The page is at ${url}`));
	child.unref();
}

/** Returns the exit code. */
export async function runReviewCommand(argv: readonly string[], env: NodeJS.ProcessEnv, log: Logger): Promise<number> {
	const positional = argv.filter((a, i) => a !== "--config" && argv[i - 1] !== "--config");
	const id = positional[1];
	if (id === undefined || positional.length > 2) {
		log(USAGE);
		return 2;
	}
	if (!REVIEW_ID.test(id)) {
		log(`"${id}" is not a review id. ${USAGE}`);
		return 2;
	}

	const config = await loadConfig(resolveConfigPath(argv, env));
	const review = await readReview(config.reviewsDir, id);
	if (review === null) {
		log(`there is no review ${id} in ${config.reviewsDir}`);
		return 1;
	}
	if (review.status !== "pending") {
		log(`review ${id} is ${review.status} already; there is nothing to do`);
		return 1;
	}
	if (review.vault !== config.vault) {
		log(`review ${id} is for the vault "${review.vault}", and this config is for "${config.vault}"`);
		return 1;
	}

	// Another process may serve it already: then show that page instead.
	const other = await readServing(config.reviewsDir, id);
	if (other) {
		log(`review ${id} is already open (process ${other.pid})`);
		if (config.review.openBrowser) openBrowser(other.url, log);
		return 0;
	}

	const backend = new ObsidianCliBackend({ bin: config.obsidianBin, vault: config.vault, log });
	const deps = {
		backend,
		gate: new PathGate(config, backend),
		changeLog: new FileChangeLog(config.changeLog, review.session),
		log,
	};
	const running = await startReviewServer({ review, reviewsDir: config.reviewsDir, deps });
	if (!(await claimServing(config.reviewsDir, id, { pid: process.pid, url: running.url, startedAt: new Date().toISOString() }))) {
		await running.close();
		const winner = await readServing(config.reviewsDir, id);
		log(`review ${id} was opened by another process at the same time`);
		if (winner && config.review.openBrowser) openBrowser(winner.url, log);
		return 0;
	}

	const release = () => releaseServing(config.reviewsDir, id).catch(() => {});
	const onSignal = () => { void release().then(() => process.exit(130)); };
	process.once("SIGINT", onSignal);
	process.once("SIGTERM", onSignal);
	process.once("SIGHUP", onSignal);

	log(`serving review ${id} (${review.notes.length} note${review.notes.length === 1 ? "" : "s"}) on 127.0.0.1:${running.port}`);
	if (config.review.openBrowser) openBrowser(running.url, log);

	let timer: NodeJS.Timeout | undefined;
	const outcome = await Promise.race([
		running.done.then(() => "confirmed" as const),
		new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), MAX_SERVE_MS); }),
	]);
	clearTimeout(timer);
	await release();
	await running.close();
	log(outcome === "confirmed" ? `review ${id} confirmed` : `review ${id} was not confirmed in time; it stays pending`);
	return 0;
}
