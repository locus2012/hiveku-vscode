/**
 * Live virtual document content providers backing:
 *   - `hiveku-remote:` — inline editor QuickDiff gutter bars and working-tree
 *     side-by-side diffs against Hiveku's current copy of a file.
 *   - `hiveku-vcs:` — branch comparison and pull-request file diffs.
 *
 * Both expose `onDidChange` so already-open editors and diff tabs update live
 * when branches switch, versions are saved, pulls land, or PRs merge.
 */

import * as vscode from 'vscode';
import * as api from './hivekuApi';
import type { HivekuMcpClient } from './mcpClient';
import { ACTIVE_BRANCH_SENTINEL, REMOTE_SCHEME, type ChangeKind } from './scm';
import { routeErrorOf } from './versions';

export const VCS_DIFF_SCHEME = 'hiveku-vcs';

const MAX_TRACKED_URIS = 500;
const DIFF_CACHE_MS = 60_000;

export interface ActiveScmLookup {
  readonly branch: string;
  getStatus(rel: string): ChangeKind | undefined;
}

export function vcsDiffUri(
  accountId: string,
  projectId: string,
  from: string,
  to: string,
  rel: string,
  side: 'base' | 'head',
): vscode.Uri {
  const q = new URLSearchParams({ account: accountId, project: projectId, from, to, path: rel, side });
  return vscode.Uri.from({
    scheme: VCS_DIFF_SCHEME,
    path: `/${side}/${rel}`,
    query: q.toString(),
  });
}

function trackUri(map: Map<string, vscode.Uri>, uri: vscode.Uri): void {
  const key = uri.toString();
  if (map.size >= MAX_TRACKED_URIS && !map.has(key)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, uri);
}

/**
 * True when Hiveku returned a genuine file-not-found 404 (as opposed to a
 * project-not-found 404 or a 500/network/auth failure).
 */
export function isRemoteFileNotFound(err: unknown): boolean {
  const route = routeErrorOf(err);
  if (!route || route.status !== 404) return false;
  return route.code === 'file_not_found' || /^File not found\b/i.test(route.message);
}

export class RemoteContentProvider implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.emitter.event;
  private readonly servedUris = new Map<string, vscode.Uri>();
  private readonly closeSub: vscode.Disposable | undefined;

  constructor(
    private readonly clientFor: (accountId: string) => Promise<HivekuMcpClient>,
    private readonly findScm: (accountId: string, projectId: string) => ActiveScmLookup | undefined,
  ) {
    this.closeSub = vscode.workspace.onDidCloseTextDocument?.((doc) => {
      if (doc.uri.scheme === REMOTE_SCHEME) this.servedUris.delete(doc.uri.toString());
    });
  }

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const q = new URLSearchParams(uri.query);
    const accountId = q.get('account') ?? '';
    const projectId = q.get('project') ?? '';
    const rel = q.get('path') ?? '';
    const rawBranch = q.get('branch') ?? '';
    const mode = q.get('mode') === 'quickdiff' ? 'quickdiff' : 'diff';

    const scm = this.findScm(accountId, projectId);
    let effectiveBranch: string | undefined;
    if (rawBranch === ACTIVE_BRANCH_SENTINEL) {
      if (!scm) {
        this.servedUris.delete(uri.toString());
        if (mode === 'quickdiff') throw vscode.FileSystemError.FileNotFound(uri);
        return '';
      }
      effectiveBranch = scm.branch;
    } else {
      effectiveBranch = rawBranch || undefined;
    }

    // Fast-path newly added files with zero network calls: empty original
    // content makes VS Code paint clean green added gutter bars immediately.
    if (
      scm &&
      rel &&
      scm.getStatus(rel) === 'added' &&
      (rawBranch === ACTIVE_BRANCH_SENTINEL || (effectiveBranch || 'main') === scm.branch)
    ) {
      trackUri(this.servedUris, uri);
      return '';
    }

    try {
      const client = await this.clientFor(accountId);
      const raw = await api.fileGetRaw(client, projectId, rel, effectiveBranch);
      if (raw.encoding === 'base64') {
        if (mode === 'quickdiff') {
          this.servedUris.delete(uri.toString());
          throw new Error('Binary file — text gutter diff not applicable');
        }
        trackUri(this.servedUris, uri);
        return '(binary file — no text diff)';
      }
      trackUri(this.servedUris, uri);
      return raw.content;
    } catch (err) {
      if (isRemoteFileNotFound(err)) {
        trackUri(this.servedUris, uri);
        return '';
      }
      if (mode === 'quickdiff') {
        this.servedUris.delete(uri.toString());
        throw err;
      }
      trackUri(this.servedUris, uri);
      return `Could not load Hiveku's copy of this file:\n${err instanceof Error ? err.message : String(err)}`;
    }
  }

  invalidateProject(accountId: string, projectId: string): void {
    for (const uri of [...this.servedUris.values()]) {
      const q = new URLSearchParams(uri.query);
      if (q.get('account') === accountId && q.get('project') === projectId) {
        this.emitter.fire(uri);
      }
    }
  }

  invalidatePath(accountId: string, projectId: string, rel: string): void {
    for (const uri of [...this.servedUris.values()]) {
      const q = new URLSearchParams(uri.query);
      if (q.get('account') === accountId && q.get('project') === projectId && q.get('path') === rel) {
        this.emitter.fire(uri);
      }
    }
  }

  invalidateAll(): void {
    for (const uri of [...this.servedUris.values()]) this.emitter.fire(uri);
  }

  dispose(): void {
    this.closeSub?.dispose();
    this.emitter.dispose();
    this.servedUris.clear();
  }
}

