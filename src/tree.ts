/**
 * Activity-bar tree — Hiveku Projects.
 *
 *   Account
 *   └─ acme-site (nextjs)       ← click to open (if already in ~/.hiveku/accounts/) or download
 *
 * Focused solely on coding site projects: shows connected accounts and their
 * code projects (external non-code sites are filtered out).
 */

import * as os from 'os';
import * as vscode from 'vscode';
import { AccountStore, type AccountRecord } from './accounts';
import {
  findDesktopVolumeRecord,
  findExistingAccountFolder,
  findLinkedSiteFolder,
  managedAccountsRoot,
} from './accountBinding';
import { HivekuMcpClient, isCoreEdgeRefusal } from './mcpClient';
import * as api from './hivekuApi';
import { isExternalProject } from './projectKind';

interface AccountNode {
  kind: 'account';
  record: AccountRecord;
  expanded: boolean;
}

export interface ProjectNode {
  kind: 'project';
  record: AccountRecord;
  project: api.SiteSummary;
  localFolder?: string;
  localBranch?: string;
  lockedVolume?: boolean;
}

interface MessageNode {
  kind: 'message';
  id?: string;
  label: string;
  command?: { command: string; title: string; arguments?: unknown[] };
  icon?: string;
  tooltip?: string;
}

export type HivekuNode = AccountNode | ProjectNode | MessageNode;

/**
 * Turn a failed load into a message node. An auth failure (the stored key was
 * revoked/rotated/deactivated) becomes a one-click "reconnect" instead of a
 * cryptic "MCP HTTP 401". A refusal from the web edge in front of Hiveku never
 * does, whatever its status: it never reached Hiveku, so it says nothing about
 * the key (mcpClient.ts isCoreEdgeRefusal, HK-847).
 */
export function loadFailureNode(what: string, err: unknown, record: AccountRecord): MessageNode {
  const msg = err instanceof Error ? err.message : String(err);
  const isAuth = !isCoreEdgeRefusal(err) && (/\b401\b/.test(msg) || /invalid or inactive api key|unauthor/i.test(msg));
  if (isAuth) {
    return {
      kind: 'message',
      label: `Key expired for ${record.label} - click to reconnect`,
      icon: 'warning',
      command: { command: 'hiveku.connect', title: 'Reconnect Hiveku', arguments: [record] },
      tooltip: `Hiveku rejected this account's stored key (revoked or rotated). Reconnect to mint a fresh one.\n\n${msg}`,
    };
  }
  return { kind: 'message', label: `${what}: ${msg}` };
}

export class HivekuTreeProvider implements vscode.TreeDataProvider<HivekuNode> {
  private readonly emitter = new vscode.EventEmitter<HivekuNode | undefined | void>();
  readonly onDidChangeTreeData = this.emitter.event;

  private readonly sitesCache = new Map<string, Promise<api.SiteSummary[]>>();
  private accountFilter = '';

  constructor(
    private readonly accounts: AccountStore,
    private readonly clientFor: (accountId: string) => Promise<HivekuMcpClient>,
  ) {}

  refresh(): void {
    this.sitesCache.clear();
    this.emitter.fire();
  }

  get accountFilterValue(): string {
    return this.accountFilter;
  }

  setAccountFilter(q: string): void {
    this.accountFilter = q.trim();
    void vscode.commands.executeCommand('setContext', 'hiveku.accountFilterActive', !!this.accountFilter);
    this.emitter.fire();
  }

  private getSites(accountId: string): Promise<api.SiteSummary[]> {
    let p = this.sitesCache.get(accountId);
    if (!p) {
      p = this.clientFor(accountId)
        .then((client) => api.sitesList(client))
        .catch((err) => {
          this.sitesCache.delete(accountId);
          throw err;
        });
      this.sitesCache.set(accountId, p);
    }
    return p;
  }

