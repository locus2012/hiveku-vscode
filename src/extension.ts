/**
 * Hiveku VS Code extension — native Source Control for Hiveku site projects.
 *
 * Connect one or more Hiveku accounts, download or open site projects under
 * ~/.hiveku/accounts/<account>/sites/<site>/, and version/sync code directly
 * with Hiveku (diff, commit, push, pull, branches, pull requests, history,
 * rollback, and local .env.local sync).
 */

import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { AccountStore, type AccountRecord } from './accounts';
import {
  DESKTOP_BINDER,
  findExistingAccountFolder,
  managedAccountsRoot,
  readFolderBinding,
  resolveAccountFolder,
  slugForAccount,
  usableSiteFolder,
} from './accountBinding';
import { KeyRefusalWatcher, askKeyStanding, type RemovalReason } from './keyStanding';
import {
  checkRemovable,
  finishPendingRemovals,
  isInsideOrSame,
  keyStoppedNotice,
  removalLogLines,
  removalNotice,
  runAccountRemoval,
  samePath,
  type PendingRemoval,
  type RemovalContext,
  type RemovalResult,
} from './offboarding';
import { HivekuMcpClient, onRegistryDrift, resetRegistryDrift } from './mcpClient';
import * as api from './hivekuApi';
import { downloadAndExtract } from './download';
import { hivekuUserAgent } from './hivekuUserAgent';
import { HivekuScm, REMOTE_SCHEME } from './scm';
import { RemoteContentProvider, VcsDiffContentProvider, VCS_DIFF_SCHEME, vcsDiffUri } from './contentProviders';
import { HivekuDecorationProvider } from './decorations';
import { BranchesTreeProvider, type BranchNode } from './branchesTree';
import { PullRequestsTreeProvider, type PrNode } from './pullRequestsTree';
import { HistoryTreeProvider, type LoadMoreHistoryNode, type VersionNode } from './historyTree';
import { HivekuTreeProvider, type ProjectNode } from './tree';
import { ConnectFlow } from './connect';
import { FILE_HISTORY_SCHEME, registerFileHistory, type FileHistoryHandle, type ResolvedFile } from './timeline';
import { pullEnv, pushEnv } from './env';
import { hasLocalCode } from './projectKind';
import {
  buildManifest,
  captureBaseline,
  isIgnoredPath,
  isSnapshotAssetPath,
  materializeTree,
  safeProjectTarget,
  walkFiles,
  writeProjectLink,
  readProjectLink,
  readBaseManifest,
  type ProjectLink,
} from './workspace';
import { goBackToVersion, VersionIndicator } from './versionFlows';
import { checkoutTree, serverCaps, versionHistoryPage, versionPickItem, type VersionEntry } from './versions';
import {
  MERGE_AGAIN,
  OPEN_IN_DASHBOARD,
  OPEN_PULL_REQUEST,
  RESOLVE_HERE,
  RESOLVE_IN_DASHBOARD,
  archiveSentence,
  archivedBranchOf,
  branchWords,
  conflictRefusalMessage,
  directMergeRefusal,
  mergeableNote,
  checksChoice,
  checksMessage,
  offerRestoreArchivedBranch,
  prMergeRefusal,
  pullRequestListDetail,
  resolveConflictsHere,
  reviewChanges,
  reviewPageUrl,
} from './reviewFlows';

let accounts: AccountStore;
let log: vscode.OutputChannel;
let statusBar: vscode.StatusBarItem;
let branchStatusBar: vscode.StatusBarItem;
let versionIndicator: VersionIndicator | undefined;
let tree: HivekuTreeProvider;
let treeView: vscode.TreeView<unknown>;
let branchesTree: BranchesTreeProvider;
let pullRequestsTree: PullRequestsTreeProvider;
let historyTree: HistoryTreeProvider;
let decorations: HivekuDecorationProvider;
let remoteProvider: RemoteContentProvider;
let vcsDiffProvider: VcsDiffContentProvider;
let fileHistoryHandle: FileHistoryHandle | undefined;
let connect: ConnectFlow;
let extensionContext: vscode.ExtensionContext;
let lastActiveScmRoot: string | undefined;
let lastKnownHeadCommit: string | null | undefined;
const scms = new Map<string, HivekuScm>();
const scmListeners = new Map<string, vscode.Disposable[]>();
const loadingScms = new Set<string>();
const downloadsInFlight = new Set<string>();
const FOLD_CASE = process.platform === 'darwin' || process.platform === 'win32';

function findScmByIds(accountId: string, projectId: string): HivekuScm | undefined {
  if (!accountId || !projectId) return undefined;
  const preferred = lastActiveScmRoot ? scms.get(lastActiveScmRoot) : undefined;
  if (preferred && preferred.link.account_id === accountId && preferred.link.project_id === projectId) {
    return preferred;
  }
  for (const scm of scms.values()) {
    if (scm.link.account_id === accountId && scm.link.project_id === projectId) return scm;
  }
  return undefined;
}

export function resolveScmTarget(arg: unknown, map: ReadonlyMap<string, HivekuScm> = scms): HivekuScm | undefined {
  if (arg instanceof HivekuScm) return arg;
  if (arg && typeof arg === 'object' && 'rootUri' in arg) {
    const fsPath = (arg as { rootUri?: { fsPath?: string } }).rootUri?.fsPath;
    if (typeof fsPath === 'string') return map.get(fsPath);
  }
  return undefined;
}

function scmFromEditor(editor?: vscode.TextEditor): HivekuScm | undefined {
  const uri = editor?.document.uri;
  if (!uri) return undefined;
  if (uri.scheme === 'file') {
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    if (folder) {
      const hit = scms.get(folder.uri.fsPath);
      if (hit) return hit;
    }
    for (const scm of scms.values()) {
      if (scm.isFileInside(uri.fsPath)) return scm;
    }
    return undefined;
  }
  if (uri.scheme === REMOTE_SCHEME || uri.scheme === VCS_DIFF_SCHEME || uri.scheme === FILE_HISTORY_SCHEME) {
    const q = new URLSearchParams(uri.query);
    return findScmByIds(q.get('account') ?? '', q.get('project') ?? '');
  }
  return undefined;
}

function activeScmForStatusBar(): HivekuScm | undefined {
  if (scms.size === 0) return undefined;
  if (scms.size === 1) return [...scms.values()][0];
  const fromEditor = scmFromEditor(vscode.window.activeTextEditor);
  if (fromEditor) return fromEditor;
  if (lastActiveScmRoot && scms.has(lastActiveScmRoot)) return scms.get(lastActiveScmRoot);
  return [...scms.values()][0];
}

function updateProjectContext(): void {
  void vscode.commands.executeCommand('setContext', 'hiveku.hasProject', scms.size > 0);
}

function refreshVcsViews(opts: {
  scm?: HivekuScm;
  branches?: boolean;
  prs?: boolean;
  history?: boolean;
  invalidateDiff?: boolean;
  invalidateRemote?: boolean;
  invalidateFileHistory?: boolean;
} = {}): void {
  if (opts.invalidateDiff) {
    vcsDiffProvider?.invalidate(opts.scm?.link.account_id, opts.scm?.link.project_id);
  }
  if (opts.invalidateRemote) {
    if (opts.scm) remoteProvider?.invalidateProject(opts.scm.link.account_id, opts.scm.link.project_id);
    else remoteProvider?.invalidateAll();
  }
  if (opts.invalidateFileHistory) {
    fileHistoryHandle?.invalidateAll();
  }
  if (opts.branches) branchesTree?.refresh();
  if (opts.prs) pullRequestsTree?.refresh();
  if (opts.history) historyTree?.refresh();
}

async function refreshAfterMutation(
  scm: HivekuScm,
  opts: {
    branches?: boolean;
    prs?: boolean;
    history?: boolean;
    invalidateDiff?: boolean;
    invalidateRemote?: boolean;
    invalidateFileHistory?: boolean;
    refreshHead?: boolean;
  },
): Promise<void> {
  if (opts.refreshHead) {
    await versionIndicator?.refreshNow(scm);
    if (activeScmForStatusBar()?.root === scm.root) {
      lastKnownHeadCommit = versionIndicator?.headCommitId(scm);
    }
  }
  refreshVcsViews({ scm, ...opts });
}

async function refreshAfterAccountChange(accountIds?: string[]): Promise<void> {
  await loadWorkspaceScms();
  const filter = accountIds ? new Set(accountIds.map((id) => id.toLowerCase())) : null;
  for (const scm of scms.values()) {
    if (filter && !filter.has(scm.link.account_id.toLowerCase())) continue;
    scm.invalidateBranchTreeCache();
    void scm.refresh().catch((e) => log.appendLine(`[refresh] ${String(e)}`));
  }
  refreshVcsViews({
    branches: true,
    prs: true,
    history: true,
    invalidateDiff: true,
    invalidateRemote: true,
    invalidateFileHistory: true,
  });
}

function validateBranchName(raw: string): string | undefined {
  const name = raw.trim();
  if (!name) return 'A branch name is required';
  if (name === 'main') return 'Cannot be main';
  if (!/^[A-Za-z0-9._/-]+$/.test(name)) return 'Letters, numbers, and . _ / - only';
  if (name.startsWith('-') || name.startsWith('/') || name.endsWith('/') || name.endsWith('.') || name.endsWith('.lock')) {
    return 'Invalid branch name';
  }
  if (name.includes('..') || name.includes('//') || name.split('/').some((seg) => !seg || seg === '.' || seg.startsWith('.'))) {
    return 'Invalid branch name';
  }
  return undefined;
}

function accountsRoot(): string {
  return managedAccountsRoot(os.homedir());
}

function updateSignedInContext(): void {
  void vscode.commands.executeCommand('setContext', 'hiveku.signedIn', accounts.list().length > 0);
}

function baseUrl(): string {
  return vscode.workspace.getConfiguration('hiveku').get<string>('baseUrl', 'https://core.hiveku.com');
}

function appUrl(): string {
  return vscode.workspace.getConfiguration('hiveku').get<string>('appUrl', 'https://app.hiveku.com');
}

