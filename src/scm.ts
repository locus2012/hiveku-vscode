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
import { fetchSnapshot } from './download';
import { foldName } from './diskNames';
import { isKeyFile, isKeyFileName } from './keyFiles';
import { anotherWindowAtWork, howToFinish, readUnfinished, unfinishedSentence } from './incoming';
import { isComputerFile, materializeTree, notWrittenSentence, otherNames, pictureInTheWay, Placing, stampOf, writeWhole, type Look, type SetAside } from './placing';
import { SERVER_MANAGED_REASON } from './serverManaged';
import {
  DiskProbe,
  UNKNOWN_ON_DISK,
  buildManifest,
  captureBaseline,
  readBaseManifest,
  isCdnServableAssetPath,
  isIgnoredPath,
  isKeptHere,
  isSnapshotAssetPath,
  isPicture,
  isTooBig,
  isTreeFile,
  landingWords,
  WINDOWS_NAME_WORDS,
  readFileForCommit,
  readLeftOut,
  readProjectLink,
  rememberLeftOut,
  safeProjectTarget,
  sha256,
  storedHashOf,
  treeFileHash,
  walkFiles,
  writeProjectLink,
  type CommitFile,
  type ProjectLink,
} from './workspace';
// Versions (Wave 2): paged checkout, saving versions, naming. New logic lives
// in these modules; the hooks below are small and named.
import { changedSinceQuestion, checkoutTree, commitVersion, keysNotSentSentence, leftAloneSentence, localChangesLine, noMarkersSentence, notDiscardedSentence, nothingCameSentence, notRemovedSentence, nothingToSaveMessage, saveVersion, serverCaps, setAsideMessage, twoNamesSentence, type LocalChanges } from './versions';
import { versionNameProblem } from './versionName';
import { promoteMainIfUncommitted, versionAfterPush, type PromoteOutcome } from './versionFlows';

/**
 * The file here that each extracted path opens, by its name on disk
 * (`landed`), and the folded names of those the disk could not place
 * (`unsure`): Your site's trash pass never trashes either, since Hiveku has
 * them.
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

/** What one command asked about: the files here as its question counted them. Each command has its own. */
export interface Count {
  files?: ReadonlyMap<string, string>;
}

/**
 * What a Pull did. `notHivekus`: files here that are not Hiveku's copy now. `kept`: files that Hiveku left out of the
 * download. `failed`: the sentence naming what could not be written.
 */
export interface Pulled {
  notHivekus: ReadonlySet<string>;
  kept: ReadonlySet<string>;
  failed?: string;
}

/** The command at work in each folder, by its path: a folder that is loaded again has a new HivekuScm, and the old one's still runs. */
const atWork = new Map<string, { what: string }>();
const PULL_FIRST = 'pull first';
/**
 * Recorded in place of a branch's version when this folder did not become a copy of what Hiveku has (placing.ts differs), or
 * Hiveku went back and the folder has not followed yet: a Push and a version ask first (confirmWhole). On Your site it is all
 * there is recorded for a picture: the baseline lists text files only.
 */
const NOT_ALL_WRITTEN = 'not-all-written';
const DIFFERS =
  "This folder was not a whole copy of Hiveku's after the last Pull, Switch, Revert or Go back: some files here are other copies, are missing, or are not on Hiveku.";

export class HivekuScm implements vscode.Disposable {
  readonly sc: vscode.SourceControl;
  private readonly changes: vscode.SourceControlResourceGroup;
  private readonly disposables: vscode.Disposable[] = [];
  private statuses = new Map<string, ChangeKind>();
  /** What `statuses` was counted against: the refresh that asked Hiveku for it, by number, its branch, and the files here
   *  as they were then (readHere). `twoNames`: Hiveku has a second name for one of them, which Changes doesn't list. */
  private counted = { gen: 0, branch: '', files: new Map<string, string>(), twoNames: false };
  private dirtyDirs = new Map<string, ChangeKind>();
  private refreshGen = 0;
  private activeRefresh: { gen: number; fromWatcher: boolean; promise: Promise<void> } | undefined;
  private disposed = false;
  private branchTreeCache: { branch: string; at: number; gen: number; map: Map<string, string> } | undefined;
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
   * they are (pullFiles), so a changed SVG is in no count. `everyFile` counts all: a Switch writes a branch's whole tree,
   * and Go back moves each file it removes to the trash, whatever the setting (versionFlows.ts trashLocalFiles).
   */
  localChanges(everyFile = false): LocalChanges {
    const onMain = this.branch === 'main';
    const leavesAssets = onMain && !everyFile && !this.includeAssets();
    const changes: LocalChanges = { modified: 0, added: 0, deleted: 0, ...(onMain && !leavesAssets ? { textOnly: true } : {}) };
    for (const [rel, kind] of this.statuses) if (!leavesAssets || !isSnapshotAssetPath(rel)) changes[kind] += 1;
    return changes;
  }

  /**
   * Only one command at a time changes this folder or sends it: a Push during a Pull would send what the Pull is about to
   * replace. A second one says which is at work and does nothing (undefined). Reading commands, a refresh too, always run.
   */
  async alone<T>(what: string, work: () => Promise<T>): Promise<T | undefined> {
    const folder = FOLD_CASE ? path.resolve(this.root).toLowerCase() : path.resolve(this.root);
    const other = atWork.get(folder);
    if (other) {
      this.log.appendLine(`[busy] ${what} did nothing: ${other.what} is still running in this folder`);
      void vscode.window.showWarningMessage(`${what} did nothing: ${other.what} is still running in this folder. Try again when it has finished.`);
      return undefined;
    }
    atWork.set(folder, { what });
    try {
      if (await anotherWindowAtWork(this.root)) {
        this.log.appendLine(`[busy] ${what} did nothing: another window is putting Hiveku's files into this folder`);
        void vscode.window.showWarningMessage(`${what} did nothing: another window is putting Hiveku's files into this folder. Try again when it has finished.`);
        return undefined;
      }
      return await work();
    } finally {
      atWork.delete(folder);
    }
  }

  /** alone, for a Push or a version: a "Pull first" there is run once this one has let go of the folder. */
  private async aloneOrPull(what: string, work: () => Promise<boolean | typeof PULL_FIRST>): Promise<boolean> {
    const done = await this.alone(what, async () => (await this.finishFirst()) ?? work());
    if (done === PULL_FIRST) await vscode.commands.executeCommand('hiveku.pull', this);
    return done === true;
  }

  /**
   * Said when the folder is loaded: a download stopped while its files were put in place (incoming.ts). The output names
   * every file.
   */
  async tellUnfinished(): Promise<void> {
    const found = await readUnfinished(this.root);
    if (!found) return;
    this.log.appendLine(`[unfinished] from ${found.branch}. Hiveku's copies now: ${found.arrived.join(', ') || 'none'}. Missing or as before: ${found.others.join(', ') || 'none'}`);
    void vscode.window.showWarningMessage(`${unfinishedSentence(found)} ${howToFinish(found, this.branch)}`);
  }

  /** Before a Push or a version: a folder that is half one state and half another is sent by neither. Null: it is not. */
  private async finishFirst(): Promise<false | typeof PULL_FIRST | null> {
    const found = await readUnfinished(this.root);
    if (!found) return null;
    const choice = await vscode.window.showWarningMessage(
      'Nothing was sent: this folder holds an unfinished download.',
      { modal: true, detail: `${unfinishedSentence(found)} ${howToFinish(found, this.branch)}` },
      'Pull first',
    );
    return choice === 'Pull first' ? PULL_FIRST : false;
  }

