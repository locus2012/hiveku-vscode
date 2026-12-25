/**
 * Download a project's tarball (the signed URL from project_files_snapshot)
 * and put its files into a folder. The tarball is gzip'd, which `tar` sees
 * for itself. It only reads here: the files are written by placing.ts, since
 * `tar.x` says no more than a warning when a write fails.
 */

import * as fs from 'fs/promises';
import { createWriteStream } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import * as tar from 'tar';
import { edgeRefusalMessage, hivekuUserAgent } from './hivekuUserAgent';
import { Incoming, type Arriving } from './incoming';
import { Placing, lookAt, notWrittenSentence } from './placing';
import { DiskProbe, isIgnoredPath, keptPathOnDisk } from './workspace';

async function assertNotSymlinkIfPresent(target: string): Promise<void> {
  try {
    const st = await fs.lstat(target);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to extract into symlink: ${target}`);
    }
    if (!st.isDirectory()) {
      throw new Error(`Destination is not a directory: ${target}`);
    }
  } catch (err) {
    const errCode = typeof err === 'object' && err !== null && 'code' in err ? String((err as { code: unknown }).code) : '';
    if (errCode !== 'ENOENT') throw err;
  }
}

const DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000;
const NOTHING_KEPT: ReadonlySet<string> = new Set();

/** The list Hiveku packs with a download: its files, and the ones it left out. Never written (workspace.ts IGNORE_DIRS). */
const PACKED_LIST = '.hiveku-manifest.json';
const MAX_PACKED_LIST_BYTES = 64 * 1024 * 1024;

/** An archive entry's project path; null when it is not a plain one inside. */
function projectPathOf(entryPath: string): string | null {
  const normalized = entryPath.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) return null;
  const clean = normalized.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
  // An empty or `.` segment inside the path would skip the disk check (keptPathOnDisk answers only
  // for a plain path) while tar still writes it, so such an entry is never written.
  if (!clean || clean.split('/').some((seg) => seg === '..' || seg === '.' || seg === '')) return null;
  return clean;
}

/** Nothing else is ever written: a link least of all. */
function isFileKind(kind: string | undefined): boolean {
  return kind === 'File' || kind === 'OldFile' || kind === 'ContiguousFile';
}

/** A download, whole on this computer and not yet in the folder. */
export interface Fetched {
  files: Arriving[];
  /** How many of the archive's files stayed out of `files` because this folder keeps them for itself. */
  leftHere: number;
  /** The list Hiveku packed with it; undefined when there is none to read. */
  packedList: unknown;
  /** Where they lie; the caller closes it. */
  incoming: Incoming;
}

/** Read the archive once, writing each file that may come into the folder beside it (incoming.ts). */
async function unpack(
  tarPath: string,
  destRoot: string,
  keep: ReadonlySet<string>,
  onKeptCaseTwin?: (rel: string, keptOnDisk: string) => void,
): Promise<Fetched> {
  const incoming = await Incoming.open(destRoot);
  const probe = new DiskProbe(destRoot);
  const files: Arriving[] = [];
  let leftHere = 0;
  let packedList: unknown;
  try {
    await tar.t({
      file: tarPath,
      // A damaged entry is only warned about, and then skipped: it would read as a file Hiveku no longer has.
      onwarn: (code: string, message: string) => {
        if (code === 'TAR_BAD_ARCHIVE' || code === 'TAR_ENTRY_INVALID') throw new Error(`Download failed: the archive is damaged (${message})`);
      },
      onEntry: async (entry: tar.ReadEntry) => {
        const rel = isFileKind(entry.type) ? projectPathOf(entry.path) : null;
        if (!rel) return;
        if (rel === PACKED_LIST) {
          const text = entry.size <= MAX_PACKED_LIST_BYTES ? await entry.text() : '';
          try {
            packedList = JSON.parse(text);
          } catch {
            /* no list to read */
          }
          return;
        }
        if (isIgnoredPath(rel) || keep.has(rel)) {
          leftHere++;
          return;
        }
        const keptOnDisk = keptPathOnDisk(destRoot, rel, keep, probe);
        if (keptOnDisk) {
          leftHere++;
          onKeptCaseTwin?.(rel, keptOnDisk);
          return;
        }
        const { file, sum } = await incoming.add(entry.body as unknown as AsyncIterable<Uint8Array>, { size: entry.size, mode: entry.mode });
        files.push({ path: rel, sum, staged: async () => file });
      },
    });
  } catch (err) {
    await incoming.close();
    throw err;
  }
  return { files, leftHere, packedList, incoming };
}

/**
 * Download and extract a snapshot tarball into `destRoot`, a new site folder.
 * Returns the set of normalized project-relative file paths that came. Throws,
 * naming them, when some could not be written.
 */
export async function downloadAndExtract(downloadUrl: string, destRoot: string, opts: FetchOptions = {}): Promise<Set<string>> {
  const fetched = await fetchSnapshot(downloadUrl, destRoot, opts);
  try {
    const keep = opts.keep ?? NOTHING_KEPT;
    const placing = new Placing(destRoot, keep, await lookAt(destRoot, keep), async () => true);
    await placing.putAll(fetched.files);
    await placing.putLate();
    const failed = notWrittenSentence(placing.notWritten);
    if (failed) throw new Error(failed);
    return new Set(fetched.files.map((f) => f.path));
  } finally {
    await fetched.incoming.close();
  }
}

export interface FetchOptions {
  timeoutMs?: number;
  keep?: ReadonlySet<string>;
  onKeptCaseTwin?: (rel: string, keptOnDisk: string) => void;
}

/**
 * Download a snapshot tarball and unpack it beside the site, whole: nothing in the site is touched (incoming.ts).
 * Never among its files: an ignored/local-only path (Hiveku's own files among them), one in `opts.keep` (the folder's
 * files Hiveku left out of a save), nor one the disk opens as either or cannot place (a name the folder folds: letter
 * case, a long s, an 8.3 short name; keptPathOnDisk): that one is reported once to `opts.onKeptCaseTwin`.
 */
export async function fetchSnapshot(downloadUrl: string, destRoot: string, opts: FetchOptions = {}): Promise<Fetched> {
  const parentDir = path.dirname(path.resolve(destRoot));
  await assertNotSymlinkIfPresent(parentDir);
  await assertNotSymlinkIfPresent(destRoot);

  const timeoutMs = opts.timeoutMs ?? DOWNLOAD_TIMEOUT_MS;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error('Download timed out after 5 minutes.')), timeoutMs);
  try {
    let res: Response;
    try {
      res = await fetch(downloadUrl, {
        headers: { 'User-Agent': hivekuUserAgent() },
        signal: ctrl.signal,
      });
    } catch (err) {
      if (ctrl.signal.aborted) {
        throw ctrl.signal.reason instanceof Error ? ctrl.signal.reason : new Error('Download timed out.');
      }
      throw err;
    }
    const refusal = edgeRefusalMessage(res);
    if (refusal) {
      await res.body?.cancel().catch(() => undefined);
      // A 202 challenge is res.ok, so without this the firewall's empty body
      // would reach tar as an empty stream and the error would blame the
      // archive. A 403 carrying x-hiveku-firewall is the firewall's block, named
      // as such; a 403 without it (an expired signed link) is the server's own
      // answer and falls through to the body read below.
      throw new Error(`Download failed: ${refusal}`);
    }
    if (!res.ok) {
      // Read the body before giving up on it. The server sends a JSON error with
      // the actual cause (an expired link, a size refusal, the underlying S3
      // error name) and this used to discard it, leaving "Download failed: HTTP
      // 502" as the entire diagnosis for a bug that took a day to find.
      let detail = '';
      try {
        const body = (await res.text()).trim();
        if (body) {
          try {
            const parsed = JSON.parse(body) as { error?: unknown; details?: unknown; hint?: unknown };
            detail =
              [parsed.error, parsed.details, parsed.hint]
                .filter((v): v is string => typeof v === 'string' && v.length > 0)
                .join(' — ') || body.slice(0, 300);
          } catch {
            detail = body.slice(0, 300);
          }
        }
      } catch {
        /* body unreadable — fall back to the bare status */
      }
      throw new Error(`Download failed: HTTP ${res.status}${detail ? ` — ${detail}` : ''}`);
    }
    if (!res.body) throw new Error('Download failed: empty response body');

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hiveku-snap-'));
    const tarPath = path.join(tmpDir, 'project.tar.gz');
    try {
      // Stream to disk rather than res.arrayBuffer().
      //
      // Buffering held the ENTIRE archive in the extension host's heap before a
      // single byte was written — hundreds of MB for a large project, in the same
      // process as the editor UI, where an allocation failure takes VS Code's
      // extension host down rather than just failing the download. Streaming
      // keeps this flat no matter how big the project is.
      try {
        await pipeline(
          Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]),
          createWriteStream(tarPath),
          { signal: ctrl.signal },
        );
      } catch (err) {
        if (ctrl.signal.aborted) {
          throw ctrl.signal.reason instanceof Error ? ctrl.signal.reason : new Error('Download timed out.');
        }
        throw err;
      }

      await fs.mkdir(destRoot, { recursive: true });
      await assertNotSymlinkIfPresent(destRoot);
      return await unpack(tarPath, destRoot, opts.keep ?? NOTHING_KEPT, opts.onKeptCaseTwin);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  } finally {
    clearTimeout(timer);
  }
}