function clientForAccount(accountId: string): Promise<HivekuMcpClient> {
  return accounts.getClient(accountId, baseUrl());
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  extensionContext = context;
  accounts = new AccountStore(context);
  log = vscode.window.createOutputChannel('Hiveku');
  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusBar.command = 'hiveku.switchAccount';
  branchStatusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 99.5);
  branchStatusBar.command = 'hiveku.switchBranch';
  context.subscriptions.push(log, statusBar, branchStatusBar);

  versionIndicator = new VersionIndicator(
    clientForAccount,
    () => activeScmForStatusBar(),
    log,
  );
  context.subscriptions.push(
    versionIndicator,
    versionIndicator.onDidChange(() => {
      refreshStatusBar();
      const active = activeScmForStatusBar();
      const head = active ? versionIndicator?.headCommitId(active) : undefined;
      if (head !== lastKnownHeadCommit) {
        lastKnownHeadCommit = head;
        historyTree?.refresh();
      }
    }),
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      const prevRoot = lastActiveScmRoot;
      const hit = scmFromEditor(editor);
      if (hit) lastActiveScmRoot = hit.root;
      refreshStatusBar();
      if (scms.size > 1 && hit && hit.root !== prevRoot) {
        lastKnownHeadCommit = versionIndicator?.headCommitId(hit);
        branchesTree?.notifyActiveProjectChanged();
        pullRequestsTree?.notifyActiveProjectChanged();
        historyTree?.notifyActiveProjectChanged();
      }
    }),
  );

  // Offboarding O8a: when Hiveku refuses a stored account's key, ask the website
  // why; remove the account from this computer only on two removal answers,
  // minutes apart, about a key Connect Hiveku made here for the person signed
  // in (keyStanding.ts, offboarding.ts). A pasted key may be a teammate's: the
  // website's answer is about whoever made it, so it removes nothing.
  keyWatcher = new KeyRefusalWatcher({
    appUrl,
    storedKey: (accountId) => accounts.getKey(accountId),
    fromConnect: (accountId, key) => accounts.keyCameFromConnect(accountId, key),
    ask: (opts) => askKeyStanding({ ...opts, userAgent: hivekuUserAgent() }),
    remove: (accountId, reason) => removeAccountForLostAccess(accountId, reason),
    keyStopped: (accountId) => void tellKeyStopped(accountId).catch(() => undefined),
    log: (line) => log.appendLine(line),
  });
  accounts.setKeyRefusedListener((accountId, key) => keyWatcher?.onRefused(accountId, key));
  context.subscriptions.push(
    new vscode.Disposable(() => {
      accounts.setKeyRefusedListener(undefined);
      keyWatcher?.dispose();
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('hiveku.connect', () => connect.start()),
    vscode.commands.registerCommand('hiveku.signIn', () => signIn()),
    vscode.commands.registerCommand('hiveku.switchAccount', () => switchAccount()),
    vscode.commands.registerCommand('hiveku.signOut', (node) => signOut(node)),
    vscode.commands.registerCommand('hiveku.restoreAccount', () => restoreAccount()),
    vscode.commands.registerCommand('hiveku.filterAccounts', () => filterAccounts()),
    vscode.commands.registerCommand('hiveku.clearAccountFilter', () => tree.setAccountFilter('')),
    vscode.commands.registerCommand('hiveku.refreshTree', () => tree.refresh()),
    vscode.commands.registerCommand('hiveku.cloneProject', () => cloneProject()),
    vscode.commands.registerCommand('hiveku.cloneProjectItem', (node) => cloneProjectItem(node)),
    vscode.commands.registerCommand('hiveku.openProjectItem', (node) => openProjectItem(node)),
    vscode.commands.registerCommand('hiveku.refresh', (arg?: unknown) =>
      withScm(
        async (s) => {
          s.invalidateBranchTreeCache();
          await s.refresh();
          await refreshAfterMutation(s, {
            branches: true,
            prs: true,
            history: true,
            invalidateDiff: true,
            invalidateRemote: true,
            invalidateFileHistory: true,
            refreshHead: true,
          });
        },
        false,
        arg,
      ),
    ),
    vscode.commands.registerCommand('hiveku.commit', (arg?: unknown) =>
      withScm(
        async (s) => {
          const changed = await s.commit();
          if (!changed) return;
          await refreshAfterMutation(s, {
            branches: true,
            prs: true,
            history: true,
            invalidateDiff: true,
            invalidateFileHistory: true,
            refreshHead: true,
          });
        },
        true,
        arg,
      ),
    ),
    vscode.commands.registerCommand(
      'hiveku.discardFile',
      async (state?: vscode.SourceControlResourceState) => {
        const uri = state?.resourceUri;
        if (!uri) return;
        const folder = vscode.workspace.getWorkspaceFolder(uri);
        const owner =
          (folder && scms.get(folder.uri.fsPath)) ||
          [...scms.values()]
            .filter((s) => isInsideOrSame(uri.fsPath, s.root) && !samePath(uri.fsPath, s.root))
            .sort((a, b) => b.root.length - a.root.length)[0];
        if (!owner) {
          vscode.window.showWarningMessage('That file is not inside a downloaded Hiveku project.');
          return;
        }
        const rel = path.relative(owner.root, uri.fsPath).split(path.sep).join('/');
        await runScmAction(owner, (s) => s.discardFile(rel));
      },
    ),
    vscode.commands.registerCommand('hiveku.pushLocal', (arg?: unknown) =>
      withScm(
        async (s) => {
          const changed = await s.push();
          if (!changed) return;
          await refreshAfterMutation(s, {
            branches: true,
            prs: true,
            history: true,
            invalidateDiff: true,
            invalidateFileHistory: true,
            refreshHead: true,
          });
        },
        true,
        arg,
      ),
    ),
    vscode.commands.registerCommand('hiveku.pull', (arg?: unknown) => withScm((s) => pull(s), true, arg)),
    vscode.commands.registerCommand('hiveku.checkRemote', (arg?: unknown) => withScm((s) => checkRemote(s), false, arg)),
    vscode.commands.registerCommand('hiveku.showHistory', (arg?: unknown) => withScm((s) => showHistory(s), false, arg)),
    vscode.commands.registerCommand('hiveku.revert', (arg?: unknown) => withScm((s) => revert(s), true, arg)),
    vscode.commands.registerCommand('hiveku.createBranch', (arg?: unknown) => withScm((s) => createBranch(s), true, arg)),
    vscode.commands.registerCommand('hiveku.switchBranch', (arg?: unknown) => withScm((s) => switchBranch(s), true, arg)),
    vscode.commands.registerCommand('hiveku.deleteBranch', (arg?: unknown) => withScm((s) => deleteBranch(s), true, arg)),
    vscode.commands.registerCommand('hiveku.compare', (arg?: unknown) => withScm((s) => compare(s), false, arg)),
    vscode.commands.registerCommand('hiveku.merge', (arg?: unknown) => withScm((s) => merge(s), true, arg)),
    vscode.commands.registerCommand('hiveku.pullRequests', (arg?: unknown) => withScm((s) => pullRequests(s), true, arg)),
    vscode.commands.registerCommand('hiveku.createPullRequest', (arg?: unknown) =>
      withScm(async (s) => createPullRequest(s, await clientForAccount(s.link.account_id)), true, arg),
    ),
    vscode.commands.registerCommand('hiveku.prune', (arg?: unknown) => withScm((s) => prune(s), true, arg)),
    vscode.commands.registerCommand('hiveku.pullEnv', (arg?: unknown) => withScm((s) => pullEnv(s, clientForAccount), true, arg)),
    vscode.commands.registerCommand('hiveku.pushEnv', (arg?: unknown) => withScm((s) => pushEnv(s, clientForAccount), true, arg)),
    vscode.commands.registerCommand('hiveku.refreshBranches', () => {
      const active = activeScmForStatusBar();
      refreshVcsViews({ scm: active, branches: true, invalidateDiff: true });
    }),
    vscode.commands.registerCommand('hiveku.refreshPullRequests', () => {
      const active = activeScmForStatusBar();
      refreshVcsViews({ scm: active, prs: true, invalidateDiff: true });
    }),
    vscode.commands.registerCommand('hiveku.refreshHistory', async () => {
      const active = activeScmForStatusBar();
      if (active) {
        await refreshAfterMutation(active, { history: true, refreshHead: true });
      } else {
        historyTree.refresh();
      }
    }),
    vscode.commands.registerCommand('hiveku.branchSwitchItem', async (node?: BranchNode) => {
      if (!node?.scm || !node.branch) return;
      await runScmAction(node.scm, async (s) => {
        if (node.branch.branch_name === s.branch) return;
        await s.switchBranch(node.branch.branch_name);
      });
    }),
    vscode.commands.registerCommand('hiveku.branchCompareItem', async (node?: BranchNode) => {
      if (!node?.scm || !node.branch) return;
      // Match tree expansion direction (current -> target branch) so newly added files on target show as added.
      await runScmAction(node.scm, (s) => compareBranches(s, s.branch, node.branch.branch_name));
    }),
    vscode.commands.registerCommand('hiveku.branchCreatePrItem', async (node?: BranchNode) => {
      if (!node?.scm || !node.branch) return;
      await runScmAction(node.scm, async (s) =>
        createPullRequest(s, await clientForAccount(s.link.account_id), node.branch.branch_name),
      );
    }),
    vscode.commands.registerCommand('hiveku.branchMergeItem', async (node?: BranchNode) => {
      if (!node?.scm || !node.branch) return;
      await runScmAction(node.scm, async (s) => {
        if (node.branch.branch_name === s.branch) {
          await merge(s);
        } else if (node.branch.is_default || node.branch.branch_name === 'main') {
          await mergeBranches(s, s.branch, node.branch.branch_name);
        } else {
          await mergeBranches(s, node.branch.branch_name, s.branch);
        }
      });
    }),
    vscode.commands.registerCommand('hiveku.branchDeleteItem', async (node?: BranchNode) => {
      if (!node?.scm || !node.branch) return;
      await runScmAction(node.scm, (s) => deleteBranchByName(s, node.branch.branch_name));
    }),
    vscode.commands.registerCommand('hiveku.prMergeItem', async (node?: PrNode) => {
      if (!node?.scm || !node.pr) return;
      await runScmAction(node.scm, async (s) =>
        mergePullRequest(s, await clientForAccount(s.link.account_id), node.pr),
      );
    }),
    vscode.commands.registerCommand('hiveku.prResolveItem', async (node?: PrNode) => {
      if (!node?.scm || !node.pr) return;
      await runScmAction(node.scm, async (s) => {
        const client = await clientForAccount(s.link.account_id);
        const reviewUrl = reviewPageUrl(appUrl(), s.link.account_id, s.link.project_id, node.pr.number);
        await resolvePullRequestHere(
          s,
          client,
          node.pr,
          { branch: node.pr.source_branch, parent: node.pr.target_branch },
          reviewUrl,
        );
      });
    }),
    vscode.commands.registerCommand('hiveku.prCheckoutBranchItem', async (node?: PrNode) => {
      if (!node?.scm || !node.pr) return;
      await runScmAction(node.scm, async (s) => {
        if (node.pr.source_branch === s.branch) {
          vscode.window.showInformationMessage(`Already on branch "${s.branch}".`);
          return;
        }
        await s.switchBranch(node.pr.source_branch);
      });
    }),
    vscode.commands.registerCommand('hiveku.prCloseItem', async (node?: PrNode) => {
      if (!node?.scm || !node.pr) return;
      await runScmAction(node.scm, async (s) => {
        const client = await clientForAccount(s.link.account_id);
        await api.vcsPrClose(client, s.link.project_id, node.pr.number);
        refreshVcsViews({ scm: s, prs: true });
        vscode.window.showInformationMessage(
          `Closed #${node.pr.number}. The branch "${node.pr.source_branch}" is unchanged.`,
        );
      });
    }),
    vscode.commands.registerCommand('hiveku.prReopenItem', async (node?: PrNode) => {
      if (!node?.scm || !node.pr) return;
      await runScmAction(node.scm, async (s) => {
        const client = await clientForAccount(s.link.account_id);
        const reopened = await api.vcsPrReopen(client, s.link.project_id, node.pr.number);
        refreshVcsViews({ scm: s, prs: true });
        vscode.window.showInformationMessage(
          `Reopened #${reopened.number}: ${reopened.source_branch} -> ${reopened.target_branch}.`,
        );
      });
    }),
    vscode.commands.registerCommand('hiveku.prOpenExternalItem', async (node?: PrNode) => {
      if (!node?.scm || !node.pr) return;
      const url = reviewPageUrl(appUrl(), node.scm.link.account_id, node.scm.link.project_id, node.pr.number);
      await vscode.env.openExternal(vscode.Uri.parse(url));
    }),
    vscode.commands.registerCommand(
      'hiveku.prShowChecks',
      async (arg?: { scm: HivekuScm; pr: api.PullRequest; checks: api.ReviewChecks }) => {
        if (!arg?.scm || !arg.pr || !arg.checks) return;
        if (arg.checks.state === 'running') {
          // Refresh both list + detail caches so the PR row icon updates once checks finish.
          pullRequestsTree.refresh();
          return;
        }
        const show =
          arg.checks.state === 'failed' ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
        const pick = await show(checksMessage(arg.checks), { modal: true }, 'Open in Hiveku');
        if (pick === 'Open in Hiveku') {
          const url = reviewPageUrl(appUrl(), arg.scm.link.account_id, arg.scm.link.project_id, arg.pr.number);
          await vscode.env.openExternal(vscode.Uri.parse(url));
        }
      },
    ),
    vscode.commands.registerCommand(
      'hiveku.openVcsFileDiff',
      async (arg?: { scm: HivekuScm; from: string; to: string; entry: api.CompareEntry }) => {
        if (!arg?.scm || !arg.entry) return;
        await runScmAction(arg.scm, (s) => openVcsDiff(s, arg.from, arg.to, arg.entry));
      },
    ),
    vscode.commands.registerCommand('hiveku.historyGoBackItem', async (node?: VersionNode) => {
      if (!node?.scm || !node.entry) return;
      await runScmAction(node.scm, (s) => revertToEntry(s, node.entry));
    }),
    vscode.commands.registerCommand('hiveku.historyLoadMore', async (node?: LoadMoreHistoryNode) => {
      try {
        await historyTree.loadMore(node);
      } catch (err) {
        vscode.window.showErrorMessage(`Hiveku: ${errMsg(err)}`);
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => loadWorkspaceScms()),
  );

  tree = new HivekuTreeProvider(accounts, clientForAccount);
  treeView = vscode.window.createTreeView('hiveku.projects', { treeDataProvider: tree });
  branchesTree = new BranchesTreeProvider(activeScmForStatusBar, clientForAccount, () => scms.size);
  const branchesView = vscode.window.createTreeView('hiveku.branches', { treeDataProvider: branchesTree });
  branchesTree.bindView(branchesView);
  pullRequestsTree = new PullRequestsTreeProvider(activeScmForStatusBar, clientForAccount, () => scms.size);
  const pullRequestsView = vscode.window.createTreeView('hiveku.pullRequests', { treeDataProvider: pullRequestsTree });
  pullRequestsTree.bindView(pullRequestsView);
  historyTree = new HistoryTreeProvider(
    activeScmForStatusBar,
    clientForAccount,
    () => scms.size,
    (scm) => versionIndicator?.headCommitId(scm),
  );
  const historyView = vscode.window.createTreeView('hiveku.history', { treeDataProvider: historyTree });
  historyTree.bindView(historyView);

  decorations = new HivekuDecorationProvider(() => scms.values());
  remoteProvider = new RemoteContentProvider(clientForAccount, findScmByIds);
  vcsDiffProvider = new VcsDiffContentProvider(clientForAccount);

  context.subscriptions.push(
    treeView,
    branchesTree,
    branchesView,
    pullRequestsTree,
    pullRequestsView,
    historyTree,
    historyView,
    decorations,
    vscode.window.registerFileDecorationProvider(decorations),
    remoteProvider,
    vscode.workspace.registerTextDocumentContentProvider(REMOTE_SCHEME, remoteProvider),
    vcsDiffProvider,
    vscode.workspace.registerTextDocumentContentProvider(VCS_DIFF_SCHEME, vcsDiffProvider),
  );

  connect = new ConnectFlow(context, accounts, appUrl, () => {
    refreshStatusBar();
    updateSignedInContext();
    tree.refresh();
    void refreshAfterAccountChange();
  });

  connect.register(context);
  fileHistoryHandle = registerFileHistory(context, resolveFileProject, clientForAccount);
  updateSignedInContext();
  updateProjectContext();

  await loadWorkspaceScms();
  warnIfMixedAccounts();
  autoFocusWorkspaceAccount();
  void finishPendingAccountRemovals().catch((err) => log.appendLine(`[offboarding] could not finish an earlier removal: ${errMsg(err)}`));
  refreshStatusBar();

  onRegistryDrift(() => {
    accounts.reconnectAllClients();
    resetRegistryDrift();
  });
}

function disposeScmEntry(key: string, fromDeactivate = false): void {
  const existing = scms.get(key);
  if (existing) {
    existing.dispose();
    scms.delete(key);
  }
  const listeners = scmListeners.get(key);
  if (listeners) {
    for (const d of listeners) d.dispose();
    scmListeners.delete(key);
  }
  if (lastActiveScmRoot === key) lastActiveScmRoot = undefined;
  versionIndicator?.clear(key);
  if (!fromDeactivate) {
    if (existing) {
      remoteProvider?.invalidateProject(existing.link.account_id, existing.link.project_id);
      vcsDiffProvider?.invalidate(existing.link.account_id, existing.link.project_id);
    }
    updateProjectContext();
    decorations?.notifyChanged();
    refreshVcsViews({ branches: true, prs: true, history: true });
  }
}

export function deactivate(): void {
  for (const key of [...scms.keys()]) disposeScmEntry(key, true);
}

async function loadWorkspaceScms(): Promise<void> {
  let changed = false;
  const openPaths = new Set((vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath));
  const activeAccountIds = new Set(accounts.list().map((a) => a.accountId.toLowerCase()));
  for (const key of [...scms.keys()]) {
    if (!openPaths.has(key)) {
      disposeScmEntry(key);
      changed = true;
    }
  }
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    const key = folder.uri.fsPath;
    if (scms.has(key) || loadingScms.has(key)) continue;
    loadingScms.add(key);
    try {
      const link = await readProjectLink(folder.uri.fsPath);
      if (!link) continue;
      // Do not load or resurrect SCM for archived or signed-out accounts.
      if (!activeAccountIds.has(link.account_id.toLowerCase())) continue;
      const scm = await HivekuScm.tryLoad(folder.uri, clientForAccount, log);
      const stillOpen = (vscode.workspace.workspaceFolders ?? []).some((f) => f.uri.fsPath === key);
      if (scm && stillOpen && !scms.has(key)) {
        scms.set(key, scm);
        changed = true;
        scmListeners.set(key, [
          scm.onDidChangeBranch(() => {
            void refreshAfterMutation(scm, {
              branches: true,
              prs: true,
              history: true,
              invalidateDiff: true,
              invalidateFileHistory: true,
              refreshHead: true,
            });
            decorations.notifyChanged();
            refreshStatusBar();
            tree.refresh();
          }),
          scm.onDidRefresh(() => {
            decorations.notifyChanged();
            refreshStatusBar();
            versionIndicator?.refreshSoon(scm);
          }),
          scm.onDidChangeRemoteContent((rel) => {
            if (rel) remoteProvider.invalidatePath(scm.link.account_id, scm.link.project_id, rel);
            else remoteProvider.invalidateProject(scm.link.account_id, scm.link.project_id);
          }),
        ]);
        scm.refresh().catch((e) => log.appendLine(`[refresh] ${String(e)}`));
      } else if (scm) {
        scm.dispose();
      }
    } finally {
      loadingScms.delete(key);
    }
  }
  if (!lastActiveScmRoot) {
    lastActiveScmRoot = scmFromEditor(vscode.window.activeTextEditor)?.root;
  }
  updateProjectContext();
  refreshStatusBar();
  if (changed) {
    decorations?.notifyChanged();
    refreshVcsViews({ branches: true, prs: true, history: true });
  }
}

function disposeScmsUnder(accountFolder: string): void {
  for (const key of [...scms.keys()]) {
    if (isInsideOrSame(key, accountFolder)) {
      disposeScmEntry(key);
    }
  }
}

function disposeScmsForAccount(accountId: string): void {
  const target = accountId.toLowerCase();
  for (const [key, existing] of [...scms.entries()]) {
    if (existing.link.account_id.toLowerCase() === target) {
      disposeScmEntry(key);
    }
  }
}

function clearFilterIfAccountGone(removedAccountId: string): void {
  const active = accounts.list();
  if (
    active.length === 0 ||
    tree.accountFilterValue.toLowerCase() === removedAccountId.toLowerCase()
  ) {
    tree.setAccountFilter('');
  }
}

function warnIfMixedAccounts(): void {
  const ids = new Map<string, string>();
  for (const s of scms.values()) {
    ids.set(s.link.account_id, s.link.account_label || s.link.account_id);
  }
  if (ids.size > 1) {
    vscode.window.showWarningMessage(
      `This window has Hiveku projects from ${ids.size} different accounts (${[...ids.values()].join(', ')}). ` +
        'Open one account per window to avoid pushing changes to the wrong project.',
    );
  }
}

function autoFocusWorkspaceAccount(): void {
  if (scms.size !== 1) return;
  const scm = [...scms.values()][0];
  if (accounts.list().some((a) => a.accountId === scm.link.account_id)) {
    tree.setAccountFilter(scm.link.account_id);
  }
}

function refreshStatusBar(): void {
  const list = accounts.list();
  const activeScm = activeScmForStatusBar();
  if (activeScm) {
    statusBar.text = `$(cloud) Hiveku: ${activeScm.link.project_name}`;
    statusBar.tooltip = `Account: ${activeScm.link.account_label}\nBranch: ${activeScm.branch}`;
    statusBar.command = list.length > 1 ? 'hiveku.switchAccount' : 'hiveku.projects.focus';
    statusBar.show();
  } else if (list.length > 0) {
    statusBar.text = `$(cloud) Hiveku (${list.length} account${list.length === 1 ? '' : 's'})`;
    statusBar.tooltip = list.length > 1 ? 'Hiveku - click to switch account' : 'Hiveku - click to open Projects sidebar';
    statusBar.command = list.length > 1 ? 'hiveku.switchAccount' : 'hiveku.projects.focus';
    statusBar.show();
  } else {
    statusBar.hide();
  }

  if (activeScm) {
    const bar = versionIndicator
      ? versionIndicator.barState(activeScm, activeScm.sc.count ?? 0)
      : { text: `$(git-branch) ${activeScm.branch}`, tooltip: `Hiveku branch: ${activeScm.branch}`, command: 'hiveku.switchBranch' };
    branchStatusBar.text = bar.text;
    branchStatusBar.tooltip = bar.tooltip;
    branchStatusBar.command = bar.command;
    branchStatusBar.show();
  } else {
    branchStatusBar.hide();
  }
}

// ── Branch / PR file diffs ───────────────────────────────────────────────────

async function openVcsDiff(scm: HivekuScm, from: string, to: string, entry: api.CompareEntry): Promise<void> {
  const left = vcsDiffUri(scm.link.account_id, scm.link.project_id, from, to, entry.path, 'base');
  const right = vcsDiffUri(scm.link.account_id, scm.link.project_id, from, to, entry.path, 'head');
  const tag = entry.status === 'added' ? ' (added)' : entry.status === 'removed' ? ' (removed)' : '';
  await vscode.commands.executeCommand('vscode.diff', left, right, `${path.basename(entry.path)} - ${from} <-> ${to}${tag}`, { preview: false });
}

async function getActiveScm(mutating = false): Promise<HivekuScm | undefined> {
  if (scms.size === 0) return undefined;
  if (scms.size === 1) return [...scms.values()][0];
  const guess = scmFromEditor(vscode.window.activeTextEditor) ?? (lastActiveScmRoot ? scms.get(lastActiveScmRoot) : undefined);
  if (guess) {
    if (!mutating) return guess;
    const account = accounts.list().find((a) => a.accountId === guess.link.account_id);
    const ok = await vscode.window.showQuickPick(
      [
        { label: `$(check) ${guess.link.project_name}`, detail: `Account: ${account?.label ?? guess.link.account_id}`, v: 'yes' },
        { label: 'Choose a different project…', v: 'other' },
      ],
      { placeHolder: `${scms.size} Hiveku projects are open - act on this one?` },
    );
    if (!ok) return undefined;
    if (ok.v === 'yes') return guess;
  }
  const pick = await vscode.window.showQuickPick(
    [...scms.values()].map((s) => {
      const a = accounts.list().find((x) => x.accountId === s.link.account_id);
      return { label: s.link.project_name, description: a?.label ?? '', scm: s };
    }),
    { placeHolder: 'Which Hiveku project?' },
  );
  return pick?.scm;
}

async function runScmAction(scm: HivekuScm, fn: (scm: HivekuScm) => Promise<void>): Promise<void> {
  try {
    await fn(scm);
  } catch (err) {
    const msg = errMsg(err);
    log.appendLine(`[error] ${msg}`);
    if (archivedBranchOf(err)) {
      const handled = await (async () =>
        offerRestoreArchivedBranch({
          client: await clientForAccount(scm.link.account_id),
          projectId: scm.link.project_id,
          err,
          log,
        }))().catch(() => false);
      if (handled) {
        refreshVcsViews({ scm, branches: true, prs: true });
        return;
      }
    }
    vscode.window.showErrorMessage(`Hiveku: ${msg}`);
  }
}

async function withScm(fn: (scm: HivekuScm) => Promise<void>, mutating = false, targetArg?: unknown): Promise<void> {
  const explicit = resolveScmTarget(targetArg);
  if (explicit) {
    await runScmAction(explicit, fn);
    return;
  }
  if (scms.size === 0) {
    vscode.window.showWarningMessage('No Hiveku project in this workspace. Run "Hiveku: Download or Open Project…".');
    return;
  }
  const scm = await getActiveScm(mutating);
  if (!scm) return;
  await runScmAction(scm, fn);
}

// ── Accounts ─────────────────────────────────────────────────────────────────

async function signIn(): Promise<void> {
  const key = await vscode.window.showInputBox({
    prompt: 'Paste your Hiveku API key',
    password: true,
    ignoreFocusOut: true,
  });
  if (!key) return;
  try {
    let signedInId: string | undefined;
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Validating Hiveku key…' },
      async () => {
        const record = await accounts.signIn(key, baseUrl());
        signedInId = record.accountId;
        vscode.window.showInformationMessage(`Connected Hiveku account: ${record.label}`);
      },
    );
    refreshStatusBar();
    updateSignedInContext();
    tree.refresh();
    void refreshAfterAccountChange(signedInId ? [signedInId] : undefined);
  } catch (err) {
    vscode.window.showErrorMessage(`Hiveku: ${errMsg(err)}`);
  }
}

async function switchAccount(): Promise<void> {
  if (accounts.list().length === 0) {
    const choice = await vscode.window.showInformationMessage('No Hiveku accounts connected.', 'Connect Hiveku', 'Sign In with Key');
    if (choice === 'Connect Hiveku') await connect.start();
    else if (choice === 'Sign In with Key') await signIn();
    return;
  }
  const record = await accounts.pick('Filter Projects sidebar to which account?');
  if (!record) return;
  tree.setAccountFilter(record.accountId);
  vscode.window.showInformationMessage(`Filtered Hiveku projects to: ${record.label}`);
}

async function filterAccounts(): Promise<void> {
  const v = await vscode.window.showInputBox({
    prompt: 'Filter accounts by name or ID',
    value: tree.accountFilterValue,
    placeHolder: 'Type to filter the account list…',
  });
  if (v === undefined) return;
  tree.setAccountFilter(v);
}

async function signOut(node?: { record: AccountRecord }): Promise<void> {
  const record = node?.record ?? (await accounts.pick('Remove which Hiveku account?'));
  if (!record) return;

  const root = accountsRoot();
  const rawExistingFolder =
    (await findExistingAccountFolder(root, record.accountId, record.label)) ??
    accounts.getFolder(record.accountId);
  const existingFolder = rawExistingFolder ? path.resolve(rawExistingFolder) : undefined;
  const binding = existingFolder ? await readFolderBinding(existingFolder) : { kind: 'none' as const };
  const ownedByDesktop = binding.kind === 'bound' && binding.boundBy === DESKTOP_BINDER;
  const removableCtx = {
    accountId: record.accountId,
    root,
    otherAccountFolders: otherAccountFolders(record.accountId),
    home: os.homedir(),
  };
  const preCheck = existingFolder ? await checkRemovable(existingFolder, removableCtx) : null;
  const canDeleteLocally = !!existingFolder && !!preCheck?.ok && !('gone' in preCheck);

  const options: Array<{ label: string; detail: string; value: 'disconnect' | 'archive' | 'delete' }> = [
    {
      label: '$(plug) Disconnect',
      detail: ownedByDesktop
        ? 'Disconnect this account in VS Code and revoke its VS Code key. Keeps its Hiveku Desktop folder untouched.'
        : 'Disconnect this account in VS Code and revoke its key. Keeps downloaded site folders on disk.',
      value: 'disconnect',
    },
    {
      label: '$(archive) Archive',
      detail: 'Hide from the sidebar while keeping the key and local files. Restore anytime via "Hiveku: Restore Archived Account".',
      value: 'archive',
    },
  ];
  if (canDeleteLocally && existingFolder) {
    options.push({
      label: '$(trash) Disconnect and delete local folder',
      detail: `Disconnect AND move ${existingFolder} to the OS trash. Hiveku keeps the saved source of truth.`,
      value: 'delete',
    });
  }

  const choice = await vscode.window.showQuickPick(options, {
    placeHolder: `"${record.label}" - what should happen?`,
    ignoreFocusOut: true,
  });
  if (!choice) return;

  if (choice.value === 'archive') {
    await accounts.archive(record.accountId);
    disposeScmsForAccount(record.accountId);
    clearFilterIfAccountGone(record.accountId);
    vscode.window.showInformationMessage(`Archived ${record.label}. Restore via "Hiveku: Restore Archived Account".`);
    refreshStatusBar();
    updateSignedInContext();
    tree.refresh();
    return;
  }

  let deletedLocally = false;
  if (choice.value === 'delete' && existingFolder && canDeleteLocally) {
    const dirty = await uncommittedProjectsUnder(existingFolder);
    const risk = dirty.length
      ? `\n\n${dirty.length} project(s) have local changes not on Hiveku:\n` +
        dirty.slice(0, 5).map((d) => `  - ${d}`).join('\n') +
        (dirty.length > 5 ? `\n  ...and ${dirty.length - 5} more` : '')
      : '';
    const ok = await vscode.window.showWarningMessage(
      `Move the local folder for "${record.label}" to Trash?`,
      {
        modal: true,
        detail:
          `${existingFolder}\n\nWork saved on Hiveku is safe. Uncommitted edits and pulled .env.local files in this folder will be moved to the OS trash.${risk}`,
      },
      'Move to Trash',
    );
    if (ok !== 'Move to Trash') return;
    // Re-check immediately before deleting (TOCTOU guard against concurrent Desktop bind/mount).
    const postCheck = await checkRemovable(existingFolder, removableCtx);
    if (!postCheck.ok) {
      vscode.window.showWarningMessage(
        `Left ${existingFolder} in place (${postCheck.why}) - disconnecting key only.`,
      );
    } else if (!('gone' in postCheck)) {
      try {
        await vscode.workspace.fs.delete(vscode.Uri.file(postCheck.real), { recursive: true, useTrash: true });
        disposeScmsUnder(existingFolder);
        deletedLocally = true;
      } catch (e) {
        log.appendLine(`[remove] trash ${existingFolder}: ${String(e)}`);
        vscode.window.showErrorMessage(`Could not move the folder to Trash - it was left in place. ${errMsg(e)}`);
        return;
      }
    }
  }

  const revoked = await revokeAccountKey(record);
  await accounts.signOut(record.accountId);
  disposeScmsForAccount(record.accountId);
  clearFilterIfAccountGone(record.accountId);
  const verb = deletedLocally ? 'Disconnected and removed local folder for' : 'Disconnected';
  vscode.window.showInformationMessage(
    revoked
      ? `${verb} ${record.label} and revoked its VS Code key.`
      : `${verb} ${record.label}. Could not auto-revoke the key; revoke it in Hiveku settings if needed.`,
  );
  refreshStatusBar();
  updateSignedInContext();
  tree.refresh();
}

async function restoreAccount(): Promise<void> {
  const archived = accounts.listArchived();
  if (archived.length === 0) {
    vscode.window.showInformationMessage('No archived accounts.');
    return;
  }
  const pick = await vscode.window.showQuickPick(
    archived.map((r) => ({ label: r.label, description: r.accountId, id: r.accountId })),
    { placeHolder: 'Restore which archived account?' },
  );
  if (!pick) return;
  await accounts.restore(pick.id);
  vscode.window.showInformationMessage(`Restored ${pick.label}.`);
  refreshStatusBar();
  updateSignedInContext();
  tree.refresh();
  void refreshAfterAccountChange([pick.id]);
}

async function revokeAccountKey(record: AccountRecord): Promise<boolean> {
  try {
    const key = await accounts.getKey(record.accountId);
    if (!key) return false;
    const url = `${appUrl().replace(/\/+$/, '')}/api/account/mcp-keys/revoke-self`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'User-Agent': hivekuUserAgent() },
      signal: ctrl.signal,
    }).finally(() => clearTimeout(timer));
    if (!res.ok) return false;
    const body = (await res.json().catch(() => ({}))) as { revoked?: boolean };
    return body.revoked === true;
  } catch (e) {
    log.appendLine(`[remove] key revoke failed: ${String(e)}`);
    return false;
  }
}

