/**
 * VE-A46: the extension never pushes, deletes or reverts Hiveku's own files
 * (server-managed), and takes the builder's `left_out` (reason
 * server_managed) as landed.
 *
 * 1. The list and its one spelling rule are a copy of hiveku_builder
 *    src/lib/builder/server-managed-files.ts at commit
 *    a1533beec4029ddd8419c837bb6ac0d71176b74c (VE-X29). The builder's table,
 *    src/lib/builder/__fixtures__/server-managed-files.json at that commit, is
 *    copied byte for byte to test/fixtures/server-managed-files.json: its
 *    sha256 is pinned here (the same pin the builder and the Coder hold), and
 *    every row runs against src/serverManaged.ts.
 * 2. A folder on a branch holds Hiveku's own files (soul.md,
 *    connected_tools.md, data/marketing/, .claude/skills/, .mcp.json) and one
 *    the server leaves out although this copy of the list does not name it
 *    (data/brand-guide.md: a list that grew before the extension was
 *    updated). Push sends none of the listed ones; the one left out counts as
 *    landed, so the branch's version is recorded and the next Push and Save a
 *    version raise no "changed on Hiveku" alarm (review m1 of VE-X28).
 * 3. Pull, Switch, Revert and Go back run against that folder, with branch
 *    trees that lack those files or hold stale copies of them. Every one of
 *    those files is byte-identical afterwards, and none is counted in a
 *    prompt, listed in Changes, offered for deletion or moved to the trash.
 *
 * Pull and Revert live in extension.ts, whose activate() needs all of VS
 * Code: their file work is HivekuScm.pullFiles (scm.ts), which these tests
 * drive, and the last block pins that extension.ts's Pull, Revert and Go back
 * call exactly that, and count local changes the way the tests read them.
 *
 * Runs against the compiled extension (npm test compiles first).
 */
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as tar from 'tar';
import { vscodeStub, calls, config, resetCalls } from './helpers/vscode-stub.mjs';
import { loadOut } from './helpers/load.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const {
  PINNED_BUILDER_COMMIT,
  SERVER_MANAGED_PATHS,
  SERVER_MANAGED_PREFIXES,
  isServerManagedFile,
  normalizeServerManagedPath,
} = loadOut('serverManaged');
const { isIgnoredPath, walkFiles, materializeTree, safeProjectTarget, readLeftOut } = loadOut('workspace');
const { HivekuScm } = loadOut('scm');
const flows = loadOut('versionFlows');

const FIXTURE = path.join(here, 'fixtures', 'server-managed-files.json');
// The builder's pin (src/lib/builder/__tests__/server-managed-files.test.ts at a1533bee) and the Coder's.
const SERVER_MANAGED_FILES_SHA256 = '2ed09b9d6e2092ca9c587aa65af9f57280e19db5057b8dfc259ea75303359a27';
const fixtureBytes = readFileSync(FIXTURE);
const fixture = JSON.parse(fixtureBytes.toString('utf8'));

// ── 1. The copy of the builder's list ─────────────────────────────────────────

describe('the server-managed list, copied from hiveku_builder a1533bee (VE-X29)', () => {
  test('names the builder commit it was copied from', () => {
    assert.equal(PINNED_BUILDER_COMMIT, 'a1533beec4029ddd8419c837bb6ac0d71176b74c');
  });

  test("the fixture is the builder's, byte for byte (sha256 pinned)", () => {
    assert.equal(createHash('sha256').update(fixtureBytes).digest('hex'), SERVER_MANAGED_FILES_SHA256);
  });

  test("the list is the fixture's, entry for entry and in order", () => {
    assert.deepEqual([...SERVER_MANAGED_PATHS], fixture.exact);
    assert.deepEqual(SERVER_MANAGED_PREFIXES, fixture.prefixes);
    assert.deepEqual(fixture.exact, [
      'soul.md',
      'connected_tools.md',
      '.mcp.json',
      '.claude/settings.json',
      '.claude/commands/generate-image.md',
      '.claude/commands/scrape.md',
      '.claude/commands/search.md',
    ]);
    assert.deepEqual(fixture.prefixes, ['.claude/skills/', '.claude/rules/', 'data/marketing/']);
  });

  test('the table holds the 54 spellings, each once', () => {
    const paths = fixture.spellings.map((s) => s.path);
    assert.equal(paths.length, 54);
    assert.equal(new Set(paths).size, 54);
    for (const needed of ['./soul.md', 'data//marketing/brand.json', 'soul.md/', 'data\\marketing\\brand.json', 'data/./marketing/brand.json', 'data/../soul.md', 'SOUL.md']) {
      assert.ok(paths.includes(needed), needed);
    }
  });

  for (const row of fixture.spellings) {
    test(`${JSON.stringify(row.path)} reads as the table says (${row.why})`, () => {
      assert.equal(normalizeServerManagedPath(row.path), row.normalized, row.why);
      assert.equal(isServerManagedFile(row.path), row.serverManaged, row.why);
    });
  }

  test('a value that is not a string is never a server-managed file, and never throws', () => {
    for (const value of [undefined, null, 42, {}, ['soul.md']]) assert.equal(isServerManagedFile(value), false);
  });

  test('every server-managed spelling is a path this folder never syncs; the site files beside them still sync', () => {
    for (const row of fixture.spellings.filter((s) => s.serverManaged)) {
      assert.equal(isIgnoredPath(row.path), true, row.path);
    }
    for (const p of [
      'index.html',
      './index.html',
      'src//soul.md',
      'docs/connected_tools.md',
      'data/marketing.md',
      'data/marketing',
      'data/marketingx/brand.json',
      'SOUL.md',
      'Data/Marketing/brand.json',
      'soul.md.',
      'soul%2Emd',
      'app/[...slug]/page.tsx',
      'foo..bar.txt',
      'data/brand-guide.md',
    ]) {
      assert.equal(isIgnoredPath(p), false, p);
    }
  });
});

