/**
 * How a download gets into the folder: whole files only, and never over one
 * that changed since the last look.
 *
 * 1. Everything is written to .hiveku/incoming-<id>/ first (incoming.ts), on
 *    the same disk. A full disk or a damaged archive ends it there, with
 *    nothing in the site changed.
 * 2. The caller takes its last look (Look): what every file here is right now.
 * 3. Each file is renamed into place (Placing), right after a check that what
 *    lies there is what the look saw. A rename is whole or not at all, so no
 *    half file is ever under a site file's name. What cannot be written is
 *    named (notWritten), and the rest goes on.
 */

import * as crypto from 'crypto';
import { constants as fsConstants } from 'fs';
import * as fs from 'fs/promises';
import * as path from 'path';
import { Incoming, codeOf, sumOf, type Arriving } from './incoming';
import {
  DiskProbe,
  UNKNOWN_ON_DISK,
  isIgnoredPath,
  isKeptHere,
  isPicture,
  keptPathOnDisk,
  readLeftOut,
  safeProjectTarget,
  takeHivekuSpelling,
  walkFiles,
} from './workspace';

/** Files the computer makes for itself: nobody's work, so no question or message speaks of them. */
const COMPUTER_FILES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini']);
export function isComputerFile(rel: string): boolean {
  return COMPUTER_FILES.has(path.posix.basename(rel).toLowerCase());
}

// ── The last look ─────────────────────────────────────────────────────────────

/** Every file here that syncs, by its name on disk, with its stamp. */
export type Look = Map<string, string>;

/** What a file is right now: size, time and number on the disk. undefined: nothing is there; 'folder' or 'link' for those. */
export async function stampOf(abs: string): Promise<string | undefined> {
  try {
    const st = await fs.lstat(abs, { bigint: true });
    if (st.isDirectory()) return 'folder';
    if (!st.isFile()) return 'link';
    return `${st.size}:${st.mtimeNs}:${st.ino}`;
  } catch (err) {
    if (['ENOENT', 'ENOTDIR'].includes(codeOf(err))) return undefined;
    throw err;
  }
}

export async function lookAt(root: string, keep: ReadonlySet<string>): Promise<Look> {
  const look: Look = new Map();
  for (const rel of await walkFiles(root, keep)) {
    const stamp = await stampOf(path.join(root, rel));
    if (stamp) look.set(rel, stamp);
  }
  return look;
}

// ── Into place ────────────────────────────────────────────────────────────────

/** Windows says these for a file another program holds for a moment (a virus scanner, a preview). */
const HELD = new Set(['EPERM', 'EBUSY', 'EACCES']);

/** Rename a whole file over `abs`, with the rights the one there has. */
async function replaceWith(staged: string, abs: string): Promise<void> {
  const there = await fs.lstat(abs).catch(() => undefined);
  if (there?.isFile()) {
    // A rename would go through on a Mac or Linux: the folder is what it asks.
    await fs.access(abs, fsConstants.W_OK);
    await fs.chmod(staged, there.mode & 0o777);
  }
  for (let attempt = 1; ; attempt++) {
    try {
      await fs.rename(staged, abs);
      return;
    } catch (err) {
      if (process.platform !== 'win32' || attempt >= 5 || !HELD.has(codeOf(err))) throw err;
      await new Promise((resolve) => setTimeout(resolve, 60 * attempt));
    }
  }
}

/** Write one file whole (Discard, conflict markers). */
export async function writeWhole(root: string, abs: string, bytes: Buffer): Promise<void> {
  const incoming = await Incoming.open(root);
  try {
    const { file } = await incoming.add([bytes]);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await replaceWith(file, abs);
  } finally {
    await incoming.close();
  }
}

/** Remove `dir` when it holds nothing but empty folders. */
async function removeEmpty(dir: string): Promise<void> {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) if (entry.isDirectory()) await removeEmpty(path.join(dir, entry.name));
  await fs.rmdir(dir);
}