async function uncommittedProjectsUnder(folder: string): Promise<string[]> {
  const sitesDir = path.join(folder, 'sites');
  let entries: string[] = [];
  try {
    entries = (await fs.readdir(sitesDir, { withFileTypes: true }))
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return [];
  }
  const dirty: string[] = [];
  for (const name of entries) {
    const root = path.join(sitesDir, name);
    try {
      const link = await readProjectLink(root);
      if (!link) continue;
      const baseline = await readBaseManifest(root);
      if (!baseline) {
        dirty.push(link.project_name || name);
        continue;
      }
      const baseMap = new Map(baseline.map((e) => [e.path, e.sha256]));
      const localEntries = await buildManifest(root);
      let changed = localEntries.length !== baseMap.size;
      if (!changed) {
        for (const entry of localEntries) {
          if (baseMap.get(entry.path) !== entry.sha256) {
            changed = true;
            break;
          }
        }
      }
      if (changed) dirty.push(link.project_name || name);
    } catch {
      dirty.push(name);
    }
  }
  return dirty;
}

// ── Offboarding O8a: the person lost access to an account ───────────────────

const PENDING_REMOVALS_KEY = 'hiveku.offboarding.pending';
let keyWatcher: KeyRefusalWatcher | undefined;

function removalStorageDir(): string {
  return path.join(extensionContext.globalStorageUri.fsPath, 'removing');
}