  /**
   * Refresh, and this folder's own changes for a question (localChanges). `count` gets the files as they were counted, for
   * lastLook. When they can't be counted this throws, and `count` gets the files as they are now: Go back asks all the
   * same then, and says that any change is lost.
   *
   * `latest`, for a Pull of Your site: an edited file that Hiveku leaves out of its download stays, so it is counted
   * apart (`kept`). The status answer names those only among files it is not sent, so it is asked once more without them.
   */
  async countChanges(count: Count, opts: { everyFile?: boolean; latest?: boolean } = {}): Promise<LocalChanges> {
    try {
      await this.refresh();
    } catch (e) {
      count.files = await this.readHere(this.branch).then((here) => here.sums, () => undefined);
      throw e;
    }
    const { files } = this.counted;
    count.files = files;
    const unfinished = await readUnfinished(this.root);
    const changes: LocalChanges = { ...this.localChanges(opts.everyFile), ...(unfinished ? { unfinished: unfinishedSentence(unfinished) } : {}) };
    const edited = [...this.statuses].filter(([, kind]) => kind === 'modified').map(([p]) => p);
    if (!opts.latest || this.branch !== 'main' || edited.length === 0) return changes;
    const asked = new Set(edited);
    const others = [...files].filter(([p]) => !asked.has(p)).map(([p, sum]) => ({ path: p, sha256: sum }));
    const leftOut = await (others.length > 0
      ? this.clientFactory().then((client) => api.filesStatus(client, this.link.project_id, others)).then((s) => new Set(s.left_out_of_download.map((f) => f.path)))
      : Promise.reject(new Error('no other file to ask with'))
    ).catch((e) => {
      this.log.appendLine(`[pull] could not ask which edited files Hiveku leaves out of its download, so they are told by name: ${(e as Error).message}`);
      return new Set(edited.filter(isKeyFileName));
    });
    const kept = edited.filter((p) => leftOut.has(p)).length;
    return kept > 0 ? { ...changes, modified: Math.max(0, changes.modified - kept), kept } : changes;
  }

  /**
   * The last look before a download writes into this folder, from the disk alone: nothing may wait for Hiveku between it
   * and the first write. A file that was edited or added after `count` was in no question, so it is named in one of its
   * own, until there is none. A deleted file is no loss. Null: the person said no. Placing then leaves alone whatever is
   * no longer as this look saw it. `trashed`: how many files a Go back has moved to the trash by now.
   */
  private async lastLook(count: Count, newFiles: 'trash' | 'delete', leaves: (rel: string) => boolean = () => false, trashed = 0): Promise<Look | null> {
    for (;;) {
      const here = await this.readHere(this.branch);
      const before = count.files ?? here.sums;
      const since = [...here.sums].filter(([rel, sum]) => before.get(rel) !== sum && !isComputerFile(rel) && !leaves(rel)).map(([rel]) => rel);
      if (since.length === 0) return here.look;
      const { message, detail } = changedSinceQuestion(since, newFiles, trashed);
      if ((await vscode.window.showWarningMessage(message, { modal: true, detail }, 'Go on')) !== 'Go on') return null;
      count.files = here.sums;
    }
  }

  /**
   * The files here: `sums` as Changes compares them, on Your site of the text files (buildManifest), on a branch of every
   * file; `look`, every file's stamp, taken before it was read.
   */
  private async readHere(branch: string, stale: () => boolean = () => false): Promise<{ sums: Map<string, string>; look: Look }> {
    const sums = new Map<string, string>();
    const look: Look = new Map();
    for (const rel of await walkFiles(this.root)) {
      if (stale()) break;
      const abs = path.join(this.root, rel);
      const stamp = await stampOf(abs);
      if (!stamp) continue;
      look.set(rel, stamp);
      let buf: Buffer;
      try {
        buf = await fs.readFile(abs);
      } catch (e) {
        if (branch === 'main') throw e;
        continue;
      }
      if (branch !== 'main') sums.set(rel, storedHashOf(buf).hash);
      else if (!buf.includes(0)) sums.set(rel, sha256(buf));
    }
    return { sums, look };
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
   *  branch's S3 tree (which never touches the live project).
   *
   *  A command decides on the counts right after this, so for all but the watcher it resolves only
   *  when they were asked for at or after this call (countedSince), and throws otherwise. */
  async refresh(opts: { fromWatcher?: boolean } = {}): Promise<void> {
    if (this.disposed) {
      if (opts.fromWatcher) return;
      throw new Error('This folder was closed or loaded again, so its changes could not be counted. Try again.');
    }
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
    // If a newer refresh superseded this one, its answer was dropped: wait for that newer refresh so
    // callers like commit()/pull()/switchBranch() never observe stale `statuses` or `sc.count`.
    while (!this.disposed && !this.countedSince(gen) && this.activeRefresh) await this.activeRefresh.promise;
    // The newer one may have failed before this one's answer came, or the branch changed: count again.
    if (!opts.fromWatcher && !this.countedSince(gen)) await this.refresh();
  }

  /** The refresh after a command has done its work. Nothing is decided on these counts, so a folder that was closed or
   *  loaded again meanwhile does not make the command read as failed. */
  async refreshWhenDone(): Promise<void> {
    try {
      await this.refresh();
    } catch (e) {
      if (!this.disposed) throw e;
    }
  }

  /** Whether the counts are this branch's, and were asked for by refresh `gen` or a later one. */
  private countedSince(gen: number): boolean {
    return this.counted.gen >= gen && this.counted.branch === this.branch;
  }

  private async runRefresh(gen: number, branch: string, fromWatcher: boolean): Promise<void> {
    const stale = (): boolean => this.disposed || gen !== this.refreshGen || this.branch !== branch;

    const client = await this.clientFactory();
    if (stale()) return;

    let changed: string[] = [];
    let added: string[] = [];
    let deleted: string[] = [];
    let askedBy = gen;
    let files: Map<string, string>;
    let treeMap: Map<string, string> | undefined;

    if (branch === 'main') {
      files = (await this.readHere(branch)).sums;
      if (stale()) return;
      const status = await api.filesStatus(client, this.link.project_id, [...files].map(([p, sha256]) => ({ path: p, sha256 })));
      if (stale()) return;
      changed = status.changed.map((f) => f.path);
      added = status.only_local.map((f) => f.path);
      deleted = status.only_remote.map((f) => f.path);
    } else {
      if (
        fromWatcher &&
        this.branchTreeCache &&
        this.branchTreeCache.branch === branch &&
        Date.now() - this.branchTreeCache.at < BRANCH_TREE_CACHE_TTL_MS
      ) {
        treeMap = this.branchTreeCache.map;
        askedBy = this.branchTreeCache.gen;
      } else {
        // Paged (versions.ts): a whole-tree answer is refused over 150 MB. Only the sums are held: a Switch holds the
        // tree it enters meanwhile.
        const tree = await checkoutTree(client, this.link.project_id, branch, {
          hold: (f) => ({ path: f.path, encoding: f.encoding, content: treeFileHash(f.content, f.encoding) }),
        });
        if (stale()) return;
        treeMap = new Map(tree.files.map((f) => [f.path, f.content]));
        this.branchTreeCache = { branch, at: Date.now(), gen, map: treeMap };
      }
      files = (await this.readHere(branch, stale)).sums;
      if (stale()) return;
      for (const [p, h] of files) {
        if (!treeMap.has(p)) added.push(p);
        else if (treeMap.get(p) !== h) changed.push(p);
      }
      for (const p of treeMap.keys()) if (!files.has(p)) deleted.push(p);
    }
    // A path the local walk never sees (IGNORE_DIRS, Hiveku's own files, files Hiveku left out of a
    // save, and a name the disk opens as one of those: letter case, a long s, an 8.3 short name) is
    // missing here, not deleted: never list it as a deletion, or saving a version would delete it
    // from Hiveku.
    const leftOut = await readLeftOut(this.root, branch);
    if (stale()) return;
    const probe = new DiskProbe(this.root);
    deleted = deleted.filter((p) => !isKeptHere(this.root, p, leftOut, probe));
    // Nor the other one of two of Hiveku's names that are one file here, unless a branch has the same in both: nobody deleted it,
    // and no version takes it away. Pull and Push name it.
    const isNew = new Set(added);
    const second = deleted.filter((p) => files.has(probe.onDisk(p)));
    const others = otherNames(probe, new Set([...second, ...second.map((p) => probe.onDisk(p)).filter((p) => !isNew.has(p))]));
    const twoNames = new Set(second.filter((p) => others.has(p) && (!treeMap || treeMap.get(others.get(p) ?? p) !== treeMap.get(p))));
    deleted = deleted.filter((p) => !twoNames.has(p));
    // Nor what the computer makes for itself, in any list: saving a version sends and deletes what is listed.
    [changed, added, deleted] = [changed, added, deleted].map((list) => list.filter((p) => !isComputerFile(p)));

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
    this.counted = { gen: askedBy, branch, files, twoNames: twoNames.size > 0 };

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
      ].filter((p) => !isKeptHere(this.root, p, leftOut, probe) && !isComputerFile(p)),
    );
    // Nor the other one of two of Hiveku's names that are one file here, where the last Pull took the one it follows.
    const pulled = new Set(baseline.map((e) => e.path));
    const extra = remote.only_remote.map((f) => f.path).filter((p) => remoteChanged.has(p) && probe.onDisk(p) !== p);
    const others = extra.length > 0 ? otherNames(probe, [...pulled, ...extra]) : new Map<string, string>();
    for (const p of extra) if (pulled.has(others.get(p) ?? '')) remoteChanged.delete(p);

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
  async captureBaseline(except?: ReadonlySet<string>, kept?: ReadonlySet<string>): Promise<void> {
    await captureBaseline(this.root, except, kept);
  }