function whyNot(err: unknown): string {
  const code = codeOf(err);
  if (HELD.has(code)) return 'it is write-protected, or another program has it open';
  if (code === 'ENOSPC') return 'the disk is full';
  return code || (err as Error).message;
}

/**
 * Of Hiveku's `names`, each one that opens a file here which follows another one of them, with that other one. A file follows its
 * very name, else one that ends in its file name (its folder was renamed too), else the last one by letters.
 */
export function otherNames(probe: DiskProbe, names: Iterable<string>): Map<string, string> {
  const byFile = new Map<string, string[]>();
  for (const p of names) byFile.set(probe.onDisk(p), [...(byFile.get(probe.onDisk(p)) ?? []), p]);
  byFile.delete(UNKNOWN_ON_DISK);
  const others = new Map<string, string>();
  for (const [here, all] of byFile) {
    const rank = (p: string): number => (p === here ? 2 : path.posix.basename(p) === path.posix.basename(here) ? 1 : 0);
    const followed = all.reduce((a, b) => (rank(b) > rank(a) || (rank(b) === rank(a) && b > a) ? b : a));
    for (const p of all) if (p !== followed) others.set(p, followed);
  }
  return others;
}

/** Moves a file away before something else is written there, or because the download has none. False: it could not go. */
export type SetAside = (onDisk: string, rel: string | null) => Promise<boolean>;

export class Placing {
  /** The download's paths that have Hiveku's bytes here now. */
  readonly written = new Set<string>();
  /** The download's paths that do not, with why. */
  readonly notWritten = new Map<string, string>();
  /** Files here, by their names on disk, that changed after the look, and so stayed. */
  readonly leftAlone = new Set<string>();
  /** Files here that `setAside` could not move, and so stayed. */
  readonly stayed = new Set<string>();
  /** The ones of them that the download has other bytes for. */
  readonly different = new Set<string>();
  /** Text files here that the download has none of, and that could not be removed. */
  readonly notRemoved = new Set<string>();
  /** Files here, by their names on disk, that hold Hiveku's bytes now: never to be moved, nor removed as one it has not. */
  readonly hivekus = new Set<string>();
  /** Two of Hiveku's names with different contents that are one file here: the one that did not come, and the one that did. */
  readonly twoNames: Array<[string, string]> = [];
  private readonly probe: DiskProbe;
  /** Every path of the download, also of a file that another one of its names stood in for. */
  private names: readonly string[] = [];
  private readonly late: Arriving[] = [];

  constructor(
    private readonly root: string,
    private readonly keep: ReadonlySet<string>,
    private readonly look: Look,
    private readonly setAside: SetAside = async () => false,
  ) {
    this.probe = new DiskProbe(root);
    // The look was taken on the branch being left; a file that only the one being entered keeps is not to be touched either.
    for (const onDisk of [...look.keys()]) if (isKeptHere(root, onDisk, keep, this.probe)) look.delete(onDisk);
  }

  /** Whether `onDisk` is no longer what the look saw. It is then left alone. */
  async changed(onDisk: string): Promise<boolean> {
    const now = await stampOf(path.join(this.root, onDisk));
    if (now === this.look.get(onDisk)) return false;
    if (now !== undefined) this.leftAlone.add(onDisk);
    return true;
  }

  async putAll(files: readonly Arriving[]): Promise<void> {
    this.names = files.map((f) => f.path);
    // Two of Hiveku's names may open one file here, or do once the first of them is there. The others are not written, or a Push
    // would send the one's content by the other's name.
    const others = otherNames(this.probe, this.names);
    const sums = new Map(files.map((f) => [f.path, f.sum]));
    const placed = new Map<string, string>();
    for (const f of files) {
      // The disk may answer another name by now: with Img/ made for Img/a.txt, it opens img/b.txt as Img/b.txt.
      const onDisk = this.probe.onDisk(f.path);
      const other = others.get(f.path) ?? placed.get(onDisk) ?? f.path;
      if (onDisk === UNKNOWN_ON_DISK || other === f.path) {
        await this.put(f, onDisk);
        placed.set(onDisk, f.path);
      } else if (sums.get(other) !== f.sum) this.twoNames.push([f.path, other]);
    }
  }

