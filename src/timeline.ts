/**
 * Hiveku file history — a publishable alternative to VS Code's proposed-only
 * Timeline API. "Hiveku: File History" lists a project file's Hiveku version
 * history (project_file_versions); you can compare any version with current
 * (a read-only unified-diff doc) or restore it (project_file_restore).
 */

import * as vscode from 'vscode';
import { HivekuMcpClient } from './mcpClient';
import * as api from './hivekuApi';

export interface ResolvedFile {
  accountId: string;
  projectId: string;
  relPath: string;
  branch: string;
  onRestored?: () => Promise<void>;
  /** Fires right after a server-side file restore succeeds, even if the user declines Pull Latest. */
  onRemoteRestored?: () => Promise<void> | void;
}
export type FileResolver = (uri: vscode.Uri) => ResolvedFile | undefined;

export const FILE_HISTORY_SCHEME = 'hiveku-version';
const DIFF_SCHEME = FILE_HISTORY_SCHEME;

export interface FileHistoryHandle {
  invalidateAll(): void;
}

export function registerFileHistory(
  context: vscode.ExtensionContext,
  resolve: FileResolver,
  clientFor: (accountId: string) => Promise<HivekuMcpClient>,
): FileHistoryHandle {
  const emitter = new vscode.EventEmitter<vscode.Uri>();
  const servedUris = new Map<string, vscode.Uri>();
  const diffProvider: vscode.TextDocumentContentProvider = {
    onDidChange: emitter.event,
    async provideTextDocumentContent(docUri: vscode.Uri): Promise<string> {
      const key = docUri.toString();
      if (servedUris.size >= 200 && !servedUris.has(key)) {
        const first = servedUris.keys().next().value;
        if (first) servedUris.delete(first);
      }
      servedUris.set(key, docUri);
      const p = new URLSearchParams(docUri.query);
      try {
        const client = await clientFor(p.get('account') ?? '');
        return await api.fileDiff(client, p.get('project') ?? '', p.get('path') ?? '', Number(p.get('version') ?? '0'));
      } catch (err) {
        return `Failed to load diff: ${err instanceof Error ? err.message : String(err)}`;
      }
    },
  };

  const closeSub = vscode.workspace.onDidCloseTextDocument?.((doc) => {
    if (doc.uri.scheme === DIFF_SCHEME) servedUris.delete(doc.uri.toString());
  });

  const invalidateAll = (): void => {
    for (const u of servedUris.values()) emitter.fire(u);
  };

  context.subscriptions.push(
    emitter,
    ...(closeSub ? [closeSub] : []),
    vscode.workspace.registerTextDocumentContentProvider(DIFF_SCHEME, diffProvider),
    vscode.commands.registerCommand('hiveku.fileHistory', (uri?: vscode.Uri) => showHistory(resolve, clientFor, uri, invalidateAll)),
    vscode.commands.registerCommand('hiveku.openFileVersionDiff', (arg: ResolvedFile & { version: number }) =>
      openDiff(arg),
    ),
    vscode.commands.registerCommand('hiveku.restoreFileVersion', (arg: ResolvedFile & { version: number }) =>
      restore(arg, clientFor, invalidateAll),
    ),
  );

  return { invalidateAll };
}

async function showHistory(
  resolve: FileResolver,
  clientFor: (accountId: string) => Promise<HivekuMcpClient>,
  uri?: vscode.Uri,
  onAfterRestore?: () => void,
): Promise<void> {
  const docUri = uri ?? vscode.window.activeTextEditor?.document.uri;
  if (!docUri) {
    vscode.window.showInformationMessage('Open a file from a downloaded Hiveku project first.');
    return;
  }
  const target = resolve(docUri);
  if (!target) {
    vscode.window.showInformationMessage('This file is not in a downloaded Hiveku project.');
    return;
  }
  if (target.branch !== 'main') {
    vscode.window.showWarningMessage(
      `File History tracks versions on main (this folder is on "${target.branch}"). Switch to main first to view or restore per-file versions.`,
    );
    return;
  }
  try {
    const client = await clientFor(target.accountId);
    const versions = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: 'Loading Hiveku history…' },
      () => api.fileVersions(client, target.projectId, target.relPath),
    );
    if (versions.length === 0) {
      vscode.window.showInformationMessage('No Hiveku version history for this file.');
      return;
    }
    const pick = await vscode.window.showQuickPick(
      versions.map((v) => ({
        label: v.commit_message || `Version ${v.version_number}`,
        description: `v${v.version_number}${v.is_current ? ' · current' : ''} · ${new Date(v.created_at).toLocaleString()}`,
        version: v,
      })),
      { placeHolder: `Hiveku history — ${target.relPath}` },
    );
    if (!pick) return;
    if (pick.version.is_current) {
      vscode.window.showInformationMessage('That is the current version.');
      return;
    }
    const arg = { ...target, version: pick.version.version_number };
    const action = await vscode.window.showQuickPick(
      [
        { label: '$(diff) Compare with current', id: 'diff' },
        { label: '$(discard) Restore this version', id: 'restore' },
      ],
      { placeHolder: `v${pick.version.version_number}` },
    );
    if (!action) return;
    if (action.id === 'diff') await openDiff(arg);
    else await restore(arg, clientFor, onAfterRestore);
  } catch (err) {
    vscode.window.showErrorMessage(`Hiveku: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function openDiff(arg: ResolvedFile & { version: number }): Promise<void> {
  if (!arg) return;
  const params = new URLSearchParams({
    account: arg.accountId,
    project: arg.projectId,
    path: arg.relPath,
    version: String(arg.version),
  });
  const uri = vscode.Uri.from({
    scheme: DIFF_SCHEME,
    path: `/${arg.relPath} (v${arg.version} → current).diff`,
    query: params.toString(),
  });
  const doc = await vscode.workspace.openTextDocument(uri);
  await vscode.languages.setTextDocumentLanguage(doc, 'diff');
  await vscode.window.showTextDocument(doc, { preview: true });
}

async function restore(
  arg: ResolvedFile & { version: number },
  clientFor: (accountId: string) => Promise<HivekuMcpClient>,
  onAfterRestore?: () => void,
): Promise<void> {
  if (!arg) return;
  if (arg.branch !== 'main') {
    vscode.window.showWarningMessage(
      `File History restore only applies to main (currently on "${arg.branch}"). Switch to main first.`,
    );
    return;
  }
  const ok = await vscode.window.showWarningMessage(
    `Restore "${arg.relPath}" on main to v${arg.version}? This writes it as a new current version in Hiveku.`,
    { modal: true },
    'Restore',
  );
  if (ok !== 'Restore') return;
  try {
    const client = await clientFor(arg.accountId);
    await api.fileRestore(client, arg.projectId, arg.relPath, arg.version);
    onAfterRestore?.();
    await arg.onRemoteRestored?.();
    const choice = await vscode.window.showInformationMessage(
      `Restored ${arg.relPath} to v${arg.version} on main.`,
      ...(arg.onRestored ? ['Pull Latest'] : []),
    );
    if (choice === 'Pull Latest' && arg.onRestored) {
      await arg.onRestored();
    }
  } catch (err) {
    vscode.window.showErrorMessage(`Hiveku: ${err instanceof Error ? err.message : String(err)}`);
  }
}
