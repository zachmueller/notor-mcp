// The fixed `eval` snippets. These are the only code notor-mcp ever runs inside
// Obsidian.
//
// Rules (design note, "Implementation constraints for the eval payload"; spikes 02, 03):
//
// - Each snippet is ONE async IIFE expression. `eval` only allows top-level `await` or
//   `return` when the code has no async function of its own.
// - `__ARGS__` is the only substitution, and it is replaced by one JSON literal. The
//   values in it are temp-file paths made by notor-mcp and a vault path or name that
//   has been through the gate's checks. Note content never appears in the code.
// - The answer comes back as a JSON envelope `{ok, …}` in the result file `A.out`,
//   written as `.part` and renamed. stdout is not used: `eval` prints captured console
//   output there, including other sessions' CLI arguments. A snippet returns the word
//   `done`, so the client prints one short line however large the envelope is.
// - A snippet never signals failure by throwing. Everything is caught and reported in
//   the envelope.
// - Temp files are in `os.tmpdir()`, never inside the vault, and are created with
//   mode 0600. The caller removes them in a `finally`.

/** Writes the envelope to the result file. Shared by every snippet. */
const DONE = `const done = (r) => { fs.writeFileSync(A.out + '.part', JSON.stringify(r), { encoding: 'utf8', mode: 0o600 }); fs.renameSync(A.out + '.part', A.out); return 'done'; };`;

const wrap = (body: string) => `(async () => {
	const A = __ARGS__;
	const fs = require('fs');
	${DONE}
	try {
		${body}
	} catch (e) {
		return done({ ok: false, error: 'exception', message: String(e && e.message || e) });
	}
})()`;

/**
 * Read a note's text exactly. Args: `{out, tmp, path}`. The text goes to `A.tmp`.
 *
 * `adapter.read` is the string that `vault.process` hands its callback, so it is the
 * only base a later compare-and-swap can use: the CLI's `read` appends a newline to a
 * note that has none, and `vault.read` strips a BOM (spike 03).
 *
 * Bytes that are not valid UTF-8 come back as U+FFFD. Only then is the file read a
 * second time, as bytes, to tell a real U+FFFD in the note from a damaged one.
 */
export const READ_NOTE = wrap(`
		const file = app.vault.getAbstractFileByPath(A.path);
		if (!file || file.children) return done({ ok: false, error: 'not-found' });
		const text = await app.vault.adapter.read(A.path);
		let validUtf8 = true;
		if (text.includes(String.fromCharCode(0xfffd))) {
			const bytes = Buffer.from(await app.vault.adapter.readBinary(A.path));
			validUtf8 = Buffer.from(text, 'utf8').equals(bytes);
		}
		fs.writeFileSync(A.tmp, text, { encoding: 'utf8', mode: 0o600 });
		return done({ ok: true, value: { validUtf8 } });`);

/**
 * Look a path up in the index, ignoring case. Args: `{out, path}`.
 *
 * The CLI matches `path=` exactly against the index, even on a case-insensitive
 * volume, so every path is resolved to its indexed case first (spike 02). An exact
 * match wins, which matters on a case-sensitive volume where `a.md` and `A.md` can
 * both exist. For a path that is not there, the longest existing ancestor folder is
 * returned in its indexed case with the rest appended.
 */
export const STAT = wrap(`
		const lookup = (p) => app.vault.getAbstractFileByPath(p) || app.vault.getAbstractFileByPathInsensitive(p);
		if (A.path === '') return done({ ok: true, value: { kind: 'folder', path: '' } });
		const found = lookup(A.path);
		if (found) return done({ ok: true, value: { kind: found.children ? 'folder' : 'file', path: found.path } });
		const segments = A.path.split('/');
		for (let n = segments.length - 1; n > 0; n--) {
			const ancestor = lookup(segments.slice(0, n).join('/'));
			if (!ancestor) continue;
			if (!ancestor.children) break;
			return done({ ok: true, value: { kind: 'missing', path: ancestor.path + '/' + segments.slice(n).join('/') } });
		}
		return done({ ok: true, value: { kind: 'missing', path: A.path } });`);

/**
 * Resolve a name the way a wikilink is resolved. Args: `{out, name}`.
 * The value is the file's path, or null.
 */
export const RESOLVE_LINKPATH = wrap(`
		const file = app.metadataCache.getFirstLinkpathDest(A.name, '');
		return done({ ok: true, value: file && !file.children ? file.path : null });`);

/**
 * Everything below a folder, with each file's modified time and size.
 * Args: `{out, path}`, where `''` is the vault root.
 *
 * The CLI's `files` and `folders` return paths only, so they cannot serve a listing
 * that is sorted or filtered by date. A file is `[path, mtime, size]`, which keeps the
 * result small for a whole vault.
 */
export const LIST = wrap(`
		const start = A.path === '' ? app.vault.getRoot() : app.vault.getAbstractFileByPath(A.path);
		if (!start || !start.children) return done({ ok: false, error: 'not-found' });
		const folders = [];
		const files = [];
		const walk = (folder) => {
			for (const child of folder.children) {
				if (child.children) { folders.push(child.path); walk(child); }
				else files.push([child.path, child.stat.mtime, child.stat.size]);
			}
		};
		walk(start);
		return done({ ok: true, value: { folders, files } });`);

/**
 * What a note links to. Args: `{out, path}`.
 *
 * The CLI's `links` has no JSON output and prints an unresolved link as
 * `Name (unresolved)`, which a note with that name cannot be told apart from
 * (spike 01). The metadata cache has both lists separately.
 */
export const OUTLINKS = wrap(`
		const file = app.vault.getAbstractFileByPath(A.path);
		if (!file || file.children) return done({ ok: false, error: 'not-found' });
		return done({ ok: true, value: {
			resolved: Object.keys(app.metadataCache.resolvedLinks[A.path] || {}),
			unresolved: Object.keys(app.metadataCache.unresolvedLinks[A.path] || {}),
		} });`);

/** Put the arguments into a snippet as one JSON literal. */
export function fillSnippet(snippet: string, args: Readonly<Record<string, string>>): string {
	// A function as the replacement, so that `$&` and friends in a path are not
	// interpreted by `replace`.
	return snippet.replace("__ARGS__", () => JSON.stringify(args));
}