export class VcsDiffContentProvider implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.emitter.event;
  private readonly servedUris = new Map<string, vscode.Uri>();
  private readonly diffCache = new Map<string, { at: number; value: Promise<api.DiffFileResult> }>();
  private readonly closeSub: vscode.Disposable | undefined;

  constructor(private readonly clientFor: (accountId: string) => Promise<HivekuMcpClient>) {
    this.closeSub = vscode.workspace.onDidCloseTextDocument?.((doc) => {
      if (doc.uri.scheme === VCS_DIFF_SCHEME) this.servedUris.delete(doc.uri.toString());
    });
  }

  private cachedDiffFile(
    accountId: string,
    projectId: string,
    from: string,
    to: string,
    rel: string,
  ): Promise<api.DiffFileResult> {
    const now = Date.now();
    for (const [k, entry] of this.diffCache.entries()) {
      if (now - entry.at >= DIFF_CACHE_MS) this.diffCache.delete(k);
    }
    const key = [accountId, projectId, from, to, rel].join('\u0000');
    const hit = this.diffCache.get(key);
    if (hit && now - hit.at < DIFF_CACHE_MS) return hit.value;
    const value = (async () => {
      const client = await this.clientFor(accountId);
      return api.vcsDiffFile(client, projectId, from, to, rel);
    })();
    this.diffCache.set(key, { at: now, value });
    value.catch(() => {
      if (this.diffCache.get(key)?.value === value) this.diffCache.delete(key);
    });
    return value;
  }

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    trackUri(this.servedUris, uri);
    const q = new URLSearchParams(uri.query);
    const side = q.get('side') === 'head' ? 'head' : 'base';
    try {
      const res = await this.cachedDiffFile(
        q.get('account') ?? '',
        q.get('project') ?? '',
        q.get('from') ?? 'main',
        q.get('to') ?? '',
        q.get('path') ?? '',
      );
      return api.diffSideText(res[side]);
    } catch (err) {
      return `Could not load this side of the diff:\n${err instanceof Error ? err.message : String(err)}`;
    }
  }

  invalidate(accountId?: string, projectId?: string): void {
    if (!accountId || !projectId) {
      this.diffCache.clear();
      for (const uri of [...this.servedUris.values()]) this.emitter.fire(uri);
      return;
    }
    const prefix = `${accountId}\u0000${projectId}\u0000`;
    for (const k of [...this.diffCache.keys()]) {
      if (k.startsWith(prefix)) this.diffCache.delete(k);
    }
    for (const uri of [...this.servedUris.values()]) {
      const q = new URLSearchParams(uri.query);
      if (q.get('account') === accountId && q.get('project') === projectId) {
        this.emitter.fire(uri);
      }
    }
  }

  dispose(): void {
    this.closeSub?.dispose();
    this.emitter.dispose();
    this.diffCache.clear();
    this.servedUris.clear();
  }
}
