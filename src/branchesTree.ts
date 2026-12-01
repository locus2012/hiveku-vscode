/**
 * Native Activity Bar TreeView: Hiveku Branches (`hiveku.branches`).
 *
 * Lists the open site project's branches with ahead/behind & vs-main counts.
 * Expanding any non-current branch lazily fetches `project_vcs_compare` once
 * and shows changed files; clicking any file opens a native side-by-side diff.
 */

import * as path from 'path';
import * as vscode from 'vscode';
import * as api from './hivekuApi';
import type { HivekuMcpClient } from './mcpClient';
import type { HivekuScm } from './scm';
import { loadFailureNode } from './tree';

export interface BranchNode {
  kind: 'branch';
  scm: HivekuScm;
  branch: api.BranchRef;
  isCurrent: boolean;
}

export interface CompareFileNode {
  kind: 'compareFile';
  scm: HivekuScm;
  from: string;
  to: string;
  entry: api.CompareEntry;
}

export interface BranchMessageNode {
  kind: 'message';
  id?: string;
  label: string;
  icon?: string;
  tooltip?: string;
  command?: vscode.Command;
}

export type BranchTreeNode = BranchNode | CompareFileNode | BranchMessageNode;

function branchDescription(branch: api.BranchRef, isCurrent: boolean): string {
  const parts: string[] = [];
  if (isCurrent) parts.push('current');
  if (branch.is_default || branch.branch_name === 'main') parts.push('default');
  if (!isCurrent) {
    const ab: string[] = [];
    if (typeof branch.ahead === 'number' && branch.ahead > 0) ab.push(`↑${branch.ahead}`);
    if (typeof branch.behind === 'number' && branch.behind > 0) ab.push(`↓${branch.behind}`);
    if (ab.length > 0) {
      parts.push(ab.join(' '));
    } else if (branch.vs_main) {
      if (branch.vs_main.state === 'has_changes') {
        const n = branch.vs_main.unmerged_files ?? branch.vs_main.total_diff_files;
        if (typeof n === 'number' && n > 0) parts.push(`${n} ${n === 1 ? 'file' : 'files'}`);
      } else if (branch.vs_main.state === 'matches_main') {
        parts.push('in sync');
      }
    }
  }
  if (branch.uncommitted) parts.push('uncommitted');
  return parts.join(' · ');
}

function branchTooltip(branch: api.BranchRef, isCurrent: boolean): string {
  const lines: string[] = [
    `${branch.branch_name}${isCurrent ? ' (checked out)' : ''}${branch.is_default ? ' — default' : ''}`,
  ];
  if (branch.description) lines.push(branch.description);
  const against = branch.behind_branch || 'main';
  if (typeof branch.ahead === 'number' || typeof branch.behind === 'number') {
    const bits: string[] = [];
    if (typeof branch.ahead === 'number') bits.push(`${branch.ahead} ahead`);
    if (typeof branch.behind === 'number') bits.push(`${branch.behind} behind`);
    lines.push(`vs ${against}: ${bits.join(', ')}`);
  }
  if (branch.vs_main && (branch.vs_main.added || branch.vs_main.modified || branch.vs_main.removed)) {
    const a = branch.vs_main.added ?? 0;
    const m = branch.vs_main.modified ?? 0;
    const r = branch.vs_main.removed ?? 0;
    lines.push(`Changes vs ${branch.vs_main.compared_to || 'main'}: +${a} ~${m} -${r}`);
  }
  if (branch.uncommitted) lines.push('Has uncommitted changes on Hiveku');
  if (branch.last_edited_by?.name) lines.push(`Last edited by: ${branch.last_edited_by.name}`);
  if (branch.updated_at) lines.push(`Updated: ${new Date(branch.updated_at).toLocaleString()}`);
  if (!isCurrent) lines.push('Expand to view changed files vs current branch');
  return lines.join('\n');
}

function compareFileIcon(status: api.CompareEntry['status']): vscode.ThemeIcon {
  if (status === 'added') {
    return new vscode.ThemeIcon('diff-added', new vscode.ThemeColor('gitDecoration.addedResourceForeground'));
  }
  if (status === 'removed') {
    return new vscode.ThemeIcon('diff-removed', new vscode.ThemeColor('gitDecoration.deletedResourceForeground'));
  }
  return new vscode.ThemeIcon('diff-modified', new vscode.ThemeColor('gitDecoration.modifiedResourceForeground'));
}

