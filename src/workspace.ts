/**
 * Local workspace helpers: walk the downloaded project, hash files for the
 * server-side diff, detect text-vs-binary for commits, and read/write the
 * `.hiveku/project.json` link file that ties a folder to a Hiveku project.
 */

import * as crypto from 'crypto';
import { readdirSync } from 'fs';
import * as fs from 'fs/promises';
import * as path from 'path';
import { PINNED_BUILDER_COMMIT, isServerManagedFile } from './serverManaged';

export const PROJECT_FILE = path.join('.hiveku', 'project.json');
const MAX_LINK_BYTES = 256 * 1024;

/**
 * Segment names (lowercased) we never sync to Hiveku at any depth: VCS
 * internals, dependency/cache dirs, and computer-local tool/credential files.
 * Skipping them here means a push never sends keys/secrets and Hiveku Desktop's
 * local folders (`.hiveku`, `.claude`, `.codex`, `.grok`, `.mcp.json`) never
 * pollute VS Code Source Control.
 */
export const IGNORE_DIRS = new Set([
  'node_modules',
  '.git',
  '.next',
  '.turbo',
  '.cache',
  '.expo',
  '.vercel',
  '.fly',
  '.hiveku',
  '.hiveku-manifest.json',
  '.claude',
  '.codex',
  '.grok',
  '.mcp.json',
  '.env',
  '.env.local',
  '.env.development.local',
  '.env.production.local',
  '.env.test.local',
  '.env.hiveku',
  '.envrc',
  '.dev.vars',
  '.dev.vars.local',
]);

/** Build/output/data directories ignored ONLY at the project root so nested routes like `src/app/build/page.tsx` stay visible. */
export const ROOT_ONLY_IGNORE_DIRS = new Set(['dist', 'build', 'out', 'hiveku-data']);

/** Safe template/doc/type filenames that start with `.env` but never hold runtime secrets. */
const SAFE_ENV_SUFFIXES = ['.example', '.sample', '.template', '.md', '.d.ts'];

/** Root-only computer-local files written by Hiveku Desktop / coding agents (lowercased). */
const ROOT_LOCAL_FILES = new Set(['agents.md', 'claude.md', 'claude.local.md']);
const GEMINI_SKILL_PATH = 'skills/system/run-workflow/skill.md';

function isEnvSecretSegment(lower: string): boolean {
  if (lower === '.env' || lower === '.envrc') return true;
  if (!lower.startsWith('.env.') && !lower.endsWith('.env')) return false;
  return !SAFE_ENV_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

function isIgnoredSegment(segment: string): boolean {
  const lower = segment.toLowerCase();
  return IGNORE_DIRS.has(lower) || isEnvSecretSegment(lower);
}

export interface ProjectLink {
  project_id: string;
  account_id: string;
  account_label: string;
  project_name: string;
  branch: string;
  base_url: string;
  last_pull_at?: string;
  last_commit_id?: string;
  last_tree_etag?: string | null;
}

export interface ManifestEntry {
  path: string;
  sha256: string;
}

export function sha256(buf: Buffer | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * True for a project path walkFiles never sees: a skipped segment anywhere in
 * the path (case-insensitive), a secret `.env*` file anywhere, a Desktop /
 * Gemini computer-local root file (`AGENTS.md`, `skills/system/run-workflow/SKILL.md`),
 * or one of Hiveku's own files (serverManaged.ts: the builder's list and
 * spelling rule, case kept as sent). A remote file matching this is never sent
 * as a deletion, and no download writes over or deletes a local one.
 */
export function isIgnoredPath(rel: string): boolean {
  // VE-A46: Hiveku never keeps its own files as a site's code, so this folder keeps them for itself.
  if (isServerManagedFile(rel)) return true;
  const clean = rel.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!clean) return false;
  const segments = clean.split('/').filter(Boolean);
  if (segments.length === 0) return false;
  if (ROOT_ONLY_IGNORE_DIRS.has(segments[0].toLowerCase())) return true;
  if (segments.some((segment) => isIgnoredSegment(segment))) return true;
  const lowerRel = segments.map((s) => s.toLowerCase()).join('/');
  if (segments.length === 1 && ROOT_LOCAL_FILES.has(lowerRel)) return true;
  if (lowerRel === GEMINI_SKILL_PATH) return true;
  return false;
}

