/**
 * Disks that fold names, for the disk probe (src/diskNames.ts, VE-A58).
 *
 * - memoryDisk: an in-memory disk for unit tests: entries with their own dev
 *   and ino, and a rule for which other names each one answers to.
 * - foldingDisk: a view of the real disk that answers lookups the way a Mac
 *   folder (case and look-alike characters folded) on a volume that also
 *   makes Windows 8.3 short names would: a name with no exact entry finds
 *   the entry it folds to, or whose short name it is. Writes still go to the
 *   real disk, so under Linux a write the extension should have refused makes
 *   a second file beside the kept one, and the tests see it.
 * - shortName: the first 8.3 short name Windows makes for a long name.
 */
import { lstatSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { loadOut } from './load.mjs';

const { foldName } = loadOut('diskNames');

const SHORT_CHARS = /[^A-Z0-9_\-!#$%&'(){}^~@`]/g;
const VALID_8_3 = /^[A-Z0-9_\-!#$%&'(){}^~@`]{1,8}(\.[A-Z0-9_\-!#$%&'(){}^~@`]{1,3})?$/;

/** The first 8.3 short name (~1) Windows makes for `name`; null when the name is a valid 8.3 name already. */
export function shortName(name) {
  const upper = name.toUpperCase();
  if (VALID_8_3.test(upper)) return null;
  const s = upper.replace(/ /g, '').replace(/^\.+/, '');
  const dot = s.lastIndexOf('.');
  const base = (dot >= 0 ? s.slice(0, dot) : s).replace(/\./g, '').replace(SHORT_CHARS, '_');
  const ext = (dot >= 0 ? s.slice(dot + 1) : '').replace(SHORT_CHARS, '_').slice(0, 3);
  return `${base.slice(0, 6)}~1${ext ? `.${ext}` : ''}`;
}

/** Whether a folder that folds names and makes short names opens `entry` for the name `asked`. */
function answersTo(entry, asked, { fold, shortNames }) {
  if (fold && foldName(entry) === foldName(asked)) return true;
  return Boolean(shortNames && shortName(entry) === asked.toUpperCase());
}

function enoent(p) {
  return Object.assign(new Error(`ENOENT: no such file or directory, lstat '${p}'`), { code: 'ENOENT' });
}

/**
 * A view of the real disk for DiskProbe: lstat of a missing name finds the
 * entry it folds to (`fold`) or whose 8.3 short name it is (`shortNames`).
 * `inoZero` answers ino 0 for every entry, as some FAT, exFAT and network
 * volumes do. `calls` counts readdirSync and lstatSync calls.
 */
export function foldingDisk({ fold = true, shortNames = true, inoZero = false } = {}) {
  const calls = { readdir: 0, lstat: 0 };
  const stat = (p, opts) => {
    const st = lstatSync(p, opts);
    return inoZero ? { dev: st.dev, ino: 0n } : { dev: st.dev, ino: st.ino };
  };
  return {
    calls,
    readdirSync(dir) {
      calls.readdir += 1;
      return readdirSync(dir);
    },
    lstatSync(p, opts) {
      calls.lstat += 1;
      try {
        return stat(p, opts);
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
        const dir = path.dirname(p);
        const asked = path.basename(p);
        let names;
        try {
          names = readdirSync(dir);
        } catch {
          throw err;
        }
        const hit = names.find((n) => answersTo(n, asked, { fold, shortNames }));
        if (hit === undefined) throw err;
        return stat(path.join(dir, hit), opts);
      }
    },
  };
}

/**
 * An in-memory disk for DiskProbe. `entries` maps a '/'-separated path under
 * `root` to { ino, dev? } (a folder is any path with entries below it).
 * `fold` and `shortNames` decide which other names an entry answers to;
 * `readdirError` maps a folder to the error code its listing throws.
 */
export function memoryDisk(root, entries, { fold = false, shortNames = false, readdirError = {} } = {}) {
  const calls = { readdir: 0, lstat: 0, readdirOf: new Map() };
  const items = new Map(Object.entries(entries).map(([rel, st]) => [rel, { dev: st.dev ?? 1n, ino: BigInt(st.ino) }]));
  const relOf = (abs) => path.relative(root, abs).split(path.sep).join('/');
  const children = (dirRel) => {
    const prefix = dirRel ? `${dirRel}/` : '';
    const names = new Set();
    for (const rel of items.keys()) {
      if (!rel.startsWith(prefix)) continue;
      const rest = rel.slice(prefix.length);
      if (rest) names.add(rest.split('/')[0]);
    }
    return [...names];
  };
  const isFolder = (rel) => rel === '' || [...items.keys()].some((k) => k.startsWith(`${rel}/`));
  // A folder named only by the entries below it gets its own ino, never one of a listed entry's.
  const folderInos = new Map();
  const folderStat = (rel) => {
    if (!folderInos.has(rel)) folderInos.set(rel, { dev: 1n, ino: BigInt(900000 + folderInos.size) });
    return folderInos.get(rel);
  };
  return {
    calls,
    /** Add an entry, as a write during the operation would. */
    add(rel, st) {
      items.set(rel, { dev: st.dev ?? 1n, ino: BigInt(st.ino) });
    },
    readdirSync(dir) {
      const rel = relOf(dir);
      calls.readdir += 1;
      calls.readdirOf.set(rel, (calls.readdirOf.get(rel) ?? 0) + 1);
      if (readdirError[rel]) throw Object.assign(new Error(readdirError[rel]), { code: readdirError[rel] });
      if (!isFolder(rel)) {
        if (items.has(rel)) throw Object.assign(new Error('ENOTDIR'), { code: 'ENOTDIR' });
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }
      return children(rel);
    },
    lstatSync(p) {
      calls.lstat += 1;
      const rel = relOf(p);
      const exact = items.get(rel) ?? (isFolder(rel) && rel ? folderStat(rel) : undefined);
      if (exact) return exact;
      const dirRel = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
      const asked = rel.slice(rel.lastIndexOf('/') + 1);
      if (!isFolder(dirRel)) throw enoent(p);
      const hit = children(dirRel).find((n) => answersTo(n, asked, { fold, shortNames }));
      if (hit === undefined) throw enoent(p);
      return this.lstatSync(path.join(root, ...(dirRel ? dirRel.split('/') : []), hit));
    },
  };
}