// ── Helpers: a folder, an in-memory Hiveku, the UI answers ────────────────────

const KEPT = {
  'soul.md': 'my soul, edited here',
  'connected_tools.md': 'my connected tools',
  'data/marketing/brand.json': '{"voice":"mine"}',
  '.claude/skills/seo/SKILL.md': 'my skill',
  '.mcp.json': '{"mcpServers":{}}',
};
// Left out by the server, not on this copy of the list.
const LEFT_OUT_BY_SERVER = 'data/brand-guide.md';
const KEPT_ALL = { ...KEPT, [LEFT_OUT_BY_SERVER]: 'my brand guide' };

const NEW_TOOLS = ['project_vcs_commit', 'project_vcs_status', 'project_vcs_rollback', 'project_vcs_history'];
const OLD_TOOLS = ['project_vcs_commit', 'project_vcs_history', 'project_vcs_revert'];
const log = { lines: [], appendLine(l) { this.lines.push(l); } };

const original = { ...vscodeStub.window };
const originalFetch = globalThis.fetch;
const made = [];
const dirs = [];
beforeEach(() => {
  Object.assign(vscodeStub.window, original);
  resetCalls();
  config.clear();
  config.set('push.saveVersion', 'never');
  log.lines.length = 0;
});
afterEach(async () => {
  for (const scm of made.splice(0)) scm.dispose();
  globalThis.fetch = originalFetch;
  for (const d of dirs.splice(0)) await fs.rm(d, { recursive: true, force: true });
});

/** Every modal and message: `warning` answers warnings (a function gets the call), `info` the same. */
function answers({ warning, info } = {}) {
  vscodeStub.window.showWarningMessage = (...a) => {
    calls.warnings.push(a);
    return Promise.resolve(typeof warning === 'function' ? warning(...a) : warning);
  };
  vscodeStub.window.showInformationMessage = (...a) => {
    calls.infos.push(a);
    return Promise.resolve(typeof info === 'function' ? info(...a) : info);
  };
}

