import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	ConfigError, DEFAULT_OBSIDIAN_BIN, expandHome, loadConfig, parseConfig, resolveConfigPath, stripJsonComments,
} from "./config.js";

const HOME = "/home/someone";
const parse = (raw: unknown) => parseConfig(raw, "config.json", HOME);

describe("parseConfig", () => {
	it("fills in the defaults when only the vault is given", () => {
		const config = parse({ vault: "my-vault" });
		expect(config.vault).toBe("my-vault");
		expect(config.obsidianBin).toBe(DEFAULT_OBSIDIAN_BIN);
		expect(config.autoApprovePaths.map((p) => p.display)).toEqual(["ai/"]);
		expect(config.excludePaths).toEqual([]);
		expect(config.repoNotes).toEqual({});
		expect(config.changeLog).toBe("/home/someone/.notor-mcp/changes.jsonl");
		expect(config.reviewsDir).toBe("/home/someone/.notor-mcp/reviews");
		expect(config.review).toEqual({ openBrowser: true });
	});

	it("reads the whole sketch from the design note", () => {
		const config = parse({
			vault: "my-vault",
			obsidianBin: "/opt/obsidian/obsidian-cli",
			autoApprovePaths: ["ai/", "projects"],
			excludePaths: ["shared/"],
			repoNotes: { "~/code/thing": ["ai/thing/"], "/srv/other": ["ai/Other.md"] },
			changeLog: "~/logs/changes.jsonl",
			reviewsDir: "/var/reviews",
			review: { openBrowser: false },
		});
		expect(config.obsidianBin).toBe("/opt/obsidian/obsidian-cli");
		expect(config.autoApprovePaths.map((p) => p.display)).toEqual(["ai/", "projects/"]);
		expect(config.excludePaths.map((p) => p.display)).toEqual(["shared/"]);
		expect(config.repoNotes).toEqual({ "/home/someone/code/thing": ["ai/thing/"], "/srv/other": ["ai/Other.md"] });
		expect(config.changeLog).toBe("/home/someone/logs/changes.jsonl");
		expect(config.reviewsDir).toBe("/var/reviews");
		expect(config.review.openBrowser).toBe(false);
	});

	it("allows an empty list of approved paths: then every write is staged", () => {
		expect(parse({ vault: "my-vault", autoApprovePaths: [] }).autoApprovePaths).toEqual([]);
	});

	it.each([
		["not an object", [], /must be a JSON object/],
		["no vault", {}, /"vault" is required/],
		["an empty vault", { vault: "  " }, /"vault" must be a non-empty string/],
		["a vault given as a path", { vault: "/home/someone/my-vault" }, /not a path/],
		["an unknown key", { vault: "v", autoApprovePath: ["ai/"] }, /unknown key "autoApprovePath"/],
		["a relative obsidianBin", { vault: "v", obsidianBin: "obsidian" }, /"obsidianBin" must be an absolute path/],
		["approved paths that are not a list", { vault: "v", autoApprovePaths: "ai/" }, /"autoApprovePaths" must be a list/],
		["an approved path that is not a string", { vault: "v", autoApprovePaths: [1] }, /"autoApprovePaths\[0\]" must be a string/],
		["an absolute approved path", { vault: "v", autoApprovePaths: ["/home/someone/my-vault/ai"] }, /"autoApprovePaths\[0\]".*absolute/],
		["an approved path with ..", { vault: "v", autoApprovePaths: ["ai/../x"] }, /"autoApprovePaths\[0\]"/],
		["the vault root as an approved path", { vault: "v", autoApprovePaths: [""] }, /vault root/],
		["the vault root as an excluded path", { vault: "v", excludePaths: ["/"] }, /"excludePaths\[0\]"/],
		["repoNotes that is a list", { vault: "v", repoNotes: [] }, /"repoNotes" must be an object/],
		["a relative repo path", { vault: "v", repoNotes: { "code/thing": ["ai/"] } }, /must be an absolute path/],
		["repo notes that are not a list", { vault: "v", repoNotes: { "/srv/x": "ai/" } }, /must be a list of vault paths/],
		["a relative changeLog", { vault: "v", changeLog: "changes.jsonl" }, /"changeLog" must be an absolute path/],
		["review that is not an object", { vault: "v", review: true }, /"review" must be an object/],
		["an unknown review key", { vault: "v", review: { open: true } }, /unknown key "review.open"/],
		["openBrowser that is not a boolean", { vault: "v", review: { openBrowser: "yes" } }, /must be true or false/],
	])("rejects %s", (_name, raw, message) => {
		expect(() => parse(raw)).toThrow(ConfigError);
		expect(() => parse(raw)).toThrow(message);
	});

	it("names the file in every message", () => {
		expect(() => parseConfig({}, "/etc/notor/config.json", HOME)).toThrow(/^\/etc\/notor\/config\.json: /);
	});
});