export class BranchesTreeProvider implements vscode.TreeDataProvider<BranchTreeNode>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<BranchTreeNode | undefined | void>();
  readonly onDidChangeTreeData = this.emitter.event;
  private readonly branchesCache = new Map<string, Promise<api.BranchRef[]>>();
  private readonly compareCache = new Map<string, Promise<api.CompareResult>>();
  private view: vscode.TreeView<BranchTreeNode> | undefined;

  constructor(
    private readonly activeScm: () => HivekuScm | undefined,
    private readonly clientFor: (accountId: string) => Promise<HivekuMcpClient>,
    private readonly getScmCount: () => number,
  ) {}

  bindView(view: vscode.TreeView<BranchTreeNode>): void {
    this.view = view;
    this.updateViewDescription();
  }

  refresh(): void {
    this.branchesCache.clear();
    this.compareCache.clear();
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
    this.view.description = this.getScmCount() > 1 ? `${scm.link.project_name} · ${scm.branch}` : scm.branch;
  }

  private getBranches(scm: HivekuScm): Promise<api.BranchRef[]> {
    const key = `${scm.link.account_id}::${scm.link.project_id}`;
    let p = this.branchesCache.get(key);
    if (!p) {
      const pending = this.clientFor(scm.link.account_id)
        .then((client) => api.vcsBranches(client, scm.link.project_id))
        .catch((err) => {
          if (this.branchesCache.get(key) === pending) this.branchesCache.delete(key);
          throw err;
        });
      p = pending;
      this.branchesCache.set(key, p);
    }
    return p;
  }

  private getCompare(scm: HivekuScm, from: string, to: string): Promise<api.CompareResult> {
    const key = `${scm.link.account_id}::${scm.link.project_id}::${from}::${to}`;
    let p = this.compareCache.get(key);
    if (!p) {
      const pending = this.clientFor(scm.link.account_id)
        .then((client) => api.vcsCompare(client, scm.link.project_id, from, to))
        .catch((err) => {
          if (this.compareCache.get(key) === pending) this.compareCache.delete(key);
          throw err;
        });
      p = pending;
      this.compareCache.set(key, p);
    }
    return p;
  }

  getTreeItem(node: BranchTreeNode): vscode.TreeItem {
    switch (node.kind) {
      case 'branch': {
        const isDefault = node.branch.is_default || node.branch.branch_name === 'main';
        const item = new vscode.TreeItem(
          node.branch.branch_name,
          node.isCurrent ? vscode.TreeItemCollapsibleState.None : vscode.TreeItemCollapsibleState.Collapsed,
        );
        // Include active branch in ID so switching branches never carries stale expanded state.
        item.id = `branch:${node.scm.link.project_id}:${node.scm.branch}:${node.branch.branch_name}`;
        item.description = branchDescription(node.branch, node.isCurrent);
        item.tooltip = branchTooltip(node.branch, node.isCurrent);
        item.iconPath = node.isCurrent
          ? new vscode.ThemeIcon('check', new vscode.ThemeColor('charts.green'))
          : new vscode.ThemeIcon('git-branch');
        item.contextValue = node.isCurrent
          ? isDefault
            ? 'hivekuBranchCurrentDefault'
            : 'hivekuBranchCurrent'
          : isDefault
            ? 'hivekuBranchDefault'
            : 'hivekuBranch';
        return item;
      }
      case 'compareFile': {
        const base = path.posix.basename(node.entry.path);
        const dir = path.posix.dirname(node.entry.path);
        const letter = node.entry.status === 'added' ? 'A' : node.entry.status === 'removed' ? 'D' : 'M';
        const item = new vscode.TreeItem(base, vscode.TreeItemCollapsibleState.None);
        item.id = `branch-file:${node.scm.link.project_id}:${node.from}:${node.to}:${node.entry.path}`;
        item.description = dir && dir !== '.' ? `${dir} · ${letter}` : letter;
        item.iconPath = compareFileIcon(node.entry.status);
        item.tooltip = `${node.entry.path} (${node.entry.status}: ${node.from} ↔ ${node.to})`;
        item.command = {
          command: 'hiveku.openVcsFileDiff',
          title: 'Open Diff',
          arguments: [{ scm: node.scm, from: node.from, to: node.to, entry: node.entry }],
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

  async getChildren(node?: BranchTreeNode): Promise<BranchTreeNode[]> {
    const scm = this.activeScm();
    if (!scm) return [];

    if (!node) {
      this.updateViewDescription();
      try {
        const branches = await this.getBranches(scm);
        if (branches.length === 0) {
          return [{ kind: 'message', id: 'branch:empty', label: 'No branches found' }];
        }
        const sorted = [...branches].sort((a, b) => {
          const aDef = a.is_default || a.branch_name === 'main';
          const bDef = b.is_default || b.branch_name === 'main';
          if (aDef !== bDef) return aDef ? -1 : 1;
          return a.branch_name.localeCompare(b.branch_name);
        });
        return sorted.map((branch) => ({
          kind: 'branch',
          scm,
          branch,
          isCurrent: branch.branch_name === scm.branch,
        }));
      } catch (err) {
        return [
          loadFailureNode('Could not load branches', err, {
            accountId: scm.link.account_id,
            label: scm.link.account_label || scm.link.account_id,
          }),
        ];
      }
    }

    if (node.kind === 'branch' && !node.isCurrent) {
      const from = node.scm.branch;
      const to = node.branch.branch_name;
      try {
        const cmp = await this.getCompare(node.scm, from, to);
        if (!cmp.entries || cmp.entries.length === 0) {
          return [
            {
              kind: 'message',
              id: `branch-empty:${node.scm.link.project_id}:${from}:${to}`,
              label: `No differences vs ${from}`,
            },
          ];
        }
        return cmp.entries.map((entry) => ({
          kind: 'compareFile',
          scm: node.scm,
          from,
          to,
          entry,
        }));
      } catch (err) {
        return [
          loadFailureNode('Could not compare branch', err, {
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
    this.branchesCache.clear();
    this.compareCache.clear();
  }
}
