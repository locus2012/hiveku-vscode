/**
 * Account and site folder management under `~/.hiveku/accounts/`, plus the
 * offboarding O8a folder-ownership mark (`.hiveku/account.json`).
 *
 * Coexists safely with Hiveku Desktop:
 *  - Reuses any mounted Desktop account folder (`bound_by: "hiveku-desktop"`)
 *    without touching its `.hiveku/account.json`.
 *  - Detects locked Desktop encrypted APFS volumes via `~/.hiveku/volumes/<id>.json`
 *    and refuses to create a plaintext split-brain sibling folder while Desktop is closed.
 *  - Marks only newly created VS Code folders (`bound_by: "hiveku-vscode"`),
 *    owner-only (0700 / 0600), and never follows symlinks.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { readProjectLink, type ProjectLink } from './workspace';

export const BINDING_DIR = '.hiveku';
export const BINDING_FILE = 'account.json';
/** Hiveku Desktop branch/version copy marker inside `sites/<copy>/.hiveku/ref.json`. */
const COPY_CLAIM_FILE = 'ref.json';
/** Hiveku's hidden folder in the user's home directory (`~/.hiveku/accounts/`). */
export const MANAGED_HOME_NAME = '.hiveku';
export const MANAGED_ACCOUNTS_NAME = 'accounts';
export const MANAGED_VOLUMES_NAME = 'volumes';
/** `bound_by` in the folders this extension makes. */
export const EXTENSION_BINDER = 'hiveku-vscode';
/** `bound_by` in the folders the Hiveku desktop app makes (hiveku-desktop account-folders.ts DESKTOP_BINDER). */
export const DESKTOP_BINDER = 'hiveku-desktop';

const LOWER_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FOLD_CASE = process.platform === 'darwin' || process.platform === 'win32';
const foldKey = (p: string): string => (FOLD_CASE ? path.resolve(p).toLowerCase() : path.resolve(p));

