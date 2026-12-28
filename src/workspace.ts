/**
 * Local workspace helpers: walk the downloaded project, hash files for the
 * server-side diff, detect text-vs-binary for commits, and read/write the
 * `.hiveku/project.json` link file that ties a folder to a Hiveku project.
 */

import * as crypto from 'crypto';
import { createReadStream } from 'fs';
import * as fs from 'fs/promises';
import * as path from 'path';
import { DiskProbe, UNKNOWN_ON_DISK, foldName, windowsCannotStore } from './diskNames';
import {
  PINNED_BUILDER_COMMIT,
  SERVER_MANAGED_PATHS,
  SERVER_MANAGED_PREFIXES,
  isServerManagedFile,
  normalizeServerManagedPath,
} from './serverManaged';

export { DiskProbe, UNKNOWN_ON_DISK } from './diskNames';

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

/**
 * Names are compared folded (diskNames.ts foldName: case and look-alike
 * characters), the way a Mac folder may read them, so `.mcp.jſon` (a long s)
 * or `AGENTſ.md` is the local file it reads as. That holds even before the
 * local file exists: on a Mac, a `.mcp.jſon` written first is what an AI tool
 * opens later as `.mcp.json` (VE-A58).
 */
function isIgnoredSegment(segment: string): boolean {
  const folded = foldName(segment);
  return IGNORE_DIRS.has(folded) || isEnvSecretSegment(folded);
}

// Hiveku's own files, by segment, for the look-alike rule below.
const SERVER_MANAGED_TEMPLATES: ReadonlyArray<{ segments: string[]; prefix: boolean }> = [
  ...[...SERVER_MANAGED_PATHS].map((p) => ({ segments: p.split('/'), prefix: false })),
  ...SERVER_MANAGED_PREFIXES.map((p) => ({ segments: p.replace(/\/+$/, '').split('/'), prefix: true })),
];

const asciiLower = (s: string): string => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

/**
 * A path that reads as one of Hiveku's own files only through look-alike
 * characters (foldName: ſoul.md, .claude/ſkills/x, a fullwidth SOUL.md),
 * where letter case (A to Z) alone would not make it one. Letter case alone
 * keeps a site file a site file (SOUL.md, Data/Marketing/x: the builder's
 * rule), and the disk probe keeps those apart from a kept file present here.
 * A look-alike is never a person's file name, so it is kept like Hiveku's
 * own, wherever it is and whatever the disk does; the builder refuses it too.
 */
