import './helpers/vscode-stub.mjs';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, beforeEach } from 'node:test';
import { createRequire } from 'node:module';
import { emitCloseTextDocument, resetCalls, vscodeStub as vscode } from './helpers/vscode-stub.mjs';

const require = createRequire(import.meta.url);
const { HivekuScm, ACTIVE_BRANCH_SENTINEL, REMOTE_SCHEME, remoteUri } = require('../out/scm.js');
const {
  RemoteContentProvider,
  VcsDiffContentProvider,
  isRemoteFileNotFound,
  vcsDiffUri,
} = require('../out/contentProviders.js');
const { HivekuDecorationProvider } = require('../out/decorations.js');
const { BranchesTreeProvider } = require('../out/branchesTree.js');
const { PullRequestsTreeProvider } = require('../out/pullRequestsTree.js');
const { HistoryTreeProvider } = require('../out/historyTree.js');
const { isSnapshotAssetPath } = require('../out/workspace.js');
const { resolveScmTarget } = require('../out/extension.js');
const { downloadAndExtract } = require('../out/download.js');

const log = { appendLine() {} };

function refusal(status, body) {
  const err = new Error(`Tool failed (${status}): ${body.error}`);
  err.payload = { error: body.error, status, details: body };
  return err;
}

function makeFakeClient(answers) {
  const seen = [];
  return {
    seen,
    async callToolJson(name, args = {}) {
      seen.push({ name, args });
      const handler = answers[name];
      if (typeof handler === 'function') return handler(args, seen.length);
      if (handler instanceof Error) throw handler;
      if (handler === undefined) throw new Error(`unexpected tool ${name}`);
      return handler;
    },
  };
}

function makeLink(overrides = {}) {
  return {
    project_id: 'proj-1',
    account_id: 'acc-1',
    account_label: 'Acme Corp',
    project_name: 'Acme Site',
    branch: 'main',
    base_url: 'https://core.hiveku.com',
    ...overrides,
  };
}

async function makeTempProject(files) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hiveku-native-git-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content);
  }
  return dir;
}

beforeEach(() => resetCalls());

