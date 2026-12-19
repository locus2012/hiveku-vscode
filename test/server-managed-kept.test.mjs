/**
 * VE-A46: the extension never pushes, deletes or reverts Hiveku's own files
 * (server-managed), and takes the builder's `left_out` (reason
 * server_managed) as landed.
 *
 * 1. The list and its one spelling rule are a copy of hiveku_builder
 *    src/lib/builder/server-managed-files.ts at commit
 *    d7e8dc157f578618c127b61882995512e0e84ebc (VE-X29, the merge of
 *    hiveku_builder #3649). The builder's table,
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
 * 4. Only reason server_managed counts as landed, and only for a path that
 *    was sent (review m1 of VE-A46).
 * 5. The left-out record is per branch and stamped with the builder commit
 *    the list is copied from; a record from another commit, or with no stamp,
 *    is dropped (review m2).
 * 6. Your site's "moved ahead" check never counts one of these (review m3).
 * 7. On a Mac or Windows, SOUL.md and soul.md are one file on disk (review
 *    M1). With letter-case folding turned on here (these tests run on
 *    Linux), a tree or snapshot holding SOUL.md never replaces this folder's
 *    soul.md, and SOUL.md is never a change, a deletion or "moved ahead",
 *    before any Pull and after Pull, Switch and Go back.
 *
 * Pull and Revert live in extension.ts, whose activate() needs all of VS
 * Code: their file work is HivekuScm.pullFiles (scm.ts), which these tests
 * drive (Pull and legacy Revert through that file half, plus a reproduction
 * of their prompt count), and the last block pins that extension.ts's Pull,
 * Revert and Go back call exactly that, and count local changes the way the
 * tests read them. Switch and Go back run for real.
 *
 * Runs against the compiled extension (npm test compiles first).
 */
import { test, describe, before, after, beforeEach, afterEach } from 'node:test';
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
const {
  isIgnoredPath,
  walkFiles,
  materializeTree,
  safeProjectTarget,
  readLeftOut,
  rememberLeftOut,
  caseFolding,
  keptPathOnDisk,
} = loadOut('workspace');
const { HivekuScm } = loadOut('scm');
const flows = loadOut('versionFlows');

const FIXTURE = path.join(here, 'fixtures', 'server-managed-files.json');
// The builder's pin (src/lib/builder/__tests__/server-managed-files.test.ts at d7e8dc15) and the Coder's.
const SERVER_MANAGED_FILES_SHA256 = '2ed09b9d6e2092ca9c587aa65af9f57280e19db5057b8dfc259ea75303359a27';
const fixtureBytes = readFileSync(FIXTURE);
const fixture = JSON.parse(fixtureBytes.toString('utf8'));

// ── 1. The copy of the builder's list ─────────────────────────────────────────

