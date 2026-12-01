/**
 * Native Activity Bar TreeView: Hiveku History (`hiveku.history`).
 *
 * Shows the checked-out branch's saved versions with pagination ("Show older
 * versions…") and an inline "Go Back to This Version" action on restorable rows.
 */

import * as vscode from 'vscode';
import type { HivekuMcpClient } from './mcpClient';
import type { HivekuScm } from './scm';
import { loadFailureNode } from './tree';
import { branchLabel, sourceLabel, versionHistoryPage, type VersionEntry } from './versions';

export interface VersionNode {
  kind: 'version';
  scm: HivekuScm;
  entry: VersionEntry;
  isHead: boolean;
}

export interface LoadMoreHistoryNode {
  kind: 'loadMore';
  scm: HivekuScm;
  cacheKey: string;
}

export interface HistoryMessageNode {
  kind: 'message';
  id?: string;
  label: string;
  icon?: string;
  tooltip?: string;
  command?: vscode.Command;
}

export type HistoryTreeNode = VersionNode | LoadMoreHistoryNode | HistoryMessageNode;

interface CachedHistory {
  entries: VersionEntry[];
  nextBefore: string | null;
}

const HISTORY_VIEW_PAGE = 50;

export function relativeTime(iso: string | undefined, nowMs = Date.now()): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '';
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  if (diffDays <= 14) return `${diffDays}d ago`;
  return new Date(ts).toLocaleDateString();
}

function versionIcon(entry: VersionEntry, isHead: boolean): vscode.ThemeIcon {
  if (isHead) return new vscode.ThemeIcon('git-commit', new vscode.ThemeColor('charts.green'));
  if (entry.source === 'rollback') return new vscode.ThemeIcon('discard');
  if (entry.source === 'merge') return new vscode.ThemeIcon('git-merge');
  return new vscode.ThemeIcon('git-commit');
}

function versionTooltip(entry: VersionEntry, isHead: boolean): string {
  const name = (entry.message ?? '').trim() || 'Untitled version';
  const who = entry.saved_by?.trim() || sourceLabel(entry.source);
  const lines: string[] = [isHead ? `${name} (current)` : name];
  if (who) lines.push(`Saved by: ${who}`);
  if (entry.created_at) lines.push(`Date: ${new Date(entry.created_at).toLocaleString()}`);
  if (entry.changes) {
    lines.push(`Changes: +${entry.changes.added} ~${entry.changes.modified} -${entry.changes.removed}`);
    if (Array.isArray(entry.changes.sample) && entry.changes.sample.length > 0) {
      lines.push(`Files: ${entry.changes.sample.slice(0, 5).join(', ')}`);
    }
  } else if (typeof entry.files_committed === 'number' || typeof entry.files_deleted === 'number') {
    lines.push(`Changes: ${entry.files_committed ?? 0} changed, ${entry.files_deleted ?? 0} deleted`);
  }
  if (Array.isArray(entry.live_on) && entry.live_on.length > 0) {
    lines.push(`Live on: ${entry.live_on.join(', ')}`);
  }
  if (entry.restorable === false) {
    lines.push(entry.restore_blocked_reason || 'Can only be restored from Project history in Hiveku');
  }
  return lines.join('\n');
}