function pendingRemovals(): PendingRemoval[] {
  return extensionContext.globalState.get<PendingRemoval[]>(PENDING_REMOVALS_KEY, []);
}

const removalJournal = {
  add: async (entry: PendingRemoval): Promise<void> => {
    await extensionContext.globalState.update(PENDING_REMOVALS_KEY, [
      ...pendingRemovals().filter((e) => e.accountId !== entry.accountId),
      entry,
    ]);
  },
  remove: async (accountId: string): Promise<void> => {
    await extensionContext.globalState.update(
      PENDING_REMOVALS_KEY,
      pendingRemovals().filter((e) => e.accountId !== accountId),
    );
  },
};

function otherAccountFolders(accountId: string): string[] {
  const root = accountsRoot();
  const out: string[] = [];
  for (const other of accounts.allRecords()) {
    if (other.accountId === accountId) continue;
    const recorded = accounts.getFolder(other.accountId);
    if (recorded) out.push(recorded);
    out.push(path.join(root, slugForAccount(other.label, other.accountId)));
  }
  return out;
}

async function tellRemoval(result: RemovalResult): Promise<void> {
  for (const line of removalLogLines(result)) log.appendLine(line);
  const pick = await vscode.window.showWarningMessage(removalNotice(result, os.homedir()), 'Show details');
  if (pick === 'Show details') log.show(true);
}

async function tellKeyStopped(accountId: string): Promise<void> {
  const record = accounts.allRecords().find((r) => r.accountId === accountId);
  const pick = await vscode.window.showWarningMessage(keyStoppedNotice(record?.label ?? ''), 'Connect Hiveku');
  if (pick === 'Connect Hiveku') await vscode.commands.executeCommand('hiveku.connect');
}