function isStrictlyInside(p: string, folder: string): boolean {
  const rel = path.relative(foldKey(folder), foldKey(p));
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** Fixed accounts root shared with Hiveku Desktop: `~/.hiveku/accounts`. */
export function managedAccountsRoot(homeDir: string): string {
  return path.join(homeDir, MANAGED_HOME_NAME, MANAGED_ACCOUNTS_NAME);
}

/** True for an account id the website names accounts by: a lower-case UUID. */
export function isAccountUuid(value: unknown): value is string {
  return typeof value === 'string' && LOWER_UUID.test(value);
}

/**
 * Folder name for an account, compatible with Hiveku Desktop's slugForAccount
 * and hardened against `.` / `..` / path-traversal segments.
 */
export function slugForAccount(label: string, accountId: string): string {
  const rawName = String(label || '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 100);
  const name = !rawName || rawName === '.' || rawName === '..' ? 'unnamed' : rawName;
  const id = String(accountId || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 8);
  return id ? `${name !== 'unnamed' ? name : 'account'}-${id}` : name || 'account';
}

/**
 * Folder name for a site under `sites/`, compatible with Hiveku Desktop's
 * siteFolderName and hardened against `.` / `..` / path-traversal segments.
 */
export function siteFolderName(site: { id: string; name?: string; slug?: string }): string {
  const raw = String(site.slug || site.name || site.id || '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .toLowerCase();
  if (!raw || raw === '.' || raw === '..') return 'hiveku-project';
  return raw;
}

export type FolderBinding =
  /** No binding file there. */
  | { kind: 'none' }
  /** `.hiveku` or the file is a link: never read through. */
  | { kind: 'link' }
  /** There, but not a plain file, not JSON, or naming no account (also `EACCES` on a locked volume mountpoint). */
  | { kind: 'unreadable' }
  | { kind: 'bound'; accountId: string; boundBy: string | null };

function code(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null && 'code' in err ? String((err as { code: unknown }).code) : undefined;
}

/** Whose a folder says it is. Reads only, and never through a link. */
export async function readFolderBinding(folder: string): Promise<FolderBinding> {
  let folderStat;
  try {
    folderStat = await fs.lstat(folder);
  } catch (err) {
    return code(err) === 'ENOENT' || code(err) === 'ENOTDIR' ? { kind: 'none' } : { kind: 'unreadable' };
  }
  if (folderStat.isSymbolicLink()) return { kind: 'link' };
  if (!folderStat.isDirectory()) return { kind: 'unreadable' };

  const dir = path.join(folder, BINDING_DIR);
  const file = path.join(dir, BINDING_FILE);
  let dirStat;
  try {
    dirStat = await fs.lstat(dir);
  } catch (err) {
    return code(err) === 'ENOENT' || code(err) === 'ENOTDIR' ? { kind: 'none' } : { kind: 'unreadable' };
  }
  if (dirStat.isSymbolicLink()) return { kind: 'link' };
  if (!dirStat.isDirectory()) return { kind: 'none' };
  let fileStat;
  try {
    fileStat = await fs.lstat(file);
  } catch (err) {
    return code(err) === 'ENOENT' ? { kind: 'none' } : { kind: 'unreadable' };
  }
  if (fileStat.isSymbolicLink()) return { kind: 'link' };
  if (!fileStat.isFile() || fileStat.size > 64 * 1024) return { kind: 'unreadable' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return { kind: 'unreadable' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { kind: 'unreadable' };
  const { account_id: accountId, bound_by: boundBy } = parsed as { account_id?: unknown; bound_by?: unknown };
  if (typeof accountId !== 'string' || !accountId.trim()) return { kind: 'unreadable' };
  return { kind: 'bound', accountId: accountId.trim().toLowerCase(), boundBy: typeof boundBy === 'string' ? boundBy : null };
}

/**
 * True when `folder` is not there, or is a real folder holding nothing (a stray
 * .DS_Store aside): one the extension can call its own once it makes it. False
 * for a link, a file, a locked mode-0000 mountpoint, or a folder with anything in it.
 */
export async function folderIsNewOrEmpty(folder: string): Promise<boolean> {
  let stat;
  try {
    stat = await fs.lstat(folder);
  } catch (err) {
    return code(err) === 'ENOENT';
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
  try {
    return (await fs.readdir(folder)).every((name) => name === '.DS_Store');
  } catch {
    return false;
  }
}

/**
 * Makes an account folder (mkdir -p, owner-only 0700) and marks it as the
 * extension's only when it was not there or held nothing. 'existing': it was
 * there with something in it, which another tool, an older version of the
 * extension or a person may have made, so it is never marked. The one way the
 * extension makes an account folder (resolveAccountFolder / ensureAccountFolder).
 */
export async function makeAccountFolder(
  folder: string,
  account: { accountId: string; label: string },
): Promise<'marked' | 'already_bound' | 'not_marked' | 'existing'> {
  const fresh = await folderIsNewOrEmpty(folder);
  await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  if (!fresh) return 'existing';
  return markFolderAsExtensions(folder, account);
}

/**
 * Writes the extension's mark into a folder it has just made. Never over a file
 * that is there (created exclusively, mode 0600), never through a link, and
 * only for an account id the website names accounts by.
 */
export async function markFolderAsExtensions(
  folder: string,
  account: { accountId: string; label: string },
  now: Date = new Date(),
): Promise<'marked' | 'already_bound' | 'not_marked'> {
  if (!isAccountUuid(account.accountId)) return 'not_marked';
  const dir = path.join(folder, BINDING_DIR);
  try {
    const folderStat = await fs.lstat(folder);
    if (folderStat.isSymbolicLink() || !folderStat.isDirectory()) return 'not_marked';
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const dirStat = await fs.lstat(dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return 'not_marked';
  } catch {
    return 'not_marked';
  }
  const body = {
    version: 1,
    account_id: account.accountId,
    label: String(account.label || account.accountId).slice(0, 200),
    bound_at: now.toISOString(),
    bound_by: EXTENSION_BINDER,
    note: 'Folder-to-account binding for the Hiveku VS Code extension. Contains no credentials.',
  };
  try {
    await fs.writeFile(path.join(dir, BINDING_FILE), JSON.stringify(body, null, 2) + '\n', {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
    });
    return 'marked';
  } catch (err) {
    return code(err) === 'EEXIST' ? 'already_bound' : 'not_marked';
  }
}

/** Thrown when an account uses a Hiveku Desktop encrypted volume that is currently unmounted/locked. */
export class DesktopVolumeLockedError extends Error {
  readonly folder: string;
  constructor(accountLabel: string, folder: string) {
    super(
      `${accountLabel} uses an encrypted Hiveku Desktop folder (${folder}) that is currently locked. ` +
        'Open Hiveku Desktop to unlock it, then try again.',
    );
    this.name = 'DesktopVolumeLockedError';
    this.folder = folder;
  }
}

export interface DesktopVolumeRecord {
  folder: string;
  /** True when `~/.hiveku/volumes/<id>.json` exists but is unreadable, corrupt, symlinked, or a future schema. */
  unreadable?: true;
}

/**
 * Read-only check for a Hiveku Desktop encrypted volume record at
 * `<home>/.hiveku/volumes/<accountId>.json`.
 *
 * Fails CLOSED: whenever an entry exists at `<home>/.hiveku/volumes/<id>.json`,
 * returns a record (marking `unreadable: true` if corrupt, symlinked, or a
 * newer schema) so VS Code never creates an unencrypted plaintext sibling folder
 * beside a locked Desktop volume. Never follows symlinks.
 */
export async function findDesktopVolumeRecord(
  accountsRoot: string,
  accountId: string,
): Promise<DesktopVolumeRecord | null> {
  const id = accountId.trim().toLowerCase();
  if (!isAccountUuid(id)) return null;
  const volumesDir = path.join(path.dirname(accountsRoot), MANAGED_VOLUMES_NAME);
  let dirStat;
  try {
    dirStat = await fs.lstat(volumesDir);
  } catch {
    return null;
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;

  const recordPath = path.join(volumesDir, `${id}.json`);
  let fileStat;
  try {
    fileStat = await fs.lstat(recordPath);
  } catch (err) {
    if (code(err) === 'ENOENT') return null;
    return { folder: recordPath, unreadable: true };
  }
  if (fileStat.isSymbolicLink() || !fileStat.isFile() || fileStat.size > 64 * 1024) {
    return { folder: recordPath, unreadable: true };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(await fs.readFile(recordPath, 'utf8'));
  } catch {
    return { folder: recordPath, unreadable: true };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { folder: recordPath, unreadable: true };
  }
  const rec = parsed as { v?: unknown; accountId?: unknown; folder?: unknown; bundle?: unknown };
  const safeFolder =
    typeof rec.folder === 'string' && path.isAbsolute(rec.folder) && isStrictlyInside(rec.folder, accountsRoot)
      ? rec.folder
      : null;
  if (rec.v !== 1 || typeof rec.accountId !== 'string' || rec.accountId.trim().toLowerCase() !== id || !safeFolder) {
    return { folder: safeFolder ?? recordPath, unreadable: true };
  }
  // Refuse any symlink along the path from accountsRoot down to safeFolder.
  const rel = path.relative(path.resolve(accountsRoot), path.resolve(safeFolder));
  let cur = path.resolve(accountsRoot);
  for (const seg of rel.split(path.sep).filter(Boolean)) {
    cur = path.join(cur, seg);
    try {
      const st = await fs.lstat(cur);
      if (st.isSymbolicLink()) return { folder: safeFolder, unreadable: true };
    } catch (err) {
      if (code(err) === 'ENOENT') break;
      // EACCES on a locked mode-0000 mountpoint is expected while Desktop is closed.
    }
  }
  return { folder: safeFolder };
}

/**
 * Find an existing account folder directly under `~/.hiveku/accounts/` for
 * `accountId` without creating or mutating anything, and without following
 * symlinks.
 */
export async function findExistingAccountFolder(
  accountsRoot: string,
  accountId: string,
  label: string,
): Promise<string | null> {
  const target = accountId.trim().toLowerCase();
  if (!target) return null;
  let rootStat;
  try {
    rootStat = await fs.lstat(accountsRoot);
  } catch {
    return null;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null;

  // If Hiveku Desktop owns an encrypted volume for this account, only treat it
  // as present when the volume is actually mounted and bound to this account.
  // Never fall back to an unmounted/empty mountpoint directory or a plaintext sibling.
  const desktopVolume = await findDesktopVolumeRecord(accountsRoot, accountId);
  if (desktopVolume) {
    if (desktopVolume.unreadable) return null;
    const binding = await readFolderBinding(desktopVolume.folder);
    return binding.kind === 'bound' && binding.accountId === target ? desktopVolume.folder : null;
  }

  let entries;
  try {
    entries = await fs.readdir(accountsRoot, { withFileTypes: true });
  } catch {
    return null;
  }
  const canonical = slugForAccount(label, accountId);
  const dirs = entries
    .filter((e) => e.isDirectory() && !e.isSymbolicLink())
    .map((e) => e.name)
    .sort();

  const matches: Array<{ name: string; dir: string; boundBy: string | null }> = [];
  for (const name of dirs) {
    const dir = path.join(accountsRoot, name);
    const binding = await readFolderBinding(dir);
    if (binding.kind === 'bound' && binding.accountId === target) {
      matches.push({ name, dir, boundBy: binding.boundBy });
    }
  }
  if (matches.length > 0) {
    matches.sort((a, b) => {
      const aDesktop = a.boundBy === DESKTOP_BINDER ? 0 : 1;
      const bDesktop = b.boundBy === DESKTOP_BINDER ? 0 : 1;
      if (aDesktop !== bDesktop) return aDesktop - bDesktop;
      const aCanon = (FOLD_CASE ? a.name.toLowerCase() === canonical.toLowerCase() : a.name === canonical) ? 0 : 1;
      const bCanon = (FOLD_CASE ? b.name.toLowerCase() === canonical.toLowerCase() : b.name === canonical) ? 0 : 1;
      if (aCanon !== bCanon) return aCanon - bCanon;
      return a.name.localeCompare(b.name);
    });
    return matches[0].dir;
  }

  const canonDirName = dirs.find((n) => (FOLD_CASE ? n.toLowerCase() === canonical.toLowerCase() : n === canonical));
  if (canonDirName) {
    const dir = path.join(accountsRoot, canonDirName);
    const binding = await readFolderBinding(dir);
    if (binding.kind === 'none') return dir;
  }
  return null;
}

/**
 * Resolve (or create) an account's working folder strictly under
 * `accountsRoot` (`~/.hiveku/accounts`).
 *
 * - Reuses any existing Desktop- or VS Code-bound folder for this account
 *   without touching its `.hiveku/account.json`.
 * - If Hiveku Desktop owns an encrypted volume for this account (`~/.hiveku/volumes/<id>.json`)
 *   that is currently unmounted/locked, throws `DesktopVolumeLockedError` rather
 *   than creating an unencrypted split-brain sibling folder.
 * - Otherwise picks the first free `<slug>-<id8>` (or `-2`, `-3`, ...) folder
 *   and creates + marks it via `makeAccountFolder` (`bound_by: "hiveku-vscode"`),
 *   verifying ownership against concurrent races.
 */
export async function resolveAccountFolder(
  accountsRoot: string,
  account: { accountId: string; label: string },
): Promise<{ dir: string; created: 'existing' | 'marked' | 'already_bound' | 'not_marked' }> {
  const hivekuHome = path.dirname(accountsRoot);
  await fs.mkdir(hivekuHome, { recursive: true, mode: 0o700 });
  const homeStat = await fs.lstat(hivekuHome);
  if (homeStat.isSymbolicLink() || !homeStat.isDirectory()) {
    throw new Error(`Hiveku folder is not a plain directory: ${hivekuHome}`);
  }
  await fs.mkdir(accountsRoot, { recursive: true, mode: 0o700 });
  const rootStat = await fs.lstat(accountsRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`Hiveku accounts folder is not a plain directory: ${accountsRoot}`);
  }

  const targetId = account.accountId.trim().toLowerCase();
  const desktopVolume = await findDesktopVolumeRecord(accountsRoot, account.accountId);
  if (desktopVolume) {
    if (!desktopVolume.unreadable) {
      const binding = await readFolderBinding(desktopVolume.folder);
      if (binding.kind === 'bound' && binding.accountId === targetId) {
        return { dir: desktopVolume.folder, created: 'existing' };
      }
    }
    throw new DesktopVolumeLockedError(account.label || account.accountId, desktopVolume.folder);
  }

  const existing = await findExistingAccountFolder(accountsRoot, account.accountId, account.label);
  if (existing) {
    return { dir: existing, created: 'existing' };
  }

  const base = slugForAccount(account.label, account.accountId);
  for (let attempt = 1; attempt < 100; attempt += 1) {
    const candidate = path.join(accountsRoot, attempt === 1 ? base : `${base}-${attempt}`);
    if (!(await folderIsNewOrEmpty(candidate))) continue;
    const created = await makeAccountFolder(candidate, account);
    if (created === 'marked') return { dir: candidate, created };
    // Concurrent race: confirm `candidate` wasn't claimed by another account.
    const binding = await readFolderBinding(candidate);
    if (binding.kind === 'bound') {
      if (binding.accountId === targetId) return { dir: candidate, created };
      continue;
    }
    if (!isAccountUuid(account.accountId) && created === 'not_marked') {
      return { dir: candidate, created };
    }
  }
  throw new Error(`Could not find a free folder for ${account.label} under ${accountsRoot}`);
}

/** True when a site folder holds Hiveku Desktop's branch/version copy claim (`.hiveku/ref.json`). */
async function isDesktopCopyFolder(folder: string): Promise<boolean> {
  try {
    const st = await fs.lstat(path.join(folder, BINDING_DIR, COPY_CLAIM_FILE));
    return st.isFile() || st.isSymbolicLink();
  } catch {
    return false;
  }
}

/** Where a site's folder lives inside an account folder: `sites/<slug>`, then `sites/<slug>-<id8>`. */
export function siteFolderCandidates(
  accountFolder: string,
  site: { id: string; name?: string; slug?: string },
): [string, string] {
  const sitesDir = path.join(accountFolder, 'sites');
  const slug = siteFolderName(site);
  const idPart = String(site.id || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 8) || 'site';
  const plain = path.join(sitesDir, slug);
  const suffixed = path.join(sitesDir, `${slug}-${idPart}`);
  if (path.dirname(plain) !== sitesDir || path.dirname(suffixed) !== sitesDir) {
    throw new Error(`Unsafe site folder name for project ${site.id}`);
  }
  return [plain, suffixed];
}

/**
 * Find an already-downloaded primary site folder inside `<accountFolder>/sites/`
 * whose `.hiveku/project.json` links to `site.id` (skipping Desktop branch/version
 * copy folders that carry `.hiveku/ref.json`). Reads only, never follows symlinks.
 */
export async function findLinkedSiteFolder(
  accountFolder: string,
  site: { id: string; name?: string; slug?: string },
  expectedAccountId?: string,
): Promise<{ folder: string; link: ProjectLink } | null> {
  const sitesDir = path.join(accountFolder, 'sites');
  let sitesStat;
  try {
    sitesStat = await fs.lstat(sitesDir);
  } catch {
    return null;
  }
  if (sitesStat.isSymbolicLink() || !sitesStat.isDirectory()) return null;

  const targetAccount = expectedAccountId?.trim().toLowerCase();
  const matches = (link: ProjectLink | undefined): link is ProjectLink =>
    !!link &&
    link.project_id === site.id &&
    (!targetAccount || !link.account_id || link.account_id.trim().toLowerCase() === targetAccount);

  const checked = new Set<string>();
  for (const folder of siteFolderCandidates(accountFolder, site)) {
    checked.add(path.basename(folder));
    try {
      const st = await fs.lstat(folder);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
    } catch {
      continue;
    }
    if (await isDesktopCopyFolder(folder)) continue;
    const link = await readProjectLink(folder);
    if (matches(link)) return { folder, link };
  }

  let entries;
  try {
    entries = await fs.readdir(sitesDir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || checked.has(entry.name)) continue;
    const folder = path.join(sitesDir, entry.name);
    if (await isDesktopCopyFolder(folder)) continue;
    const link = await readProjectLink(folder);
    if (matches(link)) return { folder, link };
  }
  return null;
}

/**
 * Return the site's folder inside `<accountFolder>/sites/`:
 *  - An existing folder already linked to `site.id` (with its `link`), or
 *  - The first free candidate folder (`sites/<slug>`, then `sites/<slug>-<id8>`)
 *    ready for a fresh download (`link: undefined`).
 * Returns `null` if `<accountFolder>/sites` is a symlink/non-directory or both
 * candidate names already hold unrelated files.
 */
export async function usableSiteFolder(
  accountFolder: string,
  site: { id: string; name?: string; slug?: string },
  expectedAccountId?: string,
): Promise<{ folder: string; link: ProjectLink | undefined } | null> {
  const sitesDir = path.join(accountFolder, 'sites');
  try {
    const sitesStat = await fs.lstat(sitesDir);
    if (sitesStat.isSymbolicLink() || !sitesStat.isDirectory()) return null;
  } catch (err) {
    if (code(err) !== 'ENOENT') return null;
  }

  const linked = await findLinkedSiteFolder(accountFolder, site, expectedAccountId);
  if (linked) return linked;
  for (const folder of siteFolderCandidates(accountFolder, site)) {
    if (await folderIsNewOrEmpty(folder)) {
      return { folder, link: undefined };
    }
  }
  return null;
}