export class HistoryTreeProvider implements vscode.TreeDataProvider<HistoryTreeNode>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<HistoryTreeNode | undefined | void>();
  readonly onDidChangeTreeData = this.emitter.event;
  private readonly cache = new Map<string, CachedHistory>();
  private readonly inFlight = new Map<string, Promise<CachedHistory>>();
  private gen = 0;
  private view: vscode.TreeView<HistoryTreeNode> | undefined;

  constructor(
    private readonly activeScm: () => HivekuScm | undefined,
    private readonly clientFor: (accountId: string) => Promise<HivekuMcpClient>,
    private readonly getScmCount: () => number,
    private readonly headCommitFor: (scm: HivekuScm) => string | null | undefined,
  ) {}

  bindView(view: vscode.TreeView<HistoryTreeNode>): void {
    this.view = view;
    this.updateViewDescription();
  }

  refresh(): void {
    this.gen++;
    this.cache.clear();
    this.inFlight.clear();
    this.updateViewDescription();
    this.emitter.fire();
  }

  /** Re-render for a different active project in a multi-root workspace without discarding caches. */
  notifyActiveProjectChanged(): void {
    this.updateViewDescription();
    this.emitter.fire();
  }

  private updateViewDescription(): void {
    if (!this.view) return;
    const scm = this.activeScm();
    if (!scm) {
      this.view.description = undefined;
      return;
    }
    const label = branchLabel(scm.branch);
    this.view.description = this.getScmCount() > 1 ? `${scm.link.project_name} · ${label}` : label;
  }

  private cacheKeyFor(scm: HivekuScm): string {
    return `${scm.link.account_id}::${scm.link.project_id}::${scm.branch}`;
  }

  private async ensureFirstPage(scm: HivekuScm): Promise<CachedHistory> {
    const key = this.cacheKeyFor(scm);
    const hit = this.cache.get(key);
    if (hit) return hit;
    let pending = this.inFlight.get(key);
    if (!pending) {
      const requestGen = this.gen;
      const run = (async () => {
        const client = await this.clientFor(scm.link.account_id);
        const page = await versionHistoryPage(client, scm.link.project_id, scm.branch, { limit: HISTORY_VIEW_PAGE });
        const result: CachedHistory = { entries: page.entries, nextBefore: page.nextBefore };
        if (this.gen === requestGen) {
          this.cache.set(key, result);
        }
        return result;
      })().finally(() => {
        if (this.inFlight.get(key) === run) this.inFlight.delete(key);
      });
      pending = run;
      this.inFlight.set(key, pending);
    }
    return pending;
  }

  async loadMore(node?: LoadMoreHistoryNode): Promise<void> {
    const scm = node?.scm ?? this.activeScm();
    if (!scm) return;
    const liveKey = this.cacheKeyFor(scm);
    const key = node?.cacheKey ?? liveKey;
    // Ignore clicks from a stale "Show older versions…" row after switching branches.
    if (key !== liveKey) return;
    const current = this.cache.get(key);
    if (!current || !current.nextBefore || this.inFlight.has(key)) return;
    const before = current.nextBefore;
    const requestGen = this.gen;
    const run = (async () => {
      const client = await this.clientFor(scm.link.account_id);
      const page = await versionHistoryPage(client, scm.link.project_id, scm.branch, {
        limit: HISTORY_VIEW_PAGE,
        before,
      });
      const seen = new Set(current.entries.map((e) => e.id));
      const merged = [...current.entries, ...page.entries.filter((e) => !seen.has(e.id))];
      const next: CachedHistory = { entries: merged, nextBefore: page.nextBefore };
      if (this.gen === requestGen) {
        this.cache.set(key, next);
      }
      return next;
    })().finally(() => {
      if (this.inFlight.get(key) === run) this.inFlight.delete(key);
    });
    this.inFlight.set(key, run);
    await run;
    if (this.gen === requestGen) {
      this.emitter.fire();
    }
  }

  getTreeItem(node: HistoryTreeNode): vscode.TreeItem {
    switch (node.kind) {
      case 'version': {
        const label = (node.entry.message ?? '').trim() || 'Untitled version';
        const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
        item.id = `version:${node.scm.link.project_id}:${node.scm.branch}:${node.entry.id}`;
        const who = node.entry.saved_by?.trim() || sourceLabel(node.entry.source);
        const when = relativeTime(node.entry.created_at);
        const liveTag =
          Array.isArray(node.entry.live_on) && node.entry.live_on.length > 0
            ? `live: ${node.entry.live_on.join(', ')}`
            : '';
        item.description = [node.isHead ? 'current' : '', who, when, liveTag].filter(Boolean).join(' · ');
        item.iconPath = versionIcon(node.entry, node.isHead);
        item.tooltip = versionTooltip(node.entry, node.isHead);
        item.contextValue = node.isHead
          ? 'hivekuVersionCurrent'
          : node.entry.restorable === false
            ? 'hivekuVersionUnrestorable'
            : 'hivekuVersionRestorable';
        return item;
      }
      case 'loadMore': {
        const item = new vscode.TreeItem('Show older versions…', vscode.TreeItemCollapsibleState.None);
        item.id = `version-more:${node.cacheKey}`;
        item.iconPath = new vscode.ThemeIcon('history');
        item.command = { command: 'hiveku.historyLoadMore', title: 'Show Older Versions', arguments: [node] };
        return item;
      }
      case 'message': {
        const item = new vscode.TreeItem(node.label, vscode.TreeItemCollapsibleState.None);
        if (node.id) item.id = node.id;
        item.iconPath = new vscode.ThemeIcon(node.icon ?? 'info');
        if (node.tooltip) item.tooltip = node.tooltip;
        if (node.command) item.command = node.command;
        return item;
      }
    }
  }

  async getChildren(node?: HistoryTreeNode): Promise<HistoryTreeNode[]> {
    if (node) return [];
    const scm = this.activeScm();
    if (!scm) return [];
    this.updateViewDescription();

    try {
      const key = this.cacheKeyFor(scm);
      const data = await this.ensureFirstPage(scm);
      const own = data.entries.filter((e) => !e.branch_name || e.branch_name === scm.branch);
      if (own.length === 0) {
        return [{ kind: 'message', id: `history-empty:${key}`, label: 'No saved versions yet' }];
      }
      const head = this.headCommitFor(scm);
      const rows: HistoryTreeNode[] = own.map((entry, idx) => ({
        kind: 'version',
        scm,
        entry,
        isHead: head ? entry.id === head : idx === 0,
      }));
      if (data.nextBefore) {
        rows.push({ kind: 'loadMore', scm, cacheKey: key });
      }
      return rows;
    } catch (err) {
      return [
        loadFailureNode('Could not load version history', err, {
          accountId: scm.link.account_id,
          label: scm.link.account_label || scm.link.account_id,
        }),
      ];
    }
  }

  dispose(): void {
    this.emitter.dispose();
    this.cache.clear();
    this.inFlight.clear();
  }
}
