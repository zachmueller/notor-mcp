// Size limits for what the read tools return.
//
// Claude Code does not return an MCP result that is over its output cap. It saves the
// result to a file in its own project folder and tells the model to read that file
// with the built-in tools, where notor-mcp can no longer apply `excludePaths` or attach
// a warning (spike 07). There are two caps, and a result has to stay under both:
// 50,000 characters of text and 25,000 tokens (Claude Code's documented defaults).
// Measured in a real session: a `list_vault` result of 47,629 characters came back,
// and one of 50,703 characters was saved to a file. Everything here stays well below
// both caps.

/**
 * Claude Code saves a text result that is longer than this to a file. The cap counts
 * characters, so a limit that counts items has to leave room for long paths.
 */
export const CLAUDE_CODE_MAX_RESULT_CHARS = 50_000;

/**
 * Largest `read_note` page, in UTF-8 bytes. Bytes rather than characters, because a
 * note in a script that takes three bytes per character also takes more tokens per
 * character. Checked in a real session: all 20 pages of a 467 KB note came back.
 */
export const READ_PAGE_MAX_BYTES = 24_000;

/** `search_vault`: files per page by default, and the most a call may ask for. */
export const SEARCH_DEFAULT_LIMIT = 20;
export const SEARCH_MAX_LIMIT = 200;
/** `search_vault`: matching lines shown per file (Notor's `MAX_MATCHES_PER_FILE`). */
export const SEARCH_MAX_LINES_PER_FILE = 10;
/** `search_vault`: a longer line is cut to a window of this many characters. */
export const SEARCH_LINE_MAX_CHARS = 240;
/** `search_vault`: characters kept before the match when a line is cut. */
export const SEARCH_LINE_LEAD_CHARS = 80;
/** `search_vault`: the page ends early once the result reaches this many characters. */
export const SEARCH_MAX_CHARS = 16_000;

/**
 * `list_vault`, `get_backlinks` and `get_outlinks`: a list ends early once it reaches
 * this many characters, whatever its limit on items. A limit on items alone is not
 * enough: a real listing of 500 files came to 50,703 characters, about 100 per line,
 * and Claude Code saved it to a file.
 */
export const LIST_MAX_CHARS = 24_000;

/** `list_vault`: items per page by default, and the most a call may ask for. */
export const LIST_DEFAULT_LIMIT = 50;
export const LIST_MAX_LIMIT = 500;

/** `get_backlinks`: paths per page by default, and the most a call may ask for. */
export const BACKLINKS_DEFAULT_LIMIT = 50;
export const BACKLINKS_MAX_LIMIT = 500;

/**
 * `get_outlinks`: entries shown per section. The two sections share `LIST_MAX_CHARS`
 * equally.
 */
export const OUTLINKS_MAX = 200;

/**
 * `get_review_result`: the whole result, with the diffs of modified notes, stays under
 * this many characters. A diff that does not fit is cut at a line.
 */
export const REVIEW_RESULT_MAX_CHARS = 24_000;
