/**
 * Where a download lies, whole, before it goes into the site: its files under
 * numbers in .hiveku/incoming-<id>/. Nothing under .hiveku/ is ever listed,
 * sent or watched (workspace.ts IGNORE_DIRS), here or in Hiveku Desktop.
 *
 * Beside them, while files are put in place:
 * - owner.json: which window is at it. Its time is renewed while that window
 *   runs, so another one knows whether it still does (isLive).
 * - plan.json: each file on its way and its sum. When the work stops before its
 *   end (VS Code was closed, a disk failed), this becomes
 *   .hiveku/unfinished-write.json, and a Push asks first until a Pull or a
 *   Switch has gone through (readUnfinished).
 * What a window that is gone left behind is only what it had downloaded, so it
 * is removed for good, not moved to the trash.
 */

import * as crypto from 'crypto';
import { createReadStream } from 'fs';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { safeProjectTarget } from './workspace';

const PREFIX = 'incoming-';
/** Only what Incoming.open makes: a folder of a person's own may begin the same way. */
const OURS = /^incoming-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const OWNER = 'owner.json';
const PLAN = 'plan.json';
const UNFINISHED = path.join('.hiveku', 'unfinished-write.json');
const BEAT_MS = 30 * 1000;
/** A window that has not renewed its owner.json for this long is gone, whatever its process number says by now. */
const SILENT_MS = 10 * 60 * 1000;
/** WSL has the Windows computer's name, and other process numbers. */
const COMPUTER = `${process.platform}:${os.hostname()}`;
/** The ones this window is filling. */
const mine = new Set<string>();

export function codeOf(err: unknown): string {
  return typeof err === 'object' && err !== null && 'code' in err ? String((err as { code: unknown }).code) : '';
}

export async function sumOf(abs: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  for await (const chunk of createReadStream(abs) as AsyncIterable<Buffer>) hash.update(chunk);
  return hash.digest('hex');
}

/** A file of a download. `staged`: where its bytes lie, whole. */
export interface Arriving {
  path: string;
  staged: () => Promise<string>;
  /** sha256 of its bytes. */
  sum: string;
}

interface Plan {
  /** The branch the files are of. */
  branch: string;
  files: Array<{ path: string; sum: string }>;
}

async function readJson(file: string): Promise<unknown> {
  try {
    return (await fs.lstat(file)).isFile() ? JSON.parse(await fs.readFile(file, 'utf8')) : undefined;
  } catch {
    return undefined;
  }
}

function runs(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return codeOf(err) === 'EPERM';
  }
}

/** Whether a window is still filling `dir`. */
async function isLive(dir: string): Promise<boolean> {
  if (mine.has(path.basename(dir))) return true;
  const owner = (await readJson(path.join(dir, OWNER))) as { pid?: unknown; on?: unknown } | undefined;
  if (owner?.on === COMPUTER && typeof owner.pid === 'number' && (owner.pid === process.pid || !runs(owner.pid))) return false;
  // Not yet written by a window that has just begun: the folder's own time then.
  const st = await fs.lstat(path.join(dir, OWNER)).catch(() => fs.lstat(dir).catch(() => undefined));
  // Either way: a time that lies ahead is from another clock, or from before this one was set back.
  return st !== undefined && Math.abs(Date.now() - st.mtimeMs) <= SILENT_MS;
}

async function allIncoming(root: string): Promise<string[]> {
  const parent = path.join(root, '.hiveku');
  const entries = (await fs.lstat(parent).catch(() => undefined))?.isDirectory() ? await fs.readdir(parent, { withFileTypes: true }) : [];
  return entries.filter((e) => e.isDirectory() && OURS.test(e.name)).map((e) => path.join(parent, e.name));
}

/** Whether another window is putting a download into this folder. */
export async function anotherWindowAtWork(root: string): Promise<boolean> {
  for (const dir of await allIncoming(root)) if (!mine.has(path.basename(dir)) && (await isLive(dir))) return true;
  return false;
}

async function remove(root: string, dir: string): Promise<void> {
  await fs.rename(path.join(dir, PLAN), path.join(root, UNFINISHED)).catch(() => undefined);
  await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
}

async function removeAbandoned(root: string): Promise<void> {
  for (const dir of await allIncoming(root)) if (!(await isLive(dir))) await remove(root, dir);
}

/** A download that stopped while its files were put in place: what is here now. */
export interface Unfinished {
  branch: string;
  /** Files that are as Hiveku has them. */
  arrived: string[];
  /** Files that are missing, or as they were before. */
  others: string[];
}