describe("stripJsonComments", () => {
	it("removes line and block comments and keeps strings as they are", () => {
		const text = `{
  // the vault
  "vault": "my-vault", /* inline */
  "excludePaths": ["shared/"],   // default []
  "note": "a // b /* c */ \\" d"
}`;
		expect(JSON.parse(stripJsonComments(text))).toEqual({
			vault: "my-vault",
			excludePaths: ["shared/"],
			note: 'a // b /* c */ " d',
		});
	});

	it("keeps line numbers, so a syntax error still points at the right line", () => {
		const text = '{\n/* one\n two */\n"vault": "v"\n}';
		expect(stripJsonComments(text).split("\n")).toHaveLength(text.split("\n").length);
	});
});

describe("resolveConfigPath", () => {
	it("prefers --config, then the environment, then the default", () => {
		expect(resolveConfigPath(["--config", "/etc/notor.json"], { NOTOR_MCP_CONFIG: "/env.json" }, HOME)).toBe("/etc/notor.json");
		expect(resolveConfigPath([], { NOTOR_MCP_CONFIG: "~/custom.json" }, HOME)).toBe("/home/someone/custom.json");
		expect(resolveConfigPath([], {}, HOME)).toBe("/home/someone/.notor-mcp/config.json");
	});

	it("rejects --config without a path", () => {
		expect(() => resolveConfigPath(["--config"], {}, HOME)).toThrow(/--config needs a path/);
	});
});

describe("expandHome", () => {
	it("expands only a leading ~", () => {
		expect(expandHome("~", HOME)).toBe(HOME);
		expect(expandHome("~/x", HOME)).toBe("/home/someone/x");
		expect(expandHome("/a/~/x", HOME)).toBe("/a/~/x");
		expect(expandHome("~other/x", HOME)).toBe("~other/x");
	});
});

describe("loadConfig", () => {
	let dir: string;
	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "notor-mcp-config-test-"));
	});
	afterEach(async () => {
		await fs.rm(dir, { recursive: true, force: true });
	});

	it("loads a file with comments", async () => {
		const file = path.join(dir, "config.json");
		await fs.writeFile(file, '{\n  "vault": "my-vault", // the scratch vault\n  "excludePaths": ["shared/"]\n}\n');
		const config = await loadConfig(file, HOME);
		expect(config.vault).toBe("my-vault");
		expect(config.excludePaths.map((p) => p.display)).toEqual(["shared/"]);
	});

	it("says how to create the file when there is none", async () => {
		const file = path.join(dir, "missing.json");
		await expect(loadConfig(file, HOME)).rejects.toThrow(ConfigError);
		await expect(loadConfig(file, HOME)).rejects.toThrow(/No config file at .*missing\.json.*"vault"/);
	});

	it("reports a syntax error with the file's name", async () => {
		const file = path.join(dir, "broken.json");
		await fs.writeFile(file, '{ "vault": }');
		await expect(loadConfig(file, HOME)).rejects.toThrow(/broken\.json is not valid JSON/);
	});
});
