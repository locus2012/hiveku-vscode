/**
 * The commands that bring Hiveku's files into the folder, from their question
 * to the last file: Pull, the older restore, Revert and Go back. (A Switch is
 * scm.ts switchBranch.) Each holds the folder for itself (scm.ts alone) and
 * has its own count of what its question named (scm.ts Count), so nothing
 * another command or a refresh does can stand for its answer.
 */

import * as vscode from 'vscode';
import * as api from './hivekuApi';
import type { HivekuMcpClient } from './mcpClient';
import type { Count, HivekuScm } from './scm';
import { goBackToVersion, notBroughtUpToDate, type GoBackOutcome } from './versionFlows';
import { localChangesLine, type VersionEntry } from './versions';
import { writeProjectLink } from './workspace';

export interface PullContext {
  scm: HivekuScm;
  client: HivekuMcpClient;
  log: vscode.OutputChannel;
  /** The files are here: whatever shows Hiveku's copy of them is out of date. */
  filesCame: () => void;
  /** The project has another name on Hiveku; scm.link has it. */
  renamed: () => void;
}

/**
 * The files (scm.ts pullFiles), then the project's name and the record of what Hiveku has. False: the person said no to
 * losing what changed meanwhile, and nothing was written. Throws, once all of that is recorded, when a file could not be
 * written: that is a failed download, whatever else came.
 */
async function pullInto({ scm, client, filesCame, renamed }: PullContext, count: Count, trashed = 0): Promise<boolean> {
  const onBranch = scm.branch !== 'main';
  const pulled = await scm.pullFiles(client, count, trashed);
  if (!pulled) return false;
  filesCame();
  // A mark at once: what a window that is closed from here on leaves behind is this record. None is taken off it before the end.
  if (scm.differs()) await writeProjectLink(scm.root, scm.link);
  try {
    const detail = await api.projectGet(client, scm.link.project_id);
    const freshName = typeof detail.name === 'string' && detail.name ? detail.name : undefined;
    if (freshName && freshName !== scm.link.project_name) {
      const oldName = scm.link.project_name;
      scm.link = { ...scm.link, project_name: freshName };
      renamed();
      void vscode.window.showInformationMessage(
        `Project renamed in Hiveku: "${oldName}" is now "${freshName}". Titles updated; the local folder keeps its name.`,
      );
    }
  } catch {
    /* name sync is best-effort */
  }
  await writeProjectLink(scm.root, scm.link);
  if (!onBranch) await scm.captureBaseline(pulled.notHivekus, pulled.kept).catch(() => undefined);
  if (pulled.failed) {
    await scm.refresh().catch(() => undefined);
    throw new Error(`Not everything was pulled. ${pulled.failed}`);
  }
  return true;
}

const withTitle = <T>(title: string, work: () => Promise<T>): Thenable<T> =>
  vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title }, work);

/** Pull Latest. True when it pulled. */
export async function pullLatest(scm: HivekuScm, contextFor: () => Promise<PullContext>): Promise<boolean> {
  const done = await scm.alone('Pull', async () => {
    const count: Count = {};
    const changes = await scm.countChanges(count, { latest: true });
    const detail = localChangesLine(changes, scm.branch === 'main' ? 'trash' : 'delete', 'latest');
    if (detail) {
      const choice = await vscode.window.showWarningMessage('Pull latest from Hiveku?', { modal: true, detail }, 'Pull anyway');
      if (choice !== 'Pull anyway') return false;
    }
    const ctx = await contextFor();
    if (!(await withTitle('Pulling latest from Hiveku…', () => pullInto(ctx, count)))) return false;
    await scm.refreshWhenDone();
    return true;
  });
  return done === true;
}

/** 'moved': Hiveku went back, and this folder did not follow. */
export type BackOutcome = 'cancelled' | 'moved' | 'done';

/** Move Hiveku back, then bring that into the folder. */
async function backAndPull(ctx: PullContext, count: Count, title: string, moveHiveku: () => Promise<unknown>): Promise<BackOutcome> {
  const followed = await withTitle(title, async () => {
    await moveHiveku();
    await ctx.scm.hivekuMoved();
    return pullInto(ctx, count);
  });
  if (!followed) void vscode.window.showWarningMessage(notBroughtUpToDate(0));
  await ctx.scm.refreshWhenDone();
  return followed ? 'done' : 'moved';
}

/** Restore a version of Your site by its snapshot, on a server without Go back. */
export async function restoreYourSite(ctx: PullContext, entry: VersionEntry, checkpoint: string): Promise<BackOutcome> {
  const { scm, client } = ctx;
  const done = await scm.alone<BackOutcome>('Go back', async () => {
    const count: Count = {};
    const confirm = await vscode.window.showWarningMessage(
      `Go back "${scm.link.project_name}" to "${entry.message}"? This restores that snapshot on Hiveku, then re-downloads it locally.`,
      { modal: true, detail: localChangesLine(await scm.countChanges(count), 'trash', 'version') },
      'Go back',
    );
    if (confirm !== 'Go back') return 'cancelled';
    return backAndPull(ctx, count, 'Restoring version…', () => api.checkpointRestore(client, scm.link.project_id, checkpoint));
  });
  return done ?? 'cancelled';
}

/** Revert a branch to one of its versions, on a server without Go back. */
export async function revertBranchTo(ctx: PullContext, entry: VersionEntry): Promise<BackOutcome> {
  const { scm, client, log } = ctx;
  const done = await scm.alone<BackOutcome>('Revert', async () => {
    const branches = await api.vcsBranches(client, scm.link.project_id);
    const ref = branches.find((b) => b.branch_name === scm.branch);
    const count: Count = {};
    const localLine = localChangesLine(await scm.countChanges(count), 'delete', 'version');
    const confirm = await vscode.window.showWarningMessage(
      `Revert "${scm.branch}" to "${entry.message}"?`,
      {
        modal: true,
        detail:
          "Writes a new revert commit whose content is that commit's tree and moves the branch to it. " +
          'Every version stays in History. Uncommitted branch edits are discarded and the local folder is re-pulled to match.' +
          (localLine ? `\n\n${localLine}` : ''),
      },
      'Revert',
    );
    if (confirm !== 'Revert') return 'cancelled';
    return backAndPull(ctx, count, `Reverting ${scm.branch}…`, async () => {
      const commit = await api.vcsRevert(client, scm.link.project_id, scm.branch, entry.id, ref?.head_commit_id ?? undefined);
      log.appendLine(`[revert] ${scm.branch} -> ${entry.id} as ${commit.id}`);
    });
  });
  return done ?? 'cancelled';
}

/** Go back to a version (versionFlows.ts), or to the one the person picks there. */
export async function goBackHere(ctx: PullContext, target?: VersionEntry): Promise<GoBackOutcome> {
  const { scm, client, log } = ctx;
  const count: Count = {};
  const outcome = await scm.alone('Go back', () =>
    goBackToVersion({
      client,
      projectId: scm.link.project_id,
      branch: scm.branch,
      log,
      root: scm.root,
      localChanges: (everyFile) => scm.countChanges(count, { everyFile, latest: !everyFile }),
      pullInto: (trashed) => pullInto(ctx, count, trashed),
      hivekuMoved: () => scm.hivekuMoved(),
      refresh: () => scm.refresh(),
      ...(target ? { target } : {}),
    }),
  );
  return outcome ?? 'cancelled';
}
