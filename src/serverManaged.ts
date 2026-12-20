/**
 * Hiveku's own files (server-managed): the builder's one list and its one
 * spelling rule, copied exactly from hiveku_builder
 * src/lib/builder/server-managed-files.ts at commit
 * d7e8dc157f578618c127b61882995512e0e84ebc (VE-X29, the merge of
 * hiveku_builder #3649). The builder's table of
 * spellings, src/lib/builder/__fixtures__/server-managed-files.json at the
 * same commit, is copied byte for byte to
 * test/fixtures/server-managed-files.json, and
 * test/server-managed-kept.test.mjs runs every row of it against this file
 * and pins its sha256. When the builder's list or rule changes, copy both
 * files again from the new commit and change PINNED_BUILDER_COMMIT and the
 * sha256 in that test.
 *
 * Hiveku writes these files into its own AI workspace for each session
 * (soul.md, connected_tools.md, the .claude settings, built-in commands,
 * skills and rules, data/marketing/), and never keeps them as a site's code:
 * Your site refuses them, and a branch save leaves them out (VE-X28). So the
 * extension keeps a copy in this folder only. It never pushes one, never
 * saves one in a version, never sends its deletion, and Pull, Switch, Revert
 * and Go back never delete or replace one (workspace.ts isIgnoredPath).
 *
 * Case, whitespace and percent-escapes are kept as sent, as the builder keeps
 * them: SOUL.md is a site file.
 */

/** The hiveku_builder commit this list and rule are copied from. */
export const PINNED_BUILDER_COMMIT = 'd7e8dc157f578618c127b61882995512e0e84ebc';

// ── Copied exactly from hiveku_builder d7e8dc15 src/lib/builder/server-managed-files.ts ──

export const SERVER_MANAGED_PATHS = new Set<string>([
  'soul.md',
  'connected_tools.md',
  '.mcp.json',
  '.claude/settings.json',
  // The three built-in slash commands hydration re-scaffolds every turn
  // (hydration.py _generate_claude_config). Exact paths, never the
  // .claude/commands/ prefix: customers may keep their own commands there
  // (the Memory route accepts them). Until 2026-09-15 these persisted as
  // project code and showed as "Added" on nearly every chat turn.
  '.claude/commands/generate-image.md',
  '.claude/commands/scrape.md',
  '.claude/commands/search.md',
])

export const SERVER_MANAGED_PREFIXES = ['.claude/skills/', '.claude/rules/', 'data/marketing/']

const BACKSLASH = String.fromCharCode(92)

/**
 * The one spelling rule, as every reader applies it before comparing a path
 * with the list: backslashes become `/`, then empty and `.` segments are
 * dropped (`./soul.md`, `/soul.md`, `soul.md/`, `data//marketing/x`,
 * `data/./marketing/x` and `data\marketing\x` all read as the plain path).
 * Returns null for a path with a `..` segment: refused, never resolved.
 * Case, whitespace and percent-escapes are kept as sent (see the module
 * comment). The Coder's server_managed_list.py and the trigger copy this
 * exactly; src/lib/builder/__fixtures__/server-managed-files.json holds the
 * table all three are tested against.
 */
export function normalizeServerManagedPath(filePath: string): string | null {
  const segments = filePath.split(BACKSLASH).join('/').split('/')
  if (segments.includes('..')) return null
  return segments.filter((segment) => segment !== '' && segment !== '.').join('/')
}

/** The list compared with a path exactly as given (the comparison every reader made before VE-X29). */
function listedAsGiven(filePath: string): boolean {
  if (SERVER_MANAGED_PATHS.has(filePath)) return true
  return SERVER_MANAGED_PREFIXES.some((prefix) => filePath.startsWith(prefix))
}

/**
 * Whether `filePath` is a server-managed file: listed as given, refused by
 * the spelling rule (a `..` segment), or listed once normalized. A value that
 * is not a string is not a path, so it is never one.
 */
export function isServerManagedFile(filePath: string): boolean {
  if (typeof filePath !== 'string') return false
  if (listedAsGiven(filePath)) return true
  const normalized = normalizeServerManagedPath(filePath)
  return normalized === null || listedAsGiven(normalized)
}

// ── End of the copy ──

/** The `left_out` reason a branch save gives a server-managed file it left out (builder server-managed-skip.ts). */
export const SERVER_MANAGED_REASON = 'server_managed';
