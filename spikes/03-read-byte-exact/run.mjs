// Spike 03: is `read path=` byte-exact, and if not, is a fixed `eval` read?
//
// Writes fixture notes straight to the scratch vault's folder (so the bytes on disk
// are known), then compares three ways of getting the content back:
//   A. `obsidian read path=…`                        (CLI stdout)
//   B. eval: `vault.read(file)` → temp file          (UTF-8 string round trip)
//   C. eval: `vault.adapter.read(path)` → temp file  (what `vault.process` hands its callback)
//   D. eval: `vault.adapter.readBinary` → temp file  (raw bytes)
//
// Usage: NOTOR_SPIKE_VAULT=<scratch> node spikes/03-read-byte-exact/run.mjs

import { promises as fs } from "node:fs";
import path from "node:path";
import {
	SCRATCH_DIR, cliRaw, evalEnvelope, removeScratch, row, scratchVault, sha, tmpFile,
	vaultRoot, waitIndexed,
} from "../lib/obsidian.mjs";

const vault = scratchVault();
const root = await vaultRoot(vault);
const dir = `${SCRATCH_DIR}/read-exact`;

const big = "line of text that repeats, with a wikilink [[Some Note]] in it\n".repeat(20_000);

/** name → bytes on disk */
const fixtures = {
	"lf-trailing-newline": "# Title\n\nbody line\n",
	"lf-no-trailing-newline": "# Title\n\nbody line",
	"lf-two-trailing-newlines": "# Title\n\nbody line\n\n",
	"lf-many-trailing-newlines": "body\n\n\n\n\n",
	"trailing-spaces-last-line": "body line   ",
	"trailing-tab-then-newline": "body line\t\n",
	"leading-blank-lines": "\n\n# Title\n",
	"leading-spaces": "   indented first line\n",
	"crlf-trailing": "# Title\r\n\r\nbody line\r\n",
	"crlf-no-trailing": "# Title\r\n\r\nbody line",
	"mixed-line-endings": "one\r\ntwo\nthree\r\n",
	"lone-cr": "one\rtwo\rthree\r",
	"empty": "",
	"only-newline": "\n",
	"only-spaces": "   ",
	"bom-prefix": "\uFEFF# Title\n",
	"unicode-nfc": "caf\u00e9 \u2014 na\u00efve \u201cquotes\u201d \ud83d\ude00\n",
	"unicode-nfd": "cafe\u0301 nai\u0308ve\n",
	"looks-like-cli-error": "Error: File not found.\n",
	"looks-like-eval-result": "=> 42\n",
	"frontmatter-crlf": "---\r\nkey: value\r\n---\r\nbody\r\n",
	"big-1mb": big,
	// Not valid UTF-8: a string round trip cannot be exact here.
	"invalid-utf8": Buffer.from([0x61, 0xff, 0xfe, 0x62, 0x0a]),
};

await fs.mkdir(path.join(root, dir), { recursive: true });
for (const [name, text] of Object.entries(fixtures)) {
	await fs.writeFile(path.join(root, dir, `${name}.md`), text);
}
for (const name of Object.keys(fixtures)) await waitIndexed(vault, `${dir}/${name}.md`);

const describe = (disk, got) => {
	if (got === null) return "FAILED";
	if (disk.equals(got)) return "exact";
	const d = disk.toString("utf8");
	const g = got.toString("utf8");
	if (!Buffer.from(d, "utf8").equals(disk)) return "DIFF: invalid bytes became U+FFFD";
	if (d.startsWith("\uFEFF") && g === d.slice(1)) return "DIFF: BOM stripped";
	if (g === d + "\n") return "DIFF: adds a final `\\n`";
	if (g === d.trimEnd() + "\n") return "DIFF: trailing whitespace → one `\\n`";
	if (g === d.trimEnd()) return "DIFF: trailing whitespace stripped";
	if (g === d.trim()) return "DIFF: trimmed both ends";
	if (g === d.trim() + "\n") return "DIFF: trimmed both ends, then one `\\n`";
	if (g.replace(/\r\n/g, "\n") === d.replace(/\r\n/g, "\n")) return "DIFF: line endings changed";
	return `DIFF: ${disk.length} → ${got.length} bytes (${sha(disk)} → ${sha(got)})`;
};

const viaEval = async (rel, body) => {
	const tmp = await tmpFile("");
	try {
		const { envelope } = await evalEnvelope(vault, body, { path: rel, tmp });
		if (!envelope?.ok) return null;
		return await fs.readFile(tmp);
	} finally {
		await fs.rm(tmp, { force: true });
	}
};

const lines = [
	row("Fixture", "Bytes", "A. `read path=`", "B. eval `vault.read`", "C. eval `adapter.read`", "D. eval `adapter.readBinary`"),
	row("---", "---", "---", "---", "---", "---"),
];
let exactA = 0;
let exactB = 0;
let exactC = 0;
let exactD = 0;
try {
	for (const name of Object.keys(fixtures)) {
		const rel = `${dir}/${name}.md`;
		const disk = await fs.readFile(path.join(root, rel));
		const a = (await cliRaw(vault, ["read", `path=${rel}`])).stdout;
		const b = await viaEval(
			rel,
			"const f = app.vault.getAbstractFileByPath(P.path);" +
				"require('fs').writeFileSync(P.tmp, await app.vault.read(f), 'utf8'); return null;",
		);
		const c = await viaEval(
			rel,
			"require('fs').writeFileSync(P.tmp, await app.vault.adapter.read(P.path), 'utf8'); return null;",
		);
		const d = await viaEval(
			rel,
			"require('fs').writeFileSync(P.tmp, Buffer.from(await app.vault.adapter.readBinary(P.path))); return null;",
		);
		const [da, db, dc, dd] = [describe(disk, a), describe(disk, b), describe(disk, c), describe(disk, d)];
		if (da === "exact") exactA++;
		if (db === "exact") exactB++;
		if (dc === "exact") exactC++;
		if (dd === "exact") exactD++;
		lines.push(row(`\`${name}\``, String(disk.length), da, db, dc, dd));
	}
} finally {
	await removeScratch(vault);
}

const n = Object.keys(fixtures).length;
console.log(lines.join("\n"));
console.log(`\nexact: A ${exactA}/${n}, B ${exactB}/${n}, C ${exactC}/${n}, D ${exactD}/${n}`);

// Missing file, for the "error line vs note text" ambiguity.
const missing = await cliRaw(vault, ["read", `path=${dir}/does-not-exist.md`]);
console.log(
	`\nmissing file: exit=${missing.code} stdout=${JSON.stringify(missing.stdout.toString())} stderr=${JSON.stringify(missing.stderr.toString())}`,
);