// ── Files Hiveku left out of a save as its own ────────────────────────────────
//
// A save on a branch leaves Hiveku's own files out (VE-X28): the answer names
// each in `left_out` with reason `server_managed`, and Hiveku keeps no copy.
// serverManaged.ts already keeps the builder's list out of every push; a path
// the builder leaves out that this copy of the list does not name yet (a list
// that grew before this extension was updated) is remembered here, per folder
// and per branch, and kept like a listed one on that branch: never sent,
// never listed as a change, never deleted or replaced by Pull, Revert or Go
// back. Switch keeps the entries of both the branch it leaves and the one it
// enters, so it never deletes or replaces the only copy either way.
// The record is stamped with the builder commit this extension's list is
// copied from (PINNED_BUILDER_COMMIT). A record from another commit, or one
// with no stamp (written before records were stamped), was made against an
// older list, and the copy in this extension decides now: its entries are
// dropped, and the next write replaces the record.
const LEFT_OUT_FILE = path.join('.hiveku', 'left-out.json');
const MAX_LEFT_OUT_BYTES = 1024 * 1024;
const MAX_LEFT_OUT_PATHS = 10_000;

/** The record's paths by branch. Empty when there is none, it is unreadable, or it is not stamped with PINNED_BUILDER_COMMIT. */
async function readLeftOutRecord(root: string): Promise<Map<string, string[]>> {
  const byBranch = new Map<string, string[]>();
  try {
    const dirStat = await fs.lstat(path.join(root, '.hiveku'));
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return byBranch;
    const file = path.join(root, LEFT_OUT_FILE);
    const st = await fs.lstat(file);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_LEFT_OUT_BYTES) return byBranch;
    const raw = JSON.parse(await fs.readFile(file, 'utf8')) as { builder_commit?: unknown; branches?: unknown } | null;
    if (!raw || typeof raw !== 'object') return byBranch;
    // From an older copy of the builder's list, or not stamped: dropped.
    if (raw.builder_commit !== PINNED_BUILDER_COMMIT) return byBranch;
    const branches = raw.branches;
    if (!branches || typeof branches !== 'object' || Array.isArray(branches)) return byBranch;
    for (const branch of Object.keys(branches)) {
      const paths = (branches as Record<string, unknown>)[branch];
      if (!branch || !Array.isArray(paths)) continue;
      byBranch.set(branch, paths.filter((p): p is string => typeof p === 'string' && p.length > 0));
    }
  } catch {
    /* none, or unreadable: nothing remembered */
  }
  return byBranch;
}

/**
 * The paths a save answered Hiveku left out as its own on `branch` (by
 * default the branch the folder's link names; main when it has none). Empty
 * when none or unreadable.
 */
export async function readLeftOut(root: string, branch?: string): Promise<Set<string>> {
  const byBranch = await readLeftOutRecord(root);
  if (byBranch.size === 0) return new Set();
  const on = branch ?? ((await readProjectLink(root))?.branch || 'main');
  return new Set(byBranch.get(on) ?? []);
}

