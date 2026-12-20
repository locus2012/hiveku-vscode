/**
 * Download a project's tarball (the signed URL from project_files_snapshot)
 * and extract it into a destination folder. The tarball is gzip'd; `tar.x`
 * auto-detects the gzip header.
 */

import * as fs from 'fs/promises';
import { createWriteStream } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import * as tar from 'tar';
import { edgeRefusalMessage, hivekuUserAgent } from './hivekuUserAgent';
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

/**
 * Download and extract a snapshot tarball into `destRoot`.
 * Returns the set of normalized project-relative file paths extracted from the archive.
 * Never writes an ignored/local-only path (Hiveku's own files among them), one
 * in `opts.keep` (the folder's files Hiveku left out of a save), nor one the
 * disk opens as either or cannot place (a name the folder folds: letter case,
 * a long s, an 8.3 short name; keptPathOnDisk, asked of the disk as each
 * entry is read): that one is reported once to `opts.onKeptCaseTwin`.
 */
export async function downloadAndExtract(
  downloadUrl: string,
  destRoot: string,
  opts: {
    timeoutMs?: number;
    keep?: ReadonlySet<string>;
    onKeptCaseTwin?: (rel: string, keptOnDisk: string) => void;
  } = {},
): Promise<Set<string>> {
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
      const extracted = new Set<string>();
      const probe = new DiskProbe(destRoot);
      await tar.x({
        file: tarPath,
        cwd: destRoot,
        filter: (entryPath, entry) => {
          const kind = (entry as { type?: string }).type;
          if (kind === 'SymbolicLink' || kind === 'Link') return false;
          const normalized = entryPath.replace(/\\/g, '/');
          if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) return false;
          const clean = normalized.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
          // An empty or `.` segment inside the path would skip the disk check below (keptPathOnDisk
          // answers only for a plain path) while tar still writes it, so such an entry is never written.
          if (!clean || clean.split('/').some((seg) => seg === '..' || seg === '.' || seg === '')) return false;
          if (isIgnoredPath(clean) || opts.keep?.has(clean)) return false;
          const keptOnDisk = keptPathOnDisk(destRoot, clean, opts.keep ?? NOTHING_KEPT, probe);
          if (keptOnDisk) {
            opts.onKeptCaseTwin?.(clean, keptOnDisk);
            return false;
          }
          if (kind === 'File' || kind === 'OldFile' || kind === 'ContiguousFile') {
            extracted.add(clean);
          }
          return true;
        },
      });
      return extracted;
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  } finally {
    clearTimeout(timer);
  }
}
