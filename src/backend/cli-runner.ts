// Runs one Obsidian CLI command. Ported from `cliRaw` in spikes/lib/obsidian.mjs.
//
// The CLI client sometimes fails to exit: about 1 call in 400 prints its complete
// answer and then blocks for ever, ignoring SIGTERM (spike 01). So a call never waits
// on the exit alone. Once stdout has been quiet for `settleMs` after the first output,
// or after `timeoutMs` in total, the process is SIGKILLed and whatever it printed is
// returned. Whether that output is complete is for the caller to judge from the output
// itself.
//
// stderr and the exit code are kept for one case only: when Obsidian is not running,
// the client says so on stderr and exits with code 1 (spike 10). Every other failure
// arrives on stdout with exit code 0.

import { spawn } from "node:child_process";

export interface CliResult {
	stdout: string;
	stderr: string;
	/** Exit code, or null when the process was killed. */
	code: number | null;
	/**
	 * `settled`: killed after its output went quiet, which is the known hang and
	 * normally means the answer is complete. `timeout`: killed at the overall limit.
	 */
	killed: "no" | "settled" | "timeout";
}

export interface RunOptions {
	/** Overall limit for the call. */
	timeoutMs: number;
	/** How long stdout must stay quiet, after the first output, before the kill. */
	settleMs: number;
	/** Replaces the child's environment. Used by tests. */
	env?: NodeJS.ProcessEnv;
}

/** Runs a CLI command line. Rejects only when the binary cannot be started. */
export type CliRunner = (bin: string, argv: readonly string[], options: RunOptions) => Promise<CliResult>;

export const runCli: CliRunner = (bin, argv, { timeoutMs, settleMs, env }) =>
	new Promise((resolve, reject) => {
		const child = spawn(bin, [...argv], { stdio: ["ignore", "pipe", "pipe"], ...(env ? { env } : {}) });
		const out: Buffer[] = [];
		const err: Buffer[] = [];
		let killed: CliResult["killed"] = "no";
		let settle: NodeJS.Timeout | undefined;

		const kill = (why: "settled" | "timeout") => {
			if (killed !== "no") return;
			killed = why;
			child.kill("SIGKILL");
		};
		const overall = setTimeout(() => kill("timeout"), timeoutMs);
		const clear = () => {
			clearTimeout(overall);
			clearTimeout(settle);
		};

		child.stdout.on("data", (chunk: Buffer) => {
			out.push(chunk);
			clearTimeout(settle);
			settle = setTimeout(() => kill("settled"), settleMs);
		});
		child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
		child.on("error", (e) => {
			clear();
			reject(e);
		});
		child.on("close", (code) => {
			clear();
			resolve({
				stdout: Buffer.concat(out).toString("utf8"),
				stderr: Buffer.concat(err).toString("utf8"),
				code: killed === "no" ? code : null,
				killed,
			});
		});
	});