export async function readUnfinished(root: string): Promise<Unfinished | null> {
  await removeAbandoned(root);
  const plan = (await readJson(path.join(root, UNFINISHED))) as Partial<Plan> | undefined;
  if (typeof plan?.branch !== 'string' || !Array.isArray(plan.files)) return null;
  const found: Unfinished = { branch: plan.branch, arrived: [], others: [] };
  for (const f of plan.files) {
    const abs = await safeProjectTarget(root, f?.path);
    if (abs) ((await sumOf(abs).catch(() => '')) === f.sum ? found.arrived : found.others).push(f.path);
  }
  return found;
}

const some = (paths: readonly string[]): string => paths.slice(0, 5).join(', ') + (paths.length > 5 ? ` and ${paths.length - 5} more` : '');

/** What readUnfinished found, in words. */
export function unfinishedSentence({ arrived, others }: Unfinished): string {
  const all = arrived.length + others.length;
  const what =
    others.length === 0
      ? "Every file of the download is Hiveku's copy now, but files that Hiveku no longer has may still be here."
      : `${arrived.length} of ${all} files are Hiveku's copies now${arrived.length > 0 ? `: ${some(arrived)}` : ''}. The others are missing or as they were before: ${some(others)}.`;
  return `Hiveku's files were being written into this folder, and that stopped before the end, for example because VS Code was closed. ${what}`;
}

/** How to finish it, from a folder that is on `branch`. */
export function howToFinish(unfinished: Unfinished, branch: string): string {
  if (unfinished.branch === branch) return 'Pull again to finish it.';
  return `The new ones are from "${unfinished.branch}". Switch to "${unfinished.branch}" again to finish it, or pull to get "${branch}" back whole.`;
}

function notSaved(e: unknown): Error {
  const words = `The download could not be saved on this computer, so none of its files were put into this folder: ${(e as Error).message}`;
  return Object.assign(new Error(words), { code: codeOf(e) });
}

export class Incoming {
  private count = 0;
  private readonly beat: ReturnType<typeof setInterval>;
  private constructor(
    private readonly root: string,
    private readonly dir: string,
    private readonly madeParent: boolean,
  ) {
    this.beat = setInterval(() => {
      const now = new Date();
      void fs.utimes(path.join(dir, OWNER), now, now).catch(() => undefined);
    }, BEAT_MS);
    this.beat.unref?.();
  }

  static async open(root: string): Promise<Incoming> {
    const parent = path.join(root, '.hiveku');
    const madeParent = (await fs.mkdir(parent, { recursive: true })) !== undefined;
    if (!(await fs.lstat(parent)).isDirectory()) throw new Error(`Refusing to write through a link: ${parent}`);
    await removeAbandoned(root);
    const dir = path.join(parent, `${PREFIX}${crypto.randomUUID()}`);
    mine.add(path.basename(dir));
    const incoming = new Incoming(root, dir, madeParent);
    try {
      await fs.mkdir(dir);
      await fs.writeFile(path.join(dir, OWNER), JSON.stringify({ pid: process.pid, on: COMPUTER }));
    } catch (err) {
      await incoming.close();
      throw err;
    }
    return incoming;
  }

  /** Write one file. `size`, when known, must be what came. */
  async add(chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, opts: { size?: number; mode?: number } = {}): Promise<{ file: string; sum: string }> {
    const file = path.join(this.dir, String(this.count++));
    const hash = crypto.createHash('sha256');
    let came = 0;
    try {
      // Always one this person may read and write; never more than the usual rights.
      const handle = await fs.open(file, 'wx', ((opts.mode ?? 0o644) & 0o777) | 0o600);
      try {
        for await (const chunk of chunks) {
          hash.update(chunk);
          came += chunk.length;
          await handle.appendFile(chunk);
        }
      } finally {
        await handle.close();
      }
      if (opts.size !== undefined && came !== opts.size) throw new Error(`${came} of ${opts.size} bytes came`);
    } catch (e) {
      throw notSaved(e);
    }
    return { file, sum: hash.digest('hex') };
  }

  /** Right before the first file is put in place. */
  async begin(branch: string, files: readonly Arriving[]): Promise<void> {
    const plan: Plan = { branch, files: files.map((f) => ({ path: f.path, sum: f.sum })) };
    const file = path.join(this.dir, PLAN);
    try {
      await fs.writeFile(file, JSON.stringify(plan));
    } catch (e) {
      // Nothing was put in place, so nothing is unfinished.
      await fs.rm(file, { force: true });
      throw notSaved(e);
    }
  }

  /** The folder is through, and what it is now is recorded. An older unfinished one is settled by that too. */
  async done(): Promise<void> {
    await fs.rm(path.join(this.dir, PLAN), { force: true });
    await fs.rm(path.join(this.root, UNFINISHED), { force: true });
  }

  async close(): Promise<void> {
    clearInterval(this.beat);
    await remove(this.root, this.dir);
    mine.delete(path.basename(this.dir));
    // Goes only when it is empty: the folder had none before.
    if (this.madeParent) await fs.rmdir(path.dirname(this.dir)).catch(() => undefined);
  }
}