  /** This folder is not a whole copy of what Hiveku has (NOT_ALL_WRITTEN): the sentence that says so, or undefined. */
  differs(): string | undefined {
    return this.link.last_tree_etag === NOT_ALL_WRITTEN ? DIFFERS : undefined;
  }

  /**
   * Hiveku has gone back, and this folder follows next. Until that is through, a Push would undo it. Never throws: a mark that
   * cannot be written down holds for this window, and must not stop the folder from following, or hide that Hiveku went back.
   */
  async hivekuMoved(): Promise<void> {
    this.link = { ...this.link, last_tree_etag: NOT_ALL_WRITTEN };
    await writeProjectLink(this.root, this.link).catch((e) =>
      this.log.appendLine(`[pull] could not write down that Hiveku went back: ${(e as Error).message}`),
    );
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

  /** The question when this folder is not a whole copy of what Hiveku has (differs). True to proceed. */
  private async confirmWhole(verb: 'Saving a version' | 'Pushing'): Promise<boolean | typeof PULL_FIRST> {
    const differs = this.differs();
    if (!differs) return true;
    const anyway = verb === 'Saving a version' ? 'Save anyway' : 'Push anyway';
    const choice = await vscode.window.showWarningMessage(
      `${differs} ${verb} now puts what is here in place of Hiveku's.`,
      { modal: true, detail: 'A Pull settles it. If one of your files stayed where Hiveku has another one or none, move or delete it first.' },
      'Pull first',
      anyway,
    );
    return choice === 'Pull first' ? PULL_FIRST : choice === anyway;
  }

  /** The shared "Hiveku moved" modal for commit/push off main. Returns true to proceed. */
  private async confirmBranchNotMoved(verb: 'Saving a version' | 'Pushing'): Promise<boolean | typeof PULL_FIRST> {
    // What is recorded then matches no version of the branch, and nobody else need have saved there.
    if (this.differs()) return this.confirmWhole(verb);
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
    if (choice === 'Pull first') return PULL_FIRST;
    return choice === 'Save anyway' || choice === 'Push anyway';
  }

  /**
   * Switch the working tree to another branch (materializes its content).
   * Everything that waits for Hiveku comes first: the branch entered and, when this folder's pictures are in its way, what
   * Hiveku has of the one being left. Then the changes are counted and asked about, and looked at once more (lastLook).
   */
  async switchBranch(branchName: string): Promise<void> {
    await this.alone('Switch', () => this.switchNow(branchName));
  }

  private async switchNow(branchName: string): Promise<void> {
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
    const pictures = this.picturesAside('switch', () => this.hivekuHas());
    // On a branch the refresh below reads it. True when it was read now.
    let compared = this.branch !== 'main';
    const compareFirst = async (): Promise<boolean> => {
      if (compared || !(await pictureInTheWay(this.root, tree.files, keep))) return false;
      await pictures.compare();
      return (compared = true);
    };
    await compareFirst();
    // Refresh BEFORE deciding. sc.count is only ever set inside refresh(), and
    // nothing watches the filesystem, so a tree that was clean at the last
    // refresh reports 0 no matter what has been edited or created since — the
    // warning was skipped exactly when it mattered most. materializeTree then
    // rm's every local file not in the target branch, so a file the operator or
    // an agent just created was deleted with no prompt at all.
    const count: Count = {};
    const detail = localChangesLine(await this.countChanges(count, { everyFile: true }), 'delete', 'branch');
    if (this.branch !== 'main') await pictures.compare();
    if (detail) {
      const ok = await vscode.window.showWarningMessage(`Switch to "${branchName}"?`, { modal: true, detail }, 'Switch');
      if (ok !== 'Switch') return;
    }
    let result: Awaited<ReturnType<typeof materializeTree>> = null;
    try {
      result = await materializeTree(this.root, tree.files, {
        keep,
        setAside: pictures.setAside,
        lastLook: async () => {
          // A first picture that came while the question was open makes it read Your site now, and look again.
          for (;;) {
            const look = await this.lastLook(count, 'delete');
            if (!look || !(await compareFirst())) return look;
          }
        },
        branch: branchName,
        record: ({ placing }) => this.recordSwitch(branchName, tree, placing),
      });
    } finally {
      await pictures.say(result?.placing.written);
    }
    if (!result) return;
    const { twins, placing } = result;
    this.logCaseTwins('switch', twins);
    this.sayStayed('switch', placing);
    if (tree.partial) this.sayPartial();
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
    if (branchName !== 'main' && !this.differs() && !tree.working_tree_etag) await this.recordBranchEtag();
    this.branchTreeCache = undefined;
    try {
      await this.refreshWhenDone();
    } finally {
      // Also when Hiveku does not answer that refresh: the folder is on the other branch, and the status bar says so.
      this.remoteContentChanged.fire(undefined);
      this.branchChanged.fire(branchName);
      const failed = notWrittenSentence(placing.notWritten);
      if (failed) this.log.appendLine(`[switch] not written: ${[...placing.notWritten].map(([p, why]) => `${p} (${why})`).join(', ')}`);
      if (failed) void vscode.window.showErrorMessage(`Switched to branch "${branchName}", but not whole. ${failed}`);
      else void vscode.window.showInformationMessage(`Switched to branch "${branchName}".`);
    }
  }

  /** The folder is on `branchName` now. Written down before the download counts as finished (incoming.ts). */
  private async recordSwitch(branchName: string, { working_tree_etag: etag = null, partial }: api.CheckoutTree, placing: Placing): Promise<void> {
    this.link = {
      ...this.link,
      branch: branchName,
      last_pull_at: new Date().toISOString(),
      // The checkout carries the tree fingerprint on current servers; older
      // ones do not, and recordBranchEtag() then reads it from the branch
      // list. Cleared for main, whose guard is the base manifest.
      // With a file that is not Hiveku's, this folder is not that tree: a save asks to pull first.
      last_tree_etag: partial || placing.differs(true) ? NOT_ALL_WRITTEN : branchName === 'main' ? null : etag,
    };
    await writeProjectLink(this.root, this.link);
    // The same for Your site, whose record is the baseline: a Push says that Hiveku has another copy of those.
    if (branchName === 'main' && this.differs()) await this.captureBaseline(placing.notHivekus()).catch(() => undefined);
  }

  /**
   * The file half of Pull (and of Revert and Go back, which pull after they
   * move Hiveku): make this folder match Hiveku's copy of its branch.
   * Either way a picture or other file that is not text goes to the trash
   * before a different one takes its place, and a message says how many.
   * - A branch: its whole tree replaces the folder (materializeTree): files in
   *   the tree are written, local files not in it are deleted, and the
   *   branch's working-tree etag is recorded.
   * - Your site (main): the project's snapshot is extracted over the folder,
   *   then local files the snapshot lacks are moved to the trash (never asset
   *   files when the snapshot left assets out, nor files Hiveku has and says
   *   it left out: hivekuApi.ts readNotPacked).
   * Either way, what was written has Hiveku's spelling afterwards
   * (takeHivekuSpelling).
   * Hiveku's own files and files it left out of a save are never written,
   * deleted or trashed (workspace.ts isKeptPath), nor is a path the disk
   * opens as one of them or cannot place (keptPathOnDisk): they stay as they
   * are.
   * The caller writes the link (this.link) and, on Your site, the baseline.
   * `count` is the caller's own (countChanges). Null, with nothing written, when files changed here after its question and
   * the person said no (lastLook). `trashed`: how many files a Go back has moved to the trash by now.
   */
  async pullFiles(client: HivekuMcpClient, count: Count, trashed = 0): Promise<Pulled | null> {
    const pictures = this.picturesAside('pull');
    if (this.branch !== 'main') {
      const treeData = await checkoutTree(client, this.link.project_id, this.branch, {
        onNote: (note) => this.log.appendLine(`[pull] ${note}`),
      });
      let result: Awaited<ReturnType<typeof materializeTree>> = null;
      try {
        result = await materializeTree(this.root, treeData.files, { setAside: pictures.setAside, lastLook: () => this.lastLook(count, 'delete'), branch: this.branch });
      } finally {
        await pictures.say(result?.placing.written);
      }
      if (!result) return null;
      this.logCaseTwins('pull', result.twins);
      const pulled = this.pulled(result.placing);
      if (treeData.partial) this.sayPartial();
      this.link = { ...this.link, last_pull_at: new Date().toISOString(), last_tree_etag: treeData.partial || result.placing.differs(true) ? NOT_ALL_WRITTEN : (treeData.working_tree_etag ?? null) };
      if (!this.differs() && !treeData.working_tree_etag) await this.recordBranchEtag();
      this.log.appendLine(`[pull] ${this.branch}: ${treeData.files.length} file(s) from the branch working tree`);
      return pulled;
    }
    const includeAssets = this.includeAssets();
    const snap = await api.snapshotUrl(client, this.link.project_id, includeAssets, undefined, { fresh: true });
    const leftOut = await readLeftOut(this.root, this.branch);
    const fetched = await fetchSnapshot(snap.download_url, this.root, {
      keep: leftOut,
      onKeptCaseTwin: (rel, keptOnDisk) => this.logCaseTwins('pull', [{ path: rel, keptOnDisk }]),
    });
    let placing: Placing | undefined;
    const kept: string[] = [];
    try {
      if (fetched.files.length === 0 && snap.file_count > fetched.leftHere) throw new Error(nothingCameSentence(snap.file_count));
      const look = await this.lastLook(count, 'trash', (rel) => !includeAssets && isSnapshotAssetPath(rel), trashed);
      if (!look) return null;
      placing = new Placing(this.root, leftOut, look, pictures.setAside);
      // The local files the snapshot is written over, by their names on disk as the look has them, so before anything is
      // written: on a folder that folds names, Index.html comes over a local index.html, which is never trashed. One that
      // could not be written is among them: Hiveku has it.
      const extracted = new Set(fetched.files.map((f) => f.path));
      const probe = new DiskProbe(this.root);
      const { landed, unsure } = extractedOnDisk(probe, extracted);
      await fetched.incoming.begin(this.branch, fetched.files);
      await placing.putAll(fetched.files);
      // Trash locally tracked files that were deleted remotely on main so they
      // aren't resurrected on the next push/commit (never touching ignored/local-only
      // files, Hiveku's own files, symlinks, files that are not text when the
      // download has none of those, or a file Hiveku has and left out of the download).
      if (fetched.files.length > 0) {
        // The list in the archive names every file Hiveku left out, its answer only the first 200 of a kind.
        const packed = fetched.packedList && typeof fetched.packedList === 'object' ? api.readNotPacked(fetched.packedList) : { paths: [], cut: snap.not_packed.cut };
        const onHiveku = extractedOnDisk(probe, [...snap.not_packed.paths, ...packed.paths]);
        for (const rel of [...look.keys()]) {
          if (extracted.has(rel) || landed.has(rel) || unsure.has(foldName(rel)) || placing.hivekus.has(rel) || placing.stayed.has(rel) || placing.leftAlone.has(rel)) continue;
          const abs = await safeProjectTarget(this.root, rel, leftOut, probe);
          if (!abs || (await placing.changed(rel))) continue;
          if (!includeAssets && (await isPicture(abs))) continue;
          if (onHiveku.landed.has(rel) || onHiveku.unsure.has(foldName(rel))) {
            kept.push(rel);
            this.log.appendLine(`[pull] Hiveku left ${rel} out of the download, so this folder's copy stays`);
            continue;
          }
          if (packed.cut) {
            kept.push(rel);
            this.log.appendLine(`[pull] kept ${rel}: it is not in the download, and Hiveku did not name every file it left out`);
            continue;
          }
          // No question counts a picture, so the message after this one does.
          if (!isComputerFile(rel) && (await isPicture(abs))) {
            if (!(await pictures.setAside(rel, null))) placing.stayed.add(rel);
            continue;
          }
          try {
            await vscode.workspace.fs.delete(vscode.Uri.file(abs), { useTrash: true });
            this.log.appendLine(`[pull] moved your ${rel} to the trash: it is not in the download`);
          } catch (e) {
            placing.couldNotRemove(rel);
            this.log.appendLine(`[pull] kept your ${rel}, which is not in the download: it could not be moved to the trash (${(e as Error).message})`);
          }
        }
      }
      await placing.putLate();
      await placing.spell();
      await fetched.incoming.done();
    } finally {
      await pictures.say(placing?.written);
      await fetched.incoming.close();
    }
    this.link = { ...this.link, last_pull_at: new Date().toISOString(), last_tree_etag: placing.differs(false) ? NOT_ALL_WRITTEN : null };
    return this.pulled(placing, kept);
  }

  /** What a Pull did, for the record of Hiveku's files and for the message; files that changed while it wrote are told here. */
  private pulled(placing: Placing, kept: readonly string[] = []): Pulled {
    this.sayStayed('pull', placing);
    if (placing.notWritten.size > 0) this.log.appendLine(`[pull] not written: ${[...placing.notWritten].map(([p, why]) => `${p} (${why})`).join(', ')}`);
    return { notHivekus: placing.notHivekus(), kept: new Set(kept), failed: notWrittenSentence(placing.notWritten) };
  }

  private sayPartial(): void {
    void vscode.window.showWarningMessage("Not all of Hiveku's files came, although they were read several times, so some may be missing here. Pull again in a moment.");
  }

  /** Text files that stayed, named: they changed between the last look and their own turn, or could not be removed. */
  private sayStayed(step: 'pull' | 'switch', { leftAlone, notRemoved, twoNames }: Placing): void {
    this.sayTwoNames('pull', twoNames);
    const edited = [...leftAlone].filter((p) => !isComputerFile(p));
    for (const p of edited) this.log.appendLine(`[${step}] left your ${p} alone: it changed while Hiveku's files were being written`);
    if (edited.length > 0) void vscode.window.showWarningMessage(leftAloneSentence(edited));
    for (const p of notRemoved) this.log.appendLine(`[${step}] ${p} is not in the download, and could not be removed`);
    if (notRemoved.size > 0) void vscode.window.showWarningMessage(notRemovedSentence([...notRemoved]));
  }

  /**
   * This folder's pictures that a download or a branch's tree has other bytes for, or (`rel` null) has none of. `setAside`
   * moves one to the trash, before anything is written; one that cannot go there stays (`notMoved`). `say` tells it in one
   * message, also when the download stopped after they were moved.
   *
   * `hivekuHas`, for a Switch: what Hiveku has on the branch being left. A picture that is the same there is nobody's work
   * here and comes with a Switch back, so it goes without a word. Without this every Switch from Your site would move all of
   * its pictures: a branch never holds the ones in the folders under public/. When it cannot be read, all go. `compare`
   * asks for it, once, so that a Switch has it before its question.
   */
  private picturesAside(step: 'pull' | 'switch', hivekuHas?: () => Promise<ReadonlyMap<string, string>>) {
    const moved = new Map<string, string | null>();
    const notMoved = new Map<string, string | null>();
    let known: Promise<ReadonlyMap<string, string> | undefined> | undefined;
    let notCompared = false;
    const compare = () =>
      (known ??= hivekuHas?.().catch((e) => {
        notCompared = true;
        this.log.appendLine(`[${step}] could not compare this folder's pictures with Hiveku's: ${(e as Error).message}`);
        return undefined;
      }));
    const setAside: SetAside = async (onDisk, rel) => {
      const hash = (await compare())?.get(onDisk);
      if (hash && isTreeFile(await fs.readFile(path.join(this.root, onDisk)), hash)) return true;
      const why = rel === null ? 'is not in the download' : "is different from Hiveku's copy";
      try {
        await vscode.workspace.fs.delete(vscode.Uri.file(path.join(this.root, onDisk)), { useTrash: true });
      } catch (e) {
        notMoved.set(onDisk, rel);
        this.log.appendLine(`[${step}] kept your ${onDisk}, which ${why}: it could not be moved to the trash (${(e as Error).message})`);
        return false;
      }
      moved.set(onDisk, rel);
      this.log.appendLine(`[${step}] moved your ${onDisk} to the trash: it ${why}`);
      return true;
    };
    // `written`: the paths that have Hiveku's bytes now. A file that is there is not enough.
    const say = async (written: ReadonlySet<string> = new Set()): Promise<void> => {
      if (moved.size === 0 && notMoved.size === 0) return;
      const allThere = [...moved.values()].every((rel) => rel === null || written.has(rel));
      const names = (of: ReadonlyMap<string, string | null>, gone: boolean): string[] => [...of].filter(([, rel]) => (rel === null) === gone).map(([p]) => p);
      const words = setAsideMessage(names(moved, false), names(notMoved, false), allThere, names(moved, true), names(notMoved, true), !notCompared);
      if (allThere && notMoved.size === 0 && !notCompared) void vscode.window.showInformationMessage(words);
      else void vscode.window.showWarningMessage(words);
    };
    return { setAside, say, compare };
  }

  /** What Hiveku has on this folder's branch, by path (treeFileHash). A refresh has just read a branch's; Your site's is read here. */
  private async hivekuHas(): Promise<ReadonlyMap<string, string>> {
    if (this.branchTreeCache?.branch === this.branch) return this.branchTreeCache.map;
    return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "Comparing your pictures with Hiveku's" }, async (progress) => {
      const tree = await checkoutTree(await this.clientFactory(), this.link.project_id, this.branch, {
        hold: (f) => ({ ...f, content: treeFileHash(f.content, f.encoding) }),
        onPage: (files, total) => progress.report({ message: total ? `${files} of ${total} files` : `${files} files` }),
      });
      return new Map(tree.files.map((f) => [f.path, f.content]));
    });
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
    await this.alone('Discard', () => this.discardNow(rel));
  }

  private async discardNow(rel: string): Promise<void> {
    const kind = this.statuses.get(rel);
    // A name that is gone here, but whose file is here by another letter case: Hiveku's copy would be written over that one.
    const probe = new DiskProbe(this.root);
    const stands = probe.onDisk(rel);
    if (stands !== rel && !isKeptHere(this.root, rel, new Set(), probe) && (await stampOf(path.join(this.root, stands)))) {
      vscode.window.showWarningMessage(notDiscardedSentence(rel, stands, this.statuses.get(stands) === 'added' && path.posix.dirname(stands) === path.posix.dirname(rel)));
      return;
    }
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
      await writeWhole(this.root, abs, raw.encoding === 'base64' ? Buffer.from(raw.content, 'base64') : Buffer.from(raw.content, 'utf8'));
    }
    await this.refreshWhenDone();
    this.remoteContentChanged.fire(rel);
    vscode.window.showInformationMessage(`Discarded local changes to ${rel}.`);
  }

  /**
   * Overwrite local files with given content (used to drop conflict markers in), right after a Switch has made them Hiveku's:
   * one that Changes lists, or that is no longer as its last count saw it, holds this person's own work, so it is left alone
   * and named. False: none was written.
   */
  async writeFiles(files: Record<string, string>): Promise<boolean> {
    const done = await this.alone('Writing the conflict markers', async () => {
      const without: string[] = [];
      const probe = new DiskProbe(this.root);
      for (const [rel, content] of Object.entries(files)) {
        const abs = await safeProjectTarget(this.root, rel, undefined, probe);
        const onDisk = probe.onDisk(rel);
        const bytes = abs ? await fs.readFile(abs).catch(() => undefined) : undefined;
        const now = bytes && (this.branch === 'main' ? sha256(bytes) : storedHashOf(bytes).hash);
        if (!abs || this.statuses.has(onDisk) || now !== this.counted.files.get(onDisk)) without.push(rel);
        else await writeWhole(this.root, abs, Buffer.from(content, 'utf8'));
      }
      for (const p of without) this.log.appendLine(`[merge] no conflict markers in ${p}: it has changes made here, or is kept for this folder only`);
      if (without.length > 0) void vscode.window.showWarningMessage(noMarkersSentence(without));
      return without.length < Object.keys(files).length;
    });
    return done === true;
  }

  /** Two of Hiveku's files that are one file here: the first pair in a message, all of them in the output. */
  private sayTwoNames(step: 'pull' | 'push', pairs: ReadonlyArray<readonly [string, string]>): void {
    for (const [other, here] of pairs) this.log.appendLine(`[${step}] Hiveku has ${other} and ${here}, which are one file here`);
    if (pairs.length > 0) void vscode.window.showWarningMessage(twoNamesSentence(pairs[0], step, this.branch, pairs.length - 1));
  }

  /** Commit current changes back to Hiveku's active branch. Returns true when Hiveku state changed. */
  async commit(): Promise<boolean> {
    return this.aloneOrPull('Save a version', () => this.commitNow());
  }

  private async commitNow(): Promise<boolean | typeof PULL_FIRST> {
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
    if (this.statuses.size === 0) return this.offerVersion(message);

    // "You're behind" guard. On main: base manifest vs project_files_status.
    // Off main: the recorded working-tree etag vs the live one.
    if (this.branch !== 'main') {
      const go = await this.confirmBranchNotMoved('Saving a version');
      if (go !== true) return go;
    }
    if (this.branch === 'main') {
      const go = await this.confirmWhole('Saving a version');
      if (go !== true) return go;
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
        if (choice === 'Pull first') return PULL_FIRST;
        if (choice !== 'Save anyway') return false;
      }
    }

    const filesToSend = [...this.statuses.entries()].filter(([, k]) => k !== 'deleted').map(([p]) => p);
    const deletedFiles = [...this.statuses.entries()].filter(([, k]) => k === 'deleted').map(([p]) => p);
    // The list may have been counted again while a question was open.
    if (filesToSend.length + deletedFiles.length === 0) return this.offerVersion(message);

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
      await this.refreshWhenDone();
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
    await this.refreshWhenDone();
    this.remoteContentChanged.fire(undefined);
    return true;
  }

  /** This folder has nothing to save: the version of what is on Hiveku already is offered, or it is said why not. */
  private async offerVersion(message: string): Promise<boolean> {
    // Versions: "everything is already a version" only when Hiveku said so.
    const outcome = await this.promoteIfUncommitted(message);
    if (outcome !== 'offered') vscode.window.showInformationMessage(nothingToSaveMessage(outcome, this.counted.twoNames));
    return outcome === 'offered';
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
    return this.aloneOrPull('Push', () => this.pushNow());
  }

  private async pushNow(): Promise<boolean | typeof PULL_FIRST> {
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
    let toSend: string[] = [];
    // Key files that are not text stay here, each with its sum. One that is text goes with the code, as the server decides.
    const keys = new Map<string, string>();
    // Nor is one that is too big sent, whatever the rest does.
    const tooBig = new Map<string, string>();
    const pictures = new Map<string, string>();
    for (const rel of localPaths) {
      if (isComputerFile(rel)) continue;
      const buf = await fs.readFile(path.join(this.root, rel));
      const { encoding, hash } = storedHashOf(buf);
      if (encoding === 'base64' && isCdnServableAssetPath(rel)) pictures.set(rel, hash);
      if (treeMap.get(rel) === hash) continue;
      if (encoding === 'base64' && isKeyFile(rel, buf)) keys.set(rel, hash);
      else toSend.push(rel);
      if (isTooBig(rel, buf, encoding)) tooBig.set(rel, hash);
    }
    // Your site has X and public/X as one picture. While the two are different here neither is sent, or each would take the other's place.
    // The one with public/ may go alone: it is the one a publish uses, and the other one's copy is not sent. The disk says which
    // file the other name opens, since a Mac or Windows has one file of those that come back from there.
    const twinOf = (p: string): string => (p.startsWith('public/') ? p.slice('public/'.length) : `public/${p}`);
    const probe = new DiskProbe(this.root);
    const otherOf = (p: string): string => probe.onDisk(twinOf(p));
    const different = (p: string): boolean => pictures.has(p) && pictures.has(otherOf(p)) && pictures.get(otherOf(p)) !== pictures.get(p);
    const both = this.branch === 'main' ? toSend.filter((p) => !p.startsWith('public/') && different(p)).flatMap((p) => [p, otherOf(p)]) : [];
    toSend = toSend.filter((p) => !both.includes(p));
    // A remote path missing locally is NOT reliable evidence the user deleted it.
    // walkFiles skips IGNORE_DIRS by NAME at any depth (workspace.ts), so a
    // remote file living under dist/, build/, out/, .cache/ or .claude/, or
    // itself named like one (a site's public .env), never appears in the local
    // walk and would be classified as a deletion. Never delete those — the
    // local copy simply cannot see them. The same for Hiveku's own files and
    // files it left out of a save (an old branch can still hold a soul.md).
    const leftOut = await readLeftOut(this.root, this.branch);
    const allMissing = [...treeMap.keys()].filter((p) => !localSet.has(p));
    const shielded = allMissing.filter((p) => isKeptHere(this.root, p, leftOut, probe));
    let toDelete = allMissing.filter((p) => !isKeptHere(this.root, p, leftOut, probe));
    // Nor is a key file deleted that was moved here: its new place is not sent, so Hiveku would have none.
    const moved = new Set([...keys.values(), ...[...keys.keys()].map(foldName)]);
    const wasMoved = (p: string): boolean => moved.has(treeMap.get(p) ?? '') || moved.has(foldName(p));
    for (const p of toDelete) if (wasMoved(p)) this.log.appendLine(`[push] not deleting ${p} from Hiveku: this key file was moved here, and its new place is not sent. To delete it, delete it in Hiveku`);
    toDelete = toDelete.filter((p) => !wasMoved(p));
    // Nor the old name of a file that is too big to send, or of one of two different pictures: Hiveku would have it nowhere.
    const unsent = [...tooBig, ...both.map((p) => [p, pictures.get(p) ?? ''] as const)];
    const [bigNames, bigSums] = [new Set(unsent.map(([p]) => foldName(p))), new Set(unsent.map(([, hash]) => hash))];
    toDelete = toDelete.filter((p) => {
      if (!bigNames.has(foldName(p)) && !bigSums.has(treeMap.get(p) ?? '')) return true;
      this.log.appendLine(`[push] not deleting ${p} from Hiveku: it was renamed here, and by its new name it is not sent. To delete it, delete it in Hiveku`);
      return false;
    });
    // Your site has img/a.png and public/img/a.png as one picture: a deletion of either takes both, also the one just sent.
    const twins = toDelete.filter((p) => this.branch === 'main' && pictures.has(twinOf(p)));
    if (twins.length > 0) {
      this.log.appendLine(`[push] not deleted, because this folder has the same picture with or without public/ in front, and Hiveku would delete both: ${twins.join(', ')}`);
      toDelete = toDelete.filter((p) => !twins.includes(p));
    }
    // One file here by two names of Hiveku's that differ there: the other one may be somebody else's work.
    const others = otherNames(probe, treeMap.keys());
    const twoNames = toDelete.filter((p) => others.has(p) && localSet.has(probe.onDisk(p)) && treeMap.get(others.get(p) ?? p) !== treeMap.get(p));
    toDelete = toDelete.filter((p) => !twoNames.includes(p));
    this.sayTwoNames('push', twoNames.map((p) => [p, others.get(p) ?? p]));
    /** The pictures here that Your site shows another one for, by the name with public/. `had`: Hiveku had them, so sending changed nothing. */
    const notShown = (had: ReadonlySet<string>): string => {
      const names = twins.filter((p) => p.startsWith('public/') && treeMap.get(p) !== pictures.get(twinOf(p)) && (!toSend.includes(twinOf(p)) || had.has(twinOf(p)))).map(twinOf);
      return names.length === 0 ? '' : `Your site shows another picture for ${names.slice(0, 3).join(', ')}${names.length > 3 ? ', …' : ''}. Pull brings ${names.length === 1 ? 'that one' : 'those'} here. To use the one in this folder, put public/ in front of its name and push again.`;
    };
    if (shielded.length > 0) {
      this.log.appendLine(
        `[push] not deleting ${shielded.length} remote path(s) this folder never syncs (ignored, or Hiveku's own files): ${shielded.slice(0, 5).join(', ')}${shielded.length > 5 ? '…' : ''}`,
      );
    }

    // Your site's download leaves out files that look like keys, so one that is missing here was not deleted here. The
    // status answer names them, as it does for the Changes list. A branch's files all come with it.
    if (this.branch === 'main' && toDelete.length > 0) {
      const status = await api.filesStatus(client, this.link.project_id, await buildManifest(this.root));
      const neverCame = new Set(status.left_out_of_download.map((f) => f.path));
      for (const p of toDelete) if (neverCame.has(p)) this.log.appendLine(`[push] not deleting ${p} from Hiveku: Hiveku leaves it out of downloads, so it may never have been in this folder`);
      toDelete = toDelete.filter((p) => !neverCame.has(p));
      // It passes over every file that is not text, so those are told by the same rule here (keyFiles.ts).
      const bytes = new Map(tree.files.filter((f) => f.encoding === 'base64').map((f) => [f.path, f.content]));
      toDelete = toDelete.filter((p) => {
        const content = bytes.get(p);
        if (content === undefined || !isKeyFile(p, Buffer.from(content, 'base64'))) return true;
        this.log.appendLine(`[push] not deleting ${p} from Hiveku: it holds a key, so Hiveku leaves it out of downloads, and it may never have been in this folder. To delete it, delete it in Hiveku`);
        return false;
      });
    }

    if (keys.size > 0) {
      for (const p of keys.keys()) this.log.appendLine(`[push] not sent, because it has the name or the content of a key file: ${p}`);
      void vscode.window.showWarningMessage(keysNotSentSentence([...keys.keys()]));
    }
    if (both.length > 0) {
      this.log.appendLine(`[push] not sent, because Hiveku has them as one picture and they are different here: ${both.join(', ')}`);
      void vscode.window.showWarningMessage(`Not sent: ${both.slice(0, 4).join(', ')}${both.length > 4 ? ', …' : ''}. With and without public/ in front it is one picture on Hiveku, and here the two are different. Move the one you do not want out of this folder, give the other one the name with public/, and push again.`);
    }
    if (toSend.length === 0 && toDelete.length === 0) {
      const other = notShown(new Set());
      if (other || keys.size + both.length + twoNames.length === 0) vscode.window.showInformationMessage(other || 'Nothing to push: already in sync with Hiveku.');
      return false;
    }

    // Same "you're behind" guard as commit(): base manifest on main, the
    // working-tree etag off main.
    if (this.branch !== 'main') {
      const go = await this.confirmBranchNotMoved('Pushing');
      if (go !== true) return go;
    }
    if (this.branch === 'main') {
      const go = await this.confirmWhole('Pushing');
      if (go !== true) return go;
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
        if (choice === 'Pull first') return PULL_FIRST;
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
        vscode.window.showInformationMessage('Nothing to push: deletions were skipped.');
        return false;
      }
    }

    // Read + lane-classify every changed file up front.
    const codeFiles: CommitFile[] = [];
    const assetFiles: CommitFile[] = [];
    const oversized: string[] = [];
    for (const rel of toSend) {
      const cf = await readFileForCommit(this.root, rel);
      if (tooBig.has(rel)) {
        oversized.push(rel);
      } else if (cf.encoding === 'base64' && isCdnServableAssetPath(rel)) {
        assetFiles.push(cf);
      } else {
        codeFiles.push(cf);
      }
    }

    const BATCH_FILES = 40;
    const BATCH_BYTES = 4_000_000; // well under the server's 20MB cap — sized for MCP-transport reliability
    const failedPaths: string[] = [];
    // By Hiveku's own answers: the files it has, where it put them, the ones it never takes, and pictures it has a newer one of.
    const arrived = new Set<string>();
    const stored = new Set<string>();
    const refused = new Set<string>();
    const newer = new Set<string>();
    const had = new Set<string>();
    let deletionLine = '';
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
              // One that Hiveku never takes stops the whole save: the others go again without it.
              const never = api.neverTaken(e, files.map((f) => f.path));
              for (const p of never) refused.add(p);
              files = files.filter((f) => !refused.has(f.path));
              if (files.length === 0) return;
              if (never.length > 0) attempt--;
              continue;
            }
            saved += r.summary.succeeded;
            if (r.working_tree_etag !== undefined) lastEtag = r.working_tree_etag;
            // VE-A46: a file this save left out as Hiveku's own (left_out, reason server_managed) has
            // landed: Hiveku keeps no copy, by design, so it is not sent again, never listed as failed,
            // and does not stop the branch's version from being recorded. This folder keeps it
            // (rememberLeftOut, after the push). A file left out for any other reason is listed as failed.
            const sentPaths = new Set(files.map((f) => f.path));
            for (const x of r.results.filter((row) => row.ok)) {
              arrived.add(x.path);
              stored.add(x.stored_path ?? x.path);
            }
            for (const e of r.left_out) if (e.reason !== SERVER_MANAGED_REASON && sentPaths.has(e.path)) refused.add(e.path);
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
            // Whatever is not known to be there goes again: what failed, and what Hiveku did not get to.
            files = files.filter((f) => !arrived.has(f.path) && !refused.has(f.path));
            if (files.length === 0) return;
            const bad = r.results.filter((x) => !x.ok).map((x) => x.path);
            this.log.appendLine(
              `[push] code batch ${batchNo} attempt ${attempt}: ${r.summary.succeeded}/${sentPaths.size} ok; failed: ${bad.join(', ') || '(unknown)'}; ${r.remaining_paths.length} not reached`,
            );
            // Hiveku stopped at its time budget: going on is progress, not a retry. What failed goes last.
            if (r.partial && files.length < sentPaths.size && continuations < 20) {
              files = [...files.filter((f) => !bad.includes(f.path)), ...files.filter((f) => bad.includes(f.path))];
              continuations++;
              attempt--;
              progress.report({ message: `code ${saved}/${codeFiles.length}` });
            }
          }
          failedPaths.push(...files.map((f) => f.path));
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
              const at = await api.assetsUpload(client, this.link.project_id, cf.path, cf.content);
              stored.add(at.stored);
              (at.newer ? newer : arrived).add(cf.path);
              if (at.had) had.add(cf.path);
              assetDone++;
              if (assetDone % 10 === 0 || assetDone === assetFiles.length) {
                progress.report({ message: `assets ${assetDone}/${assetFiles.length}` });
              }
              return;
            } catch (e) {
              this.log.appendLine(`[push] asset ${cf.path} attempt ${attempt} failed: ${(e as Error).message}`);
              if (api.neverTaken(e, [cf.path]).length === 0) continue;
              refused.add(cf.path);
              return;
            }
          }
          failedPaths.push(cf.path);
        });
        saved += assetFiles.filter((f) => arrived.has(f.path)).length;

        // ── Deletions ─────────────────────────────────────────────────────────
        // A renamed file is on Hiveku by its old name alone until the new one gets there. So nothing is deleted while it is not
        // known of every file that it is there, but a picture that may be missing holds back only what is not text. A file that
        // Hiveku never takes, or has a newer one of, would hold the others up for ever: it keeps only its own old name there.
        // And where Hiveku just put a file, none is deleted.
        // A cancelled Push deletes nothing anyway (below).
        failedPaths.push(...refused);
        const sentFiles = [...codeFiles, ...assetFiles];
        const known = new Set([...arrived, ...refused, ...newer, ...keptByHiveku]);
        const heldBy = new Set(token.isCancellationRequested ? [] : sentFiles.map((f) => f.path).filter((p) => !known.has(p)));
        const codeWaits = codeFiles.some((f) => heldBy.has(f.path));
        const notText = new Set(heldBy.size > 0 ? tree.files.filter((f) => f.encoding === 'base64').map((f) => f.path) : []);
        // A text file saved in another encoding goes the way of a picture, so it also holds back text with its own ending.
        const ending = (p: string): string => path.extname(p).toLowerCase();
        const endings = new Set(assetFiles.filter((f) => heldBy.has(f.path)).map((f) => ending(f.path)));
        const ownOld = new Map<string, string>();
        for (const f of sentFiles) if (refused.has(f.path) || newer.has(f.path)) ownOld.set(foldName(f.path), f.path).set(treeFileHash(f.content, f.encoding), f.path);
        const folders = toDelete.filter((p) => stored.has(p));
        const waiting = toDelete.filter((p) => {
          if (stored.has(p)) return false;
          const by = ownOld.get(foldName(p)) ?? ownOld.get(treeMap.get(p) ?? '');
          if (by) heldBy.add(by);
          return codeWaits || by !== undefined || notText.has(p) || endings.has(ending(p));
        });
        if (waiting.length > 0) {
          // One that was renamed by letter case and edited: once Hiveku has both, the next Push names them and does not ask.
          const twice = waiting.some((p) => sentFiles.some((f) => f.path !== p && f.path === probe.onDisk(p) && treeFileHash(f.content, f.encoding) !== treeMap.get(p)));
          this.log.appendLine(`[push] ${waiting.length} deletion(s) wait, because of ${[...heldBy].join(', ')}: ${waiting.join(', ')}`);
          deletionLine = ` ${waiting.length === 1 ? '1 file was' : `${waiting.length} files were`} not deleted from Hiveku yet, because this may not have got there: ${[...heldBy].slice(0, 3).join(', ')}${heldBy.size > 3 ? ', …' : ''}. The next Push asks again${twice ? ', or says what to do' : ''}.`;
        }
        toDelete = toDelete.filter((p) => !waiting.includes(p) && !folders.includes(p));
        let cancelledDeletes = 0;
        const forADay: string[] = [];
        for (let idx = 0; idx < toDelete.length; idx++) {
          const p = toDelete[idx];
          if (token.isCancellationRequested) {
            cancelledDeletes = toDelete.length - idx;
            this.log.appendLine(`[push] cancelled — ${cancelledDeletes} deletion(s) not applied`);
            break;
          }
          progress.report({ message: `deleting ${idx + 1} of ${toDelete.length}…` });
          try {
            if (await api.fileDelete(client, this.link.project_id, p, this.branch)) {
              deleted++;
              deletedPaths.push(p);
            } else forADay.push(p);
          } catch (e) {
            this.log.appendLine(`[push] delete failed ${p}: ${(e as Error).message}`);
            failedPaths.push(p);
          }
        }
        if (folders.length > 0) {
          this.log.appendLine(`[push] not deleted, because Hiveku keeps the folder's old name and has a sent file there: ${folders.join(', ')}`);
          deletionLine += ` Hiveku keeps the old name of a folder you renamed (${folders.slice(0, 3).join(', ')}${folders.length > 3 ? ', …' : ''}).${assetFiles.length === 0 ? ' Pull gives this folder that name.' : ''}`;
        }
        if (forADay.length > 0) {
          this.log.appendLine(`[push] not deleted, because Hiveku keeps them for a day after their folder was renamed: ${forADay.join(', ')}`);
          deletionLine += ` Hiveku keeps ${forADay.slice(0, 3).join(', ')}${forADay.length > 3 ? ', …' : ''} for a day after the folder was renamed.`;
        }
        if (waiting.length + folders.length + forADay.length > 0) deletionsSkipped = true;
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
      this.log.appendLine(`[push] SKIPPED, too big to send (upload via Hiveku): ${oversized.join(', ')}`);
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
    if (twins.length > 0) {
      deletionLine += ` Hiveku keeps ${twins.slice(0, 3).join(', ')}${twins.length > 3 ? ', …' : ''} too: with or without public/ in front it is one picture there.`;
    }
    if (notShown(had)) deletionLine += ` ${notShown(had)}`;
    if (newer.size > 0) {
      deletionLine += ` Hiveku has a newer copy of ${[...newer].slice(0, 3).join(', ')}${newer.size > 3 ? ', …' : ''} and kept it. Pull brings it here.`;
    }
    if (failedPaths.length) {
      this.log.appendLine(`[push] FAILED paths (${failedPaths.length}): ${failedPaths.join(', ')}`);
      vscode.window.showErrorMessage(
        `Push incomplete: ${saved} saved${deleted ? `, ${deleted} deleted` : ''}, ${failedPaths.length} failed${oversized.length ? `, ${oversized.length} too big` : ''}.${deletionLine} See the Hiveku output channel, then re-run Push. Not saved as a version until every file is in.`,
      );
    } else if (cancelledTotal === 0) {
      vscode.window.showInformationMessage(
        `Pushed to Hiveku: ${saved} file(s)${deleted ? `, ${deleted} deleted` : ''}${oversized.length ? ` (${oversized.length} too big, see output)` : ''}.${deletionLine}${keptLine}`,
      );
    }

    const fullyLanded = failedPaths.length === 0 && cancelledTotal === 0 && !deletionsSkipped;
    // What was left out is as it was, so a folder that was marked stays so.
    const stillDiffers = this.differs() !== undefined && (keys.size > 0 || oversized.length > 0 || both.length > 0);
    if (this.branch === 'main') {
      if (fullyLanded) {
        // Of a file that was too big, what was recorded stays.
        await this.captureBaseline(undefined, new Set(oversized)).catch(() => undefined);
        // Hiveku has what this folder has now, so nothing in it is an older copy any more.
        if (this.link.last_tree_etag && !stillDiffers) {
          this.link = { ...this.link, last_tree_etag: null };
          await writeProjectLink(this.root, this.link);
        }
      }
    } else if (fullyLanded && !stillDiffers) {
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
    await this.refreshWhenDone();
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
    const scm = new HivekuScm(rootUri, link, () => clientFactory(link.account_id), log);
    void scm.tellUnfinished().catch((e) => log.appendLine(`[unfinished] could not look: ${(e as Error).message}`));
    return scm;
  }
}
