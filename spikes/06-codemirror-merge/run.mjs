// Spike 06: serve the review page from a throwaway loopback server and run its
// self-test in headless Chrome.
//
// The server is shaped like the planned review server: 127.0.0.1 only, random port,
// per-process token, `Host` header check, and a strict Content-Security-Policy.
// It serves synthetic content only.
//
// Usage:
//   node spikes/06-codemirror-merge/run.mjs                 # self-test, then exit
//   node spikes/06-codemirror-merge/run.mjs --screenshot out.png
//   node spikes/06-codemirror-merge/run.mjs --serve         # keep serving, print the URL
//
// CHROME_BIN overrides the browser path.

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const CHROME = process.env.CHROME_BIN ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const HOST = "127.0.0.1";
const token = crypto.randomBytes(24).toString("base64url");
const prefix = `/r/${token}/`;

const files = {
	"": ["page.html", "text/html; charset=utf-8"],
	"page.js": ["page.js", "text/javascript; charset=utf-8"],
	"page.css": ["page.css", "text/css; charset=utf-8"],
	"review-bundle.js": ["dist/review-bundle.js", "text/javascript; charset=utf-8"],
};

let onResult;
const result = new Promise((resolve) => { onResult = resolve; });

const server = http.createServer(async (req, res) => {
	const port = server.address().port;
	const deny = (code) => { res.writeHead(code, { "Content-Type": "text/plain" }); res.end(String(code)); };
	// DNS-rebinding guard: only the literal loopback origin is accepted.
	if (req.headers.host !== `${HOST}:${port}`) return deny(403);
	const url = new URL(req.url, `http://${HOST}:${port}`);
	// The token is a path prefix, so the page's relative URLs carry it automatically.
	const given = url.pathname.split("/")[2] ?? "";
	const ok = url.pathname.startsWith("/r/") &&
		given.length === token.length &&
		crypto.timingSafeEqual(Buffer.from(given), Buffer.from(token));
	if (!ok) return deny(404);
	const name = url.pathname.slice(prefix.length);

	if (req.method === "POST" && name === "result") {
		let body = "";
		for await (const chunk of req) body += chunk;
		res.writeHead(204).end();
		return onResult(JSON.parse(body));
	}
	const entry = files[name];
	if (req.method !== "GET" || !entry) return deny(404);
	const nonce = crypto.randomBytes(16).toString("base64");
	let body = await fs.readFile(path.join(here, entry[0]));
	if (name === "") body = Buffer.from(body.toString("utf8").replace("__NONCE__", nonce));
	res.writeHead(200, {
		"Content-Type": entry[1],
		"Cache-Control": "no-store",
		"X-Content-Type-Options": "nosniff",
		"Referrer-Policy": "no-referrer",
		"Content-Security-Policy":
			`default-src 'none'; script-src 'self'; style-src 'self' 'nonce-${nonce}'; ` +
			"connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
	});
	res.end(body);
});

await new Promise((resolve) => server.listen(0, HOST, resolve));
const { port, address } = server.address();
const base = `http://${HOST}:${port}${prefix}`;
console.log(`listening on ${address}:${port}`);

const request = (pathname, headers = {}) =>
	new Promise((resolve, reject) => {
		const req = http.request({ host: HOST, port, path: pathname, headers }, (res) => { res.resume(); resolve(res.statusCode); });
		req.on("error", reject);
		req.end();
	});

async function chrome(args, waitFor) {
	const profile = await fs.mkdtemp(path.join(os.tmpdir(), "notor-mcp-spike-chrome-"));
	const child = spawn(
		CHROME,
		["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", `--user-data-dir=${profile}`, ...args],
		{ stdio: "ignore" },
	);
	try {
		return await waitFor(child);
	} finally {
		child.kill();
		await new Promise((r) => setTimeout(r, 300));
		await fs.rm(profile, { recursive: true, force: true }).catch(() => {});
	}
}

const argv = process.argv.slice(2);
let exitCode = 0;
try {
	if (argv.includes("--serve")) {
		console.log(`open ${base}`);
		await new Promise(() => {});
	}

	// Server-side guards.
	const guards = [
		["wrong Host header → 403", await request(prefix, { Host: `evil.example:${port}` }), 403],
		["`localhost` Host header → 403", await request(prefix, { Host: `localhost:${port}` }), 403],
		["no token → 404", await request("/"), 404],
		["wrong token → 404", await request(`/r/${"x".repeat(token.length)}/`), 404],
		["right token and Host → 200", await request(prefix), 200],
	];

	const shot = argv.indexOf("--screenshot");
	if (shot !== -1) {
		const out = path.resolve(argv[shot + 1]);
		await chrome(
			[`--screenshot=${out}`, "--window-size=1100,1500", "--hide-scrollbars", "--virtual-time-budget=3000", base],
			(child) => new Promise((resolve) => child.on("exit", resolve)),
		);
		console.log(`screenshot: ${out}`);
	} else {
		const checks = await chrome([`${base}?selftest=1`], () =>
			Promise.race([
				result,
				new Promise((_, reject) => setTimeout(() => reject(new Error("self-test timed out after 30 s")), 30_000)),
			]),
		);
		const all = [
			...guards.map(([name, got, want]) => ({ name: `server: ${name}`, pass: got === want, detail: `status ${got}` })),
			...checks.map((c) => ({ ...c, name: `page: ${c.name}` })),
		];
		for (const c of all) console.log(`${c.pass ? "PASS" : "FAIL"}  ${c.name}${c.detail ? `  [${c.detail}]` : ""}`);
		const failed = all.filter((c) => !c.pass).length;
		console.log(`\n${all.length - failed}/${all.length} passed`);
		exitCode = failed ? 1 : 0;
	}
} catch (e) {
	console.error(e.message);
	exitCode = 1;
} finally {
	server.close();
}
process.exit(exitCode);