  private async put(f: Arriving, onDisk: string): Promise<void> {
    try {
      const abs = await safeProjectTarget(this.root, f.path, this.keep, this.probe);
      if (!abs) {
        // Kept here on purpose (the caller names those), or a link lies on the way.
        if (!isKeptHere(this.root, f.path, this.keep, this.probe)) this.notWritten.set(f.path, 'a link is in its way here');
        return;
      }
      if (!(await this.clearWay(f, onDisk))) return;
      const here = path.join(this.root, onDisk);
      const there = await stampOf(here);
      if (there === 'folder') {
        this.late.push(f);
        return;
      }
      if (there !== undefined) {
        if ((await sumOf(here)) === f.sum) {
          this.written.add(f.path);
          this.hivekus.add(onDisk);
          return;
        }
        if (!this.hivekus.has(onDisk) && (await isPicture(here)) && !(await this.changed(onDisk)) && !(await this.setAside(onDisk, f.path))) {
          this.stayed.add(onDisk);
          this.different.add(onDisk);
        }
        if (this.stayed.has(onDisk) || this.leftAlone.has(onDisk)) return;
      }
      const staged = await f.staged();
      // In place of one that is here, or was until it went to the trash, by that one's name: Windows gives a file the name it
      // is put in place by, and a Mac leaves the old one. spell() says which name it gets.
      const to = there === undefined ? abs : here;
      await fs.mkdir(path.dirname(to), { recursive: true });
      // The picture that was here may be in the trash by now; anything else must be what the look saw.
      const now = await stampOf(here);
      if (now !== undefined && now !== this.look.get(onDisk)) {
        this.leftAlone.add(onDisk);
        return;
      }
      await replaceWith(staged, to);
      this.written.add(f.path);
      // Where nothing was, the name is the one just given. To ask the disk would list the whole folder again for each new file.
      const name = there === undefined ? onDisk : this.probe.onDisk(f.path);
      this.hivekus.add(name);
      const stamp = await stampOf(to);
      if (stamp) this.look.set(name, stamp);
    } catch (err) {
      this.notWritten.set(f.path, whyNot(err));
    }
  }

  /** Where the download has a folder and this folder a file of that name: the file goes to the trash, text or not. */
  private async clearWay(f: Arriving, onDisk: string): Promise<boolean> {
    const segments = onDisk.split('/');
    for (let i = 1; i < segments.length; i++) {
      const above = segments.slice(0, i).join('/');
      if (!this.look.has(above)) continue;
      const abs = path.join(this.root, above);
      const there = await stampOf(abs);
      if (there === undefined || there === 'folder') continue;
      const ours = this.hivekus.has(above) || this.stayed.has(above) || (await this.changed(above));
      if (ours || !(await this.setAside(above, null))) {
        if (!ours) this.stayed.add(above);
        this.notWritten.set(f.path, `${above} is a file here`);
        return false;
      }
      // setAside lets a file that Hiveku has go without the trash.
      await fs.rm(abs, { force: true });
      this.look.delete(above);
    }
    return true;
  }

  /**
   * Give what was written Hiveku's spelling, where the disk took it into a file of another letter case. By all of Hiveku's
   * names: one that Hiveku has too stays, also when the later of the two was the one written. A file that is not Hiveku's
   * copy keeps its own name.
   */
  async spell(): Promise<void> {
    if (![...this.written].some((p) => this.probe.onDisk(p) !== p)) return;
    const ours = this.notHivekus();
    await takeHivekuSpelling(this.root, this.names.filter((p) => !ours.has(this.probe.onDisk(p))), this.keep, this.names);
  }

