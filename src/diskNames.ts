/**
 * Ask the disk which file a project path opens (VE-A58).
 *
 * WHY. A folder can answer to more names than the one a file was saved
 * under, and the extension cannot tell which from the platform:
 *   - a Mac (APFS) folds more than A to Z: with soul.md here, writing ſoul.md
 *     (a long s) replaces soul.md's bytes, and .mcp.jſon replaces .mcp.json;
 *   - a Windows (NTFS) volume that makes 8.3 short names opens
 *     .claude/settings.json through CLAUDE~1/settings.json, and
 *     connected_tools.md through CONNEC~1.MD;
 *   - a Linux folder can ignore case too (a WSL window on /mnt/c, a container
 *     with a Mac folder mounted in), and a Mac volume can keep it.
 * So before the extension writes, replaces, deletes or trashes a project path,
 * it asks the disk which entry that path opens (DiskProbe.onDisk), and treats
 * the path as that entry.
 *
 * HOW. Each segment is looked up among its folder's entries (readdirSync,
 * read once per folder per operation):
 *   - an entry with exactly that name: the segment is itself;
 *   - none: lstatSync. ENOENT (or ENOTDIR) means nothing in this folder
 *     answers to the name, so the segment and the rest of the path are
 *     written as given;
 *   - something answers: its name on disk is the entry with the same dev and
 *     ino (read as bigint, since NTFS file ids pass 2^53). The folder is read
 *     again once when no entry matches (one made during this operation).
 * When the disk cannot say (ino 0, as on some FAT, exFAT and network volumes;
 * no entry or two entries with that ino; any other error), the answer is
 * UNKNOWN_ON_DISK, and callers keep the path as they keep Hiveku's own files:
 * fail closed. fs.realpathSync.native is not used as a second probe.
 *
 * WINDOWS. Some names cannot be stored on Windows as written, so no entry can
 * answer for them, and the answer is UNKNOWN_ON_DISK there:
 *   - a segment with a `:`: NTFS reads `name:stream:type` as a stream of
 *     another file, and opens some of those as that file or folder itself,
 *     whether or not it exists yet;
 *   - a segment that ends in a dot or a space: Node's fs keeps such a name as
 *     its own entry, but Win32 calls drop the dot or space, and VS Code's
 *     trash goes through the Windows shell, so it would take the other file.
 * A local entry by such a name (one an older version wrote) is left out of
 * the folder's walk as well (windowsCannotStore, workspace.ts walkFiles), so
 * it is never listed in Changes, sent by Push, deleted or trashed.
 * The platform is read from diskProbe.platform, which tests may set.
 */

import * as fsSync from 'fs';
import * as path from 'path';

export interface ProbeStat {
  dev: bigint;
  ino: bigint;
}

/** The two calls a probe makes. Tests pass their own to stand for a disk that folds names. */
export interface ProbeFs {
  readdirSync(dir: string): string[];
  lstatSync(p: string, opts: { bigint: true }): ProbeStat;
}

export const realProbeFs: ProbeFs = {
  readdirSync: (dir) => fsSync.readdirSync(dir),
  lstatSync: (p, opts) => fsSync.lstatSync(p, opts),
};

/**
 * The fs every probe reads, and the platform it applies Windows' name rules
 * for, unless a probe is given its own. Only tests change them, to stand for a
 * disk that folds names, or for Windows, while they run on another.
 */
export const diskProbe: { fs: ProbeFs; platform: NodeJS.Platform } = { fs: realProbeFs, platform: process.platform };

/** The disk could not say which entry a path opens: keep the path, never write or delete it. */
export const UNKNOWN_ON_DISK = '\u0000unknown-on-disk';

/** A segment with a `:`, which Windows reads as a stream of another file (NTFS `name:stream:type`). */
function namesAStream(segment: string): boolean {
  return segment.includes(':');
}

/** A segment ending in a dot or a space, which Win32 calls drop: they open another file than Node's fs makes. */
function endsInDotOrSpace(segment: string): boolean {
  return /[. ]$/.test(segment);
}

/**
 * On Windows (diskProbe.platform, unless given), a segment Windows cannot
 * store as written: one with a `:`, or one ending in a dot or a space (see
 * WINDOWS above). False on any other platform. walkFiles leaves a local entry
 * by such a name out (an older version may have written one), and the output
 * names such a path in plain words (workspace.ts landingWords).
 */
export function windowsCannotStore(segment: string, platform: NodeJS.Platform = diskProbe.platform): boolean {
  return platform === 'win32' && (namesAStream(segment) || endsInDotOrSpace(segment));
}

const MAX_FOLD_ROUNDS = 4;

