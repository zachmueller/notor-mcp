// `notor-mcp review` from the command line:
//
//   notor-mcp review <id>            serve one pending review in the browser, apply what
//                                    the reviewer confirms (or drop it at Discard), save
//                                    the outcome in the review file, and exit
//   notor-mcp review                 list the pending reviews of the config's vault
//   notor-mcp review --discard <id>  discard a pending review without opening its page
//
// `submit_for_review` starts the first form detached, with no stdio. Run by hand, it
// opens a pending review again. Its log goes to stderr, which is nowhere when it was
// started detached; what matters ends up in the review file. The list and the discard
// are for a person to read, so they print to stdout: this command never speaks MCP.
//
// The served form exits on Confirm or Discard, and when no page is open any more: about
// a minute after the tab is closed, after five minutes without a heartbeat, or when no
// page was loaded within ten minutes (see server.ts). There is no other limit (the
// one-hour cap of step 5 was dropped, decided 2026-12-30). The review then stays
// pending, and the same command opens it again.

import { spawn } from "node:child_process";
import { ObsidianCliBackend } from "../backend/obsidian-cli.js";
import { FileChangeLog } from "../change-log.js";
import { loadConfig, resolveConfigPath } from "../config.js";
import { PathGate } from "../gate.js";
import type { Logger } from "../log.js";
import { ID_PLACEHOLDER, reviewCommand } from "./launch.js";
import { describePending, describeUnreadable, pendingReviews } from "./list.js";
import { startReviewServer, type IdleReason } from "./server.js";
import { claimServing, discardReview, readReview, readServing, releaseServing, REVIEW_ID } from "./store.js";

const USAGE =
	"usage: notor-mcp review [<id> | --discard <id>] [--config <path>]   (ids look like r-7k2f; with no id, lists the pending reviews)";

const IDLE_LOG: Record<IdleReason, string> = {
	closed: "its page was closed",
	silent: "its page sent no heartbeat for five minutes",
	"never-loaded": "no page was loaded within ten minutes",
};

/** Where the list and the discard report go: stdout, one line at a time. */
export type Output = (line: string) => void;
const stdout: Output = (line) => { process.stdout.write(`${line}\n`); };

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
export async function runReviewCommand(
	argv: readonly string[],
	env: NodeJS.ProcessEnv,
	log: Logger,
	out: Output = stdout,
): Promise<number> {
	const rest = argv.slice(1).filter((a, i, all) => a !== "--config" && all[i - 1] !== "--config");
	const discard = rest.includes("--discard");
	const positional = rest.filter((a) => a !== "--discard");
	const id = positional[0];
	if (positional.length > 1 || rest.filter((a) => a === "--discard").length > 1 || (discard && id === undefined)) {
		log(USAGE);
		return 2;
	}
	if (id !== undefined && !REVIEW_ID.test(id)) {
		log(`"${id}" is not a review id. ${USAGE}`);
		return 2;
	}

	const configPath = resolveConfigPath(argv, env);
	const config = await loadConfig(configPath);
	if (id === undefined) return listPending(config.reviewsDir, config.vault, configPath, out);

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
	if (discard) return discardOne(config.reviewsDir, id, log, out);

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

	const outcome = await Promise.race([
		running.done.then((r) => ({ finished: r.status })),
		running.idle.then((reason) => ({ idle: reason })),
	]);
	await release();
	await running.close();
	if ("finished" in outcome) log(`review ${id} ${outcome.finished}`);
	else log(`review ${id} stays pending: ${IDLE_LOG[outcome.idle]}; \`notor-mcp review ${id}\` opens it again`);
	return 0;
}

async function listPending(dir: string, vault: string, configPath: string, out: Output): Promise<number> {
	const { pending, unreadable, otherVaults } = await pendingReviews(dir, vault);
	if (pending.length === 0 && unreadable.length === 0) {
		out(`No pending reviews for the vault "${vault}".`);
	} else {
		out(`${pending.length} pending review${pending.length === 1 ? "" : "s"} for the vault "${vault}":`);
		for (const entry of [...describePending(pending, { now: new Date() }), ...describeUnreadable(unreadable)]) out(entry);
		if (pending.length > 0) {
			out("");
			out(`To open one:                    ${reviewCommand(configPath, ["review", ID_PLACEHOLDER])}`);
			out(`To discard one without opening: ${reviewCommand(configPath, ["review", "--discard", ID_PLACEHOLDER])}`);
		}
	}
	if (otherVaults > 0) out(`(${otherVaults} pending review${otherVaults === 1 ? "" : "s"} for other vaults not listed.)`);
	return 0;
}

async function discardOne(dir: string, id: string, log: Logger, out: Output): Promise<number> {
	// A page that is open could be confirming right now: the reviewer discards it there.
	const serving = await readServing(dir, id);
	if (serving) {
		log(`review ${id} is open in process ${serving.pid}; discard it with the Discard button on its page. Nothing was discarded.`);
		return 1;
	}
	const outcome = await discardReview(dir, id, "command");
	if (outcome.status === "missing") {
		log(`there is no review ${id} in ${dir}`);
		return 1;
	}
	if (outcome.status === "not-pending") {
		log(`review ${id} is ${outcome.review.status} already; there is nothing to do`);
		return 1;
	}
	const notes = outcome.review.notes;
	out(`Discarded review ${id} (${notes.length} note${notes.length === 1 ? "" : "s"}). Nothing was written, and its notes can be edited again:`);
	for (const n of notes) out(`    ${n.path}${n.baseContent === null ? " (new note)" : ""}`);
	return 0;
}