describe('QuickDiff & RemoteContentProvider', () => {
  it('provides original quickdiff URIs for clean and dirty project files, skipping ignored & non-file URIs', async () => {
    const root = await makeTempProject({ 'src/app/page.tsx': 'hello\n', '.env.local': 'SECRET=1\n' });
    try {
      const client = makeFakeClient({
        project_files_status: { data: { changed: [], only_local: [], only_remote: [], same_count: 1 } },
      });
      const scm = new HivekuScm(vscode.Uri.file(root), makeLink(), async () => client, log);
      try {
        assert.ok(scm.sc.quickDiffProvider, 'quickDiffProvider must be registered on SourceControl');

        const pageUri = vscode.Uri.file(path.join(root, 'src/app/page.tsx'));
        const orig = scm.sc.quickDiffProvider.provideOriginalResource(pageUri);
        assert.ok(orig);
        assert.equal(orig.scheme, REMOTE_SCHEME);
        const q = new URLSearchParams(orig.query);
        assert.equal(q.get('branch'), ACTIVE_BRANCH_SENTINEL);
        assert.equal(q.get('mode'), 'quickdiff');
        assert.equal(q.get('path'), 'src/app/page.tsx');

        assert.equal(scm.sc.quickDiffProvider.provideOriginalResource(vscode.Uri.file(path.join(root, '.env.local'))), undefined);
        assert.equal(scm.sc.quickDiffProvider.provideOriginalResource(vscode.Uri.file(path.join(root, 'CLAUDE.md'))), undefined);
        assert.equal(scm.sc.quickDiffProvider.provideOriginalResource(vscode.Uri.file(path.join(root, '.hiveku/project.json'))), undefined);
        assert.equal(scm.sc.quickDiffProvider.provideOriginalResource(orig), undefined);
        assert.equal(scm.sc.quickDiffProvider.provideOriginalResource(vscode.Uri.file('/outside/file.ts')), undefined);
      } finally {
        scm.dispose();
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('isRemoteFileNotFound accepts genuine file-not-found 404s and rejects project/branch 404s & 500s', () => {
    assert.equal(
      isRemoteFileNotFound(refusal(404, { error: 'File not found on branch "feat": a.ts', code: 'file_not_found' })),
      true,
    );
    assert.equal(isRemoteFileNotFound(refusal(404, { error: 'File not found: src/a.ts' })), true);
    assert.equal(isRemoteFileNotFound(refusal(404, { error: 'Project not found' })), false);
    assert.equal(isRemoteFileNotFound(refusal(404, { error: 'Branch not found', code: 'branch_missing' })), false);
    assert.equal(isRemoteFileNotFound(refusal(500, { error: 'File not found' })), false);
  });

  it('fast-paths added files with 0 MCP calls, tracks only succeeded URIs, cleans up on close, and rejects real errors in quickdiff mode', async () => {
    const client = makeFakeClient({
      project_file_get: (args) => {
        if (args.file_path === 'missing-branch.ts') {
          throw refusal(404, { error: 'File not found on branch "feat": missing-branch.ts', code: 'file_not_found' });
        }
        if (args.file_path === 'missing-main.ts') {
          throw refusal(404, { error: 'File not found: missing-main.ts' });
        }
        if (args.file_path === 'boom.ts') {
          throw refusal(500, { error: 'Internal server error' });
        }
        if (args.file_path === 'logo.png') {
          return { data: { content: 'iVBORw0KGgo=', encoding: 'base64' } };
        }
        return { data: { file_content: `remote:${args.branch ?? 'main'}:${args.file_path}`, encoding: 'utf-8' } };
      },
    });

    const statuses = new Map([['src/new.ts', 'added']]);
    let activeBranch = 'main';
    const fakeScm = {
      get branch() { return activeBranch; },
      getStatus: (rel) => statuses.get(rel),
    };

    const provider = new RemoteContentProvider(
      async () => client,
      (acc, proj) => (acc === 'acc-1' && proj === 'proj-1' ? fakeScm : undefined),
    );
    const invalidated = [];
    provider.onDidChange((u) => invalidated.push(u.toString()));

    try {
      const addedUri = remoteUri('acc-1', 'proj-1', 'src/new.ts', ACTIVE_BRANCH_SENTINEL, 'quickdiff');
      assert.equal(await provider.provideTextDocumentContent(addedUri), '');
      assert.equal(client.seen.length, 0);

      const appUri = remoteUri('acc-1', 'proj-1', 'src/app.ts', ACTIVE_BRANCH_SENTINEL, 'quickdiff');
      assert.equal(await provider.provideTextDocumentContent(appUri), 'remote:main:src/app.ts');

      // Rejected quickdiff URIs (500 / binary) must NOT be leaked into servedUris.
      const boomUri = remoteUri('acc-1', 'proj-1', 'boom.ts', ACTIVE_BRANCH_SENTINEL, 'quickdiff');
      const binUri = remoteUri('acc-1', 'proj-1', 'logo.png', ACTIVE_BRANCH_SENTINEL, 'quickdiff');
      await assert.rejects(() => provider.provideTextDocumentContent(boomUri));
      await assert.rejects(() => provider.provideTextDocumentContent(binUri));

      activeBranch = 'feat/hero';
      provider.invalidateProject('acc-1', 'proj-1');
      assert.ok(invalidated.includes(appUri.toString()));
      assert.ok(!invalidated.includes(boomUri.toString()), 'rejected 500 URI not tracked');
      assert.ok(!invalidated.includes(binUri.toString()), 'rejected binary URI not tracked');
      assert.equal(await provider.provideTextDocumentContent(appUri), 'remote:feat/hero:src/app.ts');

      // Closing a document removes it from servedUris so future invalidations skip it.
      invalidated.length = 0;
      emitCloseTextDocument(appUri);
      provider.invalidateProject('acc-1', 'proj-1');
      assert.ok(!invalidated.includes(appUri.toString()), 'closed document is untracked');

      assert.equal(
        await provider.provideTextDocumentContent(remoteUri('acc-1', 'proj-1', 'missing-branch.ts', ACTIVE_BRANCH_SENTINEL, 'quickdiff')),
        '',
      );
      assert.equal(
        await provider.provideTextDocumentContent(remoteUri('acc-1', 'proj-1', 'missing-main.ts', 'main', 'quickdiff')),
        '',
      );
      assert.match(
        await provider.provideTextDocumentContent(remoteUri('acc-1', 'proj-1', 'boom.ts', 'main', 'diff')),
        /Could not load/,
      );
      assert.equal(
        await provider.provideTextDocumentContent(remoteUri('acc-1', 'proj-1', 'logo.png', 'main', 'diff')),
        '(binary file — no text diff)',
      );
    } finally {
      provider.dispose();
    }
  });

  it('VcsDiffContentProvider caches calls, fires onDidChange on invalidate(), and untracks closed docs', async () => {
    let calls = 0;
    const client = makeFakeClient({
      project_vcs_diff_file: () => {
        calls++;
        return { data: { status: 'modified', base: { content: `base-${calls}`, encoding: 'utf-8' }, head: { content: `head-${calls}`, encoding: 'utf-8' } } };
      },
    });
    const provider = new VcsDiffContentProvider(async () => client);
    const fired = [];
    provider.onDidChange((u) => fired.push(u.toString()));
    try {
      const left = vcsDiffUri('acc-1', 'proj-1', 'main', 'feat', 'src/a.ts', 'base');
      const right = vcsDiffUri('acc-1', 'proj-1', 'main', 'feat', 'src/a.ts', 'head');
      assert.equal(await provider.provideTextDocumentContent(left), 'base-1');
      assert.equal(await provider.provideTextDocumentContent(right), 'head-1');
      assert.equal(calls, 1);

      provider.invalidate('acc-1', 'proj-1');
      assert.equal(fired.length, 2);

      fired.length = 0;
      emitCloseTextDocument(left);
      provider.invalidate('acc-1', 'proj-1');
      assert.equal(fired.length, 1);
      assert.equal(fired[0], right.toString());
    } finally {
      provider.dispose();
    }
  });
});

describe('HivekuDecorationProvider, HivekuScm & audit fixes', () => {
  it('provides M/A/D badges with propagate=true, colors collapsed parent folders, and prefers deepest root in nested workspaces', async () => {
    const outer = await makeTempProject({
      'src/app/page.tsx': 'edited\n',
      'src/components/New.tsx': 'new\n',
      'src/clean.ts': 'clean\n',
      'nested/sub.ts': 'inner\n',
    });
    const inner = path.join(outer, 'nested');
    try {
      const outerClient = makeFakeClient({
        project_files_status: {
          data: {
            changed: [{ path: 'src/app/page.tsx' }, { path: 'nested/sub.ts' }],
            only_local: [{ path: 'src/components/New.tsx' }],
            only_remote: [{ path: 'src/old/deleted.ts' }],
            same_count: 1,
          },
        },
      });
      const innerClient = makeFakeClient({
        project_files_status: {
          data: {
            changed: [],
            only_local: [{ path: 'sub.ts' }],
            only_remote: [],
            same_count: 0,
          },
        },
      });
      const outerScm = new HivekuScm(vscode.Uri.file(outer), makeLink({ project_id: 'outer' }), async () => outerClient, log);
      const innerScm = new HivekuScm(vscode.Uri.file(inner), makeLink({ project_id: 'inner' }), async () => innerClient, log);
      const decorations = new HivekuDecorationProvider(() => [outerScm, innerScm]);
      try {
        await Promise.all([outerScm.refresh(), innerScm.refresh()]);

        const modDec = decorations.provideFileDecoration(vscode.Uri.file(path.join(outer, 'src/app/page.tsx')));
        assert.equal(modDec.badge, 'M');
        assert.equal(modDec.propagate, true);
        assert.equal(modDec.color.id, 'gitDecoration.modifiedResourceForeground');

        const addDec = decorations.provideFileDecoration(vscode.Uri.file(path.join(outer, 'src/components/New.tsx')));
        assert.equal(addDec.badge, 'A');
        assert.equal(addDec.propagate, true);

        const delDec = decorations.provideFileDecoration(vscode.Uri.file(path.join(outer, 'src/old/deleted.ts')));
        assert.equal(delDec.badge, 'D');
        assert.equal(delDec.propagate, true);

        const srcDir = decorations.provideFileDecoration(vscode.Uri.file(path.join(outer, 'src')));
        assert.equal(srcDir.badge, undefined);
        assert.equal(srcDir.propagate, false);
        assert.equal(srcDir.color.id, 'gitDecoration.modifiedResourceForeground');

        const oldDir = decorations.provideFileDecoration(vscode.Uri.file(path.join(outer, 'src/old')));
        assert.equal(oldDir.color.id, 'gitDecoration.deletedResourceForeground');

        // Longest-root precedence: nested/sub.ts belongs to innerScm ('A'), not outerScm ('M')
        const nestedDec = decorations.provideFileDecoration(vscode.Uri.file(path.join(inner, 'sub.ts')));
        assert.equal(nestedDec.badge, 'A');

        assert.equal(decorations.provideFileDecoration(vscode.Uri.file(path.join(outer, 'src/clean.ts'))), undefined);
        assert.equal(decorations.provideFileDecoration(vscode.Uri.file(path.join(outer, '.env.local'))), undefined);
        assert.equal(
          decorations.provideFileDecoration(remoteUri('acc-1', 'proj-1', 'src/app/page.tsx', 'main', 'diff')),
          undefined,
        );
      } finally {
        decorations.dispose();
        outerScm.dispose();
        innerScm.dispose();
      }
    } finally {
      await fs.rm(outer, { recursive: true, force: true });
    }
  });

  it('prevents overlapping refresh() race from returning early with stale statuses or letting watcher supersede explicit refresh', async () => {
    const root = await makeTempProject({ 'src/a.ts': 'v1\n' });
    try {
      let enteredFirst;
      const firstEntered = new Promise((r) => { enteredFirst = r; });
      let releaseFirst;
      let releaseSecond;
      let call = 0;
      const client = makeFakeClient({
        project_files_status: () => {
          call++;
          if (call === 1) {
            enteredFirst();
            return new Promise((resolve) => {
              releaseFirst = () =>
                resolve({ data: { changed: [{ path: 'src/stale.ts' }], only_local: [], only_remote: [], same_count: 0 } });
            });
          }
          return new Promise((resolve) => {
            releaseSecond = () =>
              resolve({ data: { changed: [{ path: 'src/fresh.ts' }], only_local: [], only_remote: [], same_count: 0 } });
          });
        },
      });
      const scm = new HivekuScm(vscode.Uri.file(root), makeLink(), async () => client, log);
      try {
        // Start explicit refresh #1
        const first = scm.refresh();
        await firstEntered;

        // A watcher refresh while explicit #1 is running MUST await #1 instead of superseding it
        const watcherCall = scm.refresh({ fromWatcher: true });
        assert.equal(call, 1, 'watcher refresh did not supersede explicit refresh');

        // Start explicit refresh #2 (supersedes #1)
        const second = scm.refresh();
        // Wait until call 2 is registered
        while (call < 2) await new Promise((r) => setTimeout(r, 2));

        // Release #1 BEFORE #2 — #1 must NOT resolve with stale state; it must await #2!
        let firstDone = false;
        first.then(() => { firstDone = true; });
        releaseFirst();
        await new Promise((r) => setTimeout(r, 5));
        assert.equal(firstDone, false, 'superseded refresh waits for the newer refresh to finish');
        assert.equal(scm.getStatus('src/stale.ts'), undefined);

        releaseSecond();
        await Promise.all([first, second, watcherCall]);
        assert.equal(scm.getStatus('src/fresh.ts'), 'modified');
        assert.equal(scm.getStatus('src/stale.ts'), undefined);
      } finally {
        scm.dispose();
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('caches branch tree across watcher refreshes even when last_tree_etag is null, and invalidates on explicit refresh', async () => {
    const root = await makeTempProject({ 'src/a.ts': 'hello\n' });
    try {
      const client = makeFakeClient({
        project_vcs_checkout: {
          data: {
            branch_name: 'feat/x',
            working_tree_etag: null,
            files: [{ path: 'src/a.ts', content: 'hello\n', encoding: 'utf-8' }],
          },
        },
      });
      const scm = new HivekuScm(
        vscode.Uri.file(root),
        makeLink({ branch: 'feat/x', last_tree_etag: null }),
        async () => client,
        log,
      );
      try {
        await scm.refresh();
        assert.equal(client.seen.filter((s) => s.name === 'project_vcs_checkout').length, 1);

        await fs.writeFile(path.join(root, 'src/a.ts'), 'changed\n');
        await scm.refresh({ fromWatcher: true });
        assert.equal(client.seen.filter((s) => s.name === 'project_vcs_checkout').length, 1);
        assert.equal(scm.getStatus('src/a.ts'), 'modified');

        await scm.refresh();
        assert.equal(client.seen.filter((s) => s.name === 'project_vcs_checkout').length, 2);
      } finally {
        scm.dispose();
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('isSnapshotAssetPath matches builder ASSET_EXTENSIONS exactly (protects SVGs/favicons/fonts anywhere, never code/JSON)', () => {
    for (const asset of [
      'public/favicon.ico',
      'public/logo.svg',
      'public/og-image.png',
      'src/app/favicon.ico',
      'src/app/opengraph-image.png',
      'src/assets/logo.png',
      'src/assets/logo.svg',
      'src/fonts/Inter.woff2',
      'app/icon.svg',
      'components/icons/mark.svg',
      'favicon.ico',
      'media/clip.MP4',
    ]) {
      assert.equal(isSnapshotAssetPath(asset), true, `expected asset: ${asset}`);
    }
    for (const code of [
      'app/old/page.tsx',
      'components/Hero.tsx',
      'public/data/prices.json',
      'public/robots.txt',
      'src/app/page.tsx',
      'README.md',
      'png',
      '.svg',
    ]) {
      assert.equal(isSnapshotAssetPath(code), false, `expected non-asset: ${code}`);
    }
  });

  it('resolveScmTarget handles both HivekuScm instances and VS Code SourceControl title-bar objects', async () => {
    const root = await makeTempProject({ 'a.ts': '1' });
    try {
      const scm = new HivekuScm(vscode.Uri.file(root), makeLink(), async () => makeFakeClient({}), log);
      try {
        const map = new Map([[root, scm]]);
        assert.equal(resolveScmTarget(scm, map), scm);
        // VS Code passes the SourceControl object ({ rootUri, ... }) to scm/title commands like hiveku.pull
        assert.equal(resolveScmTarget(scm.sc, map), scm);
        assert.equal(resolveScmTarget(undefined, map), undefined);
        assert.equal(resolveScmTarget({ rootUri: vscode.Uri.file('/other/path') }, map), undefined);
      } finally {
        scm.dispose();
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('downloadAndExtract surfaces clear timeout error instead of generic AbortError', async () => {
    const dest = await fs.mkdtemp(path.join(os.tmpdir(), 'hiveku-dl-timeout-'));
    const origFetch = globalThis.fetch;
    globalThis.fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const abortErr = new Error('The operation was aborted');
          abortErr.name = 'AbortError';
          reject(abortErr);
        });
      });
    try {
      await assert.rejects(
        () => downloadAndExtract('https://example.test/snap.tar.gz', dest, { timeoutMs: 25 }),
        /Download timed out after 5 minutes/,
      );
    } finally {
      globalThis.fetch = origFetch;
      await fs.rm(dest, { recursive: true, force: true });
    }
  });
});

describe('Branches, Pull Requests & History TreeView providers', () => {
  const fakeScm = {
    root: '/tmp/proj',
    branch: 'main',
    link: makeLink(),
  };

  it('BranchesTreeProvider sorts default first, scopes ID by active branch, lazily compares once, and handles 401 reconnect', async () => {
    const client = makeFakeClient({
      project_vcs_branches: {
        data: [
          { branch_name: 'feat/z', is_default: false, ahead: 2, behind: 1, head_commit_id: 'c2' },
          { branch_name: 'main', is_default: true, head_commit_id: 'c1' },
          { branch_name: 'feat/a', is_default: false, vs_main: { state: 'has_changes', unmerged_files: 3 }, head_commit_id: 'c3' },
        ],
      },
      project_vcs_compare: {
        data: {
          from: 'main',
          to: 'feat/a',
          added: 1,
          modified: 1,
          removed: 0,
          entries: [
            { path: 'src/a.ts', status: 'modified' },
            { path: 'src/b.ts', status: 'added' },
          ],
        },
      },
    });

    const provider = new BranchesTreeProvider(() => fakeScm, async () => client, () => 1);
    try {
      const roots = await provider.getChildren();
      assert.deepEqual(roots.map((n) => n.branch.branch_name), ['main', 'feat/a', 'feat/z']);
      assert.equal(client.seen.filter((s) => s.name === 'project_vcs_compare').length, 0);

      const mainItem = provider.getTreeItem(roots[0]);
      assert.equal(mainItem.collapsibleState, vscode.TreeItemCollapsibleState.None);
      assert.equal(mainItem.contextValue, 'hivekuBranchCurrentDefault');
      assert.match(mainItem.id, /^branch:proj-1:main:main$/);

      const featAItem = provider.getTreeItem(roots[1]);
      assert.equal(featAItem.collapsibleState, vscode.TreeItemCollapsibleState.Collapsed);
      assert.equal(featAItem.contextValue, 'hivekuBranch');
      assert.match(featAItem.description, /3 files/);

      const files = await provider.getChildren(roots[1]);
      assert.equal(files.length, 2);
      assert.equal(provider.getTreeItem(files[0]).command.command, 'hiveku.openVcsFileDiff');
      await provider.getChildren(roots[1]);
      assert.equal(client.seen.filter((s) => s.name === 'project_vcs_compare').length, 1);

      // notifyActiveProjectChanged does not clear caches
      provider.notifyActiveProjectChanged();
      await provider.getChildren();
      assert.equal(client.seen.filter((s) => s.name === 'project_vcs_branches').length, 1);
    } finally {
      provider.dispose();
    }

    const authFail = new BranchesTreeProvider(
      () => fakeScm,
      async () => makeFakeClient({ project_vcs_branches: new Error('MCP HTTP 401: invalid or inactive API key') }),
      () => 1,
    );
    try {
      const nodes = await authFail.getChildren();
      assert.equal(nodes[0].kind, 'message');
      assert.equal(nodes[0].command.command, 'hiveku.connect');
    } finally {
      authFail.dispose();
    }
  });

  it('PullRequestsTreeProvider avoids N+1 vcsPrGet on list load, lazily loads Closed & PR details with diff files', async () => {
    const client = makeFakeClient({
      project_vcs_pr_list: (args) => {
        if (args.status === 'closed') {
          return {
            data: [
              { id: 'pr2', number: 2, status: 'closed', source_branch: 'old', target_branch: 'main', title: 'Old PR', description: null, created_at: '2026-12-01T00:00:00Z', merged_at: null, closed_at: '2026-12-01T01:00:00Z' },
            ],
          };
        }
        return {
          data: [
            { id: 'pr1', number: 1, status: 'open', source_branch: 'feat/nav', target_branch: 'main', title: 'New nav', description: null, created_at: '2026-12-01T00:00:00Z', merged_at: null, closed_at: null, mergeable_state: 'conflicts', checks: { state: 'failed', current: true, session_id: null, runs: [{ name: 'build', status: 'failed', summary: 'tsc failed' }] } },
            { id: 'pr3', number: 3, status: 'open', source_branch: 'feat/copy', target_branch: 'main', title: 'Copy pass', description: null, created_at: '2026-12-01T00:00:00Z', merged_at: null, closed_at: null, mergeable_state: 'clean', checks: { state: 'passed', current: true, session_id: null, runs: [{ name: 'build', status: 'passed', summary: 'ok' }] } },
          ],
        };
      },
      project_vcs_pr_get: {
        data: {
          pr: { id: 'pr1', number: 1, status: 'open', source_branch: 'feat/nav', target_branch: 'main', title: 'New nav', description: null, created_at: '2026-12-01T00:00:00Z', merged_at: null, closed_at: null, mergeable_state: 'conflicts' },
          mergeable: { state: 'conflicts', conflicts_with_target: [{ path: 'src/Nav.tsx', kind: 'conflict' }] },
          checks: { state: 'failed', current: true, session_id: null, runs: [{ name: 'build', status: 'failed', summary: 'tsc failed' }] },
          changes: { from: 'main', to: 'feat/nav', added: 0, modified: 1, removed: 0, entries: [{ path: 'src/Nav.tsx', status: 'modified' }] },
          diff: null,
        },
      },
    });

    const provider = new PullRequestsTreeProvider(() => fakeScm, async () => client, () => 1);
    try {
      const groups = await provider.getChildren();
      assert.equal(groups.length, 2);
      assert.equal(client.seen.length, 0);
      assert.equal(provider.getTreeItem(groups[0]).collapsibleState, vscode.TreeItemCollapsibleState.Expanded);
      assert.equal(provider.getTreeItem(groups[1]).collapsibleState, vscode.TreeItemCollapsibleState.Collapsed);

      const openPrs = await provider.getChildren(groups[0]);
      assert.equal(openPrs.length, 2);
      assert.equal(client.seen.filter((s) => s.name === 'project_vcs_pr_list').length, 1);
      assert.equal(client.seen.filter((s) => s.name === 'project_vcs_pr_get').length, 0);

      const conflictItem = provider.getTreeItem(openPrs[0]);
      assert.equal(conflictItem.contextValue, 'hivekuPrOpenConflicts');
      assert.equal(conflictItem.iconPath.id, 'warning');

      const cleanItem = provider.getTreeItem(openPrs[1]);
      assert.equal(cleanItem.contextValue, 'hivekuPrOpen');
      assert.equal(cleanItem.iconPath.id, 'pass');

      const children = await provider.getChildren(openPrs[0]);
      assert.equal(client.seen.filter((s) => s.name === 'project_vcs_pr_get').length, 1);
      assert.ok(children.some((c) => c.kind === 'prInfo' && c.command?.command === 'hiveku.prResolveItem'));
      assert.ok(children.some((c) => c.kind === 'prInfo' && c.command?.command === 'hiveku.prShowChecks'));
      assert.ok(children.some((c) => c.kind === 'prInfo' && c.command?.command === 'hiveku.prOpenExternalItem'));
      const fileNode = children.find((c) => c.kind === 'prFile');
      assert.ok(fileNode);
      assert.equal(provider.getTreeItem(fileNode).command.command, 'hiveku.openVcsFileDiff');

      const closedPrs = await provider.getChildren(groups[1]);
      assert.equal(closedPrs.length, 1);
      assert.equal(provider.getTreeItem(closedPrs[0]).contextValue, 'hivekuPrClosed');
    } finally {
      provider.dispose();
    }
  });

  it('HistoryTreeProvider marks head/restorable/unrestorable rows, paginates, and ignores stale loadMore across refresh/branch switch', async () => {
    let releasePage2;
    const page1 = Array.from({ length: 50 }, (_, i) => ({
      id: `v${50 - i}`,
      branch_name: 'main',
      message: `Version ${50 - i}`,
      source: i === 0 ? 'vscode' : 'manual',
      saved_by: i === 0 ? 'Abe' : null,
      created_at: '2026-12-01T12:00:00Z',
      files_committed: 1,
      files_deleted: 0,
      restorable: i === 1 ? false : true,
      restore_blocked_reason: i === 1 ? 'No saved copy' : null,
    }));
    const client = makeFakeClient({
      project_vcs_history: (args) => {
        if (args.before === 'cursor-race') {
          return new Promise((resolve) => {
            releasePage2 = () =>
              resolve({
                data: [{ id: 'stale-old', branch_name: 'main', message: 'Stale', source: 'manual', created_at: '2026-11-29T12:00:00Z', files_committed: 1, files_deleted: 0 }],
                meta: { nextBefore: null },
              });
          });
        }
        if (args.before === 'cursor-1') {
          return {
            data: [{ id: 'v0', branch_name: 'main', message: 'Initial version', source: 'manual', created_at: '2026-11-30T12:00:00Z', files_committed: 5, files_deleted: 0 }],
            meta: { nextBefore: null },
          };
        }
        return { data: page1, meta: { nextBefore: 'cursor-1' } };
      },
    });

    const provider = new HistoryTreeProvider(() => fakeScm, async () => client, () => 1, () => 'v50');
    try {
      const rows = await provider.getChildren();
      assert.equal(rows.length, 51);
      assert.equal(provider.getTreeItem(rows[0]).contextValue, 'hivekuVersionCurrent');
      assert.match(provider.getTreeItem(rows[0]).description, /current · Abe/);
      assert.equal(provider.getTreeItem(rows[1]).contextValue, 'hivekuVersionUnrestorable');
      assert.equal(provider.getTreeItem(rows[2]).contextValue, 'hivekuVersionRestorable');
      assert.equal(rows[50].kind, 'loadMore');

      await provider.loadMore(rows[50]);
      const rows2 = await provider.getChildren();
      assert.equal(rows2.length, 51);
      assert.equal(rows2[50].entry.id, 'v0');

      // Stale loadMore node from another branch is ignored cleanly
      await provider.loadMore({ kind: 'loadMore', scm: fakeScm, cacheKey: 'acc-1::proj-1::old-branch' });
    } finally {
      provider.dispose();
    }

    // Race test: refresh() while loadMore() is in flight discards the stale loadMore write
    const raceClient = makeFakeClient({
      project_vcs_history: (args) => {
        if (args.before === 'cursor-race') {
          return new Promise((resolve) => {
            releasePage2 = () =>
              resolve({
                data: [{ id: 'stale-old', branch_name: 'main', message: 'Stale', source: 'manual', created_at: '2026-11-29T12:00:00Z', files_committed: 1, files_deleted: 0 }],
                meta: { nextBefore: null },
              });
          });
        }
        return { data: page1, meta: { nextBefore: 'cursor-race' } };
      },
    });
    const raceProvider = new HistoryTreeProvider(() => fakeScm, async () => raceClient, () => 1, () => 'v50');
    try {
      const firstRows = await raceProvider.getChildren();
      const loadMorePromise = raceProvider.loadMore(firstRows[50]);
      while (!releasePage2) await new Promise((r) => setTimeout(r, 2));
      raceProvider.refresh();
      releasePage2();
      await loadMorePromise;
      const freshRows = await raceProvider.getChildren();
      assert.ok(!freshRows.some((r) => r.kind === 'version' && r.entry.id === 'stale-old'));
    } finally {
      raceProvider.dispose();
    }
  });
});

describe('package.json manifest & menu consistency', () => {
  it('declares every menu command, hides all item/internal commands from commandPalette, and matches viewItem regexes', async () => {
    const pkg = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'));
    const declared = new Set(pkg.contributes.commands.map((c) => c.command));
    const hidden = new Set(
      (pkg.contributes.menus.commandPalette ?? []).filter((e) => e.when === 'false').map((e) => e.command),
    );

    for (const [menuName, entries] of Object.entries(pkg.contributes.menus)) {
      for (const entry of entries) {
        assert.ok(declared.has(entry.command), `${menuName} references undeclared command ${entry.command}`);
      }
    }

    for (const cmd of [
      'hiveku.branchSwitchItem',
      'hiveku.branchCompareItem',
      'hiveku.branchCreatePrItem',
      'hiveku.branchMergeItem',
      'hiveku.branchDeleteItem',
      'hiveku.prMergeItem',
      'hiveku.prResolveItem',
      'hiveku.prCheckoutBranchItem',
      'hiveku.prCloseItem',
      'hiveku.prReopenItem',
      'hiveku.prOpenExternalItem',
      'hiveku.prShowChecks',
      'hiveku.openVcsFileDiff',
      'hiveku.historyGoBackItem',
      'hiveku.historyLoadMore',
    ]) {
      assert.ok(hidden.has(cmd), `${cmd} must be hidden from commandPalette`);
    }

    // Verify viewItem regexes match exact emitted contextValues
    const itemMenus = pkg.contributes.menus['view/item/context'];
    const matchCommands = (view, viewItem) =>
      itemMenus
        .filter((m) => {
          if (!m.when.includes(`view == ${view}`)) return false;
          const eq = /viewItem == ([A-Za-z0-9_]+)/.exec(m.when);
          if (eq) return eq[1] === viewItem;
          const re = /viewItem =~ \/([^/]+)\//.exec(m.when);
          return re ? new RegExp(re[1]).test(viewItem) : false;
        })
        .map((m) => m.command);

    assert.deepEqual(matchCommands('hiveku.branches', 'hivekuBranchCurrentDefault'), []);
    assert.ok(matchCommands('hiveku.branches', 'hivekuBranchDefault').includes('hiveku.branchSwitchItem'));
    assert.ok(!matchCommands('hiveku.branches', 'hivekuBranchDefault').includes('hiveku.branchDeleteItem'));
    assert.ok(matchCommands('hiveku.branches', 'hivekuBranch').includes('hiveku.branchDeleteItem'));
    assert.ok(matchCommands('hiveku.pullRequests', 'hivekuPrOpenConflicts').includes('hiveku.prResolveItem'));
    assert.ok(matchCommands('hiveku.pullRequests', 'hivekuPrClosed').includes('hiveku.prReopenItem'));
    assert.deepEqual(matchCommands('hiveku.history', 'hivekuVersionRestorable'), ['hiveku.historyGoBackItem']);
    assert.deepEqual(matchCommands('hiveku.history', 'hivekuVersionCurrent'), []);
    assert.deepEqual(matchCommands('hiveku.history', 'hivekuVersionUnrestorable'), []);
  });

  it('editorDisplayName resolves Cursor, Windsurf, VSCodium, VS Code Insiders, and defaults to VS Code', async () => {
    const { editorDisplayName } = await import(new URL('../out/connect.js', import.meta.url));
    assert.equal(editorDisplayName('cursor'), 'Cursor');
    assert.equal(editorDisplayName('CURSOR'), 'Cursor');
    assert.equal(editorDisplayName('windsurf'), 'Windsurf');
    assert.equal(editorDisplayName('vscodium'), 'VSCodium');
    assert.equal(editorDisplayName('vscode-insiders'), 'VS Code Insiders');
    assert.equal(editorDisplayName('vscode'), 'VS Code');
    assert.equal(editorDisplayName(''), 'VS Code');
    assert.equal(editorDisplayName(undefined), 'VS Code');
  });

  it('scripts/publish-all.mjs rejects unknown/duplicate flags and whitespace-only OVSX_PAT before running', async () => {
    const { spawnSync } = await import('node:child_process');
    const script = new URL('../scripts/publish-all.mjs', import.meta.url).pathname;

    const badTypo = spawnSync(process.execPath, [script, '--dryrun'], { encoding: 'utf8' });
    assert.equal(badTypo.status, 2);
    assert.match(badTypo.stderr, /Unknown argument: --dryrun/);

    const badSpace = spawnSync(process.execPath, [script, '--target', 'vscode'], { encoding: 'utf8' });
    assert.equal(badSpace.status, 2);

    const dupTarget = spawnSync(process.execPath, [script, '--target=vscode', '--target=openvsx'], { encoding: 'utf8' });
    assert.equal(dupTarget.status, 2);
    assert.match(dupTarget.stderr, /Duplicate --target/);

    const blankPat = spawnSync(process.execPath, [script, '--target=openvsx'], {
      encoding: 'utf8',
      env: { ...process.env, OVSX_PAT: '   ' },
    });
    assert.equal(blankPat.status, 1);
    assert.match(blankPat.stderr, /OVSX_PAT is not set/);
  });
});