async function folder(files, link = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hk-kept-'));
  dirs.push(dir);
  for (const [rel, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await fs.writeFile(path.join(dir, rel), text);
  }
  const fullLink = { project_id: 'p1', account_id: 'a1', account_label: 'Acme', project_name: 'Site', branch: 'main', ...link };
  await fs.mkdir(path.join(dir, '.hiveku'), { recursive: true });
  await fs.writeFile(path.join(dir, '.hiveku', 'project.json'), JSON.stringify(fullLink));
  return { dir, link: fullLink };
}

function scmFor(f, c) {
  const scm = new HivekuScm(vscodeStub.Uri.file(f.dir), f.link, async () => c, log);
  made.push(scm);
  return scm;
}

async function bytesOf(dir, files) {
  const out = {};
  for (const rel of Object.keys(files)) out[rel] = await fs.readFile(path.join(dir, rel));
  return out;
}

/** Each file byte-identical to what it was (`before`, from bytesOf). */
async function assertUnchanged(dir, before, when) {
  for (const [rel, bytes] of Object.entries(before)) {
    let now;
    try {
      now = await fs.readFile(path.join(dir, rel));
    } catch (e) {
      assert.fail(`${when}: ${rel} is gone (${e.code})`);
    }
    assert.ok(Buffer.compare(now, bytes) === 0, `${when}: ${rel} changed`);
  }
}

/** No prompt, Changes entry, deletion offer or trash move names one of `paths`. */
function assertNeverOffered(scm, paths, when) {
  for (const p of paths) {
    assert.equal(scm.getStatus(p), undefined, `${when}: ${p} listed in Changes`);
    for (const w of calls.warnings) {
      const text = `${w[0]}\n${w[1]?.detail ?? ''}`;
      assert.ok(!text.includes(p), `${when}: a prompt names ${p}: ${text}`);
    }
    for (const t of calls.trashed) assert.ok(!t.path.endsWith(p), `${when}: ${p} moved to the trash`);
  }
}

/**
 * An in-memory Hiveku: branch trees, their working-tree etags, and a files-bulk
 * save that leaves Hiveku's own files out as the builder does (VE-X28): the
 * builder's list, plus `alsoLeftOut` (a path the builder lists that this copy
 * does not yet). Every call is recorded on `seen`.
 */
function fakeHiveku({ trees, tools = NEW_TOOLS, alsoLeftOut = [LEFT_OUT_BY_SERVER], extra = {} }) {
  const state = {
    trees: new Map(Object.entries(trees).map(([b, files]) => [b, new Map(Object.entries(files))])),
    etag: Object.fromEntries(Object.keys(trees).map((b) => [b, 'e1'])),
    n: 1,
  };
  const leftOutByServer = (p) => isServerManagedFile(p) || alsoLeftOut.includes(p);
  const bump = (branch) => {
    state.n += 1;
    state.etag[branch] = `e${state.n}`;
  };
  const treeAnswer = (branch) => {
    const files = [...state.trees.get(branch)].map(([p, content]) => ({ path: p, content, encoding: 'utf-8' }));
    return { data: { branch_name: branch, files, head_commit_id: 'h', working_tree_etag: state.etag[branch], next_cursor: null, total_files: files.length } };
  };
  const answersByTool = {
    project_vcs_checkout: (args) => treeAnswer(args.branch),
    project_vcs_branches: () => ({
      data: [...state.trees.keys()].map((b) => ({ branch_name: b, head_commit_id: 'h', working_tree_etag: state.etag[b], uncommitted: false })),
    }),
    project_files_bulk_save: (args) => {
      const branch = args.branch ?? 'main';
      const tree = state.trees.get(branch);
      const written = [];
      const leftOut = [];
      for (const f of args.files) {
        if (leftOutByServer(f.path)) leftOut.push({ path: f.path, reason: 'server_managed' });
        else {
          tree.set(f.path, f.content);
          written.push(f.path);
        }
      }
      if (written.length > 0) bump(branch);
      return {
        data: {
          project_id: 'p1',
          branch,
          uncommitted: true,
          working_tree_etag: state.etag[branch],
          ...(leftOut.length > 0 ? { left_out: leftOut, skipped: { server_managed_paths: leftOut.map((e) => e.path) } } : {}),
          summary: { total: written.length, succeeded: written.length, failed: 0, created: 0, updated: written.length, soft_deleted: 0, duplicates_dropped: 0, ...(leftOut.length > 0 ? { left_out: leftOut.length } : {}) },
          results: written.map((p) => ({ path: p, ok: true, hash: 'h', stored_path: p, stored_differs: false })),
        },
      };
    },
    project_vcs_commit: (args) => {
      const branch = args.branch ?? 'main';
      const tree = state.trees.get(branch);
      const skipped = [];
      let committed = 0;
      for (const f of args.files) {
        if (leftOutByServer(f.path)) skipped.push(f.path);
        else {
          tree.set(f.path, f.content);
          committed++;
        }
      }
      for (const p of args.deletedFiles) tree.delete(p);
      if (committed > 0 || args.deletedFiles.length > 0) bump(branch);
      return {
        data: {
          id: 'v1', branch_name: branch, message: args.message, checkpoint_hash: null, files_committed: committed,
          files_deleted: args.deletedFiles.length, created_at: '2026-12-19T00:00:00Z',
          ...(skipped.length > 0 ? { skipped: { server_managed_paths: skipped } } : {}),
        },
      };
    },
    ...extra,
  };
  const seen = [];
  return {
    state,
    seen,
    /** Answer `name` with `answer` from now on. */
    on(name, answer) {
      answersByTool[name] = answer;
    },
    sent: () => seen.filter((s) => s.name === 'project_files_bulk_save').map((s) => s.args.files.map((f) => f.path)),
    async listToolNames() {
      return tools;
    },
    async callToolJson(name, args = {}) {
      seen.push({ name, args });
      const a = answersByTool[name];
      if (typeof a === 'function') return a(args);
      if (a instanceof Error) throw a;
      if (a === undefined) throw new Error(`unexpected tool ${name}`);
      return a;
    },
  };
}

/** Extension.ts's Pull: refresh, count what the prompt would count, then pullInto's files (scm.pullFiles). */
async function pullLikeTheCommand(scm, c) {
  await scm.refresh();
  const counted = { count: scm.sc.count, listed: [...scm.getStatuses().keys()].sort() };
  await scm.pullFiles(c);
  await scm.refresh();
  return counted;
}

const DRY = {
  dry_run: true, head_commit_id: 'h', live_fingerprint: null, target: { id: 't1', name: 'Before the sale' },
  noop: false, auto_version: null, versions_undone: { count: 1, newest: [{ id: 'h', name: 'Newest' }] },
  assets_affected: false, live_includes_undone_work: false, ai_turn_running: false,
};
const APPLIED = (branch) => ({
  data: { dry_run: false, version: { id: 'v2', name: 'Rolled back to "Before the sale"' }, auto_version: null, branch: { name: branch, head_commit_id: 'v2' }, noop: false, target: { id: 't1', name: 'Before the sale' } },
});
const TARGET = { id: 't1', branch_name: 'feat/x', message: 'Before the sale', created_at: '2026-12-18T10:00:00Z', restorable: true };

/** A Go back the History view starts (a picked version), driving the real folder through scm. */
function goBackContext(scm, c, target = TARGET) {
  return {
    client: c,
    projectId: 'p1',
    branch: scm.branch,
    log,
    root: scm.root,
    localChanges: async () => {
      await scm.refresh();
      return scm.sc.count ?? 0;
    },
    pullInto: () => scm.pullFiles(c),
    refresh: () => scm.refresh(),
    target,
  };
}

// ── 2 and 3. A branch folder, end to end ──────────────────────────────────────

describe('a branch folder that holds Hiveku\'s own files', () => {
  const branchTree = {
    'index.html': 'old home',
    'src/app/page.tsx': 'page',
    // A branch saved before VE-X28 can still hold a copy.
    'soul.md': 'a stale soul.md from an old branch save',
  };

  async function setUp(extraLocal = {}) {
    const f = await folder({ ...KEPT_ALL, 'index.html': 'new home', 'src/app/page.tsx': 'page', ...extraLocal }, { branch: 'feat/x', last_tree_etag: 'e1' });
    const c = fakeHiveku({
      trees: {
        'feat/x': branchTree,
        'feat/y': { 'index.html': 'y home', 'soul.md': 'feat/y stale soul', 'data/marketing/brand.json': '{"voice":"stale"}', [LEFT_OUT_BY_SERVER]: 'stale guide' },
      },
    });
    const scm = scmFor(f, c);
    answers();
    return { f, c, scm };
  }

  test('Push sends none of them, takes the one the server left out as landed, and records the branch version', async () => {
    const { f, c, scm } = await setUp();
    const before = await bytesOf(f.dir, KEPT_ALL);
    await scm.push();

    // Item 1: only the site file and the path this copy does not list were sent, once.
    assert.deepEqual([...c.sent()[0]].sort(), ['data/brand-guide.md', 'index.html']);
    assert.equal(c.sent().length, 1, 'no resend: the left-out file landed');
    for (const p of Object.keys(KEPT)) assert.ok(!c.sent().flat().includes(p), `${p} was pushed`);
    assert.equal(c.seen.filter((s) => s.name === 'project_file_delete').length, 0, 'the stale branch soul.md is never deleted');

    // Item 2: nothing failed, the version is recorded, the folder remembers the path.
    assert.equal(calls.errors.length, 0, JSON.stringify(calls.errors));
    assert.equal(
      calls.infos.at(-1)[0],
      'Pushed to Hiveku: 1 file(s). Hiveku left out 1 of its own file(s), which stay only in this folder: data/brand-guide.md.',
    );
    assert.equal(scm.link.last_tree_etag, c.state.etag['feat/x']);
    assert.notEqual(scm.link.last_tree_etag, 'e1');
    assert.deepEqual([...(await readLeftOut(f.dir))], [LEFT_OUT_BY_SERVER]);
    assert.equal(scm.sc.count, 0, 'nothing left in Changes');
    await assertUnchanged(f.dir, before, 'push');
    assertNeverOffered(scm, Object.keys(KEPT_ALL), 'push');
  });

  test('the next Push and Save a version raise no "changed on Hiveku" alarm (review m1)', async () => {
    const { f, c, scm } = await setUp();
    await scm.push();
    await fs.writeFile(path.join(f.dir, 'index.html'), 'newer home');
    await scm.push();
    await fs.writeFile(path.join(f.dir, 'index.html'), 'newest home');
    scm.sc.inputBox.value = 'Updated the home page';
    assert.equal(await scm.commit(), true);
    for (const w of calls.warnings) assert.doesNotMatch(w[0], /changed on Hiveku/);
    assert.equal(c.seen.filter((s) => s.name === 'project_vcs_commit').length, 1);
    const commit = c.seen.find((s) => s.name === 'project_vcs_commit').args;
    assert.deepEqual(commit.files.map((x) => x.path), ['index.html']);
    assert.deepEqual(commit.deletedFiles, [], 'the stale branch soul.md is never saved as deleted');
    assert.equal(calls.errors.length, 0, JSON.stringify(calls.errors));
  });

  test('Save a version sends none of them, and keeps a path the version left out', async () => {
    const { f, c, scm } = await setUp();
    scm.sc.inputBox.value = 'Updated the home page';
    assert.equal(await scm.commit(), true);
    const commit = c.seen.find((s) => s.name === 'project_vcs_commit').args;
    assert.deepEqual(commit.files.map((x) => x.path).sort(), ['data/brand-guide.md', 'index.html']);
    assert.deepEqual(commit.deletedFiles, []);
    assert.match(calls.infos.at(-1)[0], /Hiveku left out 1 of its own file\(s\), which stay only in this folder: data\/brand-guide\.md\.$/);
    assert.deepEqual([...(await readLeftOut(f.dir))], [LEFT_OUT_BY_SERVER]);
    assert.equal(scm.sc.count, 0);
  });

  test('Pull: none is counted or listed, and every one is byte-identical after, even where the tree holds a stale copy', async () => {
    const { f, c, scm } = await setUp({ 'notes.txt': 'only here' });
    await scm.push();
    const before = await bytesOf(f.dir, KEPT_ALL);
    // Someone else saves on the branch, and the tree still holds the stale soul.md.
    c.state.trees.get('feat/x').set('index.html', 'their home');
    c.state.trees.get('feat/x').set(LEFT_OUT_BY_SERVER, 'a stale guide from before the list grew');
    c.state.etag['feat/x'] = 'e-theirs';
    calls.warnings.length = 0;
    await fs.writeFile(path.join(f.dir, 'scratch.txt'), 'a new local file');

    const counted = await pullLikeTheCommand(scm, c);
    assert.deepEqual(counted, { count: 2, listed: ['index.html', 'scratch.txt'] }, 'the prompt counts the two site files only');
    await assertUnchanged(f.dir, before, 'pull');
    assert.equal(await fs.readFile(path.join(f.dir, 'index.html'), 'utf8'), 'their home');
    await assert.rejects(fs.access(path.join(f.dir, 'scratch.txt')), 'a plain local file still goes, after the prompt');
    assert.equal(scm.link.last_tree_etag, 'e-theirs');
    assertNeverOffered(scm, Object.keys(KEPT_ALL), 'pull');
  });

  test('Switch: the prompt does not count them, and the other branch neither deletes nor replaces them', async () => {
    const { f, c, scm } = await setUp();
    await scm.push();
    const before = await bytesOf(f.dir, KEPT_ALL);
    await fs.writeFile(path.join(f.dir, 'scratch.txt'), 'a new local file');
    calls.warnings.length = 0;
    answers({ warning: (_m, _o, ...buttons) => (buttons.includes('Switch') ? 'Switch' : undefined) });

    await scm.switchBranch('feat/y');
    assert.equal(calls.warnings.length, 1);
    assert.match(calls.warnings[0][1].detail, /^1 local change\(s\) not pushed/);
    assert.equal(scm.branch, 'feat/y');
    await assertUnchanged(f.dir, before, 'switch');
    assert.equal(await fs.readFile(path.join(f.dir, 'index.html'), 'utf8'), 'y home');
    await assert.rejects(fs.access(path.join(f.dir, 'src/app/page.tsx')), 'a site file feat/y lacks is removed');
    assertNeverOffered(scm, Object.keys(KEPT_ALL), 'switch');

    // And back again: still untouched.
    calls.warnings.length = 0;
    await scm.switchBranch('feat/x');
    await assertUnchanged(f.dir, before, 'switch back');
    assertNeverOffered(scm, Object.keys(KEPT_ALL), 'switch back');
  });

  test('Revert (a server without Go back): the prompt does not count them, and the reverted tree does not touch them', async () => {
    const f = await folder({ ...KEPT_ALL, 'index.html': 'new home', 'src/app/page.tsx': 'page' }, { branch: 'feat/x', last_tree_etag: 'e1' });
    const c = fakeHiveku({
      trees: { 'feat/x': branchTree },
      tools: OLD_TOOLS,
      extra: {
        project_vcs_revert: () => {
          // The version reverted to: an old home page, a stale soul.md and data/marketing/ copy, and no page.tsx.
          c.state.trees.set('feat/x', new Map(Object.entries({ 'index.html': 'reverted home', 'soul.md': 'reverted soul', 'data/marketing/brand.json': '{"voice":"reverted"}' })));
          c.state.etag['feat/x'] = 'e-reverted';
          return { data: { id: 'r1', branch_name: 'feat/x', message: 'Revert', checkpoint_hash: null, files_committed: 2, files_deleted: 1, created_at: '2026-12-19T00:00:00Z' } };
        },
      },
    });
    const scm = scmFor(f, c);
    answers();
    await scm.push();
    const before = await bytesOf(f.dir, KEPT_ALL);

    // extension.ts legacyRestoreEntry on a branch: refresh and count, then revert, then pullInto.
    await scm.refresh();
    assert.equal(scm.sc.count, 0, 'nothing to count: the kept files are not local changes');
    await c.callToolJson('project_vcs_revert', { project_id: 'p1', branch: 'feat/x', commit_id: 'c0' });
    await scm.pullFiles(c);
    await scm.refresh();

    await assertUnchanged(f.dir, before, 'revert');
    assert.equal(await fs.readFile(path.join(f.dir, 'index.html'), 'utf8'), 'reverted home');
    await assert.rejects(fs.access(path.join(f.dir, 'src/app/page.tsx')));
    assert.equal(scm.link.last_tree_etag, 'e-reverted');
    assertNeverOffered(scm, Object.keys(KEPT_ALL), 'revert');
  });

  test('with no push and no left-out record, the list alone keeps them through Pull, Switch, Revert and Go back', async () => {
    const f = await folder({ ...KEPT, 'index.html': 'home', 'src/app/page.tsx': 'page' }, { branch: 'feat/x', last_tree_etag: 'e1' });
    const c = fakeHiveku({
      trees: {
        'feat/x': { ...branchTree, 'data/marketing/brand.json': '{"voice":"stale"}' },
        'feat/y': { 'index.html': 'y home', 'connected_tools.md': 'stale tools', '.mcp.json': '{"stale":true}' },
      },
    });
    const scm = scmFor(f, c);
    answers({ warning: (_m, _o, ...buttons) => buttons[0] });
    const before = await bytesOf(f.dir, KEPT);
    const noRecord = async () => assert.deepEqual([...(await readLeftOut(f.dir))], []);

    // Pull: the tree holds stale soul.md and data/marketing/ copies.
    assert.deepEqual(await pullLikeTheCommand(scm, c), { count: 1, listed: ['index.html'] });
    await assertUnchanged(f.dir, before, 'pull, list alone');
    assert.equal(await fs.readFile(path.join(f.dir, 'index.html'), 'utf8'), 'old home');

    // Switch to a branch with stale connected_tools.md and .mcp.json and none of the others.
    await scm.switchBranch('feat/y');
    await assertUnchanged(f.dir, before, 'switch, list alone');
    await assert.rejects(fs.access(path.join(f.dir, 'src/app/page.tsx')));

    // Revert: Hiveku moves the branch to an older tree, then the folder re-downloads it.
    c.state.trees.set('feat/y', new Map(Object.entries({ 'index.html': 'old y', 'soul.md': 'old soul', 'data/marketing/brand.json': 'old brand' })));
    await scm.refresh();
    assert.deepEqual([...scm.getStatuses().keys()], ['index.html']);
    await scm.pullFiles(c);
    await assertUnchanged(f.dir, before, 'revert, list alone');

    // Go back, with a plan that names each of them as removed.
    c.on('project_vcs_rollback', (args) => {
      if (args.dry_run === false) {
        c.state.trees.set('feat/y', new Map(Object.entries({ 'index.html': 'before the sale' })));
        return APPLIED('feat/y');
      }
      const entries = Object.keys(KEPT).map((p) => ({ path: p, status: 'removed' }));
      return { data: { ...DRY, branch: 'feat/y', changes: { files: { changed: 1, removed: entries.length, added_back: 0 }, entries, pages: [], hidden: 0 } } };
    });
    assert.equal(await flows.goBackToVersion(goBackContext(scm, c, { ...TARGET, branch_name: 'feat/y' })), 'applied');
    await assertUnchanged(f.dir, before, 'go back, list alone');
    assert.equal(await fs.readFile(path.join(f.dir, 'index.html'), 'utf8'), 'before the sale');

    assert.equal(c.sent().length, 0, 'nothing was pushed');
    await noRecord();
    assert.equal(calls.trashed.length, 0);
    assertNeverOffered(scm, Object.keys(KEPT), 'list alone');
  });

  test('Go back: the plan may name them as removed; none is counted, trashed, deleted or replaced', async () => {
    const { f, c, scm } = await setUp();
    await scm.push();
    const before = await bytesOf(f.dir, KEPT_ALL);
    await fs.writeFile(path.join(f.dir, 'scratch.txt'), 'a new local file');
    let modal;
    answers({
      warning: (msg, opts, ...buttons) => {
        modal = { msg, opts, buttons };
        return buttons[0];
      },
    });
    const removed = [...Object.keys(KEPT_ALL), 'src/app/page.tsx'].map((p) => ({ path: p, status: 'removed' }));
    c.on('project_vcs_rollback', (args) => {
      if (args.dry_run === false) {
        c.state.trees.set('feat/x', new Map(Object.entries({ 'index.html': 'home before the sale', 'soul.md': 'soul before the sale' })));
        c.state.etag['feat/x'] = 'e-back';
        return APPLIED('feat/x');
      }
      return { data: { ...DRY, branch: 'feat/x', changes: { files: { changed: 1, removed: removed.length, added_back: 0 }, entries: removed, pages: [], hidden: 0 } } };
    });

    assert.equal(await flows.goBackToVersion(goBackContext(scm, c)), 'applied');
    assert.match(modal.opts.detail, /1 local change in this folder will be replaced/, 'the prompt counts scratch.txt only');
    await assertUnchanged(f.dir, before, 'go back');
    assert.equal(await fs.readFile(path.join(f.dir, 'index.html'), 'utf8'), 'home before the sale');
    await assert.rejects(fs.access(path.join(f.dir, 'src/app/page.tsx')));
    assert.equal(calls.trashed.length, 0, 'a branch re-downloads with its own tree; nothing goes to the trash');
    assertNeverOffered(scm, Object.keys(KEPT_ALL), 'go back');
  });
});

// ── 3, Your site: Pull and Go back extract a snapshot and trash by hand ────────

describe('a Your site folder that holds Hiveku\'s own files', () => {
  /** A gzip'd snapshot of `files`, served at its download address by a fake fetch. */
  async function serveSnapshot(files) {
    const stage = await fs.mkdtemp(path.join(os.tmpdir(), 'hk-kept-snap-'));
    dirs.push(stage);
    for (const [rel, text] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(stage, rel)), { recursive: true });
      await fs.writeFile(path.join(stage, rel), text);
    }
    const archive = path.join(stage, '..', `${path.basename(stage)}.tar.gz`);
    dirs.push(archive);
    await tar.c({ gzip: true, file: archive, cwd: stage, portable: true }, Object.keys(files));
    const bytes = await fs.readFile(archive);
    globalThis.fetch = async () => new Response(bytes, { status: 200, headers: { 'content-type': 'application/gzip' } });
  }

  const snapshotTools = {
    project_files_snapshot_async: { data: { job_id: 'j1' } },
    job_status_get: { data: { status: 'succeeded', terminal: true, result: { data: { download_url: 'https://snapshots.test/p1.tar.gz', file_count: 3, compression: 'gzip' } } } },
  };

  async function setUp() {
    const f = await folder({ ...KEPT_ALL, 'index.html': 'home', 'src/old.ts': 'removed on Hiveku' });
    await fs.writeFile(
      path.join(f.dir, '.hiveku', 'left-out.json'),
      JSON.stringify({ about: 'test', paths: [LEFT_OUT_BY_SERVER] }),
    );
    return f;
  }

  test('Pull: the snapshot never replaces them (even a stale copy in it), and the trash pass never takes them', async () => {
    const f = await setUp();
    const before = await bytesOf(f.dir, KEPT_ALL);
    await serveSnapshot({ 'index.html': 'live home', 'soul.md': 'a soul.md the snapshot should never hold', [LEFT_OUT_BY_SERVER]: 'an old row from before the list grew' });
    const c = fakeHiveku({
      trees: { main: {} },
      extra: { ...snapshotTools, project_files_status: { data: { changed: [], only_local: [{ path: 'src/old.ts' }], only_remote: [], same_count: 1 } } },
    });
    const scm = scmFor(f, c);
    answers();

    const counted = await pullLikeTheCommand(scm, c);
    assert.deepEqual(counted, { count: 1, listed: ['src/old.ts'] }, 'the prompt counts src/old.ts only');
    await assertUnchanged(f.dir, before, 'pull on Your site');
    assert.equal(await fs.readFile(path.join(f.dir, 'index.html'), 'utf8'), 'live home');
    assert.deepEqual(calls.trashed.map((t) => path.relative(f.dir, t.path)), ['src/old.ts']);
    assertNeverOffered(scm, Object.keys(KEPT_ALL), 'pull on Your site');
  });

  test('Go back: the plan names them as removed; only the site file goes to the trash', async () => {
    const f = await setUp();
    const before = await bytesOf(f.dir, KEPT_ALL);
    await serveSnapshot({ 'index.html': 'home before the sale' });
    const removed = [...Object.keys(KEPT_ALL), 'src/old.ts'].map((p) => ({ path: p, status: 'removed' }));
    const c = fakeHiveku({
      trees: { main: {} },
      extra: {
        ...snapshotTools,
        project_files_status: { data: { changed: [], only_local: [], only_remote: [], same_count: 2 } },
        project_vcs_rollback: (args) =>
          args.dry_run === false
            ? APPLIED('main')
            : { data: { ...DRY, branch: 'main', live_fingerprint: 'f'.repeat(64), changes: { files: { changed: 1, removed: removed.length, added_back: 0 }, entries: removed, pages: [], hidden: 0 } } },
      },
    });
    const scm = scmFor(f, c);
    answers({ warning: (_m, _o, ...buttons) => buttons[0] });

    assert.equal(await flows.goBackToVersion(goBackContext(scm, c, { ...TARGET, branch_name: 'main' })), 'applied');
    await assertUnchanged(f.dir, before, 'go back on Your site');
    assert.deepEqual(calls.trashed.map((t) => path.relative(f.dir, t.path)), ['src/old.ts']);
    assert.ok(log.lines.some((l) => l === `[rollback] kept ${LEFT_OUT_BY_SERVER}: Hiveku left it out as its own file, so it stays in this folder`));
    assertNeverOffered(scm, Object.keys(KEPT_ALL), 'go back on Your site');
  });
});