/** Add `paths` to the left-out record for `branch` (atomic write, never through a symlink). */
export async function rememberLeftOut(root: string, branch: string, paths: readonly string[]): Promise<void> {
  const byBranch = await readLeftOutRecord(root);
  const known = new Set(byBranch.get(branch) ?? []);
  const fresh = paths.filter((p) => typeof p === 'string' && p.length > 0 && !known.has(p));
  if (fresh.length === 0) return;
  byBranch.set(branch, [...known, ...fresh].slice(-MAX_LEFT_OUT_PATHS));
  const dir = path.join(root, '.hiveku');
  await fs.mkdir(dir, { recursive: true });
  const dirStat = await fs.lstat(dir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return;
  const target = path.join(root, LEFT_OUT_FILE);
  try {
    const existing = await fs.lstat(target);
    if (existing.isSymbolicLink() || !existing.isFile()) return;
  } catch (err) {
    if ((err as { code?: string })?.code !== 'ENOENT') throw err;
  }
  const body = {
    about:
      'Files Hiveku left out of a save as its own (server_managed), by branch. This folder keeps them: ' +
      'the extension never pushes them on that branch, and Pull, Switch, Revert and Go back never delete or replace them. ' +
      'Read only while builder_commit is the one the extension copies its list from.',
    builder_commit: PINNED_BUILDER_COMMIT,
    branches: Object.fromEntries(byBranch),
  };
  const tmp = `${target}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(body, null, 2), 'utf8');
  try {
    await fs.rename(tmp, target);
  } catch (err) {
    await fs.unlink(tmp).catch(() => undefined);
    throw err;
  }
}

/** A path this folder keeps for itself: never synced either way (isIgnoredPath), or one Hiveku left out of a save. */
export function isKeptPath(rel: string, leftOut: ReadonlySet<string>): boolean {
  return isIgnoredPath(rel) || leftOut.has(rel);
}

// ── Letter case ───────────────────────────────────────────────────────────────
//
// On a Mac or Windows a folder does not tell SOUL.md and soul.md apart:
// writing SOUL.md opens the soul.md already there and replaces its bytes (the
// name on disk stays soul.md), and a walk reports only soul.md. SOUL.md is a
// site file (serverManaged.ts keeps case), so without this a branch tree or
// snapshot holding SOUL.md would replace Hiveku's soul.md, and SOUL.md would
// then show as deleted and be deleted from Hiveku by the next Save a version.
// So on such a folder, a path the disk would store under a kept path (a kept
// file, or a file inside a kept folder such as data/marketing/, matched
// ignoring case) counts as kept too: neither copy is written, deleted, moved
// to the trash, listed as a change or sent as a deletion.
//
// Decided by platform, as the extension already decides it elsewhere
// (scm.ts, accountBinding.ts, offboarding.ts): the default disks of a Mac
// (APFS) and Windows (NTFS) ignore case, and Linux's do not. Probing a folder
// would need a second spelling of a name to try, and gives a wrong answer
// where both spellings exist. On the rare case-sensitive Mac volume the only
// cost is that a site file whose name differs from a kept file present here
// only in case is left as it is, never written or deleted. `caseFolding.on`
// is exported so tests can turn it on under Linux.
export const caseFolding = { on: process.platform === 'darwin' || process.platform === 'win32' };

const lowerLeftOut = new WeakMap<ReadonlySet<string>, Set<string>>();

/** Only a path whose lowercase is a kept name can be stored under one: a cheap test before reading the folder. */
function mayLandOnKept(lower: string, leftOut: ReadonlySet<string>): boolean {
  if (isServerManagedFile(lower)) return true;
  if (leftOut.size === 0) return false;
  let lowered = lowerLeftOut.get(leftOut);
  if (!lowered) {
    lowered = new Set([...leftOut].map((p) => p.toLowerCase()));
    lowerLeftOut.set(leftOut, lowered);
  }
  return lowered.has(lower);
}

/**
 * On a folder that ignores letter case (`fold`): the kept path the disk would
 * store `rel` under, when that differs from `rel` (SOUL.md while soul.md is
 * here: soul.md). Each segment is matched with the folder's own entries,
 * exactly first, then ignoring case. null when `rel` is kept itself, when it
 * would be stored under its own name, or when what it lands on is not kept.
 * Synchronous, because the snapshot's extract filter is.
 */
export function keptPathOnDisk(
  root: string,
  rel: string,
  leftOut: ReadonlySet<string>,
  fold: boolean = caseFolding.on,
): string | null {
  if (!fold || typeof rel !== 'string' || !rel || rel.includes('\0') || rel.includes('\\') || path.isAbsolute(rel)) {
    return null;
  }
  const segments = rel.split('/');
  if (segments.some((s) => !s || s === '.' || s === '..')) return null;
  if (isKeptPath(rel, leftOut) || !mayLandOnKept(rel.toLowerCase(), leftOut)) return null;
  let dir = path.resolve(root);
  const onDisk: string[] = [];
  for (const seg of segments) {
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      /* not there yet: the rest is stored as given */
    }
    const lower = seg.toLowerCase();
    const name = names.includes(seg) ? seg : (names.find((n) => n.toLowerCase() === lower) ?? seg);
    onDisk.push(name);
    dir = path.join(dir, name);
  }
  const stored = onDisk.join('/');
  return stored !== rel && isKeptPath(stored, leftOut) ? stored : null;
}

/** isKeptPath, plus (on a folder that ignores letter case) a path the disk would store under a kept one. */
export function isKeptHere(root: string, rel: string, leftOut: ReadonlySet<string>): boolean {
  return isKeptPath(rel, leftOut) || keptPathOnDisk(root, rel, leftOut) !== null;
}

/**
 * Resolve `rel` strictly inside `root`, refusing traversal, absolute paths,
 * NUL/backslashes, ignored/local-only paths (Hiveku's own files among them),
 * paths Hiveku left out of a save (`leftOut`, read from the folder when not
 * given), a path the disk would store under one of those (letter case,
 * keptPathOnDisk), and existing symlinks along the path. Returns the absolute
 * path or `null` when unsafe.
 */
export async function safeProjectTarget(root: string, rel: string, leftOut?: ReadonlySet<string>): Promise<string | null> {
  if (typeof rel !== 'string' || !rel || rel.includes('\0') || rel.includes('\\') || path.isAbsolute(rel)) {
    return null;
  }
  const clean = rel.replace(/^\/+/, '');
  const segments = clean.split('/');
  if (segments.length === 0 || segments.some((s) => !s || s === '.' || s === '..')) return null;
  if (isKeptHere(root, clean, leftOut ?? (await readLeftOut(root)))) return null;

  const base = path.resolve(root);
  const abs = path.resolve(base, clean);
  if (!abs.startsWith(base + path.sep)) return null;

  // Walk existing path components inside `base` and refuse any symlink.
  let cur = base;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    try {
      const st = await fs.lstat(cur);
      if (st.isSymbolicLink()) return null;
    } catch {
      break;
    }
  }
  return abs;
}

/**
 * Recursively list project-relative POSIX paths under `root`, skipping
 * ignored/local-only files, Hiveku's own files, and files Hiveku left out of
 * a save (`leftOut`; by default readLeftOut for the folder's branch): the
 * change set, every push and version, and the deletions a re-download makes
 * all start from this list.
 */
export async function walkFiles(root: string, leftOut?: ReadonlySet<string>): Promise<string[]> {
  const out: string[] = [];
  const keep = leftOut ?? (await readLeftOut(root));
  async function recurse(dir: string): Promise<void> {
    let entries: import('fs').Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (isIgnoredSegment(entry.name)) continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (isKeptPath(rel, keep)) continue;
      if (entry.isDirectory()) {
        await recurse(full);
      } else if (entry.isFile()) {
        out.push(rel);
      }
    }
  }
  await recurse(root);
  return out;
}

/** Build a [{path, sha256}] manifest of the working tree for project_files_status. */
export async function buildManifest(root: string): Promise<ManifestEntry[]> {
  const files = await walkFiles(root);
  const manifest: ManifestEntry[] = [];
  for (const rel of files) {
    const abs = path.join(root, rel);
    const data = await fs.readFile(abs);
    // project_files_status hashes UTF-8 text; skip obvious binary files so they
    // don't churn diffs on every refresh.
    if (data.includes(0)) continue;
    manifest.push({ path: rel, sha256: sha256(data) });
  }
  return manifest;
}

export interface CommitFile {
  path: string;
  content: string;
  encoding: 'utf-8' | 'base64';
}

export async function readFileForCommit(root: string, rel: string): Promise<CommitFile> {
  const data = await fs.readFile(path.join(root, rel));
  const asUtf8 = data.toString('utf8');
  if (data.includes(0) || asUtf8.includes('\uFFFD')) {
    return { path: rel, content: data.toString('base64'), encoding: 'base64' };
  }
  return { path: rel, content: asUtf8, encoding: 'utf-8' };
}

const BINARY_SENTINEL = '__BINARY_BASE64__';

export function storedHashOf(buf: Buffer): { encoding: 'utf-8' | 'base64'; hash: string } {
  const asUtf8 = buf.toString('utf8');
  if (buf.includes(0) || asUtf8.includes('\uFFFD')) {
    return { encoding: 'base64', hash: sha256(`${BINARY_SENTINEL}${buf.toString('base64')}`) };
  }
  return { encoding: 'utf-8', hash: sha256(asUtf8) };
}

export function treeFileHash(content: string, encoding: 'utf-8' | 'base64'): string {
  return sha256(encoding === 'base64' ? `${BINARY_SENTINEL}${content}` : content);
}

export function isCdnServableAssetPath(filePath: string): boolean {
  const clean = filePath.replace(/^\//, '');
  const resolved =
    clean.startsWith('src/') || clean.startsWith('public/') ? clean : `public/${clean.replace(/^public\//, '')}`;
  return /^public\/[^/]+\//.test(resolved);
}

/**
 * Exact mirror of `ASSET_EXTENSIONS` in `hiveku_builder`'s `files-snapshot-core.ts`.
 * When `hiveku.includeAssetsOnDownload` is `false`, the server omits files with
 * these extensions at any path from the snapshot tarball — so `Pull Latest` on
 * `main` preserves them locally instead of trashing them, while trashing deleted
 * source/text files anywhere (`app/`, `components/`, `lib/`, `public/data/*.json`, etc.).
 */
export const SNAPSHOT_ASSET_EXTENSIONS: ReadonlySet<string> = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'svg', 'ico', 'bmp', 'tiff',
  'mp4', 'webm', 'mov', 'mp3', 'wav', 'ogg', 'flac',
  'woff', 'woff2', 'ttf', 'otf', 'eot',
  'pdf', 'zip', 'tar', 'gz', 'b64',
]);

export function isSnapshotAssetPath(filePath: string): boolean {
  const base = path.posix.basename(filePath.replace(/\\/g, '/'));
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return false;
  return SNAPSHOT_ASSET_EXTENSIONS.has(base.slice(dot + 1).toLowerCase());
}

/**
 * Make the working tree match a branch tree: write every safe tree file and
 * delete tracked local files not in the tree. Never writes outside `root`,
 * never follows symlinks, and never touches ignored/local-only files, nor
 * Hiveku's own files or ones it left out of a save (`opts.keep`; by default
 * readLeftOut for the folder's branch): a tree that holds an old copy of one
 * does not replace this folder's, and a tree without one does not delete it.
 * Returns the tree paths it left unwritten because the disk would store them
 * under one of those (letter case, keptPathOnDisk), each with that kept path.
 */
export async function materializeTree(
  root: string,
  files: Array<{ path: string; content: string; encoding: 'utf-8' | 'base64' }>,
  opts: { keep?: ReadonlySet<string> } = {},
): Promise<Array<{ path: string; keptOnDisk: string }>> {
  const want = new Set<string>();
  const keep = opts.keep ?? (await readLeftOut(root));
  const caseTwins: Array<{ path: string; keptOnDisk: string }> = [];
  for (const f of files) {
    const clean = typeof f.path === 'string' ? f.path.replace(/^\/+/, '') : '';
    const keptOnDisk = keptPathOnDisk(root, clean, keep);
    if (keptOnDisk) {
      caseTwins.push({ path: clean, keptOnDisk });
      continue;
    }
    const abs = await safeProjectTarget(root, f.path, keep);
    if (!abs) continue;
    want.add(clean);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    const buf = f.encoding === 'base64' ? Buffer.from(f.content, 'base64') : Buffer.from(f.content, 'utf8');
    await fs.writeFile(abs, buf);
  }
  for (const rel of await walkFiles(root, keep)) {
    if (!want.has(rel)) {
      await fs.rm(path.join(root, rel), { force: true }).catch(() => undefined);
    }
  }
  return caseTwins;
}

// ── Baseline manifest: remote state at last pull/commit ────────────────────────
const BASE_MANIFEST = path.join('.hiveku', 'base-manifest.json');

function sameManifest(a: ManifestEntry[], b: ManifestEntry[]): boolean {
  if (a.length !== b.length) return false;
  const sort = (list: ManifestEntry[]) => [...list].sort((x, y) => x.path.localeCompare(y.path));
  const sa = sort(a);
  const sb = sort(b);
  for (let i = 0; i < sa.length; i += 1) {
    if (sa[i].path !== sb[i].path || sa[i].sha256 !== sb[i].sha256) return false;
  }
  return true;
}

export async function writeBaseManifest(root: string, entries: ManifestEntry[]): Promise<void> {
  const existing = await readBaseManifest(root);
  if (existing && sameManifest(existing, entries)) return;
  const dir = path.join(root, '.hiveku');
  await fs.mkdir(dir, { recursive: true });
  const dirStat = await fs.lstat(dir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return;
  const target = path.join(root, BASE_MANIFEST);
  const tmp = `${target}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify({ captured_at: new Date().toISOString(), files: entries }, null, 2), 'utf8');
  try {
    await fs.rename(tmp, target);
  } catch (err) {
    await fs.unlink(tmp).catch(() => undefined);
    throw err;
  }
}

export async function readBaseManifest(root: string): Promise<ManifestEntry[] | undefined> {
  try {
    const dirStat = await fs.lstat(path.join(root, '.hiveku'));
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return undefined;
    const file = path.join(root, BASE_MANIFEST);
    const st = await fs.lstat(file);
    if (st.isSymbolicLink() || !st.isFile() || st.size > 16 * 1024 * 1024) return undefined;
    const raw = JSON.parse(await fs.readFile(file, 'utf8')) as { files?: ManifestEntry[] };
    return Array.isArray(raw.files) ? raw.files : undefined;
  } catch {
    return undefined;
  }
}

export async function captureBaseline(root: string): Promise<void> {
  await writeBaseManifest(root, await buildManifest(root));
}

/** Read `.hiveku/project.json` without following symlinks and with a size cap. */
export async function readProjectLink(root: string): Promise<ProjectLink | undefined> {
  try {
    const dir = path.join(root, '.hiveku');
    const dirStat = await fs.lstat(dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return undefined;
    const file = path.join(root, PROJECT_FILE);
    const fileStat = await fs.lstat(file);
    if (fileStat.isSymbolicLink() || !fileStat.isFile() || fileStat.size > MAX_LINK_BYTES) return undefined;
    const raw = await fs.readFile(file, 'utf8');
    const parsed = JSON.parse(raw) as Partial<ProjectLink> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    if (typeof parsed.project_id !== 'string' || !parsed.project_id.trim()) return undefined;
    return parsed as ProjectLink;
  } catch {
    return undefined;
  }
}

/** Write `.hiveku/project.json` atomically without following symlinks. */
export async function writeProjectLink(root: string, link: ProjectLink): Promise<void> {
  const dir = path.join(root, '.hiveku');
  await fs.mkdir(dir, { recursive: true });
  const dirStat = await fs.lstat(dir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(`Refusing to write project link through non-directory: ${dir}`);
  }
  const file = path.join(root, PROJECT_FILE);
  try {
    const existing = await fs.lstat(file);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error(`Refusing to overwrite non-plain project link: ${file}`);
    }
  } catch (err) {
    if ((err as { code?: string })?.code !== 'ENOENT') throw err;
  }
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(link, null, 2), 'utf8');
  try {
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.unlink(tmp).catch(() => undefined);
    throw err;
  }
}