async function removeAccountForLostAccess(accountId: string, reason: RemovalReason): Promise<void> {
  const record = accounts.allRecords().find((r) => r.accountId === accountId);
  if (!record) return;
  const root = accountsRoot();
  const ctx: RemovalContext = {
    accountId,
    label: record.label,
    reason,
    root,
    recordedFolder: accounts.getFolder(accountId),
    canonicalFolder: path.join(root, slugForAccount(record.label, accountId)),
    otherAccountFolders: otherAccountFolders(accountId),
    home: os.homedir(),
  };
  const result = await runAccountRemoval(ctx, {
    forgetAccount: (id) => accounts.forgetRemovedAccount(id),
    journal: removalJournal,
    tombstoneDir: removalStorageDir(),
    log: (line) => log.appendLine(line),
  });
  for (const removedDir of result.removed) disposeScmsUnder(removedDir);
  disposeScmsForAccount(accountId);
  clearFilterIfAccountGone(accountId);
  refreshStatusBar();
  updateSignedInContext();
  tree.refresh();
  void tellRemoval(result);
}

async function finishPendingAccountRemovals(): Promise<void> {
  const results = await finishPendingRemovals(pendingRemovals(), {
    forgetAccount: async () => undefined,
    journal: removalJournal,
    tombstoneDir: removalStorageDir(),
    log: (line) => log.appendLine(line),
    accountIsBack: (accountId) => accounts.allRecords().some((r) => r.accountId === accountId),
    contextFor: (entry) => ({
      accountId: entry.accountId,
      root: accountsRoot(),
      otherAccountFolders: otherAccountFolders(entry.accountId),
      home: os.homedir(),
    }),
  });
  for (const result of results) {
    if (result.removed.length || result.kept.length) await tellRemoval(result);
  }
}

// ── Managed ~/.hiveku/accounts/ folders & site project downloads ─────────────

/**
 * Resolve (or create) this account's folder strictly under ~/.hiveku/accounts/.
 * Reuses any existing Desktop- or VS Code-bound folder without altering its
 * binding; otherwise creates a new 0700 folder marked via makeAccountFolder.
 */
async function ensureAccountFolder(account: AccountRecord): Promise<string> {
  const resolved = await resolveAccountFolder(accountsRoot(), account);
  if (resolved.created === 'already_bound' || resolved.created === 'not_marked') {
    log.appendLine(`[folders] ${account.label}: no binding written in its new folder (${resolved.created}).`);
  }
  await accounts.setFolder(account.accountId, resolved.dir);
  return resolved.dir;
}

async function cloneProject(): Promise<void> {
  let account = await accounts.pick('Download or open a project from which account?');
  if (!account) {
    const choice = await vscode.window.showInformationMessage(
      'Connect a Hiveku account first.',
      'Connect Hiveku',
      'Sign In with Key',
    );
    if (choice === 'Connect Hiveku') {
      await connect.start();
      return;
    }
    if (choice !== 'Sign In with Key') return;
    await signIn();
    account = await accounts.pick('Download or open a project from which account?');
    if (!account) return;
  }

  try {
    const client = await clientForAccount(account.accountId);
    const sites = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Loading Hiveku site projects…' },
      () => api.sitesList(client),
    );
    const projects = sites.filter((p) => hasLocalCode(p));
    if (projects.length === 0) {
      vscode.window.showInformationMessage('No downloadable site projects on this account.');
      return;
    }

    const picked = await vscode.window.showQuickPick(
      projects.map((p) => ({
        label: p.name || p.slug || p.id,
        description: [p.project_type, p.custom_domain || p.subdomain].filter(Boolean).join(' · '),
        detail: p.id,
        project: p,
      })),
      { placeHolder: 'Select a site project to download or open', matchOnDetail: true },
    );
    if (!picked) return;

    await downloadOrOpenProject(account, picked.project);
  } catch (err) {
    vscode.window.showErrorMessage(`Hiveku: ${errMsg(err)}`);
  }
}

async function cloneProjectItem(node: ProjectNode | undefined): Promise<void> {
  if (!node?.record || !node.project) return;
  try {
    await downloadOrOpenProject(node.record, node.project);
  } catch (err) {
    vscode.window.showErrorMessage(`Hiveku: ${errMsg(err)}`);
  }
}

async function openProjectItem(node: ProjectNode | undefined): Promise<void> {
  if (!node?.localFolder) {
    if (node?.record && node.project) await cloneProjectItem(node);
    return;
  }
  const readable = await fs.access(node.localFolder).then(() => true, () => false);
  if (!readable) {
    tree.refresh();
    await cloneProjectItem(node);
    return;
  }
  await promptOpenFolder(node.localFolder, node.project.name || node.project.slug || node.project.id, true);
}

async function promptOpenFolder(destRoot: string, label: string, alreadyLocal: boolean): Promise<void> {
  const alreadyOpen = (vscode.workspace.workspaceFolders ?? []).some((f) => samePath(f.uri.fsPath, destRoot));
  if (alreadyOpen) {
    vscode.window.showInformationMessage(`${label} is already open in this window.`);
    return;
  }
  const prompt = alreadyLocal
    ? `${label} is already downloaded in ${destRoot}. Open it?`
    : `Downloaded ${label} to ${destRoot}. Open it now?`;
  const open = await vscode.window.showInformationMessage(prompt, 'Open in New Window', 'Open Here');
  if (open === 'Open in New Window') {
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(destRoot), true);
  } else if (open === 'Open Here') {
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(destRoot), false);
  }
}

/**
 * Download a site project into `~/.hiveku/accounts/<account>/sites/<slug>/`
 * (reusing an existing linked site folder if already present, without
 * overwriting uncommitted local or Desktop edits, and writing zero AI/MCP files).
 */