// ── The workspace helpers on their own ────────────────────────────────────────

describe('the workspace helpers keep them', () => {
  test('walkFiles never lists them; safeProjectTarget refuses every one; materializeTree neither writes nor deletes them', async () => {
    const f = await folder({ ...KEPT_ALL, 'index.html': 'home', 'gone.txt': 'not in the tree' });
    await fs.writeFile(path.join(f.dir, '.hiveku', 'left-out.json'), JSON.stringify({ paths: [LEFT_OUT_BY_SERVER] }));
    const before = await bytesOf(f.dir, KEPT_ALL);
    assert.deepEqual((await walkFiles(f.dir)).sort(), ['gone.txt', 'index.html']);
    for (const p of Object.keys(KEPT_ALL)) assert.equal(await safeProjectTarget(f.dir, p), null, p);
    assert.ok(await safeProjectTarget(f.dir, 'index.html'));
    await materializeTree(f.dir, [
      { path: 'index.html', content: 'tree home', encoding: 'utf-8' },
      { path: 'soul.md', content: 'stale', encoding: 'utf-8' },
      { path: 'connected_tools.md', content: 'stale', encoding: 'utf-8' },
      { path: 'data/marketing/brand.json', content: 'stale', encoding: 'utf-8' },
      { path: LEFT_OUT_BY_SERVER, content: 'stale', encoding: 'utf-8' },
    ]);
    await assertUnchanged(f.dir, before, 'materializeTree');
    assert.equal(await fs.readFile(path.join(f.dir, 'index.html'), 'utf8'), 'tree home');
    await assert.rejects(fs.access(path.join(f.dir, 'gone.txt')));
  });

  test('a site file named like one in another case or folder still syncs', async () => {
    const f = await folder({ 'SOUL.md': 'a site page', 'src/soul.md': 'a component note', 'data/marketing.md': 'site copy' });
    assert.deepEqual((await walkFiles(f.dir)).sort(), ['SOUL.md', 'data/marketing.md', 'src/soul.md']);
  });

  test('an unreadable or hostile left-out record keeps nothing extra and never throws', async () => {
    const f = await folder({ 'index.html': 'home' });
    await fs.writeFile(path.join(f.dir, '.hiveku', 'left-out.json'), '{not json');
    assert.deepEqual([...(await readLeftOut(f.dir))], []);
    await fs.writeFile(path.join(f.dir, '.hiveku', 'left-out.json'), JSON.stringify({ paths: [42, '', 'index.html'] }));
    assert.deepEqual([...(await readLeftOut(f.dir))], ['index.html']);
  });
});

