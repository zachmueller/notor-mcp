import { describe, expect, it } from "vitest";
import type { CliResult, CliRunner } from "./backend/cli-runner.js";
import { checkStartup, classifyVaultInfo, tryConnect, type StartupOptions } from "./startup.js";

const answer = (stdout: string, extra: Partial<CliResult> = {}): CliResult => ({
	stdout, stderr: "", code: 0, killed: "no", ...extra,
});
const LOADING = answer('Error: Command "vault" not found. Did you mean: daily?\n');
const NOT_ENABLED = answer("Command line interface is not enabled. Please turn it on in Settings > General > Advanced.\n");

/** The check with everything outside it replaced, in the state the arguments describe. */
function check(state: { connect: string | string[]; running?: boolean; answers?: CliResult[] }, extra: Partial<StartupOptions> = {}) {
	const connects = Array.isArray(state.connect) ? [...state.connect] : [state.connect];
	const answers = [...(state.answers ?? [])];
	const calls: string[][] = [];
	const run: CliRunner = async (_bin, argv) => {
		calls.push([...argv]);
		return (answers.length > 1 ? answers.shift() : answers[0]) as CliResult;
	};
	const result = checkStartup({
		bin: "/opt/Obsidian.app/Contents/MacOS/obsidian-cli",
		vault: "my-vault",
		socketPath: "/nonexistent/.obsidian-cli.sock",
		waitMs: 300,
		retryIntervalMs: 5,
		run,
		connect: async () => (connects.length > 1 ? connects.shift() : connects[0]) as string,
		appRunning: async () => state.running ?? true,
		...extra,
	});
	return { result, calls };
}

// The states that spike 10 recorded, by hand, with Obsidian quit, started, and its CLI
// switched off and on.
describe("checkStartup: the recorded states", () => {
	it("everything up: ready, with one call", async () => {
		const { result, calls } = check({ connect: "ok", answers: [answer("my-vault\n")] });
		expect((await result).verdict).toBe("ready");
		expect(calls).toEqual([["vault=my-vault", "vault", "info=name"]]);
	});

	it("Obsidian quit: not running, without calling the CLI at all", async () => {
		const { result, calls } = check({ connect: "ENOENT", running: false });
		expect(await result).toMatchObject({ verdict: "obsidian-not-running" });
		expect((await result).message).toMatch(/Start Obsidian/);
		expect(calls).toEqual([]);
	});

	it("a stale socket file with nobody listening: not running", async () => {
		const { result } = check({ connect: "ECONNREFUSED", running: false });
		expect((await result).verdict).toBe("obsidian-not-running");
	});

	it("Obsidian starting, socket not there yet: waits, then ready", async () => {
		const { result } = check({ connect: ["ENOENT", "ENOENT", "ok"], running: true, answers: [answer("my-vault\n")] });
		expect((await result).verdict).toBe("ready");
	});

	// Seen 2026-12-21: the socket file was deleted while Obsidian kept running.
	it("Obsidian running and its socket never appearing: CLI unreachable, restart Obsidian", async () => {
		const { result } = check({ connect: "ENOENT", running: true });
		expect(await result).toMatchObject({ verdict: "cli-unreachable", message: expect.stringMatching(/restart Obsidian/) });
	});

	it("CLI switched off: not enabled, and says where to switch it on", async () => {
		const { result, calls } = check({ connect: "ok", answers: [NOT_ENABLED] });
		expect(await result).toMatchObject({ verdict: "cli-not-enabled" });
		expect((await result).message).toMatch(/Settings > General/);
		expect((await result).message).toMatch(/another Obsidian process may hold the CLI's socket/);
		expect(calls).toHaveLength(1);
	});

	it("a vault name Obsidian has never seen: unknown, and names the config key", async () => {
		const { result } = check({ connect: "ok", answers: [answer("Vault not found.\n")] });
		expect(await result).toMatchObject({ verdict: "vault-unknown" });
		expect((await result).message).toMatch(/"my-vault".*"vault"/);
	});

	it("vault still loading, or just opened by the call: asks again, then ready", async () => {
		const { result, calls } = check({ connect: "ok", answers: [LOADING, LOADING, answer("my-vault\n")] });
		expect((await result).verdict).toBe("ready");
		expect(calls).toHaveLength(3);
	});

	it("a vault that keeps loading: says so after the wait", async () => {
		const { result, calls } = check({ connect: "ok", answers: [LOADING] });
		expect((await result).verdict).toBe("vault-loading");
		expect(calls.length).toBeGreaterThan(2);
	});
});

describe("checkStartup: answers that should not happen", () => {
	it("a socket that accepts and never answers: the call's own short timeout ends it", async () => {
		let timeout = 0;
		const { result } = check({ connect: "ok" }, {
			callTimeoutMs: 250,
			run: async (_bin, _argv, options) => {
				timeout = options.timeoutMs;
				return answer("", { code: null, killed: "timeout" });
			},
		});
		expect((await result).verdict).toBe("unexpected-answer");
		expect(timeout).toBe(250);
	});

	it("a connection that drops: an empty answer with exit code 0 is not 'ready'", async () => {
		const { result } = check({ connect: "ok", answers: [answer("")] });
		expect((await result).verdict).toBe("unexpected-answer");
	});

	it("another vault's name: not ready", async () => {
		const { result } = check({ connect: "ok", answers: [answer("other-vault\n")] });
		expect((await result).verdict).toBe("unexpected-answer");
	});

	it("the client says it cannot find Obsidian although the socket connected", async () => {
		const gone: CliResult = { stdout: "", stderr: "The CLI is unable to find Obsidian.\n", code: 1, killed: "no" };
		const { result } = check({ connect: "ok", answers: [gone] });
		expect((await result).verdict).toBe("obsidian-not-running");
	});

	it("a binary that cannot be started: says which config key to check, and does not throw", async () => {
		const { result } = check({ connect: "ok" }, {
			run: async () => {
				throw new Error("spawn ENOENT");
			},
		});
		expect(await result).toMatchObject({ verdict: "unexpected-answer" });
		expect((await result).message).toMatch(/obsidianBin/);
	});
});

describe("classifyVaultInfo", () => {
	it("is ready only for exactly the vault's name", () => {
		expect(classifyVaultInfo(answer("my-vault\n"), "my-vault").verdict).toBe("ready");
		expect(classifyVaultInfo(answer("my-vault-2\n"), "my-vault").verdict).toBe("unexpected-answer");
	});
});

describe("tryConnect", () => {
	it("reports a missing socket by its error code", async () => {
		expect(await tryConnect("/nonexistent/notor-mcp-test.sock", 500)).toBe("ENOENT");
	});
});
