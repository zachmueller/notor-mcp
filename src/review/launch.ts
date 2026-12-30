// Starting the review process for a submitted batch (design note, "Review is
// non-blocking and runs in its own process").
//
// `submit_for_review` saves the batch, then starts `notor-mcp review <id>` from the
// same entry point: `process.execPath` (the MCP inherits whatever PATH Claude Code was
// started with), detached, with no stdio, and `unref()`ed, so the review outlives the
// tool call and the session. It is the same command the user runs by hand to open a
// review again.
//
// The call then waits a moment for the process to report its page in
// `<id>.serving.json`, so that the result can say truthfully whether the page is up.
// It never waits for the review itself.

import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { Logger } from "../log.js";
import { pruneReviews, pruneSummary } from "./prune.js";
import { readServing, servingFile } from "./store.js";

/** dist/index.js (or src/index.ts under a test runner). */
export const ENTRY = fileURLToPath(new URL("../index.js", import.meta.url));

/** How long `submit_for_review` waits for the page to be reported. */
export const LAUNCH_WAIT_MS = 5_000;

export type LaunchOutcome =
	/** The review process serves the page. */
	| { status: "serving" }
	/** The process could not be started, or ended without serving the page. */
	| { status: "failed"; error: string };

export interface ReviewLauncher {
	/** The folder submitted reviews are saved in. */
	readonly dir: string;
	/** This server process's id, recorded in each review it submits. */
	readonly session: string;
	readonly vault: string;
	/** Whether the review process opens the user's browser (`review.openBrowser`). */
	readonly opensBrowser: boolean;
	/** The file in which a running review process gives its page's address. */
	servingFile(id: string): string;
	/** Start the review process for a saved review. */
	launch(id: string): Promise<LaunchOutcome>;
	/** The shell command that serves a review by hand. `"<id>"` gives a template. */
	command(id: string): string;
	/** The shell command that discards a pending review without opening it. */
	discardCommand(id: string): string;
	/** Remove old finished reviews and leftovers from the folder. Never throws. */
	prune(): Promise<void>;
}

type Spawn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

export interface ProcessLauncherOptions {
	dir: string;
	session: string;
	vault: string;
	/** The config file this server was started with, passed on to the review process. */
	configPath: string;
	opensBrowser: boolean;
	entry?: string;
	spawn?: Spawn;
	waitMs?: number;
	log?: Logger;
}

/** A placeholder for a review id in a command shown as a template. Left unquoted. */
export const ID_PLACEHOLDER = "<id>";

const shellQuote = (s: string) =>
	s === ID_PLACEHOLDER || /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`;

/** The command line, for a person to run, that runs `notor-mcp <args> --config <configPath>`. */
export function reviewCommand(configPath: string, args: readonly string[], entry: string = ENTRY): string {
	return [process.execPath, entry, ...args, "--config", configPath].map(shellQuote).join(" ");
}

export class ProcessReviewLauncher implements ReviewLauncher {
	readonly dir: string;
	readonly session: string;
	readonly vault: string;
	readonly opensBrowser: boolean;
	private readonly configPath: string;
	private readonly entry: string;
	private readonly spawn: Spawn;
	private readonly waitMs: number;
	private readonly log: Logger;

	constructor(options: ProcessLauncherOptions) {
		this.dir = options.dir;
		this.session = options.session;
		this.vault = options.vault;
		this.configPath = options.configPath;
		this.opensBrowser = options.opensBrowser;
		this.entry = options.entry ?? ENTRY;
		this.spawn = options.spawn ?? nodeSpawn;
		this.waitMs = options.waitMs ?? LAUNCH_WAIT_MS;
		this.log = options.log ?? (() => {});
	}

	async prune(): Promise<void> {
		try {
			const summary = pruneSummary(await pruneReviews(this.dir));
			if (summary) this.log(`${summary} in ${this.dir}`);
		} catch (e) {
			this.log(`could not prune ${this.dir}: ${(e as Error).message}`);
		}
	}

	servingFile(id: string): string {
		return servingFile(this.dir, id);
	}

	args(id: string): string[] {
		return [this.entry, "review", id, "--config", this.configPath];
	}

	command(id: string): string {
		return reviewCommand(this.configPath, ["review", id], this.entry);
	}

	discardCommand(id: string): string {
		return reviewCommand(this.configPath, ["review", "--discard", id], this.entry);
	}

	async launch(id: string): Promise<LaunchOutcome> {
		let ended: string | null = null;
		let child: ChildProcess;
		try {
			child = this.spawn(process.execPath, this.args(id), { detached: true, stdio: "ignore" });
		} catch (e) {
			return { status: "failed", error: `the review process could not be started: ${(e as Error).message}` };
		}
		child.on("error", (e) => { ended = `the review process could not be started: ${e.message}`; });
		child.on("exit", (code, signal) => { ended ??= `the review process ended (${signal ?? `exit code ${code}`}) without serving the page`; });
		child.unref();

		const start = Date.now();
		for (;;) {
			if (await readServing(this.dir, id)) return { status: "serving" };
			if (ended !== null) return { status: "failed", error: ended };
			if (Date.now() - start > this.waitMs) {
				return { status: "failed", error: `the review process did not report its page within ${this.waitMs / 1000} s` };
			}
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
	}
}

/** A launcher that only records what it was asked to start, for tests. */
export class RecordingReviewLauncher implements ReviewLauncher {
	readonly launched: string[] = [];
	/** What the next `launch` returns. */
	outcome: LaunchOutcome = { status: "serving" };
	opensBrowser = true;

	constructor(
		readonly dir: string = "/nonexistent/notor-mcp-test/reviews",
		readonly session: string = "s-test",
		readonly vault: string = "test-vault",
	) {}

	servingFile(id: string): string {
		return servingFile(this.dir, id);
	}

	async launch(id: string): Promise<LaunchOutcome> {
		this.launched.push(id);
		return this.outcome;
	}

	command(id: string): string {
		return `notor-mcp review ${id}`;
	}

	discardCommand(id: string): string {
		return `notor-mcp review --discard ${id}`;
	}

	/** How many times `prune` was called. */
	pruned = 0;

	async prune(): Promise<void> {
		this.pruned++;
	}
}