async function downloadOrOpenProject(account: AccountRecord, project: api.ProjectSummary): Promise<void> {
  const inflightKey = `${account.accountId}:${project.id}`;
  if (downloadsInFlight.has(inflightKey)) {
    vscode.window.showInformationMessage(`Already downloading ${project.name || project.slug || project.id}…`);
    return;
  }
  downloadsInFlight.add(inflightKey);
  try {
    const label = project.name || project.slug || project.id;
    const accountDir = await ensureAccountFolder(account);
    const found = await usableSiteFolder(accountDir, project, account.accountId);
    if (!found) {
      vscode.window.showErrorMessage(
        `Could not choose a site folder for "${label}" under ${path.join(accountDir, 'sites')} - both candidate folders already hold unrelated files or sites/ is not a plain folder.`,
      );
      return;
    }
    if (found.link) {
      await promptOpenFolder(found.folder, label, true);
      return;
    }

    const destRoot = found.folder;
    const existedBefore = await fs.lstat(destRoot).then(() => true, () => false);
    let linked = false;
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Downloading ${label}…` },
        async (progress) => {
          const client = await clientForAccount(account.accountId);
          const includeAssets = vscode.workspace
            .getConfiguration('hiveku')
            .get<boolean>('includeAssetsOnDownload', true);

          progress.report({ message: 'preparing snapshot' });
          const snap = await api.snapshotUrl(client, project.id, includeAssets, (message) => progress.report({ message }));
          progress.report({ message: `extracting ${snap.file_count} files` });
          await downloadAndExtract(snap.download_url, destRoot);

          progress.report({ message: 'initializing version control' });
          const branches = await api.vcsBranches(client, project.id).catch(() => []);
          const defaultBranch = branches.find((b) => b.is_default)?.branch_name ?? 'main';

          const link: ProjectLink = {
            project_id: project.id,
            account_id: account.accountId,
            account_label: account.label,
            project_name: label,
            branch: defaultBranch,
            base_url: baseUrl(),
            last_pull_at: new Date().toISOString(),
          };
          await writeProjectLink(destRoot, link);
          linked = true;
          await captureBaseline(destRoot).catch(() => undefined);
        },
      );
    } catch (err) {
      if (!linked && !existedBefore) {
        await fs.rm(destRoot, { recursive: true, force: true }).catch(() => undefined);
      }
      throw err;
    }

    tree.refresh();
    await promptOpenFolder(destRoot, label, false);
  } finally {
    downloadsInFlight.delete(inflightKey);
  }
}

// ── File history resolver ────────────────────────────────────────────────────

function resolveFileProject(uri: vscode.Uri): ResolvedFile | undefined {
  if (uri.scheme !== 'file') return undefined;
  const folder = vscode.workspace.getWorkspaceFolder(uri);
  if (!folder) return undefined;
  const scm = scms.get(folder.uri.fsPath);
  if (!scm) return undefined;
  const rel = scm.isFileInside(uri.fsPath);
  if (!rel || isIgnoredPath(rel)) return undefined;
  return {
    accountId: scm.link.account_id,
    projectId: scm.link.project_id,
    relPath: rel,
    branch: scm.branch,
    onRestored: () => pull(scm),
    onRemoteRestored: async () => {
      scm.invalidateBranchTreeCache();
      await scm.refresh().catch(() => undefined);
      await refreshAfterMutation(scm, {
        history: true,
        invalidateDiff: true,
        invalidateRemote: true,
        invalidateFileHistory: true,
        refreshHead: true,
      });
    },
  };
}

// ── Git-like Source Control commands ─────────────────────────────────────────

async function checkRemote(scm: HivekuScm): Promise<void> {
  if (scm.branch !== 'main') {
    const rs = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: `Hiveku: checking branch "${scm.branch}"…` },
      () => scm.branchRemoteStatus(),
    );
    if (!rs.tracked) {
      vscode.window.showInformationMessage(`No baseline recorded for "${scm.branch}" yet - pull to track remote changes.`);
      return;
    }
    if (!rs.moved) {
      vscode.window.showInformationMessage(`Branch "${scm.branch}" is up to date with Hiveku.`);
      return;
    }
    const choice = await vscode.window.showWarningMessage(`Branch "${scm.branch}" changed on Hiveku since your last pull.`, 'Pull');
    if (choice === 'Pull') await pull(scm);
    return;
  }

  const rs = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Window, title: 'Hiveku: checking for remote changes…' },
    () => scm.remoteStatus(),
  );
  if (!rs.tracked) {
    vscode.window.showInformationMessage('No baseline yet - pull or re-download to enable behind-detection.');
    return;
  }
  if (rs.behind.length === 0 && rs.conflict.length === 0) {
    vscode.window.showInformationMessage(`Up to date with Hiveku (${rs.yours.length} local change(s)).`);
    return;
  }
  const parts: string[] = [];
  if (rs.behind.length) parts.push(`${rs.behind.length} changed on Hiveku`);
  if (rs.conflict.length) parts.push(`${rs.conflict.length} conflict with your edits`);
  const choice = await vscode.window.showWarningMessage(`You are behind Hiveku: ${parts.join(', ')}.`, 'Pull');
  if (choice === 'Pull') await pull(scm);
}

async function showHistory(scm: HivekuScm): Promise<void> {
  const client = await clientForAccount(scm.link.account_id);
  const { entries } = await versionHistoryPage(client, scm.link.project_id, scm.branch, { limit: 100 });
  if (entries.length === 0) {
    vscode.window.showInformationMessage('No versions yet.');
    return;
  }
  await vscode.window.showQuickPick(
    entries.map((entry) => versionPickItem(entry)),
    { placeHolder: `History - ${scm.link.project_name} (${scm.branch})`, matchOnDescription: true },
  );
}

async function revert(scm: HivekuScm): Promise<void> {
  if (scm.branch && scm.branch !== 'main') return revertBranch(scm);

  const client = await clientForAccount(scm.link.account_id);
  if ((await serverCaps(client)).rollback) return goBackWithVersions(scm, client);
  const history = await api.vcsHistory(client, scm.link.project_id, 100, 'main');
  const restorable = history.filter((c) => c.checkpoint_hash);
  if (restorable.length === 0) {
    vscode.window.showInformationMessage(
      'No restorable commits found on main. A commit is only restorable if its snapshot was captured successfully.',
    );
    return;
  }
  const pick = await vscode.window.showQuickPick(
    restorable.map((c) => ({
      ...versionPickItem(c),
      commit: c,
    })),
    { placeHolder: 'Go back to which version? (restores its snapshot)', matchOnDescription: true },
  );
  if (!pick) return;
  await legacyRestoreEntry(scm, client, pick.commit);
}

async function revertToEntry(scm: HivekuScm, entry: VersionEntry): Promise<void> {
  const client = await clientForAccount(scm.link.account_id);
  if ((await serverCaps(client)).rollback) {
    return goBackWithVersions(scm, client, entry);
  }
  await legacyRestoreEntry(scm, client, entry);
}

async function legacyRestoreEntry(scm: HivekuScm, client: HivekuMcpClient, entry: VersionEntry): Promise<void> {
  const onMain = !scm.branch || scm.branch === 'main';
  if (onMain) {
    if (!entry.checkpoint_hash) {
      vscode.window.showWarningMessage(
        'That version cannot be restored from VS Code on this server. Restore it from Project history in Hiveku.',
      );
      return;
    }
    const confirm = await vscode.window.showWarningMessage(
      `Go back "${scm.link.project_name}" to "${entry.message}"? This restores that snapshot on Hiveku, then re-downloads it locally.`,
      { modal: true },
      'Go back',
    );
    if (confirm !== 'Go back') return;
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Restoring version…' },
      async () => {
        await api.checkpointRestore(client, scm.link.project_id, entry.checkpoint_hash!);
        await pullInto(scm, client);
      },
    );
    await scm.refresh();
    await refreshAfterMutation(scm, {
      branches: true,
      prs: true,
      history: true,
      invalidateDiff: true,
      invalidateRemote: true,
      invalidateFileHistory: true,
      refreshHead: true,
    });
    vscode.window.showInformationMessage(`Restored "${entry.message}".`);
    return;
  }

  const branches = await api.vcsBranches(client, scm.link.project_id);
  const ref = branches.find((b) => b.branch_name === scm.branch);
  await scm.refresh();
  const localCount = scm.sc.count ?? 0;
  const confirm = await vscode.window.showWarningMessage(
    `Revert "${scm.branch}" to "${entry.message}"?`,
    {
      modal: true,
      detail:
        "Writes a new revert commit whose content is that commit's tree and moves the branch to it. " +
        'History stays; nothing is deleted. Uncommitted branch edits are discarded and the local folder is re-pulled to match.' +
        (localCount > 0
          ? `\n\n${localCount} uncommitted local change(s) in this folder will be overwritten. Commit or push first to keep them.`
          : ''),
    },
    'Revert',
  );
  if (confirm !== 'Revert') return;
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `Reverting ${scm.branch}…` },
    async () => {
      const commit = await api.vcsRevert(
        client,
        scm.link.project_id,
        scm.branch,
        entry.id,
        ref?.head_commit_id ?? undefined,
      );
      log.appendLine(`[revert] ${scm.branch} -> ${entry.id} as ${commit.id}`);
      await pullInto(scm, client);
    },
  );
  await scm.refresh();
  await refreshAfterMutation(scm, {
    branches: true,
    prs: true,
    history: true,
    invalidateDiff: true,
    invalidateRemote: true,
    invalidateFileHistory: true,
    refreshHead: true,
  });
  vscode.window.showInformationMessage(`Reverted "${scm.branch}" to "${entry.message}".`);
}

async function goBackWithVersions(scm: HivekuScm, client: HivekuMcpClient, target?: VersionEntry): Promise<void> {
  const outcome = await goBackToVersion({
    client,
    projectId: scm.link.project_id,
    branch: scm.branch,
    log,
    root: scm.root,
    localChanges: async () => {
      await scm.refresh();
      return scm.sc.count ?? 0;
    },
    pullInto: () => pullInto(scm, client),
    refresh: () => scm.refresh(),
    ...(target ? { target } : {}),
  });
  if (outcome !== 'cancelled') {
    await refreshAfterMutation(scm, {
      branches: true,
      prs: true,
      history: true,
      invalidateDiff: true,
      invalidateRemote: true,
      invalidateFileHistory: true,
      refreshHead: true,
    });
  }
}

async function revertBranch(scm: HivekuScm): Promise<void> {
  const client = await clientForAccount(scm.link.account_id);
  if ((await serverCaps(client)).rollback) return goBackWithVersions(scm, client);
  const [history, branches] = await Promise.all([
    api.vcsHistory(client, scm.link.project_id, 100, scm.branch),
    api.vcsBranches(client, scm.link.project_id),
  ]);
  const ref = branches.find((b) => b.branch_name === scm.branch);
  const own = history.filter((c) => c.branch_name === scm.branch && c.id !== ref?.head_commit_id);
  if (own.length === 0) {
    vscode.window.showInformationMessage(`No earlier commits on "${scm.branch}" - nothing to revert to.`);
    return;
  }
  const pick = await vscode.window.showQuickPick(
    own.map((c) => ({
      ...versionPickItem(c),
      commit: c,
    })),
    { placeHolder: `Move "${scm.branch}" back to which of its versions?`, matchOnDescription: true },
  );
  if (!pick) return;
  await legacyRestoreEntry(scm, client, pick.commit);
}

async function createBranch(scm: HivekuScm): Promise<void> {
  const name = await vscode.window.showInputBox({
    prompt: `Create a branch off "${scm.branch}"`,
    placeHolder: 'e.g. wip, feature-x',
    validateInput: (v) => validateBranchName(v),
  });
  if (!name) return;
  const client = await clientForAccount(scm.link.account_id);
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `Creating branch ${name.trim()}…` },
    () => api.vcsBranchCreate(client, scm.link.project_id, name.trim(), scm.branch),
  );
  refreshVcsViews({ scm, branches: true });
  const choice = await vscode.window.showInformationMessage(`Created branch "${name.trim()}".`, 'Switch to it');
  if (choice === 'Switch to it') await scm.switchBranch(name.trim());
}

async function switchBranch(scm: HivekuScm): Promise<void> {
  const client = await clientForAccount(scm.link.account_id);
  const branches = await api.vcsBranches(client, scm.link.project_id);
  const pick = await vscode.window.showQuickPick(
    branches.map((b) => ({
      label: b.branch_name,
      description: b.is_default ? 'default' : b.branch_name === scm.branch ? 'current' : '',
    })),
    { placeHolder: `Current: ${scm.branch} - switch to…` },
  );
  if (!pick || pick.label === scm.branch) return;
  await scm.switchBranch(pick.label);
}

async function merge(scm: HivekuScm): Promise<void> {
  const client = await clientForAccount(scm.link.account_id);
  const branches = await api.vcsBranches(client, scm.link.project_id);
  const targets = branches.filter((b) => b.branch_name !== scm.branch);
  if (targets.length === 0) {
    vscode.window.showInformationMessage(`"${scm.branch}" is the only branch - nothing to merge it into.`);
    return;
  }
  const pick = await vscode.window.showQuickPick(
    targets.map((b) => ({
      label: b.branch_name,
      description: b.branch_name === 'main' ? 'default branch' : '',
    })),
    { placeHolder: `Merge "${scm.branch}" into…` },
  );
  if (!pick) return;
  await mergeBranches(scm, scm.branch, pick.label);
}

async function mergeBranches(scm: HivekuScm, sourceBranch: string, into: string): Promise<void> {
  if (sourceBranch === into) return;
  const client = await clientForAccount(scm.link.account_id);
  const intoMain = into === 'main';
  const confirm = await vscode.window.showWarningMessage(
    `Merge "${sourceBranch}" into "${into}"?`,
    {
      modal: true,
      detail: intoMain
        ? 'main is the project default branch. Non-conflicting changes apply; conflicting files are flagged, never overwritten.'
        : `Only the "${into}" branch changes. Non-conflicting changes apply; conflicting files are flagged, never overwritten.`,
    },
    'Merge',
  );
  if (confirm !== 'Merge') return;
  let result: api.MergeResult;
  try {
    result = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Merging ${sourceBranch} into ${into}…` },
      () => api.vcsMerge(client, scm.link.project_id, sourceBranch, undefined, intoMain ? undefined : into),
    );
  } catch (err) {
    const refusal = directMergeRefusal(err);
    if (!refusal) throw err;
    log.appendLine(`[merge] ${sourceBranch}->${into} refused: pull_request_required`);
    const choice = await vscode.window.showWarningMessage(refusal, OPEN_PULL_REQUEST);
    if (choice === OPEN_PULL_REQUEST) await createPullRequest(scm, client, sourceBranch);
    return;
  }
  const landed = result.merged_into || into;
  log.appendLine(
    `[merge] ${sourceBranch}->${landed} applied=${result.applied.length} (auto-merged=${result.auto_merged.length}) deleted=${result.deleted.length} conflicts=${result.conflicts.length}`,
  );
  scm.invalidateBranchTreeCache();
  refreshVcsViews({
    scm,
    branches: true,
    prs: true,
    history: true,
    invalidateDiff: true,
    invalidateRemote: true,
    invalidateFileHistory: true,
  });
  if (scm.branch === landed) {
    await scm.refresh().catch(() => undefined);
    await versionIndicator?.refreshNow(scm);
  }
  const autoNote = result.auto_merged.length ? `, ${result.auto_merged.length} auto-merged line-by-line` : '';
  if (result.conflicts.length > 0) {
    log.appendLine(`[merge] conflicts: ${result.conflicts.join(', ')}`);
    const choice = await vscode.window.showWarningMessage(
      `Merged ${result.applied.length} file(s)${autoNote}, but ${result.conflicts.length} need manual resolution: ` +
        `${result.conflicts.slice(0, 4).join(', ')}${result.conflicts.length > 4 ? '…' : ''}.`,
      `Resolve on ${landed}`,
    );
    if (choice === `Resolve on ${landed}`) {
      await scm.switchBranch(landed);
      if (scm.branch !== landed) {
        vscode.window.showWarningMessage(
          `Still on "${scm.branch}", so no conflict markers were written. Switch to "${landed}" and merge again to resolve the rest.`,
        );
        return;
      }
      const details = result.conflict_details ?? {};
      const detailPaths = Object.keys(details);
      if (detailPaths.length > 0) {
        await scm.writeFiles(details);
        await scm.refresh();
        const firstAbs = await safeProjectTarget(scm.root, detailPaths[0]);
        if (firstAbs) {
          await vscode.window.showTextDocument(vscode.Uri.file(firstAbs));
        }
        vscode.window.showInformationMessage(
          `Conflict markers written on ${landed}. Resolve <<<<<<< ======= >>>>>>> markers, then save a version.`,
        );
      } else {
        await scm.refresh();
        vscode.window.showWarningMessage(
          `Switched to ${landed}. Conflicts (${result.conflicts.slice(0, 4).join(', ')}) have no text markers (e.g. binary or delete conflicts); resolve them manually or via a Pull Request in Hiveku.`,
        );
      }
    }
  } else {
    vscode.window.showInformationMessage(
      `Merged "${sourceBranch}" into "${landed}" (${result.applied.length} file(s) applied${autoNote}).`,
    );
  }
}

// ── Native pull requests ─────────────────────────────────────────────────────

