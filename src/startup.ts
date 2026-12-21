// The startup check: can Obsidian serve this vault right now, and if not, why not?
// Ported from `classify` in spikes/10-startup-detection/run.mjs.
//
// One connect and one call:
//   1. Connect to the CLI client's socket, `~/.obsidian-cli.sock`. If that fails,
//      Obsidian is not running (no process) or still starting (process there, socket
//      not yet: about a second).
//   2. `vault=<name> vault info=name`. Obsidian answers for itself in every state in
//      which it is running: the vault's name, the "not enabled" sentence,
//      `Vault not found.`, or `Command "…" not found` while the vault loads.
//
// The check has its own short timeouts. A socket that accepts and never answers holds
// the CLI client for ever (spike 10).
//
// The check only reports. Tools do not depend on its verdict: every call is classified
// again when it is made, because Obsidian can be quit, or its CLI switched off, while
// the server runs. The CLI client cannot start Obsidian, so calling it is always safe.

import { execFile } from "node:child_process";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { classifyResult, NOT_RUNNING_MESSAGE, parseVaultInfo } from "./backend/cli-parse.js";
import { runCli, type CliResult, type CliRunner } from "./backend/cli-runner.js";
import { BackendError } from "./backend/types.js";

export type StartupVerdict =
	| "ready"
	| "obsidian-not-running"
	| "starting"
	| "cli-not-enabled"
	| "vault-unknown"
	| "vault-loading"
	| "unexpected-answer";

export interface StartupResult {
	verdict: StartupVerdict;
	/** One sentence for the log, saying what to do when the verdict is not `ready`. */
	message: string;
}

export interface StartupOptions {
	bin: string;
	vault: string;
	/** The CLI client's socket. Built into the client as `$HOME/.obsidian-cli.sock`. */
	socketPath?: string;
	connectTimeoutMs?: number;
	callTimeoutMs?: number;
	/** How long to keep asking while Obsidian starts or the vault loads. */
	waitMs?: number;
	retryIntervalMs?: number;
	run?: CliRunner;
	connect?: (socketPath: string, timeoutMs: number) => Promise<string>;
	appRunning?: (bin: string) => Promise<boolean>;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Connect to a unix socket and hang up at once. Resolves to `"ok"` or the error code. */
export function tryConnect(socketPath: string, timeoutMs: number): Promise<string> {
	return new Promise((resolve) => {
		const socket = net.connect(socketPath);
		const timer = setTimeout(() => {
			socket.destroy();
			resolve("timeout");
		}, timeoutMs);
		socket.once("connect", () => {
			clearTimeout(timer);
			socket.destroy();
			resolve("ok");
		});
		socket.once("error", (e: NodeJS.ErrnoException) => {
			clearTimeout(timer);
			resolve(e.code ?? String(e));
		});
	});
}

/**
 * Is Obsidian's main process in the process table? The app's executable sits next to
 * the CLI client in the app bundle. `ps` is called by its absolute path, because the
 * server inherits whatever `PATH` Claude Code was started with.
 */
export function obsidianProcessRunning(bin: string): Promise<boolean> {
	const appMain = path.join(path.dirname(bin), "Obsidian");
	return new Promise((resolve) => {
		execFile("/bin/ps", ["-axo", "comm="], { maxBuffer: 8 << 20, timeout: 2000 }, (error, stdout) => {
			resolve(!error && stdout.split("\n").some((line) => line.trim() === appMain));
		});
	});
}

/** The verdict for one `vault info=name` answer. */
export function classifyVaultInfo(result: CliResult, vault: string): StartupResult {
	try {
		const stdout = classifyResult(result, { command: "vault", vault, alwaysPrints: true });
		if (parseVaultInfo(stdout) === vault) return { verdict: "ready", message: `vault "${vault}" is ready` };
	} catch (e) {
		if (e instanceof BackendError) {
			switch (e.kind) {
				case "obsidian-not-running":
				case "cli-not-enabled":
				case "vault-unknown":
				case "vault-loading":
					return { verdict: e.kind, message: e.message };
				default:
					return { verdict: "unexpected-answer", message: e.message };
			}
		}
		throw e;
	}
	return {
		verdict: "unexpected-answer",
		message: `Obsidian answered the startup check for vault "${vault}" with something other than the vault's name.`,
	};
}

/** Run the startup check. Never throws. */
export async function checkStartup(options: StartupOptions): Promise<StartupResult> {
	const {
		bin, vault,
		socketPath = path.join(os.homedir(), ".obsidian-cli.sock"),
		connectTimeoutMs = 2_000,
		callTimeoutMs = 5_000,
		waitMs = 8_000,
		retryIntervalMs = 300,
		run = runCli,
		connect = tryConnect,
		appRunning = obsidianProcessRunning,
	} = options;
	const deadline = Date.now() + waitMs;

	for (;;) {
		let result: StartupResult;
		const connected = await connect(socketPath, connectTimeoutMs);
		if (connected !== "ok") {
			result = (await appRunning(bin))
				? { verdict: "starting", message: "Obsidian is starting and does not accept CLI calls yet." }
				: { verdict: "obsidian-not-running", message: NOT_RUNNING_MESSAGE };
		} else {
			try {
				const answer = await run(bin, [`vault=${vault}`, "vault", "info=name"], {
					timeoutMs: callTimeoutMs,
					settleMs: Math.min(1_000, callTimeoutMs),
				});
				result = classifyVaultInfo(answer, vault);
			} catch (e) {
				return {
					verdict: "unexpected-answer",
					message: `Cannot run the Obsidian CLI at ${bin}: ${(e as Error).message}. Check "obsidianBin" in the notor-mcp config.`,
				};
			}
		}
		// Both of these pass by themselves within seconds, so ask again.
		const transient = result.verdict === "starting" || result.verdict === "vault-loading";
		if (!transient || Date.now() >= deadline) return result;
		await sleep(retryIntervalMs);
	}
}
