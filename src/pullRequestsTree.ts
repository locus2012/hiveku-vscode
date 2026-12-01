/**
 * Native Activity Bar TreeView: Hiveku Pull Requests (`hiveku.pullRequests`).
 *
 * Shows Open (expanded) and Closed (lazy on expand) pull requests with status,
 * conflict, and check icons directly from `project_vcs_pr_list` (zero N+1
 * `project_vcs_pr_get` calls). Expanding a PR lazily loads its details and
 * changed files; clicking any file opens a native side-by-side diff.
 */

import * as path from 'path';
import * as vscode from 'vscode';
import * as api from './hivekuApi';
import type { HivekuMcpClient } from './mcpClient';
import { checksChoice, mergeableNote, reviewChanges } from './reviewFlows';
import type { HivekuScm } from './scm';
import { loadFailureNode } from './tree';

export interface PrGroupNode {
  kind: 'group';
  scm: HivekuScm;
  status: 'open' | 'closed';
}

export interface PrNode {
  kind: 'pr';
  scm: HivekuScm;
  pr: api.PullRequest;
}

export interface PrInfoNode {
  kind: 'prInfo';
  id: string;
  label: string;
  description?: string;
  icon: string;
  color?: string;
  tooltip?: string;
  command?: vscode.Command;
}

export interface PrFileNode {
  kind: 'prFile';
  scm: HivekuScm;
  pr: api.PullRequest;
  entry: api.CompareEntry;
}

export interface PrMessageNode {
  kind: 'message';
  id?: string;
  label: string;
  icon?: string;
  tooltip?: string;
  command?: vscode.Command;
}

export type PrTreeNode = PrGroupNode | PrNode | PrInfoNode | PrFileNode | PrMessageNode;

function prIcon(pr: api.PullRequest): vscode.ThemeIcon {
  if (pr.status !== 'open') {
    return new vscode.ThemeIcon('git-pull-request-closed', new vscode.ThemeColor('charts.red'));
  }
  if (pr.is_draft) {
    return new vscode.ThemeIcon('git-pull-request-draft', new vscode.ThemeColor('descriptionForeground'));
  }
  if (pr.mergeable_state === 'conflicts') {
    return new vscode.ThemeIcon('warning', new vscode.ThemeColor('problemsWarningIcon.foreground'));
  }
  if (pr.checks?.state === 'failed') {
    return new vscode.ThemeIcon('error', new vscode.ThemeColor('problemsErrorIcon.foreground'));
  }
  if (pr.checks?.state === 'running') {
    return new vscode.ThemeIcon('sync~spin', new vscode.ThemeColor('charts.yellow'));
  }
  if (pr.checks?.state === 'passed') {
    return new vscode.ThemeIcon('pass', new vscode.ThemeColor('charts.green'));
  }
  return new vscode.ThemeIcon('git-pull-request', new vscode.ThemeColor('charts.green'));
}

function prContextValue(pr: api.PullRequest): string {
  if (pr.status !== 'open') return 'hivekuPrClosed';
  if (pr.mergeable_state === 'conflicts') return 'hivekuPrOpenConflicts';
  return 'hivekuPrOpen';
}

function prTooltip(pr: api.PullRequest): string {
  const lines: string[] = [
    `#${pr.number} ${pr.title}`,
    `${pr.source_branch} → ${pr.target_branch}${pr.is_draft ? ' (draft)' : ''}`,
  ];
  if (pr.author_name) lines.push(`Author: ${pr.author_name}`);
  if (typeof pr.comment_count === 'number' && pr.comment_count > 0) {
    lines.push(`${pr.comment_count} ${pr.comment_count === 1 ? 'comment' : 'comments'}`);
  }
  if (pr.mergeable_state === 'conflicts') lines.push('Has merge conflicts with target branch');
  if (pr.review_status?.required) {
    lines.push(pr.review_status.ready === false ? 'Needs approval in Hiveku' : 'Approved');
  }
  if (pr.checks) {
    lines.push(`Checks: ${pr.checks.state}`);
  }
  if (pr.created_at) lines.push(`Created: ${new Date(pr.created_at).toLocaleString()}`);
  lines.push('Expand to inspect status, checks, and changed files');
  return lines.join('\n');
}