async function pullRequests(scm: HivekuScm): Promise<void> {
  const client = await clientForAccount(scm.link.account_id);
  const [open, closed] = await Promise.all([
    api.vcsPrList(client, scm.link.project_id, 'open'),
    api.vcsPrList(client, scm.link.project_id, 'closed').catch(() => [] as api.PullRequest[]),
  ]);
  const items: Array<{ label: string; description: string; detail?: string; pr?: api.PullRequest; action?: 'create' }> = [
    { label: '$(git-pull-request-create) Open a pull request…', description: `from "${scm.branch}"`, action: 'create' },
    ...open.map((pr) => ({
      label: `#${pr.number} ${pr.title}`,
      description: `${pr.source_branch} -> ${pr.target_branch}`,
      detail: pullRequestListDetail(pr),
      pr,
    })),
    ...closed.map((pr) => ({
      label: `$(git-pull-request-closed) #${pr.number} ${pr.title}`,
      description: `${pr.source_branch} -> ${pr.target_branch} · closed`,
      detail: 'Closed without merging - can be reopened',
      pr,
    })),
  ];
  const pick = await vscode.window.showQuickPick(items, {
    placeHolder: open.length ? `${open.length} open pull request(s)` : 'No open pull requests',
  });
  if (!pick) return;
  if (pick.action === 'create') return createPullRequest(scm, client);
  if (pick.pr) return pullRequestActions(scm, client, pick.pr);
}

async function createPullRequest(
  scm: HivekuScm,
  client: HivekuMcpClient,
  explicitSource?: string,
): Promise<void> {
  const source = explicitSource ?? scm.branch;
  if (source === 'main') {
    vscode.window.showInformationMessage('Switch to a branch first - a pull request proposes merging a branch.');
    return;
  }
  const branches = await api.vcsBranches(client, scm.link.project_id);
  const target = await vscode.window.showQuickPick(
    branches
      .filter((b) => b.branch_name !== source)
      .map((b) => ({
        label: b.branch_name,
        description: b.branch_name === 'main' ? 'default branch' : '',
      })),
    { placeHolder: `Merge "${source}" into… (the pull request target)` },
  );
  if (!target) return;
  const title = await vscode.window.showInputBox({
    prompt: `Pull request title (${source} -> ${target.label})`,
    validateInput: (v) => (v.trim() ? null : 'A title is required'),
  });
  if (!title?.trim()) return;
  const description = await vscode.window.showInputBox({ prompt: 'Description (optional)' });
  const pr = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Opening pull request…' },
    () =>
      api.vcsPrCreate(client, scm.link.project_id, source, title.trim(), target.label, description?.trim() || undefined),
  );
  refreshVcsViews({ scm, prs: true });
  vscode.window.showInformationMessage(
    `Opened pull request #${pr.number}: ${pr.source_branch} -> ${pr.target_branch}. Nothing merges until you merge it.`,
  );
}

async function pullRequestActions(scm: HivekuScm, client: HivekuMcpClient, pr: api.PullRequest): Promise<void> {
  const detail = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Window, title: `Loading PR #${pr.number}…` },
    () => api.vcsPrGet(client, scm.link.project_id, pr.number),
  );
  const d = reviewChanges(detail);
  const fresh = detail.pr ?? pr;
  const summary = d
    ? `${d.added} added, ${d.modified} modified, ${d.removed} removed`
    : `diff unavailable${(detail.changes_error ?? detail.diff_error) ? ` (${detail.changes_error ?? detail.diff_error})` : ''}`;
  type Act = 'review' | 'merge' | 'close' | 'reopen' | 'dashboard' | 'checks' | 'refresh';
  const choices: Array<{ label: string; description: string; act: Act }> = [];
  if (d && d.entries.length > 0) {
    choices.push({ label: '$(diff) Review files', description: `${d.entries.length} changed - open side-by-side diffs`, act: 'review' });
  }
  const checks = fresh.status === 'open' ? checksChoice(detail.checks) : null;
  if (checks) choices.push({ ...checks, act: detail.checks?.state === 'running' ? 'refresh' : 'checks' });

  const rs = detail.review_status ?? fresh.review_status;
  const mergeNote = fresh.is_draft
    ? 'a draft: mark it ready in Hiveku first'
    : rs?.required && rs.ready === false
      ? "needs a person's approval in Hiveku first"
      : (mergeableNote(detail.mergeable, fresh.target_branch) ?? summary);
  if (fresh.status === 'closed') {
    choices.push({ label: '$(git-pull-request) Reopen', description: 'make it mergeable again', act: 'reopen' });
  } else {
    choices.push(
      { label: '$(git-merge) Merge', description: mergeNote, act: 'merge' },
      { label: '$(x) Close without merging', description: 'the source branch is untouched', act: 'close' },
    );
  }
  choices.push({ label: '$(link-external) Open in Hiveku', description: 'comments, reviews and approval', act: 'dashboard' });
  const action = await vscode.window.showQuickPick(choices, {
    placeHolder: `#${fresh.number} ${fresh.title} - ${fresh.source_branch} -> ${fresh.target_branch}${fresh.status === 'closed' ? ' (closed)' : ''}`,
  });
  if (!action) return;

  if (action.act === 'review') {
    await reviewPullRequestFiles(scm, fresh, d!);
    return pullRequestActions(scm, client, fresh);
  }
  if (action.act === 'refresh') return pullRequestActions(scm, client, fresh);
  if (action.act === 'checks' && detail.checks) {
    const show = detail.checks.state === 'failed' ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
    const pick = await show(checksMessage(detail.checks), { modal: true }, 'Open in Hiveku');
    if (pick === 'Open in Hiveku') {
      await vscode.env.openExternal(vscode.Uri.parse(reviewPageUrl(appUrl(), scm.link.account_id, scm.link.project_id, fresh.number)));
    }
    return;
  }
  if (action.act === 'dashboard') {
    await vscode.env.openExternal(vscode.Uri.parse(reviewPageUrl(appUrl(), scm.link.account_id, scm.link.project_id, fresh.number)));
    return;
  }
  if (action.act === 'reopen') {
    const reopened = await api.vcsPrReopen(client, scm.link.project_id, fresh.number);
    refreshVcsViews({ scm, prs: true });
    vscode.window.showInformationMessage(`Reopened #${reopened.number}: ${reopened.source_branch} -> ${reopened.target_branch}.`);
    return;
  }
  if (action.act === 'close') {
    await api.vcsPrClose(client, scm.link.project_id, fresh.number);
    refreshVcsViews({ scm, prs: true });
    vscode.window.showInformationMessage(`Closed #${fresh.number}. The branch "${fresh.source_branch}" is unchanged.`);
    return;
  }
  return mergePullRequest(scm, client, fresh);
}

async function mergePullRequest(scm: HivekuScm, client: HivekuMcpClient, fresh: api.PullRequest): Promise<void> {
  const intoMain = fresh.target_branch === 'main';
  const confirm = await vscode.window.showWarningMessage(
    `Merge pull request #${fresh.number}: "${fresh.source_branch}" into "${fresh.target_branch}"?`,
    {
      modal: true,
      detail:
        (intoMain
          ? 'main is the project default branch. '
          : `Only the "${fresh.target_branch}" branch changes. `) +
        'This merge is all-or-nothing: if any file conflicts, nothing is merged and the pull request stays open.',
    },
    'Merge',
  );
  if (confirm !== 'Merge') return;
  const reviewUrl = reviewPageUrl(appUrl(), scm.link.account_id, scm.link.project_id, fresh.number);
  try {
    const {
      merge: result,
      relabel_failed: relabelFailed,
      branch_archive: archive,
    } = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Merging #${fresh.number}…` },
      () => api.vcsPrMerge(client, scm.link.project_id, fresh.number),
    );
    const applied = result?.applied?.length ?? 0;
    const archived = archive?.archived === true;
    log.appendLine(
      `[pr-merge] #${fresh.number} ${fresh.source_branch}->${fresh.target_branch} applied=${applied}` +
        `${relabelFailed ? ' relabel_failed' : ''}${archived ? ' archived' : ''}`,
    );
    scm.invalidateBranchTreeCache();
    refreshVcsViews({
      scm,
      branches: true,
      prs: true,
      history: true,
      invalidateDiff: true,
      invalidateRemote: true,
      invalidateFileHistory: true,
    });
    if (scm.branch === fresh.target_branch) {
      await scm.refresh().catch(() => undefined);
      await versionIndicator?.refreshNow(scm);
    }
    const onArchived = archived && scm.branch === fresh.source_branch;
    const switchLabel = `Switch to ${fresh.target_branch}`;
    const deleteLabel = `Delete branch ${fresh.source_branch}`;
    const next = await vscode.window.showInformationMessage(
      `Merged #${fresh.number}: ${applied} file(s) applied.` +
        (relabelFailed ? ' The merge landed; the pull request label is still updating.' : '') +
        archiveSentence(archive),
      ...(onArchived ? [switchLabel] : []),
      ...(relabelFailed || archived ? [] : [deleteLabel]),
    );
    if (next === switchLabel) await scm.switchBranch(fresh.target_branch);
    else if (next === deleteLabel) await deleteMergedBranch(scm, client, fresh.source_branch);
  } catch (err) {
    const refusal = prMergeRefusal(err);
    if (!refusal) throw err;
    if (refusal.kind !== 'conflicts') {
      log.appendLine(`[pr-merge] #${fresh.number} refused: ${refusal.kind}`);
      const choice = await vscode.window.showWarningMessage(
        /nothing was merged/i.test(refusal.message) ? refusal.message : `Nothing was merged. ${refusal.message}`,
        OPEN_IN_DASHBOARD,
      );
      if (choice === OPEN_IN_DASHBOARD) await vscode.env.openExternal(vscode.Uri.parse(reviewUrl));
      return;
    }
    log.appendLine(
      `[pr-merge] #${fresh.number} refused, conflicts: ${refusal.paths.join(', ')}` +
        (refusal.resolve ? ` (resolve on ${refusal.resolve.branch} against ${refusal.resolve.parent})` : ' (no resolve target)'),
    );
    const choice = await vscode.window.showWarningMessage(
      conflictRefusalMessage(refusal),
      RESOLVE_IN_DASHBOARD,
      ...(refusal.resolve ? [RESOLVE_HERE] : []),
    );
    if (choice === RESOLVE_IN_DASHBOARD) {
      await vscode.env.openExternal(vscode.Uri.parse(reviewUrl));
      return;
    }
    if (choice !== RESOLVE_HERE || !refusal.resolve) return;
    await resolvePullRequestHere(scm, client, fresh, refusal.resolve, reviewUrl);
  }
}

async function resolvePullRequestHere(
  scm: HivekuScm,
  client: HivekuMcpClient,
  pr: api.PullRequest,
  target: { branch: string; parent: string },
  reviewUrl: string,
): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const outcome = await resolveConflictsHere({
      client,
      projectId: scm.link.project_id,
      target,
      compare: (filePath) => openVcsDiff(scm, target.parent, target.branch, { path: filePath, status: 'modified' }),
      log,
    });
    if (outcome.kind === 'cancelled') return;
    if (outcome.kind === 'left_for_dashboard') {
      const choice = await vscode.window.showInformationMessage(
        'Nothing was resolved here. Decide the files in Hiveku, where you can also edit the final text.',
        RESOLVE_IN_DASHBOARD,
      );
      if (choice === RESOLVE_IN_DASHBOARD) await vscode.env.openExternal(vscode.Uri.parse(reviewUrl));
      return;
    }
    if (outcome.kind === 'refused') {
      const retry = 'Read the conflicts again';
      const choice = await vscode.window.showWarningMessage(
        outcome.message,
        ...(outcome.again ? [retry] : []),
        RESOLVE_IN_DASHBOARD,
      );
      if (choice === RESOLVE_IN_DASHBOARD) await vscode.env.openExternal(vscode.Uri.parse(reviewUrl));
      if (choice === retry) continue;
      return;
    }
    if (outcome.kind === 'resolved' && outcome.remaining.length > 0) {
      scm.invalidateBranchTreeCache();
      refreshVcsViews({
        scm,
        branches: true,
        prs: true,
        history: true,
        invalidateDiff: true,
        invalidateRemote: true,
      });
      if (scm.branch === target.branch) {
        await scm.refresh().catch(() => undefined);
        await versionIndicator?.refreshNow(scm);
      }
      const n = outcome.remaining.length;
      const choice = await vscode.window.showWarningMessage(
        `Resolved ${outcome.resolved.length} file(s) on "${target.branch}". ${n} file(s) still conflict ` +
          `(${outcome.remaining.slice(0, 4).join(', ')}${n > 4 ? ', …' : ''}): decide them in Hiveku, then merge.`,
        RESOLVE_IN_DASHBOARD,
      );
      if (choice === RESOLVE_IN_DASHBOARD) await vscode.env.openExternal(vscode.Uri.parse(reviewUrl));
      return;
    }
    if (outcome.kind === 'resolved') {
      scm.invalidateBranchTreeCache();
      refreshVcsViews({
        scm,
        branches: true,
        prs: true,
        history: true,
        invalidateDiff: true,
        invalidateRemote: true,
      });
      if (scm.branch === target.branch) {
        await scm.refresh().catch(() => undefined);
        await versionIndicator?.refreshNow(scm);
      }
    }
    const done =
      outcome.kind === 'none'
        ? `No conflicts are left between "${target.branch}" and ${branchWords(target.parent)}.`
        : `Resolved ${outcome.resolved.length} file(s) on "${target.branch}" and saved a version there. ` +
          `${branchWords(target.parent)} changes only when the pull request merges.` +
          (scm.branch === target.branch ? ' Pull to bring the resolved files into this folder.' : '');
    const choice = await vscode.window.showInformationMessage(`${done} Merge #${pr.number} now?`, MERGE_AGAIN);
    if (choice === MERGE_AGAIN) await mergePullRequest(scm, client, pr);
    return;
  }
}

