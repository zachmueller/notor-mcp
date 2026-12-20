// Spike 06: build the single vendored bundle for the review page.
//
// Usage: node spikes/06-codemirror-merge/build.mjs
// Output: spikes/06-codemirror-merge/dist/review-bundle.js (gitignored in the spike)

import { build } from "esbuild";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const here = path.dirname(fileURLToPath(import.meta.url));
const outfile = path.join(here, "dist", "review-bundle.js");

const result = await build({
	entryPoints: [path.join(here, "entry.js")],
	outfile,
	bundle: true,
	format: "iife",
	globalName: "NotorReview",
	platform: "browser",
	target: "es2020",
	minify: true,
	legalComments: "none",
	metafile: true,
});

const bytes = await fs.readFile(outfile);
const packages = new Map();
for (const [file, info] of Object.entries(result.metafile.outputs[Object.keys(result.metafile.outputs)[0]].inputs)) {
	const m = /node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(file);
	const name = m ? m[1] : "(spike entry)";
	packages.set(name, (packages.get(name) ?? 0) + info.bytesInOutput);
}
console.log(`bundle: ${path.relative(process.cwd(), outfile)}`);
console.log(`size:   ${(bytes.length / 1024).toFixed(0)} KB minified, ${(zlib.gzipSync(bytes).length / 1024).toFixed(0)} KB gzipped`);
console.log("by package:");
for (const [name, n] of [...packages].sort((a, b) => b[1] - a[1])) {
	console.log(`  ${(n / 1024).toFixed(0).padStart(4)} KB  ${name}`);
}