  /**
   * Whether the next Push or version must ask first: it would put a file from here in place of Hiveku's, or bring one back.
   * `anyPicture`, for a branch and every Switch: one that stayed and is not in the download counts too, since a branch's
   * files leave out the pictures all branches share. On a Pull of Your site such a picture is a new one of this person's.
   */
  differs(anyPicture: boolean): boolean {
    const edited = [...this.leftAlone].some((p) => !isComputerFile(p));
    return edited || this.notWritten.size + this.different.size + this.notRemoved.size > 0 || (anyPicture && this.stayed.size > 0);
  }

  /** A file that the download has none of could not be removed, so it stays. */
  couldNotRemove(onDisk: string): void {
    this.stayed.add(onDisk);
    if (!isComputerFile(onDisk)) this.notRemoved.add(onDisk);
  }

  /** The files here, by their names on disk, that are not Hiveku's copy after this. */
  notHivekus(): Set<string> {
    return new Set([...this.leftAlone, ...this.stayed, ...[...this.notWritten.keys()].map((p) => this.probe.onDisk(p))]);
  }

  /** After the caller removed what the download has none of: the files whose name a folder had here. */
  async putLate(): Promise<void> {
    for (const f of this.late.splice(0)) {
      const abs = path.join(this.root, this.probe.onDisk(f.path));
      try {
        await removeEmpty(abs);
      } catch {
        this.notWritten.set(f.path, 'a folder with files in it has that name here');
        continue;
      }
      await this.put(f, f.path);
    }
  }
}

/** The sentence that names what could not be written, or undefined. */
export function notWrittenSentence(notWritten: ReadonlyMap<string, string>): string | undefined {
  if (notWritten.size === 0) return undefined;
  const named = [...notWritten].slice(0, 5).map(([p, why]) => `${p} (${why})`).join(', ');
  const more = notWritten.size > 5 ? ` and ${notWritten.size - 5} more` : '';
  return notWritten.size === 1
    ? `1 file could not be written, so it is not Hiveku's copy: ${named}. The rest was written. Put that right and pull again.`
    : `${notWritten.size} files could not be written, so they are not Hiveku's copies: ${named}${more}. The rest was written. Put that right and pull again.`;
}

// ── A branch's whole tree ─────────────────────────────────────────────────────

export type TreeFile = { path: string; content: string; encoding: 'utf-8' | 'base64' };

const treeFileBytes = (f: TreeFile): Buffer => Buffer.from(f.content, f.encoding === 'base64' ? 'base64' : 'utf8');
const plainPath = (p: string): string => String(p).replace(/^\/+/, '');
const sumOfBytes = (b: Buffer): string => crypto.createHash('sha256').update(b).digest('hex');

/** Whether a tree would write other bytes over one of this folder's pictures (isPicture), or delete one. Changes nothing. */
export async function pictureInTheWay(root: string, files: readonly TreeFile[], keep: ReadonlySet<string>): Promise<boolean> {
  const probe = new DiskProbe(root);
  const written = new Map<string, TreeFile>();
  const others = otherNames(probe, files.map((f) => plainPath(f.path)));
  for (const f of files) if (!others.has(plainPath(f.path)) && (await safeProjectTarget(root, f.path, keep, probe))) written.set(probe.onDisk(plainPath(f.path)), f);
  for (const onDisk of await walkFiles(root, keep)) {
    if (isComputerFile(onDisk)) continue;
    const local = path.join(root, onDisk);
    const f = written.get(onDisk);
    if (f && treeFileBytes(f).equals(await fs.readFile(local))) continue;
    if (await isPicture(local)) return true;
  }
  return false;
}

export interface TreeResult {
  /** The tree's paths left unwritten because the disk opens them as a file this folder keeps, or cannot say (keptPathOnDisk). */
  twins: Array<{ path: string; keptOnDisk: string }>;
  placing: Placing;
}

