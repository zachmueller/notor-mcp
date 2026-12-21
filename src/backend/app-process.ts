// Is Obsidian's main process running? Asked when the CLI client says it cannot find
// Obsidian, to tell "not running" apart from "running, but its CLI socket is gone"
// (seen once, 2026-12-21: the socket file was deleted while Obsidian kept running).

import { execFile } from "node:child_process";
import path from "node:path";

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
