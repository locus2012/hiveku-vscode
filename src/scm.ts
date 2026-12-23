/**
 * Hiveku Source Control provider — a native VS Code SCM panel backed by
 * Supabase (no git). "Changes" shows files that differ from the project's
 * current `main` state; committing saves them back and records a Hiveku commit.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import * as vscode from 'vscode';
import { HivekuMcpClient } from './mcpClient';
import * as api from './hivekuApi';
import { downloadAndExtract } from './download';
import { foldName } from './diskNames';
import { SERVER_MANAGED_REASON } from './serverManaged';
import {
  DiskProbe,
  UNKNOWN_ON_DISK,
  buildManifest,
  captureBaseline,
  materializeTree,
  readBaseManifest,
  isCdnServableAssetPath,
  isIgnoredPath,
  isKeptHere,
  isSnapshotAssetPath,
  landingWords,
  WINDOWS_NAME_WORDS,
  readFileForCommit,
  readLeftOut,
  readProjectLink,
  rememberLeftOut,
  safeProjectTarget,
  storedHashOf,
  takeHivekuSpelling,
  treeFileHash,
  walkFiles,
  writeProjectLink,
  type CommitFile,
  type ProjectLink,
} from './workspace';
// Versions (Wave 2): paged checkout, saving versions, naming. New logic lives
// in these modules; the hooks below are small and named.
import { checkoutTree, commitVersion, localChangesLine, nothingToSaveMessage, saveVersion, serverCaps, type LocalChanges } from './versions';
import { versionNameProblem } from './versionName';
import { promoteMainIfUncommitted, versionAfterPush, type PromoteOutcome } from './versionFlows';

/**
 * Where each extracted path landed, by its name on disk (`landed`), and the
 * folded names of those the disk could not place (`unsure`): Your site's
 * trash pass never trashes either, since the snapshot just wrote them.
 */
export function extractedOnDisk(probe: DiskProbe, extracted: Iterable<string>): { landed: Set<string>; unsure: Set<string> } {
  const landed = new Set<string>();
  const unsure = new Set<string>();
  for (const p of extracted) {
    const onDisk = probe.onDisk(p);
    if (onDisk === UNKNOWN_ON_DISK) unsure.add(foldName(p));
    else landed.add(onDisk);
  }
  return { landed, unsure };
}

export interface RemoteStatus {
  behind: string[]; // changed on Hiveku since you pulled, you didn't touch
  conflict: string[]; // changed on BOTH Hiveku and locally since pull
  yours: string[]; // your local changes (remote unchanged)
  tracked: boolean; // false when no baseline recorded
}

export type ChangeKind = 'modified' | 'added' | 'deleted';

const KIND_PRIORITY: Record<ChangeKind, number> = { deleted: 1, added: 2, modified: 3 };
// Only for comparing VS Code's own file URIs with this folder (isFileInside). What a project path
// opens on disk is asked of the disk (workspace.ts keptPathOnDisk), never decided by platform.
const FOLD_CASE = process.platform === 'darwin' || process.platform === 'win32';
const BRANCH_TREE_CACHE_TTL_MS = 60_000;

/** Run `fn` over `items` with at most `limit` in flight at once. */
async function runLimited<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      await fn(items[idx]);
    }
  });
  await Promise.all(workers);
}

/** Scheme backing the read-only "what Hiveku currently has" side of a diff. */
export const REMOTE_SCHEME = 'hiveku-remote';

/**
 * Dynamic branch marker used by `quickDiffProvider` so open editor tabs
 * automatically diff against whichever branch is currently checked out after
 * `switchBranch()` fires `onDidChange`, without closing/reopening tabs.
 */
export const ACTIVE_BRANCH_SENTINEL = '__active__';

/** Encode the coordinates the content provider needs to fetch one file. A
 *  non-main `branch` makes the provider serve that branch's working-tree copy;
 *  without it the diff's left side was main's file even on a branch. */
export function remoteUri(
  accountId: string,
  projectId: string,
  rel: string,
  branch?: string,
  mode?: 'quickdiff' | 'diff',
): vscode.Uri {
  const params = new URLSearchParams({ account: accountId, project: projectId, path: rel });
  if (branch && branch !== 'main') params.set('branch', branch);
  if (mode) params.set('mode', mode);
  return vscode.Uri.from({
    scheme: REMOTE_SCHEME,
    path: `/${rel}`,
    query: params.toString(),
  });
}

/** Result of the off-main "you're behind" check (working-tree etag compare). */
export interface BranchRemoteStatus {
  /** false when no etag was recorded at the last pull/switch (nothing to compare). */
  tracked: boolean;
  /** true when the live etag differs from the recorded one: someone saved here since. */
  moved: boolean;
  remoteEtag: string | null;
  /** The branch's working tree has edits not yet promoted into a commit. */
  uncommitted: boolean;
}

export class HivekuScm implements vscode.Disposable {
  readonly sc: vscode.SourceControl;
  private readonly changes: vscode.SourceControlResourceGroup;
  private readonly disposables: vscode.Disposable[] = [];
  private statuses = new Map<string, ChangeKind>();
  private dirtyDirs = new Map<string, ChangeKind>();
  private refreshGen = 0;
  private activeRefresh: { gen: number; fromWatcher: boolean; promise: Promise<void> } | undefined;
  private disposed = false;
  private branchTreeCache: { branch: string; at: number; map: Map<string, string> } | undefined;
  private watchTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly branchChanged = new vscode.EventEmitter<string>();
  /** Fires with the new branch name after every switch — from the Switch
   *  Branch command, Create Branch's "Switch to it", Merge's "Resolve on",
   *  and Delete Branch's leave-first — so the status bar never goes stale. */
  readonly onDidChangeBranch = this.branchChanged.event;
  /** Fires after every refresh(), so the status bar's change dot stays current. */
  private readonly refreshed = new vscode.EventEmitter<void>();
  readonly onDidRefresh = this.refreshed.event;
  /** Fires when remote file content may have changed (`undefined` = whole project, string = single rel path). */
  private readonly remoteContentChanged = new vscode.EventEmitter<string | undefined>();
  readonly onDidChangeRemoteContent = this.remoteContentChanged.event;

