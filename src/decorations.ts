/**
 * Native VS Code FileDecorationProvider for Hiveku site projects.
 *
 * Supplies real `M` / `A` / `D` badges and git-theme colors across the File
 * Explorer, Editor Tabs, and the Source Control panel — plus parent directory
 * tinting for collapsed Explorer folders that contain changed files.
 */

import * as vscode from 'vscode';
import type { ChangeKind } from './scm';

export interface DecoratedScm {
  readonly root: string;
  isFileInside(fsPath: string): string | undefined;
  getStatus(rel: string): ChangeKind | undefined;
  getDirtyDirectories(): ReadonlyMap<string, ChangeKind>;
}

function colorFor(kind: ChangeKind): vscode.ThemeColor {
  switch (kind) {
    case 'modified':
      return new vscode.ThemeColor('gitDecoration.modifiedResourceForeground');
    case 'added':
      return new vscode.ThemeColor('gitDecoration.addedResourceForeground');
    case 'deleted':
      return new vscode.ThemeColor('gitDecoration.deletedResourceForeground');
  }
}

function badgeFor(kind: ChangeKind): string {
  switch (kind) {
    case 'modified':
      return 'M';
    case 'added':
      return 'A';
    case 'deleted':
      return 'D';
  }
}

function tooltipFor(kind: ChangeKind): string {
  switch (kind) {
    case 'modified':
      return 'Modified (Hiveku)';
    case 'added':
      return 'Added (Hiveku)';
    case 'deleted':
      return 'Deleted (Hiveku)';
  }
}

export class HivekuDecorationProvider implements vscode.FileDecorationProvider, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<vscode.Uri | vscode.Uri[] | undefined>();
  readonly onDidChangeFileDecorations = this.emitter.event;

  constructor(private readonly getScms: () => Iterable<DecoratedScm>) {}

  notifyChanged(uris?: vscode.Uri | vscode.Uri[]): void {
    this.emitter.fire(uris);
  }

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (uri.scheme !== 'file') return undefined;

    let bestScm: DecoratedScm | undefined;
    let bestRel: string | undefined;
    for (const scm of this.getScms()) {
      const rel = scm.isFileInside(uri.fsPath);
      if (!rel) continue;
      if (!bestScm || scm.root.length > bestScm.root.length) {
        bestScm = scm;
        bestRel = rel;
      }
    }
    if (!bestScm || !bestRel) return undefined;

    const kind = bestScm.getStatus(bestRel);
    if (kind) {
      const dec = new vscode.FileDecoration(badgeFor(kind), tooltipFor(kind), colorFor(kind));
      dec.propagate = true;
      return dec;
    }

    const dirKind = bestScm.getDirtyDirectories().get(bestRel);
    if (dirKind) {
      const dec = new vscode.FileDecoration(undefined, 'Contains Hiveku changes', colorFor(dirKind));
      dec.propagate = false;
      return dec;
    }

    return undefined;
  }

  dispose(): void {
    this.emitter.dispose();
  }
}