function prFileIcon(status: api.CompareEntry['status']): vscode.ThemeIcon {
  if (status === 'added') {
    return new vscode.ThemeIcon('diff-added', new vscode.ThemeColor('gitDecoration.addedResourceForeground'));
  }
  if (status === 'removed') {
    return new vscode.ThemeIcon('diff-removed', new vscode.ThemeColor('gitDecoration.deletedResourceForeground'));
  }
  return new vscode.ThemeIcon('diff-modified', new vscode.ThemeColor('gitDecoration.modifiedResourceForeground'));
}

function stripCodiconPrefix(label: string): { icon: string; text: string } {
  const m = /^\$\(([^)]+)\)\s*(.*)$/.exec(label);
  if (m) return { icon: m[1], text: m[2] };
  return { icon: 'info', text: label };
}

export class PullRequestsTreeProvider implements vscode.TreeDataProvider<PrTreeNode>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<PrTreeNode | undefined | void>();
  readonly onDidChangeTreeData = this.emitter.event;
  private readonly listCache = new Map<string, Promise<api.PullRequest[]>>();
  private readonly detailCache = new Map<string, Promise<api.PullRequestDetail>>();
  private view: vscode.TreeView<PrTreeNode> | undefined;

  constructor(
    private readonly activeScm: () => HivekuScm | undefined,
    private readonly clientFor: (accountId: string) => Promise<HivekuMcpClient>,
    private readonly getScmCount: () => number,
  ) {}

  bindView(view: vscode.TreeView<PrTreeNode>): void {
    this.view = view;
    this.updateViewDescription();
  }

  refresh(): void {
    this.listCache.clear();
    this.detailCache.clear();
    this.updateViewDescription();
    this.emitter.fire();
  }

  /** Re-render for a different active project in a multi-root workspace without discarding caches. */
  notifyActiveProjectChanged(): void {
    this.updateViewDescription();
    this.emitter.fire();
  }

  invalidateDetail(accountId: string, projectId: string, prNumber: number): void {
    this.detailCache.delete(`${accountId}::${projectId}::${prNumber}`);
    this.emitter.fire();
  }

  private updateViewDescription(): void {
    if (!this.view) return;
    const scm = this.activeScm();
    if (!scm) {
      this.view.description = undefined;
      return;
    }
    this.view.description = this.getScmCount() > 1 ? scm.link.project_name : undefined;
  }

  private getList(scm: HivekuScm, status: 'open' | 'closed'): Promise<api.PullRequest[]> {
    const key = `${scm.link.account_id}::${scm.link.project_id}::${status}`;
    let p = this.listCache.get(key);
    if (!p) {
      const pending = this.clientFor(scm.link.account_id)
        .then((client) => api.vcsPrList(client, scm.link.project_id, status))
        .catch((err) => {
          if (this.listCache.get(key) === pending) this.listCache.delete(key);
          throw err;
        });
      p = pending;
      this.listCache.set(key, p);
    }
    return p;
  }

  private getDetail(scm: HivekuScm, prNumber: number): Promise<api.PullRequestDetail> {
    const key = `${scm.link.account_id}::${scm.link.project_id}::${prNumber}`;
    let p = this.detailCache.get(key);
    if (!p) {
      const pending = this.clientFor(scm.link.account_id)
        .then((client) => api.vcsPrGet(client, scm.link.project_id, prNumber))
        .catch((err) => {
          if (this.detailCache.get(key) === pending) this.detailCache.delete(key);
          throw err;
        });
      p = pending;
      this.detailCache.set(key, p);
    }
    return p;
  }

  getTreeItem(node: PrTreeNode): vscode.TreeItem {
    switch (node.kind) {
      case 'group': {
        const isOpen = node.status === 'open';
        const item = new vscode.TreeItem(
          isOpen ? 'Open' : 'Closed',
          isOpen ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed,
        );
        item.id = `pr-group:${node.scm.link.project_id}:${node.status}`;
        item.iconPath = new vscode.ThemeIcon(isOpen ? 'git-pull-request' : 'git-pull-request-closed');
        return item;
      }
      case 'pr': {
        const item = new vscode.TreeItem(
          `#${node.pr.number} ${node.pr.title}`,
          vscode.TreeItemCollapsibleState.Collapsed,
        );
        item.id = `pr:${node.scm.link.project_id}:${node.pr.number}`;
        item.description = `${node.pr.source_branch} → ${node.pr.target_branch}${node.pr.is_draft ? ' · draft' : ''}`;
        item.iconPath = prIcon(node.pr);
        item.contextValue = prContextValue(node.pr);
        item.tooltip = prTooltip(node.pr);
        return item;
      }
      case 'prInfo': {
        const item = new vscode.TreeItem(node.label, vscode.TreeItemCollapsibleState.None);
        item.id = node.id;
        if (node.description) item.description = node.description;
        item.iconPath = node.color
          ? new vscode.ThemeIcon(node.icon, new vscode.ThemeColor(node.color))
          : new vscode.ThemeIcon(node.icon);
        if (node.tooltip) item.tooltip = node.tooltip;
        if (node.command) item.command = node.command;
        return item;
      }
      case 'prFile': {
        const base = path.posix.basename(node.entry.path);
        const dir = path.posix.dirname(node.entry.path);
        const letter = node.entry.status === 'added' ? 'A' : node.entry.status === 'removed' ? 'D' : 'M';
        const item = new vscode.TreeItem(base, vscode.TreeItemCollapsibleState.None);
        item.id = `pr-file:${node.scm.link.project_id}:${node.pr.number}:${node.entry.path}`;
        item.description = dir && dir !== '.' ? `${dir} · ${letter}` : letter;
        item.iconPath = prFileIcon(node.entry.status);
        item.tooltip = `${node.entry.path} (${node.entry.status}: ${node.pr.target_branch} ↔ ${node.pr.source_branch})`;
        item.command = {
          command: 'hiveku.openVcsFileDiff',
          title: 'Open Diff',
          arguments: [{ scm: node.scm, from: node.pr.target_branch, to: node.pr.source_branch, entry: node.entry }],
        };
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

  async getChildren(node?: PrTreeNode): Promise<PrTreeNode[]> {
    const scm = this.activeScm();
    if (!scm) return [];

    if (!node) {
      this.updateViewDescription();
      return [
        { kind: 'group', scm, status: 'open' },
        { kind: 'group', scm, status: 'closed' },
      ];
    }

    if (node.kind === 'group') {
      try {
        const prs = await this.getList(node.scm, node.status);
        if (prs.length === 0) {
          return [
            {
              kind: 'message',
              id: `pr-empty:${node.scm.link.project_id}:${node.status}`,
              label: node.status === 'open' ? 'No open pull requests' : 'No closed pull requests',
            },
          ];
        }
        return prs.map((pr) => ({ kind: 'pr', scm: node.scm, pr }));
      } catch (err) {
        return [
          loadFailureNode(`Could not load ${node.status} pull requests`, err, {
            accountId: node.scm.link.account_id,
            label: node.scm.link.account_label || node.scm.link.account_id,
          }),
        ];
      }
    }

    if (node.kind === 'pr') {
      try {
        const detail = await this.getDetail(node.scm, node.pr.number);
        const fresh = detail.pr ?? node.pr;
        const rows: PrTreeNode[] = [];
        const prNodeRef: PrNode = { kind: 'pr', scm: node.scm, pr: fresh };

        // 1. Conflict / draft / approval status row
        const conflictNote = mergeableNote(detail.mergeable, fresh.target_branch);
        const rs = detail.review_status ?? fresh.review_status;
        if (fresh.status === 'open' && (detail.mergeable?.state === 'conflicts' || fresh.mergeable_state === 'conflicts')) {
          rows.push({
            kind: 'prInfo',
            id: `pr-status:${node.scm.link.project_id}:${fresh.number}`,
            label: conflictNote || `Conflicts with ${fresh.target_branch}`,
            description: 'click to resolve',
            icon: 'warning',
            color: 'problemsWarningIcon.foreground',
            command: { command: 'hiveku.prResolveItem', title: 'Resolve Conflicts', arguments: [prNodeRef] },
          });
        } else if (fresh.status === 'open' && fresh.is_draft) {
          rows.push({
            kind: 'prInfo',
            id: `pr-status:${node.scm.link.project_id}:${fresh.number}`,
            label: 'Draft pull request',
            description: 'mark ready in Hiveku',
            icon: 'git-pull-request-draft',
            command: { command: 'hiveku.prOpenExternalItem', title: 'Open in Hiveku', arguments: [prNodeRef] },
          });
        } else if (fresh.status === 'open' && rs?.required) {
          if (rs.ready === false) {
            rows.push({
              kind: 'prInfo',
              id: `pr-status:${node.scm.link.project_id}:${fresh.number}`,
              label: 'Needs approval in Hiveku',
              description: 'open review',
              icon: 'clock',
              color: 'charts.yellow',
              command: { command: 'hiveku.prOpenExternalItem', title: 'Open in Hiveku', arguments: [prNodeRef] },
            });
          } else if (rs.approved) {
            rows.push({
              kind: 'prInfo',
              id: `pr-status:${node.scm.link.project_id}:${fresh.number}`,
              label: 'Approved',
              icon: 'pass',
              color: 'charts.green',
              command: { command: 'hiveku.prOpenExternalItem', title: 'Open in Hiveku', arguments: [prNodeRef] },
            });
          }
        }

        // 2. Checks row (when open and checks present)
        const checks = fresh.status === 'open' ? checksChoice(detail.checks) : null;
        if (checks && detail.checks) {
          const parsed = stripCodiconPrefix(checks.label);
          const color =
            detail.checks.state === 'failed'
              ? 'problemsErrorIcon.foreground'
              : detail.checks.state === 'running'
                ? 'charts.yellow'
                : 'charts.green';
          rows.push({
            kind: 'prInfo',
            id: `pr-checks:${node.scm.link.project_id}:${fresh.number}`,
            label: parsed.text,
            description: checks.description,
            icon: parsed.icon,
            color,
            command: {
              command: 'hiveku.prShowChecks',
              title: 'Show Checks',
              arguments: [{ scm: node.scm, pr: fresh, checks: detail.checks }],
            },
          });
        }

        // 3. Open in Hiveku link
        rows.push({
          kind: 'prInfo',
          id: `pr-link:${node.scm.link.project_id}:${fresh.number}`,
          label: 'Open in Hiveku',
          description: 'comments, reviews & approval',
          icon: 'link-external',
          command: { command: 'hiveku.prOpenExternalItem', title: 'Open in Hiveku', arguments: [prNodeRef] },
        });

        // 4. Changed files
        const changes = reviewChanges(detail);
        if (!changes) {
          const errNote = detail.changes_error ?? detail.diff_error;
          rows.push({
            kind: 'message',
            id: `pr-diff-err:${node.scm.link.project_id}:${fresh.number}`,
            label: errNote ? `Diff unavailable: ${errNote}` : 'Diff unavailable',
            icon: 'warning',
          });
        } else if (changes.entries.length === 0) {
          rows.push({
            kind: 'message',
            id: `pr-no-files:${node.scm.link.project_id}:${fresh.number}`,
            label: 'No changed files',
          });
        } else {
          for (const entry of changes.entries) {
            rows.push({ kind: 'prFile', scm: node.scm, pr: fresh, entry });
          }
        }
        return rows;
      } catch (err) {
        return [
          loadFailureNode(`Could not load PR #${node.pr.number}`, err, {
            accountId: node.scm.link.account_id,
            label: node.scm.link.account_label || node.scm.link.account_id,
          }),
        ];
      }
    }

    return [];
  }

  dispose(): void {
    this.emitter.dispose();
    this.listCache.clear();
    this.detailCache.clear();
  }
}