// ── extension.ts calls exactly what the tests above drive ─────────────────────

describe('extension.ts wiring', () => {
  const SRC = readFileSync(path.join(here, '..', 'src', 'extension.ts'), 'utf8');
  /** The body of a top-level function in extension.ts, up to the next top-level declaration. */
  function body(name) {
    const start = SRC.search(new RegExp(`^(export )?(async )?function ${name}\\(`, 'm'));
    assert.ok(start >= 0, `${name} not found`);
    const rest = SRC.slice(start + 1);
    const end = rest.search(/^(export |async |function |const |let |\/\*\*|\/\/ ──)/m);
    return SRC.slice(start, end < 0 ? undefined : start + 1 + end);
  }

  test("pullInto's file work is scm.pullFiles, and it does no other file work", () => {
    const b = body('pullInto');
    assert.match(b, /await scm\.pullFiles\(client\);/);
    assert.doesNotMatch(b, /materializeTree|downloadAndExtract|fs\.delete|fs\.rm|writeFile/);
  });

  test("Pull counts the folder's changes after a fresh refresh, then pulls through pullInto", () => {
    const b = body('pull');
    assert.ok(b.indexOf('await scm.refresh();') < b.indexOf('scm.sc.count'));
    assert.match(b, /pullInto\(scm, client\)/);
  });

  test('Revert (legacy) counts after a fresh refresh, then pulls through pullInto; Go back pulls through it too', () => {
    const b = body('legacyRestoreEntry');
    const counted = b.indexOf('const localCount = scm.sc.count');
    assert.ok(counted > 0 && b.slice(0, counted).trimEnd().endsWith('await scm.refresh();'), 'a fresh refresh right before the count');
    assert.equal((b.match(/await pullInto\(scm, client\);/g) ?? []).length, 2, 'Your site and branch lanes');
    const g = body('goBackWithVersions');
    assert.match(g, /pullInto: \(\) => pullInto\(scm, client\)/);
    assert.match(g, /await scm\.refresh\(\);\s*return scm\.sc\.count \?\? 0;/);
  });
});