async function reviewPullRequestFiles(scm: HivekuScm, pr: api.PullRequest, diff: api.CompareResult): Promise<void> {
  const icon = (st: api.CompareEntry['status']): string =>
    st === 'added' ? '$(diff-added)' : st === 'removed' ? '$(diff-removed)' : '$(diff-modified)';
  const picks = await vscode.window.showQuickPick(
    diff.entries.map((e) => ({ label: `${icon(e.status)} ${e.path}`, description: e.status, entry: e })),
    {
      canPickMany: true,
      placeHolder: `#${pr.number}: ${pr.source_branch} -> ${pr.target_branch}  +${diff.added} -${diff.removed} ~${diff.modified}. Select files to open as diffs.`,
    },
  );
  if (!picks || picks.length === 0) return;
  for (const p of picks) await openVcsDiff(scm, pr.target_branch, pr.source_branch, p.entry);
}

async function deleteMergedBranch(scm: HivekuScm, client: HivekuMcpClient, branch: string): Promise<void> {
  const confirm = await vscode.window.showWarningMessage(
    `Delete branch "${branch}"?`,
    {
      modal: true,
      detail:
        'Its work is merged. This removes the branch pointer; a later storage prune discards its trees for good. ' +
        'Hiveku refuses if an environment is still bound to this branch (unbind it in Hiveku first).',
    },
    'Delete',
  );
  if (confirm !== 'Delete') return;
  if (scm.branch === branch) {
    await scm.switchBranch('main');
    if (scm.branch === branch) {
      vscode.window.showInformationMessage(`Still on "${branch}" - nothing was deleted. Save a version or discard your changes first.`);
      return;
    }
  }
  try {
    await api.vcsBranchDelete(client, scm.link.project_id, branch);
  } catch (err) {
    log.appendLine(`[pr-merge] delete of ${branch} failed: ${errMsg(err)}`);
    vscode.window.showErrorMessage(`Branch "${branch}" was not deleted: ${errMsg(err)}`);
    return;
  }
  vscode.window.showInformationMessage(`Deleted branch "${branch}".`);
  refreshVcsViews({ scm, branches: true, prs: true, invalidateDiff: true });
  refreshStatusBar();
}

async function deleteBranch(scm: HivekuScm): Promise<void> {
  const client = await clientForAccount(scm.link.account_id);
  const branches = await api.vcsBranches(client, scm.link.project_id);
  const pick = await vscode.window.showQuickPick(
    branches
      .filter((b) => b.branch_name !== 'main' && !b.is_default)
      .map((b) => ({ label: b.branch_name, description: b.branch_name === scm.branch ? 'current' : '' })),
    { placeHolder: 'Delete which branch? (main cannot be deleted)' },
  );
  if (!pick) return;
  await deleteBranchByName(scm, pick.label);
}

async function deleteBranchByName(scm: HivekuScm, branchName: string): Promise<void> {
  if (branchName === 'main') {
    vscode.window.showWarningMessage('The default branch (main) cannot be deleted.');
    return;
  }
  const client = await clientForAccount(scm.link.account_id);
  const confirm = await vscode.window.showWarningMessage(
    `Delete branch "${branchName}"?`,
    {
      modal: true,
      detail:
        'This removes the branch pointer. Any work only on this branch stops being reachable, ' +
        'and a later storage prune can discard it for good. Hiveku refuses if the branch serves ' +
        'an environment or has an open pull request.',
    },
    'Delete',
  );
  if (confirm !== 'Delete') return;
  if (scm.branch === branchName) {
    await scm.switchBranch('main');
    if (scm.branch === branchName) {
      vscode.window.showInformationMessage(
        `Still on "${branchName}" - nothing was deleted. Save a version or discard your changes first.`,
      );
      return;
    }
  }
  await api.vcsBranchDelete(client, scm.link.project_id, branchName);
  vscode.window.showInformationMessage(`Deleted branch "${branchName}".`);
  refreshVcsViews({ scm, branches: true, prs: true, invalidateDiff: true });
  refreshStatusBar();
}

async function compare(scm: HivekuScm): Promise<void> {
  const client = await clientForAccount(scm.link.account_id);
  const branches = await api.vcsBranches(client, scm.link.project_id);
  const others = branches.filter((b) => b.branch_name !== scm.branch);
  if (others.length === 0) {
    vscode.window.showInformationMessage('No other branch to compare against.');
    return;
  }
  const base = await vscode.window.showQuickPick(
    others.map((b) => ({ label: b.branch_name, description: b.is_default ? 'default' : '' })),
    { placeHolder: `Compare ${scm.branch} against…` },
  );
  if (!base) return;
  await compareBranches(scm, base.label, scm.branch);
}

async function compareBranches(scm: HivekuScm, fromBranch: string, toBranch: string): Promise<void> {
  if (fromBranch === toBranch) return;
  const client = await clientForAccount(scm.link.account_id);
  const res = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `Comparing ${fromBranch} -> ${toBranch}…` },
    () => api.vcsCompare(client, scm.link.project_id, fromBranch, toBranch),
  );
  if (res.entries.length === 0) {
    vscode.window.showInformationMessage(`No differences between ${fromBranch} and ${toBranch}.`);
    return;
  }
  const picked = await vscode.window.showQuickPick(
    res.entries.map((e) => ({
      label: `${e.status === 'added' ? '$(diff-added)' : e.status === 'removed' ? '$(diff-removed)' : '$(diff-modified)'} ${e.path}`,
      description: e.status,
      entry: e,
    })),
    {
      placeHolder: `${fromBranch} -> ${toBranch}:  +${res.added}  -${res.removed}  ~${res.modified} (select a file to view diff)`,
    },
  );
  if (picked) {
    await openVcsDiff(scm, fromBranch, toBranch, picked.entry);
  }
}

async function prune(scm: HivekuScm): Promise<void> {
  const client = await clientForAccount(scm.link.account_id);
  const dry = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Scanning branch storage…' },
    () => api.vcsPrune(client, scm.link.project_id, true),
  );
  if (dry.orphaned.length === 0) {
    vscode.window.showInformationMessage(`Nothing to prune - ${dry.scanned} tree object(s), all in use.`);
    return;
  }
  const ok = await vscode.window.showWarningMessage(
    `Delete ${dry.orphaned.length} orphaned branch-tree object(s)? (${dry.scanned} scanned, ${dry.referenced} in use.)`,
    { modal: true },
    'Delete',
  );
  if (ok !== 'Delete') return;
  const res = await api.vcsPrune(client, scm.link.project_id, false);
  vscode.window.showInformationMessage(`Pruned ${res.deleted} orphaned branch-tree object(s).`);
}

async function pull(scm: HivekuScm): Promise<void> {
  await scm.refresh();
  if ((scm.sc.count ?? 0) > 0) {
    const choice = await vscode.window.showWarningMessage(
      'Pull latest from Hiveku?',
      {
        modal: true,
        detail:
          `${scm.sc.count} local change(s) in this folder will be overwritten with ` +
          `Hiveku's current state. Push or save a version first if you want to keep them.`,
      },
      'Pull anyway',
    );
    if (choice !== 'Pull anyway') return;
  }
  const client = await clientForAccount(scm.link.account_id);
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Pulling latest from Hiveku…' },
    () => pullInto(scm, client),
  );
  await scm.refresh();
  await refreshAfterMutation(scm, {
    branches: true,
    prs: true,
    history: true,
    invalidateDiff: true,
    invalidateRemote: true,
    invalidateFileHistory: true,
    refreshHead: true,
  });
  vscode.window.showInformationMessage('Pulled latest from Hiveku.');
}

async function pullInto(scm: HivekuScm, client: HivekuMcpClient): Promise<void> {
  const onBranch = scm.branch !== 'main';
  if (onBranch) {
    const treeData = await checkoutTree(client, scm.link.project_id, scm.branch, {
      onNote: (note) => log.appendLine(`[pull] ${note}`),
    });
    await materializeTree(scm.root, treeData.files);
    scm.link = { ...scm.link, last_pull_at: new Date().toISOString(), last_tree_etag: treeData.working_tree_etag ?? null };
    if (!treeData.working_tree_etag) await scm.recordBranchEtag();
    log.appendLine(`[pull] ${scm.branch}: ${treeData.files.length} file(s) from the branch working tree`);
  } else {
    const includeAssets = vscode.workspace
      .getConfiguration('hiveku')
      .get<boolean>('includeAssetsOnDownload', true);
    const snap = await api.snapshotUrl(client, scm.link.project_id, includeAssets, undefined, { fresh: true });
    const extracted = await downloadAndExtract(snap.download_url, scm.root);
    // Trash locally tracked files that were deleted remotely on main so they
    // aren't resurrected on the next push/commit (never touching ignored/local-only
    // files, symlinks, or asset extensions omitted by the server when includeAssets is false).
    if (extracted.size > 0) {
      const extractedLower = FOLD_CASE ? new Set([...extracted].map((p) => p.toLowerCase())) : null;
      const localFiles = await walkFiles(scm.root);
      for (const rel of localFiles) {
        if (extracted.has(rel) || (extractedLower && extractedLower.has(rel.toLowerCase()))) continue;
        if (!includeAssets && isSnapshotAssetPath(rel)) continue;
        const abs = await safeProjectTarget(scm.root, rel);
        if (!abs) continue;
        try {
          await vscode.workspace.fs.delete(vscode.Uri.file(abs), { useTrash: true });
        } catch {
          /* already removed */
        }
      }
    }
    scm.link = { ...scm.link, last_pull_at: new Date().toISOString() };
  }
  scm.invalidateBranchTreeCache();
  vcsDiffProvider?.invalidate(scm.link.account_id, scm.link.project_id);
  fileHistoryHandle?.invalidateAll();

  try {
    const detail = await api.projectGet(client, scm.link.project_id);
    const freshName = typeof detail.name === 'string' && detail.name ? detail.name : undefined;
    if (freshName && freshName !== scm.link.project_name) {
      const oldName = scm.link.project_name;
      scm.link = { ...scm.link, project_name: freshName };
      refreshStatusBar();
      vscode.window.showInformationMessage(
        `Project renamed in Hiveku: "${oldName}" is now "${freshName}". Titles updated; the local folder keeps its name.`,
      );
    }
  } catch {
    /* name sync is best-effort */
  }

  await writeProjectLink(scm.root, scm.link);
  if (!onBranch) await captureBaseline(scm.root).catch(() => undefined);
}