  getTreeItem(node: HivekuNode): vscode.TreeItem {
    switch (node.kind) {
      case 'account': {
        const item = new vscode.TreeItem(
          node.record.label,
          node.expanded ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed,
        );
        item.id = `account:${node.record.accountId}`;
        item.contextValue = 'hivekuAccount';
        item.iconPath = new vscode.ThemeIcon('organization');
        item.tooltip = `${node.record.label} (${node.record.accountId})`;
        return item;
      }
      case 'project': {
        const name = node.project.name || node.project.slug || node.project.id;
        const item = new vscode.TreeItem(name, vscode.TreeItemCollapsibleState.None);
        item.id = `project:${node.record.accountId}:${node.project.id}`;
        const host = node.project.custom_domain || node.project.subdomain;
        if (node.localFolder) {
          item.contextValue = 'hivekuProjectLocal';
          item.description = [node.localBranch || 'main', 'local'].join(' · ');
          item.iconPath = new vscode.ThemeIcon('repo');
          item.tooltip = `${name}\nLocal folder: ${node.localFolder}\nClick to open`;
          item.command = { command: 'hiveku.openProjectItem', title: 'Open Project', arguments: [node] };
        } else if (node.lockedVolume) {
          item.contextValue = 'hivekuProjectLocked';
          item.description = 'locked (open Hiveku Desktop)';
          item.iconPath = new vscode.ThemeIcon('lock');
          item.tooltip = `${name}\nThis account's encrypted Hiveku Desktop folder is currently locked. Open Hiveku Desktop to unlock it.`;
          item.command = { command: 'hiveku.cloneProjectItem', title: 'Download Project', arguments: [node] };
        } else {
          item.contextValue = 'hivekuProject';
          item.description = [node.project.project_type, host].filter(Boolean).join(' · ');
          item.iconPath = new vscode.ThemeIcon('cloud-download');
          item.tooltip = `${name}\nClick to download into ~/.hiveku/accounts/`;
          item.command = { command: 'hiveku.cloneProjectItem', title: 'Download Project', arguments: [node] };
        }
        return item;
      }
      case 'message': {
        const item = new vscode.TreeItem(node.label, vscode.TreeItemCollapsibleState.None);
        if (node.id) item.id = node.id;
        item.iconPath = new vscode.ThemeIcon(node.icon ?? 'info');
        if (node.command) item.command = node.command;
        if (node.tooltip) item.tooltip = node.tooltip;
        return item;
      }
    }
  }

  async getChildren(node?: HivekuNode): Promise<HivekuNode[]> {
    if (!node) {
      const all = this.accounts.list();
      if (all.length === 0) return [];
      const q = this.accountFilter.toLowerCase();
      const shown = q
        ? all.filter((a) => a.label.toLowerCase().includes(q) || a.accountId.toLowerCase().includes(q))
        : all;
      if (shown.length === 0) {
        return [
          {
            kind: 'message',
            id: 'message:no-match',
            label: `No accounts match "${this.accountFilter}"`,
            icon: 'filter',
            command: { command: 'hiveku.clearAccountFilter', title: 'Clear Account Filter' },
          },
        ];
      }
      return shown.map((record) => ({ kind: 'account', record, expanded: shown.length === 1 }));
    }

    if (node.kind === 'account') {
      try {
        const sites = await this.getSites(node.record.accountId);
        const codeSites = sites
          .filter((s) => !isExternalProject(s))
          .sort((a, b) => (a.name || a.slug || a.id).localeCompare(b.name || b.slug || b.id));
        if (codeSites.length === 0) {
          return [{ kind: 'message', id: `message:empty:${node.record.accountId}`, label: 'No code site projects' }];
        }
        const root = managedAccountsRoot(os.homedir());
        const accountFolder = await findExistingAccountFolder(root, node.record.accountId, node.record.label);
        const lockedVolume = !accountFolder && (await findDesktopVolumeRecord(root, node.record.accountId)) !== null;
        const rows: HivekuNode[] = [];
        if (lockedVolume) {
          rows.push({
            kind: 'message',
            id: `message:locked:${node.record.accountId}`,
            label: 'Encrypted folder locked - open Hiveku Desktop to unlock',
            icon: 'lock',
            tooltip: 'This account uses an encrypted Hiveku Desktop folder under ~/.hiveku/accounts/. Open Hiveku Desktop to mount it, then click Refresh Projects.',
          });
        }
        const projectRows = await Promise.all(
          codeSites.map(async (project): Promise<ProjectNode> => {
            const linked = accountFolder
              ? await findLinkedSiteFolder(accountFolder, project, node.record.accountId)
              : null;
            return {
              kind: 'project',
              record: node.record,
              project,
              ...(linked ? { localFolder: linked.folder, localBranch: linked.link.branch || 'main' } : {}),
              ...(lockedVolume ? { lockedVolume: true } : {}),
            };
          }),
        );
        return [...rows, ...projectRows];
      } catch (err) {
        return [loadFailureNode('Could not load projects', err, node.record)];
      }
    }

    return [];
  }
}