  constructor(
    private readonly rootUri: vscode.Uri,
    public link: ProjectLink,
    private readonly clientFactory: () => Promise<HivekuMcpClient>,
    private readonly log: vscode.OutputChannel,
  ) {
    this.sc = vscode.scm.createSourceControl('hiveku', `Hiveku: ${link.project_name}`, rootUri);
    this.sc.inputBox.placeholder = 'Version name, e.g. Updated the Home page (saved to Hiveku)';
    this.sc.acceptInputCommand = { command: 'hiveku.commit', title: 'Save a version to Hiveku' };
    this.sc.quickDiffProvider = {
      provideOriginalResource: (uri: vscode.Uri): vscode.Uri | undefined => {
        if (uri.scheme !== 'file') return undefined;
        const rel = this.isFileInside(uri.fsPath);
        if (!rel) return undefined;
        return remoteUri(this.link.account_id, this.link.project_id, rel, ACTIVE_BRANCH_SENTINEL, 'quickdiff');
      },
    };
    this.changes = this.sc.createResourceGroup('changes', 'Changes');

    // Keep the Changes list live. Without a watcher it only ever reflected the
    // last manual refresh, so a file you or an agent just created did not
    // appear — and, before commit() started refreshing unconditionally, was
    // silently left out of the commit. Debounced because an agent editing a
    // project can produce a burst of writes.
    const watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(rootUri, '**/*'),
    );
    const bump = (uri?: vscode.Uri): void => {
      if (this.disposed) return;
      if (uri) {
        const rel = this.isFileInside(uri.fsPath);
        if (!rel) return;
      }
      if (this.watchTimer) clearTimeout(this.watchTimer);
      this.watchTimer = setTimeout(() => {
        this.watchTimer = undefined;
        if (this.disposed) return;
        void this.refresh({ fromWatcher: true }).catch(() => undefined);
      }, 700);
    };
    watcher.onDidCreate(bump);
    watcher.onDidChange(bump);
    watcher.onDidDelete(bump);
    this.disposables.push(this.sc, this.changes, watcher, this.branchChanged, this.refreshed, this.remoteContentChanged);
  }

  get root(): string {
    return this.rootUri.fsPath;
  }

  /**
   * Normalized POSIX relative path when `fsPath` lives inside this project and
   * is not an ignored/local-only path; otherwise `undefined`.
   */
  isFileInside(fsPath: string): string | undefined {
    const resolvedRoot = path.resolve(this.root);
    const resolvedFile = path.resolve(fsPath);
    const cmpRoot = FOLD_CASE ? resolvedRoot.toLowerCase() : resolvedRoot;
    const cmpFile = FOLD_CASE ? resolvedFile.toLowerCase() : resolvedFile;
    const prefix = cmpRoot.endsWith(path.sep) ? cmpRoot : cmpRoot + path.sep;
    if (cmpFile === cmpRoot || !cmpFile.startsWith(prefix)) return undefined;
    const rel = path.relative(resolvedRoot, resolvedFile).split(path.sep).join('/');
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || isIgnoredPath(rel)) return undefined;
    return rel;
  }

  getStatus(rel: string): ChangeKind | undefined {
    return this.statuses.get(rel);
  }

  getStatuses(): ReadonlyMap<string, ChangeKind> {
    return this.statuses;
  }

  /**
   * This folder's own changes by kind, as the last refresh found them: the ones a new download of its branch writes over.
   * With hiveku.includeAssetsOnDownload off, Your site's download holds no pictures or fonts and leaves this folder's as
   * they are (pullFiles), so a changed SVG is in no count. A Switch writes a branch's whole tree: `everyFile` counts all.
   */
  localChanges(everyFile = false): LocalChanges {
    const onMain = this.branch === 'main';
    const leavesAssets = onMain && !everyFile && !this.includeAssets();
    const changes: LocalChanges = { modified: 0, added: 0, deleted: 0, ...(onMain ? { textOnly: true } : {}) };
    for (const [rel, kind] of this.statuses) if (!leavesAssets || !isSnapshotAssetPath(rel)) changes[kind] += 1;
    return changes;
  }

  /** Whether Your site's download holds its pictures, fonts and videos (hiveku.includeAssetsOnDownload). */
  private includeAssets(): boolean {
    return vscode.workspace.getConfiguration('hiveku').get<boolean>('includeAssetsOnDownload', true);
  }

  getDirtyDirectories(): ReadonlyMap<string, ChangeKind> {
    return this.dirtyDirs;
  }

  invalidateBranchTreeCache(): void {
    this.branchTreeCache = undefined;
  }

  dispose(): void {
    this.disposed = true;
    this.refreshGen++;
    if (this.watchTimer) clearTimeout(this.watchTimer);
    this.watchTimer = undefined;
    for (const d of this.disposables) d.dispose();
  }

  get branch(): string {
    return this.link.branch || 'main';
  }

  /** Recompute local-vs-Hiveku diff and populate the Changes group. On `main`
   *  we use the server-side diff; on a branch we diff locally against the
   *  branch's S3 tree (which never touches the live project). */
  async refresh(opts: { fromWatcher?: boolean } = {}): Promise<void> {
    if (this.disposed) return;
    // Never let a debounced watcher refresh (which may use branchTreeCache)
    // supersede an in-flight explicit refresh — just await the explicit one.
    if (opts.fromWatcher && this.activeRefresh && !this.activeRefresh.fromWatcher) {
      return this.activeRefresh.promise;
    }

    const gen = ++this.refreshGen;
    const branch = this.branch;
    const run = this.runRefresh(gen, branch, !!opts.fromWatcher);
    const slot = { gen, fromWatcher: !!opts.fromWatcher, promise: run };
    this.activeRefresh = slot;
    try {
      await run;
    } finally {
      if (this.activeRefresh === slot) this.activeRefresh = undefined;
    }
    // If a newer refresh superseded this one while we were still active on the
    // same branch, wait for that newer refresh so callers like commit()/pull()
    // /switchBranch() never observe stale `statuses` or `sc.count`.
    while (!this.disposed && this.branch === branch && this.activeRefresh && this.activeRefresh.gen > gen) {
      await this.activeRefresh.promise;
    }
  }

  private async runRefresh(gen: number, branch: string, fromWatcher: boolean): Promise<void> {
    const stale = (): boolean => this.disposed || gen !== this.refreshGen || this.branch !== branch;

    const client = await this.clientFactory();
    if (stale()) return;

    let changed: string[] = [];
    let added: string[] = [];
    let deleted: string[] = [];

    if (branch === 'main') {
      const manifest = await buildManifest(this.root);
      if (stale()) return;
      const status = await api.filesStatus(client, this.link.project_id, manifest);
      if (stale()) return;
      changed = status.changed.map((f) => f.path);
      added = status.only_local.map((f) => f.path);
      deleted = status.only_remote.map((f) => f.path);
    } else {
      let treeMap: Map<string, string>;
      if (
        fromWatcher &&
        this.branchTreeCache &&
        this.branchTreeCache.branch === branch &&
        Date.now() - this.branchTreeCache.at < BRANCH_TREE_CACHE_TTL_MS
      ) {
        treeMap = this.branchTreeCache.map;
      } else {
        // Paged (versions.ts): a whole-tree answer is refused over 150 MB.
        const tree = await checkoutTree(client, this.link.project_id, branch);
        if (stale()) return;
        treeMap = new Map(tree.files.map((f) => [f.path, treeFileHash(f.content, f.encoding)]));
        this.branchTreeCache = { branch, at: Date.now(), map: treeMap };
      }
      const localMap = new Map<string, string>();
      for (const rel of await walkFiles(this.root)) {
        if (stale()) return;
        let buf: Buffer;
        try {
          buf = await fs.readFile(path.join(this.root, rel));
        } catch {
          continue;
        }
        localMap.set(rel, storedHashOf(buf).hash);
      }
      if (stale()) return;
      for (const [p, h] of localMap) {
        if (!treeMap.has(p)) added.push(p);
        else if (treeMap.get(p) !== h) changed.push(p);
      }
      for (const p of treeMap.keys()) if (!localMap.has(p)) deleted.push(p);
    }
    // A path the local walk never sees (IGNORE_DIRS, Hiveku's own files, files Hiveku left out of a
    // save, and a name the disk opens as one of those: letter case, a long s, an 8.3 short name) is
    // missing here, not deleted: never list it as a deletion, or saving a version would delete it
    // from Hiveku.
    const leftOut = await readLeftOut(this.root, branch);
    if (stale()) return;
    const probe = new DiskProbe(this.root);
    deleted = deleted.filter((p) => !isKeptHere(this.root, p, leftOut, probe));

    const prevAdded = new Set<string>();
    for (const [p, k] of this.statuses) if (k === 'added') prevAdded.add(p);

    this.statuses.clear();
    this.dirtyDirs.clear();
    const states: vscode.SourceControlResourceState[] = [];
    const record = (p: string, kind: ChangeKind): void => {
      this.statuses.set(p, kind);
      states.push(this.resourceState(p, kind));
      let dir = path.posix.dirname(p);
      while (dir && dir !== '.') {
        const cur = this.dirtyDirs.get(dir);
        if (!cur || KIND_PRIORITY[kind] > KIND_PRIORITY[cur]) {
          this.dirtyDirs.set(dir, kind);
        }
        const next = path.posix.dirname(dir);
        if (next === dir) break;
        dir = next;
      }
    };
    for (const p of changed) record(p, 'modified');
    for (const p of added) record(p, 'added');
    for (const p of deleted) record(p, 'deleted');

    this.changes.resourceStates = states;
    this.sc.count = states.length;
    this.sc.inputBox.placeholder =
      branch === 'main'
        ? 'Version name for Your site (main), e.g. Updated the Home page'
        : `Version name for ${branch}, e.g. Updated the Home page`;

    // When the working tree is fully in sync with remote `main` — which is the
    // state right after a commit made out-of-band (e.g. Claude Code calling
    // project_vcs_commit via MCP) — re-anchor the "you're behind" baseline so it
    // stays accurate. Only fires when local == remote, so it can never mask a
    // genuine behind state (that leaves files in the change set).
    if (branch === 'main' && states.length === 0) {
      await captureBaseline(this.root).catch(() => undefined);
      if (stale()) return;
    }

    // Notify QuickDiff if any path flipped into or out of 'added' status.
    const nextAdded = new Set(added);
    for (const p of prevAdded) {
      if (!nextAdded.has(p)) this.remoteContentChanged.fire(p);
    }
    for (const p of nextAdded) {
      if (!prevAdded.has(p)) this.remoteContentChanged.fire(p);
    }

    this.refreshed.fire();
  }

  /**
   * Detect whether Hiveku has moved ahead of your last pull (GitHub-style
   * "you're behind"). Compares the recorded baseline (remote state at pull) to
   * (a) current remote via project_files_status and (b) the local working tree.
   */
  async remoteStatus(): Promise<RemoteStatus> {
    const baseline = await readBaseManifest(this.root);
    if (!baseline) return { behind: [], conflict: [], yours: [], tracked: false };

    const client = await this.clientFactory();
    // Diff baseline (sent as "local") against current Hiveku → what remote changed since pull.
    const remote = await api.filesStatus(client, this.link.project_id, baseline);
    // Never a file this folder keeps (Hiveku's own files, files it left out of a save, and a name
    // the disk opens as one of those): no Pull brings one in, so it would say "moved ahead" on
    // every Push and Save a version.
    const leftOut = await readLeftOut(this.root, this.branch);
    const probe = new DiskProbe(this.root);
    const remoteChanged = new Set<string>(
      [
        ...remote.changed.map((f) => f.path),
        ...remote.only_remote.map((f) => f.path), // added on Hiveku
        ...remote.only_local.map((f) => f.path), // deleted on Hiveku
      ].filter((p) => !isKeptHere(this.root, p, leftOut, probe)),
    );

    // Local working tree vs baseline → what you changed since pull.
    const baseMap = new Map(baseline.map((e) => [e.path, e.sha256]));
    const localMap = new Map((await buildManifest(this.root)).map((e) => [e.path, e.sha256]));
    const localChanged = new Set<string>();
    for (const [p, h] of localMap) if (baseMap.get(p) !== h) localChanged.add(p);
    for (const p of baseMap.keys()) if (!localMap.has(p)) localChanged.add(p);

    return {
      tracked: true,
      conflict: [...remoteChanged].filter((p) => localChanged.has(p)),
      behind: [...remoteChanged].filter((p) => !localChanged.has(p)),
      yours: [...localChanged].filter((p) => !remoteChanged.has(p)),
    };
  }

  /** Re-record the baseline as the current tree (after pull/clone/commit). */
  async captureBaseline(): Promise<void> {
    await captureBaseline(this.root);
  }

  /**
   * Off-main counterpart of remoteStatus(). main's guard diffs a base manifest
   * against project_files_status; a branch has no such server diff, but its
   * ref carries a working-tree fingerprint (working_tree_etag). The etag we
   * recorded at the last pull/switch/push is compared with the live one — a
   * change means another writer (a person in the builder, an agent's
   * project_files_bulk_save({branch})) saved on this branch since, and a push
   * now would overwrite that work. Without a recorded etag there is nothing to
   * compare, so the guard stays silent rather than crying wolf.
   */
  async branchRemoteStatus(): Promise<BranchRemoteStatus> {
    const client = await this.clientFactory();
    const ref = (await api.vcsBranches(client, this.link.project_id)).find((b) => b.branch_name === this.branch);
    const remoteEtag = ref?.working_tree_etag ?? null;
    const recorded = this.link.last_tree_etag ?? null;
    const tracked = !!recorded && !!remoteEtag;
    return {
      tracked,
      moved: tracked && recorded !== remoteEtag,
      remoteEtag,
      uncommitted: ref?.uncommitted === true,
    };
  }

  /**
   * Record the branch's working-tree etag in the link. Pass the value when a
   * response already carried it (checkout, bulk save); otherwise it is read
   * from project_vcs_branches. Best-effort: a failure here must never fail the
   * operation that just succeeded, it only means the next guard stays silent.
   */
  async recordBranchEtag(etag?: string | null): Promise<void> {
    if (this.branch === 'main') return;
    try {
      let value = etag ?? null;
      if (!value) {
        const client = await this.clientFactory();
        const ref = (await api.vcsBranches(client, this.link.project_id)).find((b) => b.branch_name === this.branch);
        value = ref?.working_tree_etag ?? null;
      }
      this.link = { ...this.link, last_tree_etag: value };
      await writeProjectLink(this.root, this.link);
    } catch (e) {
      this.log.appendLine(`[etag] could not record working_tree_etag for ${this.branch}: ${(e as Error).message}`);
    }
  }

  /** The shared "Hiveku moved" modal for commit/push off main. Returns true to proceed. */
  private async confirmBranchNotMoved(verb: 'Saving a version' | 'Pushing'): Promise<boolean> {
    const rs = await this.branchRemoteStatus();
    if (!rs.tracked || !rs.moved) return true;
    const choice = await vscode.window.showWarningMessage(
      `Branch "${this.branch}" changed on Hiveku since you last pulled it. ${verb} now overwrites those changes.`,
      {
        modal: true,
        detail:
          'Someone else (the builder, or an agent using the branch-aware file tools) saved on this branch ' +
          'after your last pull or switch. Pull first to bring their work in, then re-apply yours.',
      },
      'Pull first',
      verb === 'Saving a version' ? 'Save anyway' : 'Push anyway',
    );
    if (choice === 'Pull first') {
      await vscode.commands.executeCommand('hiveku.pull', this);
      return false;
    }
    return choice === 'Save anyway' || choice === 'Push anyway';
  }

  /** Switch the working tree to another branch (materializes its content). */
  async switchBranch(branchName: string): Promise<void> {
    // Refresh BEFORE deciding. sc.count is only ever set inside refresh(), and
    // nothing watches the filesystem, so a tree that was clean at the last
    // refresh reports 0 no matter what has been edited or created since — the
    // warning was skipped exactly when it mattered most. materializeTree then
    // rm's every local file not in the target branch, so a file the operator or
    // an agent just created was deleted with no prompt at all.
    await this.refresh();
    const detail = localChangesLine(this.localChanges(true), 'delete', 'branch');
    if (detail) {
      const ok = await vscode.window.showWarningMessage(`Switch to "${branchName}"?`, { modal: true, detail }, 'Switch');
      if (ok !== 'Switch') return;
    }
    const client = await this.clientFactory();
    // Paged: switching to Your site reads its whole tree, refused unpaged over 150 MB.
    const tree = await checkoutTree(client, this.link.project_id, branchName, {
      onNote: (note) => this.log.appendLine(`[switch] ${note}`),
    });
    // Files Hiveku left out of a save on the branch being left or the one being entered: this
    // folder holds the only copy, so the switch neither deletes nor replaces one.
    const leaving = await readLeftOut(this.root, this.branch);
    const entering = await readLeftOut(this.root, branchName);
    const keep = new Set([...leaving, ...entering]);
    const twins = await materializeTree(this.root, tree.files, { keep });
    this.logCaseTwins('switch', twins);
    // A name in the entered branch's tree that the disk opens as a file kept only because the branch
    // being left had it left out (a teammate's Data/Brand-Guide.md over this folder's
    // data/brand-guide.md, on a Mac) was left unwritten above. That kept file is remembered for the
    // entered branch too, so the refresh there keeps it as the switch did: the teammate's file is
    // never listed as deleted, and never deleted from Hiveku by a Save a version (review n6 of
    // VE-A46). Every other entry stays per branch (review m2).
    const carried = [...new Set(twins.map((t) => t.keptOnDisk))].filter((p) => leaving.has(p) && !entering.has(p));
    if (carried.length > 0) {
      await rememberLeftOut(this.root, branchName, carried).catch((e) =>
        this.log.appendLine(`[switch] could not remember the files kept from ${this.branch}: ${(e as Error).message}`),
      );
    }
    this.link = {
      ...this.link,
      branch: branchName,
      last_pull_at: new Date().toISOString(),
      // The checkout carries the tree fingerprint on current servers; older
      // ones do not, and recordBranchEtag() below then reads it from the
      // branch list. Cleared for main, whose guard is the base manifest.
      last_tree_etag: branchName === 'main' ? null : (tree.working_tree_etag ?? null),
    };
    await writeProjectLink(this.root, this.link);
    if (branchName !== 'main' && !tree.working_tree_etag) await this.recordBranchEtag();
    this.branchTreeCache = undefined;
    await this.refresh();
    this.remoteContentChanged.fire(undefined);
    this.branchChanged.fire(branchName);
    vscode.window.showInformationMessage(`Switched to branch "${branchName}".`);
  }

  /**
   * The file half of Pull (and of Revert and Go back, which pull after they
   * move Hiveku): make this folder match Hiveku's copy of its branch.
   * - A branch: its whole tree replaces the folder (materializeTree): files in
   *   the tree are written, local files not in it are deleted, and the
   *   branch's working-tree etag is recorded.
   * - Your site (main): the project's snapshot is extracted over the folder,
   *   then local files the snapshot lacks are moved to the trash (never asset
   *   files when the snapshot left assets out).
   * Either way, what was written has Hiveku's spelling afterwards
   * (takeHivekuSpelling).
   * Hiveku's own files and files it left out of a save are never written,
   * deleted or trashed (workspace.ts isKeptPath), nor is a path the disk
   * opens as one of them or cannot place (keptPathOnDisk): they stay as they
   * are.
   * The caller writes the link (this.link) and, on Your site, the baseline.
   */
  async pullFiles(client: HivekuMcpClient): Promise<void> {
    if (this.branch !== 'main') {
      const treeData = await checkoutTree(client, this.link.project_id, this.branch, {
        onNote: (note) => this.log.appendLine(`[pull] ${note}`),
      });
      this.logCaseTwins('pull', await materializeTree(this.root, treeData.files));
      this.link = { ...this.link, last_pull_at: new Date().toISOString(), last_tree_etag: treeData.working_tree_etag ?? null };
      if (!treeData.working_tree_etag) await this.recordBranchEtag();
      this.log.appendLine(`[pull] ${this.branch}: ${treeData.files.length} file(s) from the branch working tree`);
      return;
    }
    const includeAssets = this.includeAssets();
    const snap = await api.snapshotUrl(client, this.link.project_id, includeAssets, undefined, { fresh: true });
    const leftOut = await readLeftOut(this.root, this.branch);
    const extracted = await downloadAndExtract(snap.download_url, this.root, {
      keep: leftOut,
      onKeptCaseTwin: (rel, keptOnDisk) => this.logCaseTwins('pull', [{ path: rel, keptOnDisk }]),
    });
    // Trash locally tracked files that were deleted remotely on main so they
    // aren't resurrected on the next push/commit (never touching ignored/local-only
    // files, Hiveku's own files, symlinks, or asset extensions omitted by the server
    // when includeAssets is false).
    if (extracted.size > 0) {
      // The local files the snapshot just wrote, by their names on disk: on a folder that folds
      // names, Index.html extracted over a local index.html is that same file, never trashed.
      const probe = new DiskProbe(this.root);
      const { landed, unsure } = extractedOnDisk(probe, extracted);
      const localFiles = await walkFiles(this.root);
      for (const rel of localFiles) {
        if (extracted.has(rel) || landed.has(rel) || unsure.has(foldName(rel))) continue;
        if (!includeAssets && isSnapshotAssetPath(rel)) continue;
        const abs = await safeProjectTarget(this.root, rel, leftOut, probe);
        if (!abs) continue;
        try {
          await vscode.workspace.fs.delete(vscode.Uri.file(abs), { useTrash: true });
        } catch {
          /* already removed */
        }
      }
      // A file the snapshot spells in another letter case was written into this folder's, which kept its name.
      if ([...landed].some((onDisk) => !extracted.has(onDisk))) await takeHivekuSpelling(this.root, extracted, leftOut);
    }
    this.link = { ...this.link, last_pull_at: new Date().toISOString() };
  }

  /**
   * One output line per path a download left unwritten because the disk opens it as a file this folder keeps,
   * cannot place it, or, on Windows, because Windows cannot store its name as written (no second file is involved).
   */
  private logCaseTwins(step: string, twins: ReadonlyArray<{ path: string; keptOnDisk: string }>): void {
    for (const t of twins) {
      const words = landingWords(t.keptOnDisk, t.path);
      this.log.appendLine(`[${step}] left ${t.path} out: ${words}.${words === WINDOWS_NAME_WORDS ? '' : ' Neither is changed.'}`);
    }
  }

  private resourceState(rel: string, kind: ChangeKind): vscode.SourceControlResourceState {
    const resourceUri = vscode.Uri.file(path.join(this.root, rel));
    // Modified files open a native side-by-side diff; deleted files open the
    // remote version; added files open locally. Badges (M/A/D) and colors come
    // from HivekuDecorationProvider (FileDecorationProvider).
    const command: vscode.Command =
      kind === 'modified'
        ? {
            command: 'vscode.diff',
            title: 'Compare with Hiveku',
            arguments: [
              remoteUri(this.link.account_id, this.link.project_id, rel, this.branch, 'diff'),
              resourceUri,
              `${path.basename(rel)} — Hiveku (${this.branch}) ↔ local`,
            ],
          }
        : kind === 'deleted'
          ? {
              command: 'vscode.open',
              title: 'Open Remote Version',
              arguments: [remoteUri(this.link.account_id, this.link.project_id, rel, this.branch, 'diff')],
            }
          : { command: 'vscode.open', title: 'Open', arguments: [resourceUri] };
    return {
      resourceUri,
      command,
      decorations: {
        strikeThrough: kind === 'deleted',
        tooltip: `${kind} — ${rel}`,
      },
    };
  }

  /**
   * Restore ONE file to Hiveku's current content.
   *
   * Until now the only way to undo a single bad local edit was hiveku.pull,
   * which overwrites the entire tree — so reverting one file meant losing every
   * other uncommitted change too.
   */
  async discardFile(rel: string): Promise<void> {
    const kind = this.statuses.get(rel);
    const ok = await vscode.window.showWarningMessage(
      `Discard local changes to ${rel}?`,
      {
        modal: true,
        detail:
          kind === 'added'
            ? 'This file does not exist on Hiveku, so it will be DELETED from this folder.'
            : "This file will be replaced with Hiveku's current content. Local edits are lost.",
      },
      'Discard',
    );
    if (ok !== 'Discard') return;

    const abs = await safeProjectTarget(this.root, rel);
    if (!abs) {
      vscode.window.showWarningMessage(`Cannot discard unsafe or local-only path: ${rel}`);
      return;
    }
    if (kind === 'added') {
      await fs.rm(abs, { force: true });
    } else {
      const client = await this.clientFactory();
      // The BRANCH's copy, preserving binary bytes when base64-encoded.
      const raw = await api.fileGetRaw(client, this.link.project_id, rel, this.branch);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      const buf = raw.encoding === 'base64' ? Buffer.from(raw.content, 'base64') : Buffer.from(raw.content, 'utf8');
      await fs.writeFile(abs, buf);
    }
    await this.refresh();
    this.remoteContentChanged.fire(rel);
    vscode.window.showInformationMessage(`Discarded local changes to ${rel}.`);
  }

  /** Overwrite local files with given content (used to drop conflict markers in). */
  async writeFiles(files: Record<string, string>): Promise<void> {
    for (const [rel, content] of Object.entries(files)) {
      const abs = await safeProjectTarget(this.root, rel);
      if (!abs) continue;
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, content, 'utf8');
    }
  }

  /** Commit current changes back to Hiveku's active branch. Returns true when Hiveku state changed. */
  async commit(): Promise<boolean> {
    let message = this.sc.inputBox.value.trim();
    if (!message) {
      // Asked here rather than refused: the status bar's change dot runs this
      // command too, and the Source Control box is not on screen then.
      const typed = await vscode.window.showInputBox({
        title: `Save a version of ${this.branch === 'main' ? 'Your site (main)' : this.branch}`,
        prompt: 'Name this version for History: what changed, in plain words.',
        placeHolder: 'e.g. Updated the pricing section on the Home page',
        validateInput: (v: string) => versionNameProblem(v),
      });
      if (typed === undefined) return false;
      message = typed.trim();
    }
    // The server keeps a VS Code version name exactly as sent, so the plain-
    // language rule (no paths, file types, "fix:" or "AI:") is checked here.
    const nameProblem = versionNameProblem(message);
    if (nameProblem) {
      vscode.window.showWarningMessage(nameProblem);
      return false;
    }
    // ALWAYS refresh — never commit from a cached status map.
    //
    // This used to refresh only when statuses was EMPTY, and statuses is
    // populated solely by refresh(). So the common path was: the view refreshed
    // at window open, you or an agent then created three new files, the Changes
    // list still showed the old set, and commit built its file list from that
    // stale map — silently omitting the new files while reporting success.
    // Content of already-tracked files was read fresh at commit time, which
    // made it maximally deceptive: most of the commit was correct.
    await this.refresh();
    if (this.statuses.size === 0) {
      // Versions: "everything is already a version" only when Hiveku said so.
      const outcome = await this.promoteIfUncommitted(message);
      if (outcome !== 'offered') {
        vscode.window.showInformationMessage(nothingToSaveMessage(outcome));
        return false;
      }
      return true;
    }

    // "You're behind" guard. On main: base manifest vs project_files_status.
    // Off main: the recorded working-tree etag vs the live one.
    if (this.branch !== 'main') {
      if (!(await this.confirmBranchNotMoved('Saving a version'))) return false;
    }
    if (this.branch === 'main') {
      const rs = await this.remoteStatus();
      if (rs.tracked && (rs.behind.length > 0 || rs.conflict.length > 0)) {
        const detail = rs.conflict.length
          ? `${rs.conflict.length} file(s) you changed also changed on Hiveku (conflict).`
          : `${rs.behind.length} file(s) changed on Hiveku since you pulled.`;
        const choice = await vscode.window.showWarningMessage(
          `Hiveku has moved ahead — ${detail} Saving a version now overwrites those remote changes.`,
          { modal: true },
          'Pull first',
          'Save anyway',
        );
        if (choice === 'Pull first') {
          await vscode.commands.executeCommand('hiveku.pull', this);
          return false;
        }
        if (choice !== 'Save anyway') return false;
      }
    }

    const filesToSend = [...this.statuses.entries()].filter(([, k]) => k !== 'deleted').map(([p]) => p);
    const deletedFiles = [...this.statuses.entries()].filter(([, k]) => k === 'deleted').map(([p]) => p);

    const client = await this.clientFactory();
    const files: CommitFile[] = [];
    for (const rel of filesToSend) {
      files.push(await readFileForCommit(this.root, rel));
    }
    // A server with versions records who saved it (source 'vscode').
    const caps = await serverCaps(client);

    // Versions (D1): 409 nothing_to_commit is "already a version", not an error.
    const result = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.SourceControl, title: `Saving a version of ${this.branch === 'main' ? 'Your site (main)' : this.branch}…` },
      () => commitVersion(client, this.link.project_id, message, files, deletedFiles, this.branch, caps),
    );
    if (result.outcome === 'nothing') {
      this.log.appendLine(`[commit] ${this.branch}: already a version (nothing_to_commit)`);
      this.sc.inputBox.value = '';
      vscode.window.showInformationMessage('Already saved as a version. Nothing new to save.');
      // The files sent already match Hiveku: re-anchor main's behind-guard. A
      // branch's etag did not move, so the recorded one stays.
      if (this.branch === 'main') await this.captureBaseline().catch(() => undefined);
      await this.refresh();
      return false;
    }
    const commit = result.commit;
    this.log.appendLine(
      `[commit] ${this.branch} ${commit.id} "${message}" — ${commit.files_committed} changed, ${commit.files_deleted} deleted`,
    );
    // VE-A46: a branch version leaves Hiveku's own files out and names them (skipped.server_managed_paths).
    // This folder keeps them from now on, as push does with left_out.
    const sentPaths = new Set(filesToSend);
    const keptByHiveku = api.serverManagedSkipped(commit).filter((p) => sentPaths.has(p));
    if (keptByHiveku.length > 0) {
      this.log.appendLine(`[commit] Hiveku left out ${keptByHiveku.length} of its own file(s), kept in this folder only: ${keptByHiveku.join(', ')}`);
      await rememberLeftOut(this.root, this.branch, keptByHiveku).catch((e) =>
        this.log.appendLine(`[commit] could not record the files Hiveku left out: ${(e as Error).message}`),
      );
    }
    this.link = { ...this.link, last_commit_id: commit.id, last_pull_at: new Date().toISOString() };
    await writeProjectLink(this.root, this.link);
    this.sc.inputBox.value = '';
    vscode.window.showInformationMessage(
      `Saved a version on Hiveku: "${message}" (${commit.files_committed} file(s) saved` +
        (commit.files_deleted ? `, ${commit.files_deleted} deleted` : '') + ').' +
        (keptByHiveku.length > 0
          ? ` Hiveku left out ${keptByHiveku.length} of its own file(s), which stay only in this folder: ${keptByHiveku.slice(0, 3).join(', ')}${keptByHiveku.length > 3 ? ', …' : ''}.`
          : ''),
    );

    // Local now matches Hiveku — reset the baseline so future behind-detection is accurate.
    this.branchTreeCache = undefined;
    if (this.branch === 'main') await this.captureBaseline().catch(() => undefined);
    else await this.recordBranchEtag();
    await this.refresh();
    this.remoteContentChanged.fire(undefined);
    return true;
  }

  /**
   * Local tree == branch tree, but the branch's WORKING TREE may still hold
   * edits that never became a commit: a push from this extension, or an
   * agent's project_files_bulk_save({branch}), both write the tree without
   * committing. A commit with NO files promotes them. Returns 'offered' when
   * the user was offered (and took or declined) that path; otherwise why not
   * (versions.ts nothingToSaveMessage words it), so "everything is already a
   * version" is only said when Hiveku said so.
   */
  private async promoteIfUncommitted(message: string): Promise<PromoteOutcome> {
    // Your site (main): versionFlows decides from the server's status whether
    // Hiveku holds changes that are not a version yet (old servers: never).
    if (this.branch === 'main') {
      const client = await this.clientFactory();
      return promoteMainIfUncommitted({
        client,
        projectId: this.link.project_id,
        name: message,
        log: this.log,
        inputBox: this.sc.inputBox,
      });
    }
    let rs: BranchRemoteStatus;
    try {
      rs = await this.branchRemoteStatus();
    } catch {
      return 'unknown';
    }
    if (!rs.uncommitted) return 'clean';
    const choice = await vscode.window.showInformationMessage(
      `No local changes, but branch "${this.branch}" has changes on Hiveku that aren't a version yet (pushed or saved elsewhere). Save them as a version named "${message}"?`,
      { modal: true, detail: 'Saves the branch as it is on Hiveku as a version. No files are uploaded again.' },
      'Save version',
    );
    if (choice !== 'Save version') return 'offered';
    const client = await this.clientFactory();
    const result = await saveVersion(client, this.link.project_id, message, this.branch, await serverCaps(client));
    if (result.outcome === 'saved') {
      this.log.appendLine(`[commit] ${this.branch} ${result.commit.id} "${message}" — promoted working tree`);
      this.link = { ...this.link, last_commit_id: result.commit.id };
      await writeProjectLink(this.root, this.link);
      vscode.window.showInformationMessage(`Saved a version of "${this.branch}": "${message}".`);
    } else {
      vscode.window.showInformationMessage(`"${this.branch}" is already saved as a version.`);
    }
    this.sc.inputBox.value = '';
    // A version does not change a branch's working tree, so its etag is the
    // one read BEFORE the modal (the tree this clean folder matches). A fresh
    // read here could be someone else's save made while the modal was open,
    // and recording it would silence the next "branch changed" warning.
    if (rs.remoteEtag) await this.recordBranchEtag(rs.remoteEtag);
    return 'offered';
  }

  /**
   * Reliable bulk push of ALL local changes to Hiveku, ROUTED BY LANE. This
   * exists because commit() sends everything in ONE project_vcs_commit — fine
   * for a few text edits, but it (a) chokes on hundreds of images / 100MB+
   * (base64 through the MCP transport times out) and (b) puts CDN-servable
   * images in builder_code_versions, which renders in the Fly preview but is
   * dropped from the deploy bundle by asset-build-bypass — so they go missing
   * on deploy. push() instead:
   *   - diffs binary-aware (the main-branch text-only status misses images),
   *   - routes each changed file to the correct lane:
   *       • CDN-servable binary (public/<subdir>/image|font|video) → assets_upload
   *         (builder_project_assets + S3 + CDN — the lane the deploy serves),
   *       • code/text + src/ assets + public/ root → project_files_bulk_save
   *         (builder_code_versions), in small per-batch-verified chunks,
   *   - verifies each batch/upload and reports the exact failed paths.
   */
  async push(): Promise<boolean> {
    const client = await this.clientFactory();

    // Binary-aware diff — works on main AND branch, and includes images (the
    // main-branch text-only project_files_status would silently drop them).
    // Paged: Your site's whole tree is refused in one answer over 150 MB.
    const tree = await checkoutTree(client, this.link.project_id, this.branch, {
      onNote: (note) => this.log.appendLine(`[push] ${note}`),
    });
    const treeMap = new Map(tree.files.map((f) => [f.path, treeFileHash(f.content, f.encoding)]));
    const localPaths = await walkFiles(this.root);
    const localSet = new Set(localPaths);
    const toSend: string[] = [];
    for (const rel of localPaths) {
      const buf = await fs.readFile(path.join(this.root, rel));
      if (!treeMap.has(rel) || treeMap.get(rel) !== storedHashOf(buf).hash) toSend.push(rel);
    }
    // A remote path missing locally is NOT reliable evidence the user deleted it.
    // walkFiles skips IGNORE_DIRS by NAME at any depth (workspace.ts), so a
    // remote file living under dist/, build/, out/, .cache/ or .claude/, or
    // itself named like one (a site's public .env), never appears in the local
    // walk and would be classified as a deletion. Never delete those — the
    // local copy simply cannot see them. The same for Hiveku's own files and
    // files it left out of a save (an old branch can still hold a soul.md).
    const leftOut = await readLeftOut(this.root, this.branch);
    const allMissing = [...treeMap.keys()].filter((p) => !localSet.has(p));
    const probe = new DiskProbe(this.root);
    const shielded = allMissing.filter((p) => isKeptHere(this.root, p, leftOut, probe));
    let toDelete = allMissing.filter((p) => !isKeptHere(this.root, p, leftOut, probe));
    if (shielded.length > 0) {
      this.log.appendLine(
        `[push] not deleting ${shielded.length} remote path(s) this folder never syncs (ignored, or Hiveku's own files): ${shielded.slice(0, 5).join(', ')}${shielded.length > 5 ? '…' : ''}`,
      );
    }

    if (toSend.length === 0 && toDelete.length === 0) {
      vscode.window.showInformationMessage('Nothing to push — already in sync with Hiveku.');
      return false;
    }

    // Same "you're behind" guard as commit(): base manifest on main, the
    // working-tree etag off main.
    if (this.branch !== 'main') {
      if (!(await this.confirmBranchNotMoved('Pushing'))) return false;
    }
    if (this.branch === 'main') {
      const rs = await this.remoteStatus();
      if (rs.tracked && (rs.behind.length > 0 || rs.conflict.length > 0)) {
        const detail = rs.conflict.length
          ? `${rs.conflict.length} file(s) you changed also changed on Hiveku (conflict).`
          : `${rs.behind.length} file(s) changed on Hiveku since you pulled.`;
        const choice = await vscode.window.showWarningMessage(
          `Hiveku has moved ahead — ${detail} Pushing now overwrites those remote changes.`,
          { modal: true },
          'Pull first',
          'Push anyway',
        );
        if (choice === 'Pull first') {
          await vscode.commands.executeCommand('hiveku.pull', this);
          return false;
        }
        if (choice !== 'Push anyway') return false;
      }
    }

    let deletionsSkipped = false;
    if (toDelete.length > 0) {
      const preview = toDelete.slice(0, 10).map((p) => `  • ${p}`).join('\n');
      const more = toDelete.length > 10 ? `\n  …and ${toDelete.length - 10} more` : '';
      const choice = await vscode.window.showWarningMessage(
        `Push will DELETE ${toDelete.length} file(s) from Hiveku.`,
        {
          modal: true,
          detail:
            `These exist on Hiveku but not in this folder:\n${preview}${more}\n\n` +
            `If you downloaded this project without assets, or these live in a folder ` +
            `the extension ignores, they are not really gone — deleting them here removes ` +
            `them from Hiveku for everyone.`,
        },
        'Upload changes only',
        'Upload and delete',
      );
      if (choice === undefined) return false;
      if (choice === 'Upload changes only') {
        this.log.appendLine(`[push] user declined ${toDelete.length} deletion(s); uploading changes only`);
        deletionsSkipped = true;
        toDelete = [];
      }
      if (toSend.length === 0 && toDelete.length === 0) {
        vscode.window.showInformationMessage('Nothing to push — deletions were skipped.');
        return false;
      }
    }

    // Read + lane-classify every changed file up front.
    const ASSET_B64_CAP = 34_000_000; // ~25MB decoded — the assets_upload server cap
    const codeFiles: CommitFile[] = [];
    const assetFiles: CommitFile[] = [];
    const oversized: string[] = [];
    for (const rel of toSend) {
      const cf = await readFileForCommit(this.root, rel);
      if (cf.encoding === 'base64' && isCdnServableAssetPath(rel)) {
        if (cf.content.length > ASSET_B64_CAP) oversized.push(rel);
        else assetFiles.push(cf);
      } else {
        codeFiles.push(cf);
      }
    }

    const BATCH_FILES = 40;
    const BATCH_BYTES = 4_000_000; // well under the server's 20MB cap — sized for MCP-transport reliability
    const failedPaths: string[] = [];
    // Files a save answered it left out as Hiveku's own (left_out, reason server_managed): landed.
    const keptByHiveku = new Set<string>();
    let saved = 0;
    let deleted = 0;
    const deletedPaths: string[] = [];
    let cancelledTotal = 0;
    let lastEtag: string | null | undefined;
    if (this.branch !== 'main' && assetFiles.length > 0) {
      this.log.appendLine(
        `[push] assets are shared across branches — ${assetFiles.length} asset(s) upload to the project's asset store, not to "${this.branch}"`,
      );
    }

    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Pushing to Hiveku (${this.branch})…`, cancellable: true },
      async (progress, token) => {
        // ── Code lane: batched, per-batch-verified bulk_save ──────────────────
        let batch: CommitFile[] = [];
        let batchBytes = 0;
        let batchNo = 0;
        let cancelledCode = 0;
        const flush = async (): Promise<void> => {
          if (batch.length === 0) return;
          if (token.isCancellationRequested) {
            cancelledCode += batch.length;
            batch = [];
            batchBytes = 0;
            return;
          }
          batchNo++;
          let files = batch;
          let continuations = 0;
          batch = [];
          batchBytes = 0;
          for (let attempt = 1; attempt <= 2; attempt++) {
            if (token.isCancellationRequested) {
              cancelledCode += files.length;
              return;
            }
            let r;
            try {
              r = await api.filesBulkSave(client, this.link.project_id, files, 'vscode: push local changes', this.branch);
            } catch (e) {
              this.log.appendLine(`[push] code batch ${batchNo} attempt ${attempt} threw: ${(e as Error).message}`);
              if (attempt >= 2) failedPaths.push(...files.map((f) => f.path));
              continue;
            }
            saved += r.summary.succeeded;
            if (r.working_tree_etag !== undefined) lastEtag = r.working_tree_etag;
            // VE-A46: a file this save left out as Hiveku's own (left_out, reason server_managed) has
            // landed: Hiveku keeps no copy, by design, so it is not sent again, never listed as failed,
            // and does not stop the branch's version from being recorded. This folder keeps it
            // (rememberLeftOut, after the push). A file left out for any other reason (a key or secret
            // file) is counted as before: the batch is sent once more, then every file in it that
            // was not left out as Hiveku's own is listed as failed.
            const sentPaths = new Set(files.map((f) => f.path));
            const keptHere = new Set(
              r.left_out
                .filter((e) => e.reason === SERVER_MANAGED_REASON && sentPaths.has(e.path))
                .map((e) => e.path),
            );
            if (keptHere.size > 0) {
              for (const p of keptHere) keptByHiveku.add(p);
              files = files.filter((f) => !keptHere.has(f.path));
              this.log.appendLine(
                `[push] code batch ${batchNo}: Hiveku left out ${keptHere.size} of its own file(s), kept in this folder only: ${[...keptHere].join(', ')}`,
              );
            }
            if (r.partial && r.remaining_paths.length > 0 && r.remaining_paths.length < files.length && continuations < 20) {
              const remaining = new Set(r.remaining_paths);
              this.log.appendLine(
                `[push] code batch ${batchNo}: server stopped at its wall budget after ${r.summary.succeeded}/${files.length}; continuing with ${remaining.size} remaining`,
              );
              files = files.filter((f) => remaining.has(f.path));
              continuations++;
              attempt--; // a continuation is progress, not a retry
              progress.report({ message: `code ${saved}/${codeFiles.length}` });
              continue;
            }
            if (r.summary.succeeded === files.length) return;
            const bad = r.results.filter((x) => !x.ok).map((x) => x.path);
            this.log.appendLine(
              `[push] code batch ${batchNo} attempt ${attempt}: ${r.summary.succeeded}/${files.length} ok; failed: ${bad.join(', ') || '(unknown)'}`,
            );
            if (attempt >= 2) {
              failedPaths.push(...(bad.length ? bad : files.map((f) => f.path)));
            } else if (bad.length > 0) {
              // Retry only the files that actually failed so already-saved files are not re-sent or double-counted.
              const badSet = new Set(bad);
              files = files.filter((f) => badSet.has(f.path));
            }
          }
        };
        for (let i = 0; i < codeFiles.length; i++) {
          if (token.isCancellationRequested) {
            cancelledCode += batch.length + (codeFiles.length - i);
            batch = [];
            batchBytes = 0;
            break;
          }
          const cf = codeFiles[i];
          if (batch.length >= BATCH_FILES || (batchBytes > 0 && batchBytes + cf.content.length > BATCH_BYTES)) {
            await flush();
            progress.report({ message: `code ${saved}/${codeFiles.length}` });
          }
          batch.push(cf);
          batchBytes += cf.content.length;
        }
        await flush();

        // ── Asset lane: assets_upload, bounded concurrency, retry once ────────
        let assetDone = 0;
        let cancelledAssets = 0;
        await runLimited(assetFiles, 5, async (cf) => {
          if (token.isCancellationRequested) {
            cancelledAssets++;
            return;
          }
          for (let attempt = 1; attempt <= 2; attempt++) {
            if (token.isCancellationRequested) {
              cancelledAssets++;
              return;
            }
            try {
              await api.assetsUpload(client, this.link.project_id, cf.path, cf.content);
              assetDone++;
              if (assetDone % 10 === 0 || assetDone === assetFiles.length) {
                progress.report({ message: `assets ${assetDone}/${assetFiles.length}` });
              }
              return;
            } catch (e) {
              this.log.appendLine(`[push] asset ${cf.path} attempt ${attempt} failed: ${(e as Error).message}`);
              if (attempt >= 2) failedPaths.push(cf.path);
            }
          }
        });
        saved += assetDone;

        // ── Deletions ─────────────────────────────────────────────────────────
        let cancelledDeletes = 0;
        for (let idx = 0; idx < toDelete.length; idx++) {
          const p = toDelete[idx];
          if (token.isCancellationRequested) {
            cancelledDeletes = toDelete.length - idx;
            this.log.appendLine(`[push] cancelled — ${cancelledDeletes} deletion(s) not applied`);
            break;
          }
          progress.report({ message: `deleting ${idx + 1} of ${toDelete.length}…` });
          try {
            await api.fileDelete(client, this.link.project_id, p, this.branch);
            deleted++;
            deletedPaths.push(p);
          } catch (e) {
            this.log.appendLine(`[push] delete failed ${p}: ${(e as Error).message}`);
            failedPaths.push(p);
          }
        }
        cancelledTotal = cancelledCode + cancelledAssets + cancelledDeletes;
        if (cancelledTotal > 0) {
          this.log.appendLine(
            `[push] cancelled — ${cancelledCode} code, ${cancelledAssets} asset, ${cancelledDeletes} deletion(s) skipped`,
          );
          void vscode.window.showWarningMessage(
            `Push cancelled — ${saved} saved${deleted ? `, ${deleted} deleted` : ''}, ${cancelledTotal} skipped. Not saved as a version.`,
          );
        }
      },
    );

    if (oversized.length) {
      this.log.appendLine(`[push] SKIPPED oversized assets (>25MB, upload via Hiveku): ${oversized.join(', ')}`);
    }
    // Hiveku's own files it left out stay in this folder only, and from now on are kept like the
    // listed ones (never sent, never a change, never deleted or replaced by a download).
    if (keptByHiveku.size > 0) {
      await rememberLeftOut(this.root, this.branch, [...keptByHiveku]).catch((e) =>
        this.log.appendLine(`[push] could not record the files Hiveku left out: ${(e as Error).message}`),
      );
    }
    const keptLine =
      keptByHiveku.size > 0
        ? ` Hiveku left out ${keptByHiveku.size} of its own file(s), which stay only in this folder: ${[...keptByHiveku].slice(0, 3).join(', ')}${keptByHiveku.size > 3 ? ', …' : ''}.`
        : '';
    if (failedPaths.length) {
      this.log.appendLine(`[push] FAILED paths (${failedPaths.length}): ${failedPaths.join(', ')}`);
      vscode.window.showErrorMessage(
        `Push incomplete: ${saved} saved${deleted ? `, ${deleted} deleted` : ''}, ${failedPaths.length} failed${oversized.length ? `, ${oversized.length} too big` : ''}. See the Hiveku output channel, then re-run Push. Not saved as a version until every file is in.`,
      );
    } else if (cancelledTotal === 0) {
      vscode.window.showInformationMessage(
        `Pushed to Hiveku: ${saved} file(s)${deleted ? `, ${deleted} deleted` : ''}${oversized.length ? ` (${oversized.length} too big — see output)` : ''}.${keptLine}`,
      );
    }

    const fullyLanded = failedPaths.length === 0 && cancelledTotal === 0 && !deletionsSkipped;
    if (this.branch === 'main') {
      if (fullyLanded) {
        await this.captureBaseline().catch(() => undefined);
      }
    } else if (fullyLanded) {
      await this.recordBranchEtag(deleted > 0 ? undefined : lastEtag);
    }

    if (failedPaths.length === 0 && cancelledTotal === 0) {
      // No etag re-read after it: a version moves only the branch's head,
      // never its working tree, so the etag recorded above (what this push's
      // own last save returned) stays right. A re-read could pick up someone
      // else's save made while the name box was open and silence the next
      // "branch changed" warning.
      await versionAfterPush({
        client,
        projectId: this.link.project_id,
        branch: this.branch,
        inputBox: this.sc.inputBox,
        log: this.log,
        changes: {
          added: codeFiles.filter((f) => !keptByHiveku.has(f.path) && !treeMap.has(f.path)).map((f) => f.path),
          modified: codeFiles.filter((f) => !keptByHiveku.has(f.path) && treeMap.has(f.path)).map((f) => f.path),
          removed: deletedPaths,
        },
      });
    }
    this.branchTreeCache = undefined;
    await this.refresh();
    if (saved > 0 || deleted > 0) {
      this.remoteContentChanged.fire(undefined);
    }
    return saved > 0 || deleted > 0;
  }

  static async tryLoad(
    rootUri: vscode.Uri,
    clientFactory: (accountId: string) => Promise<HivekuMcpClient>,
    log: vscode.OutputChannel,
  ): Promise<HivekuScm | undefined> {
    const link = await readProjectLink(rootUri.fsPath);
    if (!link) return undefined;
    return new HivekuScm(rootUri, link, () => clientFactory(link.account_id), log);
  }
}
