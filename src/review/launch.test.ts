import { EventEmitter } from "node:events";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { ProcessReviewLauncher } from "./launch.js";
import { claimServing } from "./store.js";

const dirs: string[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

async function setup(onSpawn: (child: EventEmitter & { unref: () => void }, dir: string) => void = () => {}) {
	const dir = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "notor-mcp-launch-test-")), "reviews");
	dirs.push(path.dirname(dir));
	const spawned: Array<{ command: string; args: readonly string[]; options: SpawnOptions; unrefs: number }> = [];
	const spawn = (command: string, args: readonly string[], options: SpawnOptions) => {
		const record = { command, args, options, unrefs: 0 };
		spawned.push(record);
		const child = Object.assign(new EventEmitter(), { unref: () => { record.unrefs++; } });
		setTimeout(() => onSpawn(child, dir), 10);
		return child as unknown as ChildProcess;
	};
	const launcher = new ProcessReviewLauncher({
		dir, session: "s-x", vault: "v", configPath: "/home/me/my config.json", opensBrowser: true,
		entry: "/opt/notor-mcp/dist/index.js", spawn, waitMs: 300,
	});
	return { launcher, spawned, dir };
}

describe("ProcessReviewLauncher", () => {
	it("starts `review <id>` from the same entry point with node's absolute path, detached, with no stdio, unref'd", async () => {
		const { launcher, spawned } = await setup((_, dir) => {
			void claimServing(dir, "r-abcd", { pid: process.pid, url: "u", startedAt: "now" });
		});
		expect(await launcher.launch("r-abcd")).toEqual({ status: "serving" });
		expect(spawned).toEqual([
			{
				command: process.execPath,
				args: ["/opt/notor-mcp/dist/index.js", "review", "r-abcd", "--config", "/home/me/my config.json"],
				options: { detached: true, stdio: "ignore" },
				unrefs: 1,
			},
		]);
	});

	it("says so when the process ends without serving the page", async () => {
		const { launcher } = await setup((child) => child.emit("exit", 1, null));
		expect(await launcher.launch("r-abcd")).toEqual({
			status: "failed", error: "the review process ended (exit code 1) without serving the page",
		});
	});

	it("says so when the process cannot be started", async () => {
		const { launcher } = await setup((child) => child.emit("error", new Error("EACCES")));
		expect(await launcher.launch("r-abcd")).toEqual({ status: "failed", error: "the review process could not be started: EACCES" });
	});

	it("gives up waiting after a while, and never waits for the review itself", async () => {
		const { launcher } = await setup();
		const t0 = Date.now();
		expect(await launcher.launch("r-abcd")).toEqual({ status: "failed", error: "the review process did not report its page within 0.3 s" });
		expect(Date.now() - t0).toBeLessThan(2_000);
	});

	it("gives a command that can be pasted into a shell", async () => {
		const { launcher } = await setup();
		expect(launcher.command("r-abcd")).toBe(`${process.execPath} /opt/notor-mcp/dist/index.js review r-abcd --config '/home/me/my config.json'`);
	});
});

describe("ProcessReviewLauncher.prune", () => {
	it("logs what it removed, and logs instead of throwing when the folder can't be read", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "notor-mcp-launch-prune-"));
		try {
			const dir = path.join(root, "reviews");
			await fs.mkdir(dir);
			await fs.writeFile(path.join(dir, "r-dead.serving.json"), JSON.stringify({ pid: 2 ** 30, url: "u", startedAt: "s" }));
			const log: string[] = [];
			const make = (d: string) => new ProcessReviewLauncher({ dir: d, session: "s", vault: "v", configPath: "/c.json", opensBrowser: false, log: (m) => log.push(m) });
			await make(dir).prune();
			await make(dir).prune();
			const blocked = path.join(root, "file");
			await fs.writeFile(blocked, "");
			await make(path.join(blocked, "reviews")).prune();
			expect(log).toHaveLength(2);
			expect(log[0]).toBe(`pruned 1 serving record of processes that are gone in ${dir}`);
			expect(log[1]).toMatch(/^could not prune .*: ENOTDIR/);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
});