export function isServerManagedLookAlike(rel: string): boolean {
  if (typeof rel !== 'string') return false;
  const normalized = normalizeServerManagedPath(rel);
  if (normalized === null || !normalized) return false;
  const segs = normalized.split('/');
  return SERVER_MANAGED_TEMPLATES.some(({ segments, prefix }) => {
    if (prefix ? segs.length <= segments.length : segs.length !== segments.length) return false;
    let lookAlike = false;
    for (let i = 0; i < segments.length; i++) {
      if (foldName(segs[i]) !== segments[i]) return false;
      if (asciiLower(segs[i]) !== segments[i]) lookAlike = true;
    }
    return lookAlike;
  });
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
 * `rel` with each segment cut at its first `:`, or null when that changes
 * nothing. Windows (NTFS) reads `name:stream:type` as a stream of `name`, and
 * opens some stream names as `name` itself, file or folder. A segment that
 * starts with `:` names no file and is kept whole. Only for the keep rules
 * (isIgnoredPath, isKeptPath): a name with a colon that is not kept this way,
 * such as `notes/a:b.md`, is a site file and syncs as itself on a Mac or Linux.
 */
export function beforeStreams(rel: string): string | null {
  if (typeof rel !== 'string' || !rel.includes(':')) return null;
  const cut = rel
    .replace(/\\/g, '/')
    .split('/')
    .map((seg) => {
      const colon = seg.indexOf(':');
      return colon > 0 ? seg.slice(0, colon) : seg;
    })
    .join('/');
  return cut === rel ? null : cut;
}

/**
 * True for a project path walkFiles never sees: a skipped segment anywhere in
 * the path (case-insensitive), a secret `.env*` file anywhere, a Desktop /
 * Gemini computer-local root file (`AGENTS.md`, `skills/system/run-workflow/SKILL.md`),
 * or one of Hiveku's own files (serverManaged.ts: the builder's list and
 * spelling rule, case kept as sent) or a look-alike of one
 * (isServerManagedLookAlike). Names are compared folded (foldName), so a
 * look-alike of a local file counts as that file, and so does a path whose
 * segments, cut at their first `:` (beforeStreams), name one, on every
 * platform. A remote file matching this is never sent as a deletion, and no
 * download writes over or deletes a local one.
 */
export function isIgnoredPath(rel: string): boolean {
  if (isIgnoredAsNamed(rel)) return true;
  const cut = beforeStreams(rel);
  return cut !== null && isIgnoredAsNamed(cut);
}

/** isIgnoredPath for the path as named, without the cut at `:`. */
function isIgnoredAsNamed(rel: string): boolean {
  // VE-A46: Hiveku never keeps its own files as a site's code, so this folder keeps them for itself.
  if (isServerManagedFile(rel) || isServerManagedLookAlike(rel)) return true;
  const clean = rel.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!clean) return false;
  const segments = clean.split('/').filter(Boolean);
  if (segments.length === 0) return false;
  if (ROOT_ONLY_IGNORE_DIRS.has(foldName(segments[0]))) return true;
  if (segments.some((segment) => isIgnoredSegment(segment))) return true;
  const foldedRel = segments.map((s) => foldName(s)).join('/');
  if (segments.length === 1 && ROOT_LOCAL_FILES.has(foldedRel)) return true;
  if (foldedRel === GEMINI_SKILL_PATH) return true;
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

/**
 * A path this folder keeps for itself: never synced either way (isIgnoredPath), or one Hiveku left out of a save,
 * named as such or once its segments are cut at their first `:` (beforeStreams).
 */
export function isKeptPath(rel: string, leftOut: ReadonlySet<string>): boolean {
  if (isIgnoredPath(rel) || leftOut.has(rel)) return true;
  const cut = beforeStreams(rel);
  return cut !== null && leftOut.has(cut);
}

// ── What the disk opens: ask it (VE-A58) ──────────────────────────────────────
//
// A folder can open one file under more than one name: SOUL.md or ſoul.md
// (a long s) opens soul.md on a Mac, and CLAUDE~1/settings.json opens
// .claude/settings.json on a Windows volume that makes 8.3 short names. Such
// a name is a site file to Hiveku, so without this a branch tree or snapshot
// holding one would replace a file this folder keeps (Hiveku's own files, the
// local AI and tool settings, a file Hiveku left out of a save), and the
// crafted name would then show as deleted and be deleted from Hiveku by the
// next Save a version. So before any write, replace, delete or trash, the
// extension asks the disk which entry a path opens (diskNames.ts DiskProbe)
// and keeps the path when that entry is kept: neither name is written,
// deleted, moved to the trash, listed as a change or sent as a deletion.
// Asking the disk, never the platform, answers right on a Mac volume that
// keeps case and on a Linux folder that ignores it. Where the disk cannot say
// (ino 0), the path is kept too, and so, on Windows, is a name Windows cannot
// store as written: a segment with a `:`, or one ending in a dot or a space
// (diskNames.ts).

/** A path checked as every write is: relative, '/'-separated, no NUL, backslash, empty, `.` or `..` segment. */
function isPlainRelative(rel: string): boolean {
  if (typeof rel !== 'string' || !rel || rel.includes('\0') || rel.includes('\\') || path.isAbsolute(rel)) return false;
  return !rel.split('/').some((s) => !s || s === '.' || s === '..');
}

/**
 * The kept path the disk opens for `rel`, when that is not `rel` itself
 * (SOUL.md while soul.md is here: soul.md; CLAUDE~1/settings.json on an
 * 8.3 volume: .claude/settings.json); UNKNOWN_ON_DISK when the disk cannot
 * say which entry `rel` opens. null when `rel` is kept by its own name
 * (isKeptPath), when the disk opens it as itself or as a file that is not
 * kept, and for a path that is not plain. Synchronous, because the
 * snapshot's extract filter is. Pass one `probe` per operation.
 */
export function keptPathOnDisk(
  root: string,
  rel: string,
  leftOut: ReadonlySet<string>,
  probe: DiskProbe = new DiskProbe(root),
): string | null {
  if (!isPlainRelative(rel) || isKeptPath(rel, leftOut)) return null;
  const onDisk = probe.onDisk(rel);
  if (onDisk === UNKNOWN_ON_DISK) return UNKNOWN_ON_DISK;
  return onDisk !== rel && isKeptPath(onDisk, leftOut) ? onDisk : null;
}

/** isKeptPath, plus a path the disk opens as a kept one, or cannot say (keptPathOnDisk). */
export function isKeptHere(root: string, rel: string, leftOut: ReadonlySet<string>, probe?: DiskProbe): boolean {
  return isKeptPath(rel, leftOut) || keptPathOnDisk(root, rel, leftOut, probe) !== null;
}

/** landingWords for a path `rel` with a segment Windows cannot store as written (diskNames.ts windowsCannotStore). */
export const WINDOWS_NAME_WORDS = 'Windows cannot store this name as written';

/**
 * The words for why a path was left out or left alone: the kept path it would have gone to; or, when the disk
 * cannot place it, on Windows for `rel` with a segment Windows cannot store as written, WINDOWS_NAME_WORDS, and
 * otherwise that this computer could not say which file it opens.
 */
export function landingWords(keptOnDisk: string, rel?: string): string {
  if (keptOnDisk !== UNKNOWN_ON_DISK) return `this computer would store it as ${keptOnDisk}, which this folder keeps`;
  if (rel !== undefined && rel.split('/').some((seg) => windowsCannotStore(seg))) return WINDOWS_NAME_WORDS;
  return 'this computer opens it under another name it could not identify, so it counts as one this folder keeps';
}

/**
 * Resolve `rel` strictly inside `root`, refusing traversal, absolute paths,
 * NUL/backslashes, ignored/local-only paths (Hiveku's own files among them),
 * paths Hiveku left out of a save (`leftOut`, read from the folder when not
 * given), a path the disk opens as one of those or cannot place
 * (keptPathOnDisk), and existing symlinks along the path. Returns the
 * absolute path or `null` when unsafe.
 */
export async function safeProjectTarget(
  root: string,
  rel: string,
  leftOut?: ReadonlySet<string>,
  probe?: DiskProbe,
): Promise<string | null> {
  if (typeof rel !== 'string' || !rel || rel.includes('\0') || rel.includes('\\') || path.isAbsolute(rel)) {
    return null;
  }
  const clean = rel.replace(/^\/+/, '');
  const segments = clean.split('/');
  if (segments.length === 0 || segments.some((s) => !s || s === '.' || s === '..')) return null;
  if (isKeptHere(root, clean, leftOut ?? (await readLeftOut(root)), probe)) return null;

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
 * ignored/local-only files, Hiveku's own files, files Hiveku left out of
 * a save (`leftOut`; by default readLeftOut for the folder's branch), and, on
 * Windows, an entry (file or folder) by a name Windows cannot store as written
 * (diskNames.ts windowsCannotStore): the change set, every push and version,
 * and the deletions a re-download makes all start from this list.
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
      // On Windows, an entry by a name Windows cannot store as written (soul.md. or .claude./, as an older version
      // could write): the shell reads it as another file, so it is never listed, sent, deleted or trashed. It stays
      // in the folder. A remote copy of such a name is kept from the Deleted list and Push's deletions (isKeptHere).
      if (windowsCannotStore(entry.name)) continue;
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

/**
 * Whether Hiveku would refuse this file for its size. It reads 30 MB of one call (31,457,280 bytes), so the file as it stands in
 * the JSON, with 100 KB left for the rest of the call. A save takes 20 MB as it stores them, where a file that is not text is
 * base64 after a mark; a picture for the asset store does not go by a save.
 */
export function isTooBig(rel: string, buf: Buffer, encoding: 'utf-8' | 'base64'): boolean {
  const base64 = Math.ceil(buf.length / 3) * 4;
  if ((encoding === 'base64' ? base64 : Buffer.byteLength(JSON.stringify(buf.toString('utf8')))) > 31_350_000) return true;
  if (encoding === 'base64' && isCdnServableAssetPath(rel)) return false;
  return (encoding === 'base64' ? BINARY_SENTINEL.length + base64 : buf.length) > 20 * 1024 * 1024;
}

export function treeFileHash(content: string, encoding: 'utf-8' | 'base64'): string {
  return sha256(encoding === 'base64' ? `${BINARY_SENTINEL}${content}` : content);
}

/** Whether `bytes` are the file with this treeFileHash, in whichever form Hiveku keeps it (an SVG as text, or as a picture). */
export function isTreeFile(bytes: Buffer, hash: string | undefined): boolean {
  return hash === sha256(bytes) || hash === treeFileHash(bytes.toString('base64'), 'base64');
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
 * Whether the file `local` is a picture, font, video or other file that is not text. Your site's Changes does not count
 * one that holds a NUL (buildManifest). An SVG is text and counted; it is a picture all the same.
 */
export async function isPicture(local: string): Promise<boolean> {
  if (isSnapshotAssetPath(local)) return true;
  for await (const chunk of createReadStream(local) as AsyncIterable<Buffer>) if (chunk.includes(0)) return true;
  return false;
}

/**
 * Give files and folders here the spelling Hiveku has. On a disk that folds names, a tree's Index.html is
 * written into this folder's index.html, and that entry keeps its old name: Changes then listed Index.html as deleted
 * and index.html as added, and the next save renamed the page on Hiveku. `all` are the files Hiveku has, and `paths` the
 * ones of them whose names may be given. The others only protect a name.
 *
 * An entry keeps its name when Hiveku has that name there too (this disk can hold only one of the two), when two of
 * Hiveku's names open it, in a folder that has another name here than on Hiveku (Hiveku has no such path, or it is
 * another of its folders), and where a write is refused (safeProjectTarget: a file this folder keeps, one the disk cannot
 * place, a symlink). So does a folder above one of Hiveku's own files (serverManaged.ts), also before that file is there,
 * or above a file Hiveku left out of a save (`keep`): both lists name a file by its path in exact letter case, so under
 * Data/ this folder's data/marketing/brand.json would be a site file, sent by the next save and deleted by the next Pull.
 * A rename the system refuses leaves the old spelling, listed as before.
 */
export async function takeHivekuSpelling(root: string, paths: readonly string[], keep: ReadonlySet<string>, all = paths): Promise<void> {
  const given = new Set(paths.flatMap((p) => p.split('/').map((_, i, segments) => segments.slice(0, i + 1).join('/'))));
  const namesIn = new Map<string, Set<string>>();
  for (const p of all) {
    const segments = p.split('/');
    segments.forEach((name, i) => {
      const dir = segments.slice(0, i).join('/');
      const names = namesIn.get(dir) ?? new Set<string>();
      namesIn.set(dir, names.add(name));
    });
  }
  const folded = (rel: string): string => rel.split('/').map((seg) => foldName(seg)).join('/');
  const kept = [...keep, ...SERVER_MANAGED_PATHS, ...SERVER_MANAGED_PREFIXES].map(folded);
  /** Hiveku's folders and files that have another name here. */
  const otherwise = new Set<string>();
  // A folder sorts before what is in it, so it has its new name when the names in it are asked for.
  for (const [dir, names] of [...namesIn].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const at = (name: string): string => (dir ? `${dir}/${name}` : name);
    if (otherwise.has(dir)) {
      for (const name of names) otherwise.add(at(name));
      continue;
    }
    const probe = new DiskProbe(path.join(root, dir));
    const nameFor = new Map<string, string | null>();
    for (const name of names) {
      const entry = probe.onDisk(name);
      if (entry === name) continue;
      otherwise.add(at(name));
      if (entry === UNKNOWN_ON_DISK || names.has(entry)) continue;
      nameFor.set(entry, nameFor.has(entry) ? null : name);
    }
    // One for all renames in this folder: a new one for each file would read the whole folder every time.
    const disk = new DiskProbe(root);
    for (const [entry, name] of nameFor) {
      if (name === null || !given.has(at(name)) || kept.some((p) => p.startsWith(`${folded(at(entry))}/`))) continue;
      // Nor a folder in which something would then keep a name that Hiveku has not in it. What is in it here, and Hiveku's names for
      // each. Only what Hiveku has under this one spelling of the folder is seen here, not what it has under another one.
      const inside = new Map<string, Set<string>>();
      const depth = at(name).split('/').length;
      for (const p of namesIn.has(at(name)) ? all : []) {
        if (!p.startsWith(`${at(name)}/`)) continue;
        const [here, theirs] = [disk.onDisk(p), p].map((q) => q.split('/').slice(depth));
        theirs.forEach((_, i) => {
          const own = here.slice(0, i + 1).join('/');
          inside.set(own, (inside.get(own) ?? new Set<string>()).add(theirs.slice(0, i + 1).join('/')));
        });
      }
      if ([...inside].some(([own, theirs]) => !theirs.has(own) && (theirs.size > 1 || !given.has(at(`${name}/${[...theirs][0]}`))))) continue;
      const target = await safeProjectTarget(root, at(name), keep, disk);
      if (target) await fs.rename(path.join(path.dirname(target), entry), target).then(() => otherwise.delete(at(name)), () => undefined);
    }
  }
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

/**
 * Record what Hiveku has, which after a download is what is here, without `except`: files Pull left alone or could not
 * write. `kept`: files Pull kept because Hiveku left them out of the download. What came of them is not known, so what was
 * recorded for one stays: with this folder's bytes, an edited key file would read as changed on Hiveku from then on, and
 * with nothing, a Push would not notice that a teammate had replaced it.
 */
export async function captureBaseline(root: string, except: ReadonlySet<string> = new Set(), kept: ReadonlySet<string> = new Set()): Promise<void> {
  const before = kept.size > 0 ? ((await readBaseManifest(root)) ?? []).filter((e) => kept.has(e.path)) : [];
  await writeBaseManifest(root, [...(await buildManifest(root)).filter((e) => !except.has(e.path) && !kept.has(e.path)), ...before]);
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
