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
//   mode 0600. The caller removes them in a `finally`. A write snippet's content comes
//   in through `A.input`, which the snippet also removes in its own `finally`.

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
	} finally {
		if (A.input) { try { fs.unlinkSync(A.input); } catch (e) {} }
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

/**
 * The guarded compare-and-swap: every change to an existing note goes through it.
 * Args: `{out, input, path}`. `A.input` holds `{base, next}` as JSON.
 *
 * Ported from `APPLY_GUARDED` in spikes/09-overwrite-guard/run.mjs, which builds on
 * `APPLY` in spikes/02-eval-compare-and-swap/run.mjs. `src/backend/guard.ts` has the
 * same rule in TypeScript, and the tests check the two against each other.
 *
 * - `vault.process` hands the callback the file's current text, which is what
 *   `adapter.read` returns (spike 03). The callback is synchronous, so the base is
 *   compared as a string. On a mismatch it returns the text unchanged, which
 *   `process` does not write (spike 02).
 * - The guard looks at every markdown view of the note, in every pane and window
 *   (only the pane that was typed in has `dirty` set). It refuses when the lines the
 *   edit replaces overlap or touch lines with unsaved typing, and for a CRLF note
 *   with unsaved typing anywhere. A view without a boolean `dirty` is judged by its
 *   buffer, and the result says `dirtyFlag: 'missing'`.
 * - The guard runs up front and again inside the callback, right before the write.
 */
export const APPLY = wrap(`
		const { base, next } = JSON.parse(fs.readFileSync(A.input, 'utf8'));
		const file = app.vault.getAbstractFileByPath(A.path);
		if (!file || file.children) return done({ ok: false, error: 'not-found' });
		const views = [];
		app.workspace.iterateAllLeaves((leaf) => {
			const v = leaf.view;
			if (v && v.file && v.file.path === A.path && typeof v.getViewType === 'function' && v.getViewType() === 'markdown') views.push(v);
		});
		const lines = (s) => s.replace(/\\r\\n/g, '\\n').split('\\n');
		const changed = (a, b) => {
			let p = 0;
			while (p < a.length && p < b.length && a[p] === b[p]) p++;
			let s = 0;
			while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
			return [p, a.length - s];
		};
		const B = lines(base);
		const crlf = base.includes('\\r\\n');
		const edit = changed(B, lines(next));
		let flagMissing = false;
		const guard = () => {
			for (const v of views) {
				const buffer = lines(v.getViewData());
				let unsaved = v.dirty;
				if (typeof unsaved !== 'boolean') {
					flagMissing = true;
					unsaved = buffer.join('\\n') !== B.join('\\n');
				}
				if (!unsaved) continue;
				if (crlf) return 'crlf';
				const user = changed(B, buffer);
				if (user[0] <= edit[1] && user[1] >= edit[0]) return 'overlap';
			}
			return null;
		};
		const flag = () => (flagMissing ? { dirtyFlag: 'missing' } : {});
		let refused = guard();
		if (refused) return done({ ok: false, error: 'open-and-dirty', reason: refused, ...flag() });
		let stale = false;
		await app.vault.process(file, (cur) => {
			if (cur !== base) { stale = true; return cur; }
			refused = guard();
			return refused ? cur : next;
		});
		if (stale) return done({ ok: false, error: 'stale', ...flag() });
		if (refused) return done({ ok: false, error: 'open-and-dirty', reason: refused, ...flag() });
		return done({ ok: true, ...flag() });`);

/**
 * Create a note that must not exist yet. Args: `{out, input, path}`. `A.input` holds
 * `{content}` as JSON.
 *
 * Ported from `CREATE` in spikes/02-eval-compare-and-swap/run.mjs. The CLI's own
 * `create` cannot be used: on a name collision it silently picks `Name 1.md`. The
 * lookup ignores case, so a note that differs only in case counts as existing.
 * Missing parent folders are created first.
 */
export const CREATE = wrap(`
		const { content } = JSON.parse(fs.readFileSync(A.input, 'utf8'));
		const lookup = (p) => app.vault.getAbstractFileByPath(p) || app.vault.getAbstractFileByPathInsensitive(p);
		const existing = lookup(A.path);
		if (existing) return done({ ok: false, error: 'exists', path: existing.path });
		const parent = A.path.includes('/') ? A.path.slice(0, A.path.lastIndexOf('/')) : '';
		if (parent) {
			const folder = lookup(parent);
			if (!folder) await app.vault.createFolder(parent);
			else if (!folder.children) return done({ ok: false, error: 'exists', path: folder.path });
		}
		await app.vault.create(A.path, content);
		return done({ ok: true });`);

/**
 * Move or rename a note with Obsidian's own rename, which rewrites the links to it.
 * Args: `{out, from, to}`. No content goes in or out.
 *
 * Ported from `MOVE` in spikes/08-move-link-rewriting/run.mjs. Why not the CLI's
 * `move path= to=` (spike 08): it guesses whether `to=` is a folder or a file, prints
 * the vault's absolute path when the folder is missing, can't check the link setting,
 * and reports nothing about the files it rewrote.
 *
 * - The link setting is checked here, right before the rename: with it off, Obsidian
 *   renames the file and then opens a dialog that blocks this call and every later
 *   move. The server's startup check only warns early.
 * - The destination is looked up ignoring case, so a note that differs only in case
 *   is `exists`, and the source itself is `case-only` (Obsidian refuses that rename).
 * - A missing destination folder is created; a file in the way is `exists`.
 * - The files that link to the note are read from the metadata cache before the
 *   rename, and each one's text before and after. `rewritten` is the files whose
 *   text changed, `unchanged` the rest. A canvas is saved again during the rename,
 *   so it is usually in `rewritten`, but it gets the new path only about half a
 *   second after the rename returns. `alsoModified` is anything else the vault
 *   reported as modified while the rename ran, for the log.
 * - A failure during the rename reports whether each path exists, so that it is
 *   never taken for a clean "nothing happened".
 */
export const MOVE = wrap(`
		if (app.vault.getConfig('alwaysUpdateLinks') !== true) return done({ ok: false, error: 'links-setting-off' });
		const file = app.vault.getAbstractFileByPath(A.from);
		if (!file || file.children) return done({ ok: false, error: 'not-found' });
		if (A.from === A.to) return done({ ok: false, error: 'same-path' });
		const lookup = (p) => app.vault.getAbstractFileByPath(p) || app.vault.getAbstractFileByPathInsensitive(p);
		const hit = lookup(A.to);
		if (hit && hit.path === file.path) return done({ ok: false, error: 'case-only' });
		if (hit) return done({ ok: false, error: 'exists', path: hit.path });
		const parent = A.to.includes('/') ? A.to.slice(0, A.to.lastIndexOf('/')) : '';
		if (parent) {
			const folder = lookup(parent);
			if (!folder) await app.vault.createFolder(parent);
			else if (!folder.children) return done({ ok: false, error: 'exists', path: folder.path });
		}
		const links = app.metadataCache.resolvedLinks;
		const predicted = Object.keys(links).filter((src) => links[src][A.from] && src !== A.from);
		const read = async (p) => { try { return await app.vault.adapter.read(p); } catch (e) { return null; } };
		const before = {};
		for (const p of predicted) before[p] = await read(p);
		const modified = new Set();
		const ref = app.vault.on('modify', (f) => modified.add(f.path));
		try {
			await app.fileManager.renameFile(file, A.to);
		} catch (e) {
			return done({
				ok: false, error: 'rename-failed', message: String(e && e.message || e),
				fromExists: !!app.vault.getAbstractFileByPath(A.from), toExists: !!app.vault.getAbstractFileByPath(A.to),
			});
		} finally {
			app.vault.offref(ref);
		}
		const rewritten = [];
		const unchanged = [];
		for (const p of predicted) ((await read(p)) !== before[p] ? rewritten : unchanged).push(p);
		const alsoModified = [...modified].filter((p) => !rewritten.includes(p) && p !== A.to);
		return done({ ok: true, rewritten, unchanged, alsoModified });`);

/**
 * Whether a note is at each of two exact paths. Args: `{out, from, to}`. Settles a
 * move that Obsidian did not confirm; the move is never sent again to find out
 * (spike 08: a second run answers "not found" when the first one worked).
 */
export const MOVE_STATE = wrap(`
		const at = (p) => { const f = app.vault.getAbstractFileByPath(p); return !!f && !f.children; };
		return done({ ok: true, value: { fromExists: at(A.from), toExists: at(A.to) } });`);

/** Whether "Automatically update internal links" is on. Args: `{out}`. */
export const LINK_SETTING = wrap(`
		return done({ ok: true, value: app.vault.getConfig('alwaysUpdateLinks') === true });`);

/** Put the arguments into a snippet as one JSON literal. */
export function fillSnippet(snippet: string, args: Readonly<Record<string, string>>): string {
	// A function as the replacement, so that `$&` and friends in a path are not
	// interpreted by `replace`.
	return snippet.replace("__ARGS__", () => JSON.stringify(args));
}