describe('the server-managed list, copied from hiveku_builder d7e8dc15 (VE-X29)', () => {
  test('names the builder commit it was copied from', () => {
    assert.equal(PINNED_BUILDER_COMMIT, 'd7e8dc157f578618c127b61882995512e0e84ebc');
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
function fakeHiveku({ trees, tools = NEW_TOOLS, alsoLeftOut = [LEFT_OUT_BY_SERVER], leftOutReason, strayLeftOut = [], extra = {} }) {
  const state = {
    trees: new Map(Object.entries(trees).map(([b, files]) => [b, new Map(Object.entries(files))])),
    etag: Object.fromEntries(Object.keys(trees).map((b) => [b, 'e1'])),
    n: 1,
  };
  // The reason a save leaves `p` out (undefined: it is written). By default the builder's list and `alsoLeftOut`.
  const reasonFor = leftOutReason ?? ((p) => (isServerManagedFile(p) || alsoLeftOut.includes(p) ? 'server_managed' : undefined));
  const leftOutByServer = (p) => reasonFor(p) === 'server_managed';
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
        const reason = reasonFor(f.path);
        if (reason) leftOut.push({ path: f.path, reason });
        else {
          tree.set(f.path, f.content);
          written.push(f.path);
        }
      }
      leftOut.push(...strayLeftOut);
      if (written.length > 0) bump(branch);
      const serverManaged = leftOut.filter((e) => e.reason === 'server_managed').map((e) => e.path);
      return {
        data: {
          project_id: 'p1',
          branch,
          uncommitted: true,
          working_tree_etag: state.etag[branch],
          ...(leftOut.length > 0 ? { left_out: leftOut } : {}),
          ...(serverManaged.length > 0 ? { skipped: { server_managed_paths: serverManaged } } : {}),
          summary: { total: written.length, succeeded: written.length, failed: 0, created: 0, updated: written.length, soft_deleted: 0, duplicates_dropped: 0, ...(leftOut.length > 0 ? { left_out: leftOut.length } : {}) },
          results: written.map((p) => ({ path: p, ok: true, hash: 'h', stored_path: p, stored_differs: false })),
        },
      };
    },
    // Your site's status, against the main tree, as the builder computes it from the manifest sent.
    project_files_status: (args) => statusAgainst(state.trees.get('main') ?? new Map(), args.local ?? []),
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

/** project_files_status's answer for `local` ({path, sha256}[]) against `tree` (path to text). */
function statusAgainst(tree, local) {
  const localMap = new Map(local.map((e) => [e.path, e.sha256]));
  const changed = [];
  const onlyLocal = [];
  const onlyRemote = [];
  let same = 0;
  for (const [p, h] of localMap) {
    if (!tree.has(p)) onlyLocal.push({ path: p });
    else if (sha256(tree.get(p)) !== h) changed.push({ path: p });
    else same += 1;
  }
  for (const p of tree.keys()) if (!localMap.has(p)) onlyRemote.push({ path: p });
  return { data: { changed, only_local: onlyLocal, only_remote: onlyRemote, same_count: same } };
}

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

/** Your site's baseline (the files as last pulled), as captureBaseline writes it. */
async function writeBaseline(dir, files) {
  const entries = Object.entries(files).map(([p, text]) => ({ path: p, sha256: sha256(text) }));
  await fs.writeFile(path.join(dir, '.hiveku', 'base-manifest.json'), JSON.stringify({ captured_at: '2026-12-19T00:00:00Z', files: entries }));
}

/** A left-out record as the extension writes it: by branch, stamped with `stamp` (none when null). */
async function writeLeftOutRecord(dir, branches, stamp = PINNED_BUILDER_COMMIT) {
  const body = { about: 'test', ...(stamp ? { builder_commit: stamp } : {}), branches };
  await fs.writeFile(path.join(dir, '.hiveku', 'left-out.json'), JSON.stringify(body));
}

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

  test('a file left out for another reason (a key or secret file) is not landed: sent twice, listed as failed, no version, nothing remembered (review m1)', async () => {
    const f = await folder({ 'index.html': 'new home', '.npmrc': '//registry.example/:_authToken=from-the-env' }, { branch: 'feat/x', last_tree_etag: 'e1' });
    const c = fakeHiveku({
      trees: { 'feat/x': { 'index.html': 'old home' } },
      leftOutReason: (p) => (p === '.npmrc' ? 'registry_login_in_settings' : undefined),
    });
    const scm = scmFor(f, c);
    answers();
    await scm.push();

    assert.equal(c.sent().length, 2, 'the batch is sent once more, as before');
    for (const batch of c.sent()) assert.deepEqual([...batch].sort(), ['.npmrc', 'index.html']);
    assert.match(calls.errors.at(-1)?.[0] ?? '', /^Push incomplete: 2 saved, 2 failed\./);
    assert.ok(log.lines.some((l) => l.startsWith('[push] FAILED paths (2): ') && l.includes('.npmrc')), log.lines.join('\n'));
    assert.equal(scm.link.last_tree_etag, 'e1', 'the branch version is not recorded');
    await assert.rejects(fs.access(path.join(f.dir, '.hiveku', 'left-out.json')), 'nothing is remembered');
    assert.equal(scm.getStatus('.npmrc'), 'added', 'it stays in Changes');
    for (const i of calls.infos) assert.doesNotMatch(String(i[0]), /left out/);
  });

  test('a server_managed entry naming a path that was not sent is ignored: nothing remembered, and the batch is still checked against what was saved (review m1)', async () => {
    const f = await folder({ 'index.html': 'new home', 'notes.txt': 'notes' }, { branch: 'feat/x', last_tree_etag: 'e1' });
    // Saves index.html only, gives notes.txt no row (a key file), and names a path never sent as Hiveku's own.
    const c = fakeHiveku({
      trees: { 'feat/x': { 'index.html': 'old home' } },
      leftOutReason: (p) => (p === 'notes.txt' ? 'hiveku_key_in_content' : undefined),
      strayLeftOut: [{ path: 'elsewhere/soul.md', reason: 'server_managed' }],
    });
    const scm = scmFor(f, c);
    answers();
    await scm.push();

    assert.equal(c.sent().length, 2, 'the stray entry does not stand in for the missing row');
    assert.match(calls.errors.at(-1)?.[0] ?? '', /^Push incomplete: /);
    assert.equal(scm.link.last_tree_etag, 'e1');
    await assert.rejects(fs.access(path.join(f.dir, '.hiveku', 'left-out.json')), 'nothing is remembered');
    assert.deepEqual([...(await readLeftOut(f.dir))], []);
    for (const i of [...calls.infos, ...calls.errors]) assert.doesNotMatch(String(i[0]), /left out/);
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
    // feat/y's tree holds a stale data/brand-guide.md: the switch keeps what feat/x left out as well.
    await assertUnchanged(f.dir, before, 'switch');
    assert.equal(await fs.readFile(path.join(f.dir, 'index.html'), 'utf8'), 'y home');
    await assert.rejects(fs.access(path.join(f.dir, 'src/app/page.tsx')), 'a site file feat/y lacks is removed');
    assertNeverOffered(scm, Object.keys(KEPT), 'switch');
    // The record is per branch (review m2): Hiveku left data/brand-guide.md out on feat/x, not on
    // feat/y, so on feat/y it is a change like any other file until a save there leaves it out.
    assert.equal(scm.getStatus(LEFT_OUT_BY_SERVER), 'modified');

    // And back again: still untouched, and kept on feat/x again.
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
  async function setUp() {
    const f = await folder({ ...KEPT_ALL, 'index.html': 'home', 'src/old.ts': 'removed on Hiveku' });
    await writeLeftOutRecord(f.dir, { main: [LEFT_OUT_BY_SERVER] });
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

  test('a remote row for one of them is never "changed on Hiveku since you pulled": no "moved ahead" on Push (review m3)', async () => {
    const f = await folder({ 'index.html': 'new home', 'soul.md': 'my soul' });
    await writeBaseline(f.dir, { 'index.html': 'old home' });
    const c = fakeHiveku({
      trees: { main: { 'index.html': 'old home' } },
      extra: { project_files_status: { data: { changed: [], only_local: [], only_remote: [{ path: 'soul.md' }], same_count: 1 } } },
    });
    const scm = scmFor(f, c);
    answers();
    assert.deepEqual(await scm.remoteStatus(), { tracked: true, conflict: [], behind: [], yours: ['index.html'] });
    await scm.push();
    assert.deepEqual(c.sent(), [['index.html']]);
    assert.equal(calls.warnings.length, 0, calls.warnings.map((w) => w[0]).join('\n'));
    assert.equal(calls.errors.length, 0);
  });
});

// ── The left-out record: per branch, stamped with the builder commit (review m2) ──

describe('the left-out record is per branch and stamped with the builder commit (review m2)', () => {
  const RECORD = path.join('.hiveku', 'left-out.json');
  const readRecord = async (dir) => JSON.parse(await fs.readFile(path.join(dir, RECORD), 'utf8'));
  const OLDER = '0123456789abcdef0123456789abcdef01234567';

  test('a push remembers the path for its branch only, stamped with the pinned commit; on Your site it is a site file and Pull updates it', async () => {
    const f = await folder({ 'index.html': 'new home', [LEFT_OUT_BY_SERVER]: 'my brand guide' }, { branch: 'feat/x', last_tree_etag: 'e1' });
    const c = fakeHiveku({
      trees: { 'feat/x': { 'index.html': 'old home' }, main: { 'index.html': 'old home', [LEFT_OUT_BY_SERVER]: 'the site copy' } },
      extra: snapshotTools,
    });
    const scm = scmFor(f, c);
    answers();
    await scm.push();

    const record = await readRecord(f.dir);
    assert.equal(record.builder_commit, PINNED_BUILDER_COMMIT);
    assert.deepEqual(record.branches, { 'feat/x': [LEFT_OUT_BY_SERVER] });
    assert.deepEqual([...(await readLeftOut(f.dir, 'feat/x'))], [LEFT_OUT_BY_SERVER]);
    assert.deepEqual([...(await readLeftOut(f.dir, 'main'))], []);
    assert.deepEqual([...(await readLeftOut(f.dir))], [LEFT_OUT_BY_SERVER], 'the folder is on feat/x');
    assert.ok(!(await walkFiles(f.dir)).includes(LEFT_OUT_BY_SERVER));

    // The same folder on Your site: the path is walked, and Pull's snapshot updates it.
    const onMain = { dir: f.dir, link: { ...f.link, branch: 'main', last_tree_etag: null } };
    await fs.writeFile(path.join(f.dir, '.hiveku', 'project.json'), JSON.stringify(onMain.link));
    assert.ok((await walkFiles(f.dir)).includes(LEFT_OUT_BY_SERVER));
    await serveSnapshot({ 'index.html': 'old home', [LEFT_OUT_BY_SERVER]: 'the site copy' });
    await scmFor(onMain, c).pullFiles(c);
    assert.equal(await fs.readFile(path.join(f.dir, LEFT_OUT_BY_SERVER), 'utf8'), 'the site copy');
  });

  test('a record from another builder commit is dropped: its paths sync again, and the next write replaces it', async () => {
    const f = await folder({ 'index.html': 'home', 'data/old.md': 'old', 'data/new.md': 'new' }, { branch: 'feat/x' });
    await writeLeftOutRecord(f.dir, { 'feat/x': ['data/old.md'], main: ['data/old.md'] }, OLDER);
    assert.deepEqual([...(await readLeftOut(f.dir, 'feat/x'))], []);
    assert.deepEqual((await walkFiles(f.dir)).sort(), ['data/new.md', 'data/old.md', 'index.html']);
    assert.ok(await safeProjectTarget(f.dir, 'data/old.md'), 'a download may write it again');

    await rememberLeftOut(f.dir, 'feat/x', ['data/new.md']);
    const record = await readRecord(f.dir);
    assert.equal(record.builder_commit, PINNED_BUILDER_COMMIT);
    assert.deepEqual(record.branches, { 'feat/x': ['data/new.md'] }, 'the older entries are gone, on every branch');
    assert.deepEqual((await walkFiles(f.dir)).sort(), ['data/old.md', 'index.html']);
  });

  test('a record with no stamp is read as an older commit\'s: dropped, then replaced by the next write', async () => {
    for (const unstamped of [
      { about: 'the first VE-A46 build', paths: ['data/old.md'] },
      { about: 'per branch, no stamp', branches: { 'feat/x': ['data/old.md'] } },
    ]) {
      const f = await folder({ 'index.html': 'home', 'data/old.md': 'old', 'data/new.md': 'new' }, { branch: 'feat/x' });
      await fs.writeFile(path.join(f.dir, RECORD), JSON.stringify(unstamped));
      assert.deepEqual([...(await readLeftOut(f.dir, 'feat/x'))], [], JSON.stringify(unstamped));
      assert.ok((await walkFiles(f.dir)).includes('data/old.md'));
      await rememberLeftOut(f.dir, 'feat/x', ['data/new.md']);
      const record = await readRecord(f.dir);
      assert.equal(record.builder_commit, PINNED_BUILDER_COMMIT);
      assert.deepEqual(record.branches, { 'feat/x': ['data/new.md'] });
      assert.equal(record.paths, undefined);
    }
  });
});

// ── Letter case: SOUL.md and soul.md are one file on a Mac or Windows (review M1) ──

describe('on a folder that ignores letter case (a Mac or Windows; turned on here, under Linux)', () => {
  let wasOn;
  before(() => {
    wasOn = caseFolding.on;
    caseFolding.on = true;
  });
  after(() => {
    caseFolding.on = wasOn;
  });

  // Hiveku's own files, here. A teammate saved SOUL.md and Data/Marketing/plan.json on Hiveku:
  // site files (the builder keeps case), each stored on such a disk under one of these.
  const HIVEKU = { 'soul.md': 'my soul, edited here', 'data/marketing/brand.json': '{"voice":"mine"}' };
  const TWINS = ['SOUL.md', 'Data/Marketing/plan.json'];
  const TEAMMATE = { 'SOUL.md': "a teammate's SOUL.md", 'Data/Marketing/plan.json': "a teammate's plan" };
  const pullLine = '[pull] left SOUL.md out: this computer would store it as soul.md, which this folder keeps. Neither is changed.';

  /** Hiveku's files are byte-identical, and no twin was written beside them (under Linux a write would make one). */
  async function assertNoTwinWritten(dir, before, when) {
    await assertUnchanged(dir, before, when);
    assert.ok(!(await fs.readdir(dir)).includes('SOUL.md'), `${when}: SOUL.md was written`);
    await assert.rejects(fs.access(path.join(dir, 'Data')), `${when}: Data/Marketing/plan.json was written`);
    assert.deepEqual(await fs.readdir(path.join(dir, 'data', 'marketing')), ['brand.json'], `${when}: data/marketing/`);
  }

  test('the rule: a path counts as kept only when the disk would store it under a kept file or folder', async () => {
    const f = await folder({ ...HIVEKU, 'index.html': 'home' });
    const none = new Set();
    assert.equal(keptPathOnDisk(f.dir, 'SOUL.md', none), 'soul.md');
    assert.equal(keptPathOnDisk(f.dir, 'Data/Marketing/plan.json', none), 'data/marketing/plan.json');
    assert.equal(keptPathOnDisk(f.dir, 'SOUL.md', none, false), null, 'a disk that keeps case (Linux)');
    assert.equal(keptPathOnDisk(f.dir, 'soul.md', none), null, 'kept by name already');
    assert.equal(keptPathOnDisk(f.dir, 'INDEX.html', none), null, 'not a kept name');
    assert.equal(keptPathOnDisk(f.dir, 'Connected_Tools.md', none), null, 'no connected_tools.md here');
    assert.equal(keptPathOnDisk(f.dir, '../SOUL.md', none), null);
    await fs.writeFile(path.join(f.dir, 'SOUL.md'), 'both spellings, on a disk that keeps case');
    assert.equal(keptPathOnDisk(f.dir, 'SOUL.md', none), null, 'the exact name on disk wins');
    await writeLeftOutRecord(f.dir, { main: ['data/brand-guide.md'] });
    await fs.writeFile(path.join(f.dir, 'data', 'brand-guide.md'), 'kept');
    assert.equal(keptPathOnDisk(f.dir, 'data/Brand-Guide.md', await readLeftOut(f.dir)), 'data/brand-guide.md');
  });

  test('a branch, before any Pull: SOUL.md is not a change, Push sends no deletion of it, and Save a version deletes nothing', async () => {
    const f = await folder({ ...HIVEKU, 'index.html': 'new home' }, { branch: 'feat/x', last_tree_etag: 'e1' });
    const c = fakeHiveku({ trees: { 'feat/x': { 'index.html': 'old home', ...TEAMMATE } } });
    const scm = scmFor(f, c);
    answers({ warning: (_m, _o, ...buttons) => buttons[0] });
    const before = await bytesOf(f.dir, HIVEKU);

    await scm.refresh();
    assert.deepEqual([...scm.getStatuses()], [['index.html', 'modified']]);
    await scm.push();
    assert.deepEqual(c.sent(), [['index.html']]);
    assert.equal(c.seen.filter((s) => s.name === 'project_file_delete').length, 0);
    await fs.writeFile(path.join(f.dir, 'index.html'), 'newer home');
    scm.sc.inputBox.value = 'Updated the home page';
    assert.equal(await scm.commit(), true);
    const commit = c.seen.find((s) => s.name === 'project_vcs_commit').args;
    assert.deepEqual(commit.files.map((x) => x.path), ['index.html']);
    assert.deepEqual(commit.deletedFiles, []);

    assert.equal(calls.warnings.length, 0, calls.warnings.map((w) => w[0]).join('\n'));
    await assertNoTwinWritten(f.dir, before, 'branch, before any pull');
    assertNeverOffered(scm, TWINS, 'branch, before any pull');
    for (const [p, text] of Object.entries(TEAMMATE)) assert.equal(c.state.trees.get('feat/x').get(p), text, `${p} stays on Hiveku`);
  });

  test('Your site, before any Pull: SOUL.md is not a change, not a deletion, and not "moved ahead"', async () => {
    const f = await folder({ ...HIVEKU, 'index.html': 'new home' });
    await writeBaseline(f.dir, { 'index.html': 'old home' });
    const c = fakeHiveku({ trees: { main: { 'index.html': 'old home', ...TEAMMATE } } });
    const scm = scmFor(f, c);
    answers({ warning: (_m, _o, ...buttons) => buttons[0] });
    const before = await bytesOf(f.dir, HIVEKU);

    assert.deepEqual(await scm.remoteStatus(), { tracked: true, conflict: [], behind: [], yours: ['index.html'] });
    await scm.refresh();
    assert.deepEqual([...scm.getStatuses()], [['index.html', 'modified']]);
    await scm.push();
    assert.deepEqual(c.sent(), [['index.html']]);
    assert.equal(c.seen.filter((s) => s.name === 'project_file_delete').length, 0);

    assert.equal(calls.warnings.length, 0, calls.warnings.map((w) => w[0]).join('\n'));
    await assertNoTwinWritten(f.dir, before, 'Your site, before any pull');
    assertNeverOffered(scm, TWINS, 'Your site, before any pull');
  });

  test('a branch: Pull, Switch and Go back never write SOUL.md into soul.md, and never list or delete either', async () => {
    const f = await folder({ ...HIVEKU, 'index.html': 'home' }, { branch: 'feat/x', last_tree_etag: 'e1' });
    const c = fakeHiveku({
      trees: {
        'feat/x': { 'index.html': 'old home', ...TEAMMATE },
        'feat/y': { 'index.html': 'y home', 'SOUL.md': 'feat/y SOUL.md', 'Data/Marketing/plan.json': 'feat/y plan' },
      },
    });
    const scm = scmFor(f, c);
    answers({ warning: (_m, _o, ...buttons) => buttons[0] });
    const before = await bytesOf(f.dir, HIVEKU);

    assert.deepEqual(await pullLikeTheCommand(scm, c), { count: 1, listed: ['index.html'] });
    assert.equal(await fs.readFile(path.join(f.dir, 'index.html'), 'utf8'), 'old home');
    await assertNoTwinWritten(f.dir, before, 'pull');
    assert.ok(log.lines.includes(pullLine), log.lines.join('\n'));
    assert.ok(log.lines.some((l) => l.startsWith('[pull] left Data/Marketing/plan.json out: this computer would store it as data/marketing/plan.json')));
    assert.equal(scm.sc.count, 0);

    await scm.switchBranch('feat/y');
    assert.equal(scm.branch, 'feat/y');
    assert.equal(await fs.readFile(path.join(f.dir, 'index.html'), 'utf8'), 'y home');
    await assertNoTwinWritten(f.dir, before, 'switch');
    assert.ok(log.lines.some((l) => l.startsWith('[switch] left SOUL.md out: ')));
    assert.equal(scm.sc.count, 0);

    c.on('project_vcs_rollback', (args) => {
      if (args.dry_run === false) {
        c.state.trees.set('feat/y', new Map(Object.entries({ 'index.html': 'y before the sale', 'SOUL.md': 'an older SOUL.md' })));
        return APPLIED('feat/y');
      }
      const entries = [{ path: 'SOUL.md', status: 'changed' }, { path: 'Data/Marketing/plan.json', status: 'removed' }];
      return { data: { ...DRY, branch: 'feat/y', changes: { files: { changed: 1, removed: 1, added_back: 0 }, entries, pages: [], hidden: 0 } } };
    });
    assert.equal(await flows.goBackToVersion(goBackContext(scm, c, { ...TARGET, branch_name: 'feat/y' })), 'applied');
    assert.equal(await fs.readFile(path.join(f.dir, 'index.html'), 'utf8'), 'y before the sale');
    await assertNoTwinWritten(f.dir, before, 'go back');
    assert.equal(calls.trashed.length, 0);
    assertNeverOffered(scm, TWINS, 'branch');
  });

  test('Your site: Pull and Go back never extract SOUL.md over soul.md, and Go back never moves soul.md to the trash', async () => {
    const f = await folder({ ...HIVEKU, 'index.html': 'home' });
    const live = { 'index.html': 'live home', ...TEAMMATE };
    const c = fakeHiveku({ trees: { main: live }, extra: snapshotTools });
    const scm = scmFor(f, c);
    answers({ warning: (_m, _o, ...buttons) => buttons[0] });
    const before = await bytesOf(f.dir, HIVEKU);

    await serveSnapshot(live);
    assert.deepEqual(await pullLikeTheCommand(scm, c), { count: 1, listed: ['index.html'] });
    assert.equal(await fs.readFile(path.join(f.dir, 'index.html'), 'utf8'), 'live home');
    await assertNoTwinWritten(f.dir, before, 'pull on Your site');
    assert.ok(log.lines.includes(pullLine), log.lines.join('\n'));
    assert.equal(calls.trashed.length, 0);
    assert.equal(scm.sc.count, 0);

    // Going back removes SOUL.md on Hiveku; this folder holds only soul.md.
    const back = { 'index.html': 'home before the sale' };
    c.state.trees.set('main', new Map(Object.entries(back)));
    await serveSnapshot(back);
    c.on('project_vcs_rollback', (args) =>
      args.dry_run === false
        ? APPLIED('main')
        : { data: { ...DRY, branch: 'main', live_fingerprint: 'f'.repeat(64), changes: { files: { changed: 1, removed: 2, added_back: 0 }, entries: TWINS.map((p) => ({ path: p, status: 'removed' })), pages: [], hidden: 0 } } },
    );
    assert.equal(await flows.goBackToVersion(goBackContext(scm, c, { ...TARGET, branch_name: 'main' })), 'applied');
    assert.equal(await fs.readFile(path.join(f.dir, 'index.html'), 'utf8'), 'home before the sale');
    await assertNoTwinWritten(f.dir, before, 'go back on Your site');
    assert.equal(calls.trashed.length, 0, 'soul.md never goes to the trash');
    assert.ok(log.lines.includes('[rollback] left SOUL.md alone: this computer would store it as soul.md, which this folder keeps'), log.lines.join('\n'));
    assert.ok(log.lines.includes('[rollback] left Data/Marketing/plan.json alone: this computer would store it as data/marketing/plan.json, which this folder keeps'));
    assertNeverOffered(scm, TWINS, 'Your site');
  });

  test('with no kept file of that name here, SOUL.md and Data/Marketing/plan.json sync as before', async () => {
    const f = await folder({ 'index.html': 'home' }, { branch: 'feat/x', last_tree_etag: 'e1' });
    const c = fakeHiveku({ trees: { 'feat/x': { 'index.html': 'home', ...TEAMMATE } } });
    const scm = scmFor(f, c);
    answers();
    await scm.pullFiles(c);
    for (const [p, text] of Object.entries(TEAMMATE)) assert.equal(await fs.readFile(path.join(f.dir, p), 'utf8'), text, p);
    assert.deepEqual((await walkFiles(f.dir)).sort(), ['Data/Marketing/plan.json', 'SOUL.md', 'index.html']);
    await scm.refresh();
    assert.equal(scm.sc.count, 0);
  });
});

// ── The workspace helpers on their own ────────────────────────────────────────

describe('the workspace helpers keep them', () => {
  test('walkFiles never lists them; safeProjectTarget refuses every one; materializeTree neither writes nor deletes them', async () => {
    const f = await folder({ ...KEPT_ALL, 'index.html': 'home', 'gone.txt': 'not in the tree' });
    await writeLeftOutRecord(f.dir, { main: [LEFT_OUT_BY_SERVER] });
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
    await fs.writeFile(path.join(f.dir, '.hiveku', 'left-out.json'), 'null');
    assert.deepEqual([...(await readLeftOut(f.dir))], []);
    for (const branches of [['index.html'], { main: 'index.html' }, null, 'main']) {
      await writeLeftOutRecord(f.dir, branches);
      assert.deepEqual([...(await readLeftOut(f.dir))], [], JSON.stringify(branches));
    }
    await writeLeftOutRecord(f.dir, { main: [42, '', 'index.html'] });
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