/**
 * Make the working tree match a branch tree: write every safe tree file and
 * delete tracked local files not in the tree. Never writes outside `root`,
 * through symlinks, or over local-only files (`.env.local`, `.mcp.json`, …),
 * Hiveku's own files, or files Hiveku left out of a save (`keep`, by default
 * readLeftOut for the folder's branch): a tree that holds an old copy of one
 * does not replace this folder's, and a tree without one does not delete it.
 * What it wrote has the tree's spelling afterwards (takeHivekuSpelling).
 *
 * The tree is written whole beside the site first. Then `opts.lastLook` looks
 * at the folder (null: the person said no, and nothing is written; the answer
 * is null too). `opts.setAside` moves each picture away that is in the way, and
 * each file whose name the tree has as a folder. `opts.branch` is the tree's:
 * until `opts.record` has written down what the folder is now, it counts as
 * unfinished (incoming.ts).
 */
export async function materializeTree(
  root: string,
  files: TreeFile[],
  opts: {
    keep?: ReadonlySet<string>;
    setAside?: SetAside;
    lastLook?: () => Promise<Look | null>;
    branch?: string;
    record?: (result: TreeResult) => Promise<void>;
  } = {},
): Promise<TreeResult | null> {
  const keep = opts.keep ?? (await readLeftOut(root));
  const probe = new DiskProbe(root);
  const twins: TreeResult['twins'] = [];
  const incoming = await Incoming.open(root);
  try {
    const arriving: Arriving[] = [];
    for (const f of files) {
      const clean = plainPath(f.path);
      const keptOnDisk = keptPathOnDisk(root, clean, keep, probe);
      if (keptOnDisk) {
        twins.push({ path: clean, keptOnDisk });
        continue;
      }
      // Never one this folder keeps for itself, nor a path that leaves the folder.
      if (path.isAbsolute(String(f.path)) || isIgnoredPath(clean) || keep.has(clean) || clean.split('/').some((s) => !s || s === '.' || s === '..') || /[\0\\]/.test(clean)) continue;
      const bytes = treeFileBytes(f);
      const sum = sumOfBytes(bytes);
      const same = await sumOf(path.join(root, probe.onDisk(clean))).then((s) => s === sum, () => false);
      const write = async (): Promise<string> => (await incoming.add([bytes])).file;
      // One that is here already is written only if it changes before its turn.
      const file = same ? undefined : await write();
      arriving.push({ path: clean, sum, staged: async () => file ?? write() });
    }
    const look = opts.lastLook ? await opts.lastLook() : await lookAt(root, keep);
    if (!look) return null;
    if (opts.branch) await incoming.begin(opts.branch, arriving);
    const placing = new Placing(root, keep, look, opts.setAside);
    // By the disk's names (index.html for a tree's Index.html on a Mac or Windows): a file that could not be written is
    // still one the tree has.
    const wanted = new Set(arriving.flatMap((f) => [f.path, probe.onDisk(f.path)]));
    await placing.putAll(arriving);
    for (const onDisk of [...look.keys()]) {
      // Nor one the disk cannot place: it cannot say which file the delete would take.
      if (wanted.has(onDisk) || placing.hivekus.has(onDisk) || probe.onDisk(onDisk) === UNKNOWN_ON_DISK || placing.stayed.has(onDisk) || placing.leftAlone.has(onDisk) || (await placing.changed(onDisk))) continue;
      const abs = path.join(root, onDisk);
      if (opts.setAside && !isComputerFile(onDisk) && (await isPicture(abs)) && !(await opts.setAside(onDisk, null))) {
        placing.stayed.add(onDisk);
        continue;
      }
      await fs.rm(abs, { force: true }).catch(() => placing.couldNotRemove(onDisk));
    }
    await placing.putLate();
    await placing.spell();
    const result = { twins, placing };
    await opts.record?.(result);
    await incoming.done();
    return result;
  } finally {
    await incoming.close();
  }
}