/**
 * A name as a folder that ignores case and look-alike characters may read
 * it: NFKC, then full case folding by way of upper case (ſ to s, the Kelvin
 * sign to k, ß to ss, fullwidth letters to ASCII), repeated until it settles.
 * Only for comparing a name with a listed one; never stored or sent.
 */
export function foldName(name: string): string {
  let current = name;
  for (let round = 0; round < MAX_FOLD_ROUNDS; round++) {
    const next = current.normalize('NFKC').toUpperCase().toLowerCase();
    if (next === current) break;
    current = next;
  }
  return current;
}

type Listing = string[] | 'missing' | 'unreadable';

function errorCode(err: unknown): string {
  return typeof err === 'object' && err !== null && 'code' in err ? String((err as { code: unknown }).code) : '';
}

/**
 * One operation's view of one folder tree. Create one per Pull, Switch,
 * snapshot, refresh or trash pass, and pass it to every check of that
 * operation, so each folder is read once.
 */
export class DiskProbe {
  private readonly listings = new Map<string, string[]>();
  private readonly byInode = new Map<string, Map<string, string[]> | null>();
  private readonly base: string;

  constructor(
    root: string,
    private readonly fs: ProbeFs = diskProbe.fs,
    private readonly platform: NodeJS.Platform = diskProbe.platform,
  ) {
    this.base = path.resolve(root);
  }

  /**
   * The path the disk opens for `rel` ('/'-separated, relative to the root):
   * each segment that exists by its name on disk, and the first one that does
   * not, with everything after it, as given. UNKNOWN_ON_DISK when the disk
   * cannot say. `rel` is checked by the caller (no `..`, NUL, backslash or
   * absolute path); an empty, `.` or `..` segment answers UNKNOWN_ON_DISK, and
   * so, on Windows, does a segment with a `:` or ending in a dot or a space.
   */
  onDisk(rel: string): string {
    const segments = rel.split('/');
    if (segments.some((seg) => !seg || seg === '.' || seg === '..')) return UNKNOWN_ON_DISK;
    if (this.platform === 'win32' && segments.some((seg) => namesAStream(seg) || endsInDotOrSpace(seg))) return UNKNOWN_ON_DISK;
    const out: string[] = [];
    let dir = this.base;
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      const names = this.list(dir);
      if (names === 'missing') return [...out, ...segments.slice(i)].join('/');
      if (names !== 'unreadable' && names.includes(seg)) {
        out.push(seg);
        dir = path.join(dir, seg);
        continue;
      }
      let st: ProbeStat;
      try {
        st = this.fs.lstatSync(path.join(dir, seg), { bigint: true });
      } catch (err) {
        const code = errorCode(err);
        if (code === 'ENOENT' || code === 'ENOTDIR') return [...out, ...segments.slice(i)].join('/');
        return UNKNOWN_ON_DISK;
      }
      const name = this.entryWithInode(dir, st);
      if (name === null) return UNKNOWN_ON_DISK;
      out.push(name);
      dir = path.join(dir, name);
    }
    return out.join('/');
  }

  /** The folder's entries, read once; a missing folder is read again next time, since the operation may make it. */
  private list(dir: string, fresh = false): Listing {
    if (!fresh) {
      const cached = this.listings.get(dir);
      if (cached) return cached;
    }
    try {
      const names = this.fs.readdirSync(dir);
      this.listings.set(dir, names);
      this.byInode.delete(dir);
      return names;
    } catch (err) {
      const code = errorCode(err);
      this.listings.delete(dir);
      this.byInode.delete(dir);
      return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unreadable';
    }
  }

  /** The one entry of `dir` with st's dev and ino; null when ino is 0, or no entry or more than one has it. */
  private entryWithInode(dir: string, st: ProbeStat): string | null {
    if (st.ino === 0n) return null;
    const key = `${st.dev}:${st.ino}`;
    for (const fresh of [false, true]) {
      const map = this.inodeMap(dir, fresh);
      if (!map) return null;
      const names = map.get(key);
      if (names && names.length === 1) return names[0];
      if (names && names.length > 1) return null;
    }
    return null;
  }

  private inodeMap(dir: string, fresh: boolean): Map<string, string[]> | null {
    if (!fresh && this.byInode.has(dir)) return this.byInode.get(dir) ?? null;
    const names = this.list(dir, fresh);
    if (names === 'missing' || names === 'unreadable') return null;
    const map = new Map<string, string[]>();
    for (const name of names) {
      let st: ProbeStat;
      try {
        st = this.fs.lstatSync(path.join(dir, name), { bigint: true });
      } catch {
        continue;
      }
      const key = `${st.dev}:${st.ino}`;
      map.set(key, [...(map.get(key) ?? []), name]);
    }
    this.byInode.set(dir, map);
    return map;
  }
}
