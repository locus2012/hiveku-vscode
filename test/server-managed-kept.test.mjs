/**
 * The extension never pushes, deletes or reverts Hiveku's own files
 * (server-managed), and takes Hiveku's `left_out` (reason
 * server_managed) as landed.
 *
 * 1. The list and its one spelling rule are a copy of Hiveku's own. Its table
 *    is copied byte for byte to test/fixtures/server-managed-files.json: its
 *    sha256 is pinned here, and every row runs against src/serverManaged.ts.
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
 *    M1). The extension asks the disk which file a path opens (VE-A58,
 *    src/diskNames.ts): under Linux these tests give it a view of the disk
 *    that folds names (test/helpers/folding-disk.mjs); on a Mac it reads the
 *    real disk. A tree or snapshot holding SOUL.md never replaces this
 *    folder's soul.md, and SOUL.md is never a change, a deletion or "moved
 *    ahead", before any Pull and after Pull, Switch and Go back.
 * 8. Crafted names (VE-A58): a long s, an 8.3 short name, a name the disk
 *    cannot place (ino 0). No Pull, Switch, Go back, snapshot, first
 *    download, conflict marker or Discard writes one over the local AI and
 *    tool settings (.claude/, .mcp.json, AGENTS.md) or Hiveku's own files,
 *    none is listed, sent as a deletion or trashed, and a look-alike of a
 *    local file is never written even before that file exists. After a
 *    Switch, the entered branch keeps what the switch kept (review n6).
 *    On Windows (set for the block on any host), a name Windows cannot
 *    store as written is never written, deleted or trashed, and a local
 *    entry by such a name is never listed in Changes or pushed (review M4).
 *
 * Every command runs for real: Pull, Revert, the older restore and Go back
 * from pullFlow.ts, the others from scm.ts. The last block pins that
 * extension.ts, whose activate() needs all of VS Code, calls exactly those.
 *
 * Runs against the compiled extension (npm test compiles first).
 */
import { test, describe, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import * as tar from 'tar';
import { vscodeStub, calls, config, resetCalls } from './helpers/vscode-stub.mjs';
import { loadOut } from './helpers/load.mjs';
import { foldingDisk } from './helpers/folding-disk.mjs';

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
  safeProjectTarget,
  readLeftOut,
  rememberLeftOut,
  keptPathOnDisk,
  takeHivekuSpelling,
  isTooBig,
} = loadOut('workspace');
const { DiskProbe, diskProbe, realProbeFs } = loadOut('diskNames');
const { downloadAndExtract } = loadOut('download');
const { leftAloneSentence } = loadOut('versions');
const { materializeTree, notWrittenSentence } = loadOut('placing');
const { Incoming, readUnfinished, unfinishedSentence } = loadOut('incoming');
const { goBackHere, pullLatest, restoreYourSite, revertBranchTo } = loadOut('pullFlow');
const { HivekuScm } = loadOut('scm');
const { changedSinceQuestion, checkoutTree, localChangesLine, setAsideMessage } = loadOut('versions');
const { filesBulkSave, neverTaken, readNotPacked } = loadOut('hivekuApi');
const { HivekuMcpClient, McpToolError } = loadOut('mcpClient');
const { notBroughtUpToDate } = loadOut('versionFlows');

/**
 * Under Linux the probes read a view of the disk that folds names like a Mac folder on a volume that
 * also makes 8.3 short names (writes still land on the real disk, so a refused write that happened
 * shows as a second file). On a Mac or Windows they read the real disk.
 */
const SIMULATED = process.platform === 'linux';
function useFoldingDisk(options) {
  let was;
  before(() => {
    was = diskProbe.fs;
    if (SIMULATED) diskProbe.fs = foldingDisk(options);
  });
  after(() => {
    diskProbe.fs = was;
  });
}

/** Whether the real disk under `dir` opens a file by another letter case (a Mac or Windows default volume). */
async function realDiskFolds(dir) {
  const probe = path.join(dir, `.hk-case-probe-${process.pid}`);
  await fs.writeFile(probe, 'x');
  try {
    await fs.access(path.join(dir, `.HK-CASE-PROBE-${process.pid}`));
    return true;
  } catch {
    return false;
  } finally {
    await fs.rm(probe, { force: true });
  }
}

const FIXTURE = path.join(here, 'fixtures', 'server-managed-files.json');
// The pin that Hiveku's own copy of the table has.
const SERVER_MANAGED_FILES_SHA256 = '2ed09b9d6e2092ca9c587aa65af9f57280e19db5057b8dfc259ea75303359a27';
const fixtureBytes = readFileSync(FIXTURE);
const fixture = JSON.parse(fixtureBytes.toString('utf8'));

// ── 1. The copy of Hiveku's list ──────────────────────────────────────────────

describe('the server-managed list, copied from Hiveku', () => {
  test('names the version it was copied from', () => {
    assert.equal(PINNED_BUILDER_COMMIT, 'd7e8dc157f578618c127b61882995512e0e84ebc');
  });

  test("the fixture is Hiveku's, byte for byte (sha256 pinned)", () => {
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

/** What was moved to the trash, relative to the folder and '/'-separated on Windows too. */
const trashedIn = (dir) => calls.trashed.map((t) => path.relative(dir, t.path).split(path.sep).join('/'));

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
 * Where Your site stores a file: a folder keeps the spelling that Hiveku has for it, and the file's own name stays as sent, as
 * Hiveku does it. `existing`: every path of the site, pictures too, the first spelling wins.
 */
function storedOnYourSite(filePath, existing) {
  const spelled = new Map();
  for (const p of existing) {
    p.split('/').slice(0, -1).forEach((_, i, dirs) => {
      const dir = dirs.slice(0, i + 1).join('/');
      if (!spelled.has(dir.toLowerCase())) spelled.set(dir.toLowerCase(), dir);
    });
  }
  const parts = filePath.split('/');
  let at = [];
  for (const dir of parts.slice(0, -1)) {
    const as = [...at, dir].join('/');
    at = (spelled.get(as.toLowerCase()) ?? as).split('/');
  }
  return [...at, parts.at(-1)].join('/');
}

/** A failure as the MCP server hands it on: Hiveku's whole answer under `details`. */
const failure = (tool, status, details) =>
  new McpToolError(`Tool ${tool} errored`, tool, { error: 'refused', status, details: { error: 'refused', ...details }, attempts: 1 });
/** What Hiveku answers when it takes none of a save's files. */
const takesNone = (tool, paths) => failure(tool, 400, { code: 'protected_file', protected_files: paths.map((p) => ({ path: p, reason: 'a made-up reason' })) });

/**
 * An in-memory Hiveku: branch trees, their working-tree etags, and a files-bulk
 * save that leaves Hiveku's own files out: the list, plus `alsoLeftOut` (a
 * path Hiveku lists that this copy does not yet). Every call is recorded on `seen`.
 */
function fakeHiveku({ trees, tools = NEW_TOOLS, alsoLeftOut = [LEFT_OUT_BY_SERVER], leftOutReason, strayLeftOut = [], extra = {} }) {
  const state = {
    trees: new Map(Object.entries(trees).map(([b, files]) => [b, new Map(Object.entries(files))])),
    etag: Object.fromEntries(Object.keys(trees).map((b) => [b, 'e1'])),
    n: 1,
    /** The picture store, which all branches share: the names as they were sent. */
    pictures: new Map(),
    /** Where Your site put a file under another spelling of its folder, and the name it was sent by. */
    putElsewhere: new Map(),
  };
  // The reason a save leaves `p` out (undefined: it is written). By default Hiveku's list and `alsoLeftOut`.
  const reasonFor = leftOutReason ?? ((p) => (isServerManagedFile(p) || alsoLeftOut.includes(p) ? 'server_managed' : undefined));
  const leftOutByServer = (p) => reasonFor(p) === 'server_managed';
  const bump = (branch) => {
    state.n += 1;
    state.etag[branch] = `e${state.n}`;
  };
  /** A file that is not text stays bytes, so the status answer passes over it, as Hiveku's does. */
  const stored = (f) => (f.encoding === 'base64' ? Buffer.from(f.content, 'base64') : f.content);
  const treeAnswer = (branch) => {
    const files = [...state.trees.get(branch)].map(([p, content]) =>
      Buffer.isBuffer(content) ? { path: p, content: content.toString('base64'), encoding: 'base64' } : { path: p, content, encoding: 'utf-8' },
    );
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
      if (args.files.every((f) => reasonFor(f.path) && !leftOutByServer(f.path))) throw takesNone('project_files_bulk_save', args.files.map((f) => f.path));
      for (const f of args.files) {
        const reason = reasonFor(f.path);
        if (reason) leftOut.push({ path: f.path, reason });
        else {
          const at = branch === 'main' ? storedOnYourSite(f.path, tree.keys()) : f.path;
          if (at !== f.path) state.putElsewhere.set(at, f.path);
          tree.set(at, stored(f));
          written.push([f.path, at]);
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
          results: written.map(([p, at]) => ({ path: p, ok: true, hash: 'h', stored_path: at, stored_differs: false })),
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
      // Files first, then deletions. On Your site none is deleted where a file of this save was put under another spelling
      // than it was sent by.
      const putThere = new Set();
      if (args.files.length > 0 && args.files.every((f) => reasonFor(f.path) && !leftOutByServer(f.path))) throw takesNone('project_vcs_commit', args.files.map((f) => f.path));
      for (const f of args.files) {
        if (leftOutByServer(f.path)) skipped.push(f.path);
        else if (!reasonFor(f.path)) {
          const at = branch === 'main' ? storedOnYourSite(f.path, tree.keys()) : f.path;
          if (at !== f.path) putThere.add(at);
          tree.set(at, stored(f));
          committed++;
        }
      }
      for (const p of args.deletedFiles) if (!putThere.has(p)) tree.delete(p);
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

/**
 * What a single deletion does and answers, as Hiveku does it. On Your site it takes the exact file, and the store's
 * picture by both names, with and without public/ in front. For 24 hours it keeps a path where a save put a file that was sent
 * by another spelling of its folder. A path with nothing there is an ordinary success. On a branch only its own list changes.
 */
function deleteOne({ trees, pictures, putElsewhere }, { file_path: p, branch = 'main' }) {
  if (branch === 'main' && putElsewhere.has(p)) return { data: { deleted: false, versions_affected: 0, code: 'kept_renamed_folder', sent_as: putElsewhere.get(p) } };
  const had = trees.get(branch).delete(p);
  for (const name of branch === 'main' ? [p, p.startsWith('public/') ? p.slice('public/'.length) : `public/${p}`] : []) {
    if (pictures.delete(name)) trees.get('main').delete(name);
  }
  return { data: { deleted: true, versions_affected: had ? 1 : 0 } };
}

/**
 * What an upload does to Your site, and its asset_status, as Hiveku does it (read, not tried). Each spelling, X and
 * public/X, has its own entry. An upload of X also writes its bytes over public/X. One whose own entry holds the same bytes stores
 * nothing. `served`: the site lists X as public/X, the name it is served by; else by the name it was sent by.
 */
function uploadOne({ trees, pictures }, name, bytes, served = false) {
  if (pictures.has(name) && Buffer.from(pictures.get(name)).equals(bytes)) return 'already_in_store';
  const site = trees.get('main');
  const twin = name.startsWith('public/') ? undefined : `public/${name}`;
  pictures.set(name, bytes);
  if (twin && pictures.has(twin)) pictures.set(twin, bytes);
  if (twin && (served || site.has(twin))) site.set(twin, bytes);
  if (!twin || !served) site.set(name, bytes);
  return 'promoted';
}

/** What a publish does to the store: the bytes of public/X take the place of X's own. */
function publishOne({ pictures }) {
  for (const [name, bytes] of pictures) {
    const own = name.startsWith('public/') ? name.slice('public/'.length) : undefined;
    if (own && pictures.has(own)) pictures.set(own, bytes);
  }
}

/** project_files_status's answer for `local` ({path, sha256}[]) against `tree` (path to text; a Buffer is not text, and not compared). */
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
  for (const p of tree.keys()) if (!localMap.has(p) && !Buffer.isBuffer(tree.get(p))) onlyRemote.push({ path: p });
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

/** A gzip'd snapshot of `files`, served at its download address by a fake fetch. `names`: what tar packs (Hiveku packs `.`). */
async function serveSnapshot(files, names = Object.keys(files)) {
  const stage = await fs.mkdtemp(path.join(os.tmpdir(), 'hk-kept-snap-'));
  dirs.push(stage);
  for (const [rel, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(stage, rel)), { recursive: true });
    await fs.writeFile(path.join(stage, rel), text);
  }
  const archive = path.join(stage, '..', `${path.basename(stage)}.tar.gz`);
  dirs.push(archive);
  await tar.c({ gzip: true, file: archive, cwd: stage, portable: true }, names);
  serveArchive(await fs.readFile(archive));
}

/**
 * An archive made by hand: a Windows computer may not let a test make a symlink to pack, and a disk that folds names cannot
 * hold two names in other letter case. `cut` leaves that many bytes off its end, as a damaged one.
 */
function archiveOf(entries, { cut = 0 } = {}) {
  const blocks = [];
  for (const [head, body = ''] of entries) {
    const size = Buffer.byteLength(body);
    const block = Buffer.alloc(512);
    new tar.Header({ mode: 0o644, mtime: new Date(0), size, ...head }).encode(block);
    blocks.push(block, Buffer.from(body), Buffer.alloc((512 - (size % 512)) % 512));
  }
  if (cut === 0) blocks.push(Buffer.alloc(1024));
  const whole = Buffer.concat(blocks);
  return gzipSync(whole.subarray(0, whole.length - cut));
}

function serveArchive(bytes) {
  globalThis.fetch = async () => new Response(bytes, { status: 200, headers: { 'content-type': 'application/gzip' } });
}

const snapshotTools = {
  project_files_snapshot_async: { data: { job_id: 'j1' } },
  job_status_get: { data: { status: 'succeeded', terminal: true, result: { data: { download_url: 'https://snapshots.test/p1.tar.gz', file_count: 3, compression: 'gzip' } } } },
};

/** What extension.ts hands the commands that bring files in (pullContext). */
const contextFor = (scm, c) => ({ scm, client: c, log, filesCame: () => scm.invalidateBranchTreeCache(), renamed() {} });
const pull = (scm, c) => pullLatest(scm, async () => contextFor(scm, c));

/** Pull, with a yes to its question. Answers what Changes listed before it. */
async function pullLikeTheCommand(scm, c) {
  await scm.refresh();
  const counted = { count: scm.sc.count, listed: [...scm.getStatuses().keys()].sort() };
  const ask = vscodeStub.window.showWarningMessage;
  vscodeStub.window.showWarningMessage = async (...a) => {
    const answer = await ask(...a);
    return a.includes('Pull anyway') ? 'Pull anyway' : answer;
  };
  assert.equal(await pull(scm, c), true);
  vscodeStub.window.showWarningMessage = ask;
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

/** Revert of the folder's branch to a version that holds `tree`. */
function revertTo(scm, c, tree) {
  c.on('project_vcs_revert', () => {
    c.state.trees.set(scm.branch, new Map(Object.entries(tree)));
    return { data: { id: 'r1', branch_name: scm.branch, message: 'Revert', checkpoint_hash: null, files_committed: 1, files_deleted: 0, created_at: '2026-12-19T00:00:00Z' } };
  });
  return revertBranchTo(contextFor(scm, c), TARGET);
}

/** A Go back the History view starts, with a picked version. */
const goBack = (scm, c, target = TARGET) => goBackHere(contextFor(scm, c), target);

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

  test('a file left out for another reason is not landed: listed as failed, no version, nothing remembered (review m1)', async () => {
    const f = await folder({ 'index.html': 'new home', 'plan.txt': 'plan' }, { branch: 'feat/x', last_tree_etag: 'e1' });
    const c = fakeHiveku({
      trees: { 'feat/x': { 'index.html': 'old home' } },
      leftOutReason: (p) => (p === 'plan.txt' ? 'a made-up reason' : undefined),
    });
    const scm = scmFor(f, c);
    answers();
    await scm.push();

    assert.deepEqual(c.sent().map((batch) => [...batch].sort()), [['index.html', 'plan.txt']], 'the other one is there, so nothing is sent again');
    assert.match(calls.errors.at(-1)?.[0] ?? '', /^Push incomplete: 1 saved, 1 failed\./);
    assert.ok(log.lines.includes('[push] FAILED paths (1): plan.txt'), log.lines.join('\n'));
    assert.equal(scm.link.last_tree_etag, 'e1', 'the branch version is not recorded');
    await assert.rejects(fs.access(path.join(f.dir, '.hiveku', 'left-out.json')), 'nothing is remembered');
    assert.equal(scm.getStatus('plan.txt'), 'added', 'it stays in Changes');
    for (const i of calls.infos) assert.doesNotMatch(String(i[0]), /left out/);
  });

  test('a server_managed entry naming a path that was not sent is ignored: nothing remembered, and the batch is still checked against what was saved (review m1)', async () => {
    const f = await folder({ 'index.html': 'new home', 'notes.txt': 'notes' }, { branch: 'feat/x', last_tree_etag: 'e1' });
    // Saves index.html only, gives notes.txt neither a row nor a word, and names a path never sent as Hiveku's own.
    const c = fakeHiveku({
      trees: { 'feat/x': { 'index.html': 'old home' } },
      strayLeftOut: [{ path: 'elsewhere/soul.md', reason: 'server_managed' }, { path: 'elsewhere/plan.txt', reason: 'a made-up reason' }],
    });
    const { callToolJson } = c;
    c.callToolJson = async (name, args) => {
      if (name !== 'project_files_bulk_save') return callToolJson(name, args);
      const some = args.files.filter((x) => x.path !== 'notes.txt');
      if (some.length > 0) return callToolJson(name, { ...args, files: some });
      return { data: { summary: { total: 0, succeeded: 0, failed: 0 }, results: [], left_out: [{ path: 'elsewhere/soul.md', reason: 'server_managed' }] } };
    };
    const scm = scmFor(f, c);
    answers();
    await scm.push();

    assert.match(calls.errors.at(-1)?.[0] ?? '', /^Push incomplete: 1 saved, 1 failed\./, 'the stray entry does not stand in for the missing row');
    assert.ok(log.lines.includes('[push] FAILED paths (1): notes.txt'), log.lines.join('\n'));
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
    assert.equal(calls.warnings[0][1].detail, '1 local change in this folder is lost: the folder becomes a copy of that branch, and a new or edited file that is not in it is deleted for good. Push or save a version first to keep it.');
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

    answers({ warning: (_m, _o, ...buttons) => buttons[0] });
    assert.equal(await revertBranchTo(contextFor(scm, c), TARGET), 'done');
    assert.match(calls.warnings[0][1].detail, /re-pulled to match\.$/, 'nothing to count: the kept files are not local changes');
    assert.doesNotMatch(calls.warnings[0][1].detail, /nothing is deleted/, "a branch's Revert deletes files that are only here");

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
    await scm.pullFiles(c, {});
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
    assert.equal(await goBack(scm, c, { ...TARGET, branch_name: 'feat/y' }), 'applied');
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

    assert.equal(await goBack(scm, c), 'applied');
    assert.match(modal.opts.detail, /1 local change in this folder is lost: the folder becomes a copy of that version, and a new or edited file that is not in it is deleted for good\./, 'the prompt counts scratch.txt only');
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
    assert.deepEqual(trashedIn(f.dir), ['src/old.ts']);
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

    assert.equal(await goBack(scm, c, { ...TARGET, branch_name: 'main' }), 'applied');
    await assertUnchanged(f.dir, before, 'go back on Your site');
    assert.deepEqual(trashedIn(f.dir), ['src/old.ts']);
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
    await scmFor(onMain, c).pullFiles(c, {});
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
      { about: 'an early build', paths: ['data/old.md'] },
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

// ── The prompt before a re-download says what the download then does ──

describe('what the prompt says happens to this folder\'s own changes is what the download does', () => {
  // index.html was edited here, new.txt is only here, and gone.txt was deleted here.
  const HERE = { 'index.html': 'edited here', 'new.txt': 'only here' };
  const ON_HIVEKU = { 'index.html': 'live home', 'gone.txt': 'deleted here' };
  const COUNTED = { modified: 1, added: 1, deleted: 1 };
  const names = async (dir) => (await fs.readdir(dir)).filter((n) => n !== '.hiveku').sort();
  const BY_KIND = (gone) => `3 local changes in this folder: 1 edited file is replaced with Hiveku's copy, 1 file that is only here ${gone} and 1 file you deleted comes back. Push or save a version first to keep them.`;
  const NOT_TEXT = ' Pictures and other files that are not text are not counted. Push sends them too; a saved version does not.';
  const LOST = (what) =>
    `3 local changes in this folder are lost: the folder becomes a copy of that ${what}, and a new or edited file that is not in it is deleted for good. Push or save a version first to keep them.`;

  async function pulled(scm, c, f) {
    const onMain = scm.branch === 'main';
    await scm.refresh();
    assert.deepEqual(scm.localChanges(), { ...COUNTED, ...(onMain ? { textOnly: true } : {}) });
    answers({ warning: (_m, _o, ...buttons) => buttons[0] });
    assert.equal(await pull(scm, c), true);
    assert.deepEqual(calls.warnings.map((w) => w[1].detail), [onMain ? BY_KIND('goes to the trash') + NOT_TEXT : BY_KIND('is deleted for good')], "Pull's question");
    assert.equal(await fs.readFile(path.join(f.dir, 'index.html'), 'utf8'), 'live home', 'the edited file is replaced');
    assert.equal(await fs.readFile(path.join(f.dir, 'gone.txt'), 'utf8'), 'deleted here', 'the deleted file comes back');
    await scm.refresh();
    assert.equal(localChangesLine(scm.localChanges(), 'trash', 'latest'), '', 'no question the second time');
  }

  test('Your site: the file that is only here goes to the trash', async () => {
    const f = await folder(HERE);
    const c = fakeHiveku({ trees: { main: ON_HIVEKU }, extra: snapshotTools });
    await serveSnapshot(ON_HIVEKU);
    await pulled(scmFor(f, c), c, f);
    assert.deepEqual(trashedIn(f.dir), ['new.txt']);
  });

  test('a branch: the file that is only here is deleted for good, never trashed', async () => {
    const f = await folder(HERE, { branch: 'feat/x', last_tree_etag: 'e1' });
    const c = fakeHiveku({ trees: { 'feat/x': ON_HIVEKU } });
    await pulled(scmFor(f, c), c, f);
    assert.deepEqual(await names(f.dir), ['gone.txt', 'index.html']);
    assert.deepEqual(trashedIn(f.dir), []);
  });

  test('Switch, back to Your site too: deleted for good', async () => {
    const f = await folder(HERE, { branch: 'feat/x', last_tree_etag: 'e1' });
    const c = fakeHiveku({ trees: { 'feat/x': ON_HIVEKU, main: ON_HIVEKU } });
    const scm = scmFor(f, c);
    answers({ warning: (_m, _o, ...buttons) => buttons[0] });
    await scm.switchBranch('main');
    assert.equal(calls.warnings[0][1].detail, LOST('branch'));
    assert.deepEqual(await names(f.dir), ['gone.txt', 'index.html']);
    assert.deepEqual(trashedIn(f.dir), []);
  });

  // The counts are against the branch being left. The other branch lacks the edited file and the deleted one, and has a
  // file by the new one's name, so "replaced", "deleted" and "comes back" would each be said of the wrong file.
  test('Switch to a branch with other files: what the question says holds for each kind', async () => {
    const f = await folder({ 'edited.html': 'edited here', 'about.md': 'only here' }, { branch: 'feat/x', last_tree_etag: 'e1' });
    const c = fakeHiveku({ trees: { 'feat/x': { 'edited.html': 'as saved', 'gone.txt': 'deleted here' }, 'feat/y': { 'about.md': "feat/y's own" } } });
    const scm = scmFor(f, c);
    answers({ warning: (_m, _o, ...buttons) => buttons[0] });
    await scm.switchBranch('feat/y');
    assert.equal(calls.warnings[0][1].detail, LOST('branch'));
    assert.deepEqual(await names(f.dir), ['about.md']);
    assert.equal(await fs.readFile(path.join(f.dir, 'about.md'), 'utf8'), "feat/y's own");
    assert.deepEqual(trashedIn(f.dir), []);
  });

  test('Switch away from Your site: only text files were counted, and the question says so', async () => {
    const f = await folder({ 'index.html': 'edited here' });
    const c = fakeHiveku({ trees: { main: { 'index.html': 'live home' }, 'feat/x': { 'index.html': 'x home' } } });
    const scm = scmFor(f, c);
    answers({ warning: undefined });
    await scm.switchBranch('feat/x');
    assert.ok(calls.warnings[0][1].detail.endsWith(`Push or save a version first to keep it.${NOT_TEXT}`), calls.warnings[0][1].detail);
    assert.equal(scm.branch, 'main');
  });

  // An SVG is text, so Changes lists it. The download without assets holds none, and leaves this folder's as they are.
  test('with hiveku.includeAssetsOnDownload off, Your site leaves the pictures alone and the question does not count them', async () => {
    const ON_MAIN = { 'index.html': 'live home', 'logo.svg': '<svg/>', 'gone.svg': '<svg/>' };
    const f = await folder({ 'index.html': 'edited here', 'logo.svg': '<svg>edited here</svg>', 'new.svg': '<svg>only here</svg>' });
    const c = fakeHiveku({ trees: { main: ON_MAIN, 'feat/x': ON_MAIN }, extra: snapshotTools });
    const scm = scmFor(f, c);
    await scm.refresh();
    assert.deepEqual(scm.localChanges(), { modified: 2, added: 1, deleted: 1, textOnly: true }, 'on, as it is unless changed');
    config.set('includeAssetsOnDownload', false);
    assert.deepEqual(scm.localChanges(), { modified: 1, added: 0, deleted: 0 }, 'and nothing is said about pictures, which stay');
    assert.deepEqual(scm.localChanges(true), { modified: 2, added: 1, deleted: 1, textOnly: true }, 'a Switch writes them all');
    await serveSnapshot({ 'index.html': 'live home' });
    await scm.pullFiles(c, {});
    assert.deepEqual(await names(f.dir), ['index.html', 'logo.svg', 'new.svg']);
    assert.equal(await fs.readFile(path.join(f.dir, 'logo.svg'), 'utf8'), '<svg>edited here</svg>');
    assert.deepEqual(trashedIn(f.dir), []);
    await scm.refresh();
    assert.equal(localChangesLine(scm.localChanges(), 'trash', 'latest'), '', 'nothing a Pull would write over');
    answers({ warning: undefined });
    await scm.switchBranch('feat/x');
    assert.match(calls.warnings[0][1].detail, /^3 local changes in this folder are lost/, 'and a Switch asks');

    const branch = await folder({ 'logo.svg': '<svg>edited here</svg>' }, { branch: 'feat/x', last_tree_etag: 'e1' });
    const onBranch = scmFor(branch, c);
    await onBranch.refresh();
    assert.equal(onBranch.localChanges().modified, 1, "a branch's download holds them");
  });

  test('with it off, Go back still counts an edited SVG: a version from before the picture sends it to the trash', async () => {
    config.set('includeAssetsOnDownload', false);
    const f = await folder({ 'index.html': 'live home', 'logo.svg': '<svg>edited here</svg>' });
    const c = fakeHiveku({ trees: { main: { 'index.html': 'live home', 'logo.svg': '<svg/>' } }, extra: snapshotTools });
    await serveSnapshot({ 'index.html': 'live home' });
    const plan = { files: { changed: 0, removed: 1, added_back: 0 }, entries: [{ path: 'logo.svg', status: 'removed' }], pages: [], hidden: 0 };
    let noop = true;
    c.on('project_vcs_rollback', (args) => (args.dry_run === false ? APPLIED('main') : { data: { ...DRY, noop, branch: 'main', live_fingerprint: 'f'.repeat(64), changes: plan } }));
    answers({ warning: (_m, _o, ...buttons) => buttons[0] });
    const scm = scmFor(f, c);
    const back = () => goBack(scm, c, { ...TARGET, branch_name: 'main' });
    assert.equal(await back(), 'noop');
    assert.equal(calls.infos[0][0], 'Your site (main) already matches "Before the sale". Nothing to change.', 'a download would leave it alone');
    noop = false;
    assert.equal(await back(), 'applied');
    assert.match(calls.warnings[0][1].detail, /\n1 local change in this folder is lost: .* goes to the trash\./);
    assert.deepEqual(trashedIn(f.dir), ['logo.svg']);
  });
});

// ── A download never takes a file of this folder without a word ───────────────

/** A file that is not text: Your site's Changes does not count one. */
const bin = (text) => Buffer.from(`\0${text}`);
/** The answer to a finished snapshot, with `more` in it. */
const snapshotAnswer = (more) => ({
  ...snapshotTools,
  job_status_get: { data: { status: 'succeeded', terminal: true, result: { data: { download_url: 'https://snapshots.test/p1.tar.gz', file_count: 3, compression: 'gzip', ...more } } } },
});

const stubDelete = vscodeStub.workspace.fs.delete;
afterEach(() => {
  vscodeStub.workspace.fs.delete = stubDelete;
});

/** Every move to the trash asked for, and the bytes each file had then. `refuses`: a move that fails; `then` runs after one. */
function watchTrash(dir, { refuses = () => false, then } = {}) {
  const seen = { asked: [], bytes: {} };
  vscodeStub.workspace.fs.delete = async (uri, opts) => {
    const rel = path.relative(dir, uri.fsPath).split(path.sep).join('/');
    seen.asked.push(rel);
    assert.equal(opts?.useTrash, true, `${rel}: to the trash, never deleted`);
    if (refuses(rel)) throw new Error('no trash here');
    seen.bytes[rel] = (await fs.readFile(uri.fsPath)).toString('utf8');
    await stubDelete(uri, opts);
    await then?.();
  };
  return seen;
}

const realFs = { open: fs.open, writeFile: fs.writeFile, rename: fs.rename, lstat: fs.lstat, rm: fs.rm };
afterEach(() => {
  Object.assign(fs, realFs);
});

/**
 * Run `then(rel)` before each write to a file whose path ends in `rel`, however it is made: the extension and `tar` write
 * through node:fs/promises alone, by opening the file, by writeFile or by a rename onto it. A throw there fails the write.
 */
function beforeWrite(rel, then) {
  const at = async (file) => {
    if (String(file).split(path.sep).join('/').endsWith(`/${rel}`)) await then();
  };
  fs.open = async (file, flags, ...rest) => {
    if (flags && flags !== 'r') await at(file);
    return realFs.open(file, flags, ...rest);
  };
  fs.writeFile = async (file, ...rest) => {
    await at(file);
    return realFs.writeFile(file, ...rest);
  };
  fs.rename = async (from, to) => {
    await at(to);
    return realFs.rename(from, to);
  };
}
/** The file cannot be opened for writing, as when another program holds it on Windows. */
const heldOpen = (rel) =>
  beforeWrite(rel, () => {
    throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
  });

/** A disk with room for `room` more bytes under `dir`: what does not fit is cut off, and the write fails, as on a full disk. */
function fullDisk(dir, room) {
  const inside = (file) => String(file).startsWith(dir + path.sep);
  /** `write(bytes)` for as much of `data` as fits. */
  const fit = async (data, write) => {
    const bytes = Buffer.from(data);
    const fits = bytes.subarray(0, Math.max(0, room));
    room -= fits.length;
    const done = await write(fits);
    if (fits.length < bytes.length) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    return done;
  };
  fs.writeFile = (file, data, ...rest) => (inside(file) ? fit(data, (bytes) => realFs.writeFile(file, bytes, ...rest)) : realFs.writeFile(file, data, ...rest));
  fs.open = async (file, flags, ...rest) => {
    const handle = await realFs.open(file, flags, ...rest);
    if (!inside(file) || !flags || flags === 'r') return handle;
    const cut = {
      write: (data, offset = 0, length = data.length - offset) => fit(data.subarray(offset, offset + length), (bytes) => handle.write(bytes)),
      appendFile: (data) => fit(data, (bytes) => handle.appendFile(bytes)),
      writeFile: (data) => fit(data, (bytes) => handle.writeFile(bytes)),
    };
    return new Proxy(handle, {
      get(target, key) {
        if (Object.hasOwn(cut, key)) return cut[key];
        const value = target[key];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  };
}
const texts = (files) => Object.fromEntries(Object.entries(files).map(([p, b]) => [p, b.toString('utf8')]));

describe("Your site's Pull and Go back: a picture that is different here goes to the trash first", () => {
  async function site(here) {
    const f = await folder({ 'index.html': 'live home', ...here });
    const c = fakeHiveku({ trees: { main: { 'index.html': 'live home' } }, extra: snapshotTools });
    answers();
    return { f, c, scm: scmFor(f, c) };
  }

  test('a picture, a font, a video and another file that is not text: each goes before Hiveku\'s takes its place; equal ones are left', async () => {
    // The font has the same length on both sides, the others do not.
    const mine = { 'public/img/hero.png': bin('edited here'), 'public/fonts/a.woff2': bin('font 1'), 'public/clip.mp4': bin('my clip'), 'docs/prices.xlsx': bin('mine') };
    const theirs = { 'public/img/hero.png': bin('live'), 'public/fonts/a.woff2': bin('font 2'), 'public/clip.mp4': bin('live clip'), 'docs/prices.xlsx': bin('live prices') };
    const same = { 'public/img/same.png': bin('same') };
    const { f, c, scm } = await site({ ...mine, ...same });
    await serveSnapshot({ 'index.html': 'live home', ...theirs, ...same }, ['.']);
    const trash = watchTrash(f.dir);
    await scm.refresh();
    assert.equal(localChangesLine(scm.localChanges(), 'trash', 'latest'), '', 'Pull asks nothing: Changes counts none of them');
    await scm.pullFiles(c, {});
    assert.deepEqual(trash.bytes, texts(mine), "this folder's bytes went to the trash");
    assert.deepEqual(texts(await bytesOf(f.dir, theirs)), texts(theirs));
    assert.deepEqual(calls.infos.map((m) => m[0]), ["4 files that were different here went to the trash. Hiveku's copies are in their place."]);
    assert.deepEqual(
      log.lines.filter((l) => l.includes('to the trash')).sort(),
      Object.keys(mine).sort().map((p) => `[pull] moved your ${p} to the trash: it is different from Hiveku's copy`),
    );

    // Equal bytes everywhere now: no trash, no message, no line.
    trash.asked.length = calls.infos.length = log.lines.length = 0;
    await scm.pullFiles(c, {});
    assert.deepEqual([trash.asked, calls.infos, calls.warnings, log.lines], [[], [], [], []]);
  });

  test('a picture that cannot go to the trash is not written over, nor tried again, and the message says so', async () => {
    const { f, c, scm } = await site({ 'a.png': bin('my a'), 'b.png': bin('my b') });
    await serveSnapshot({ 'index.html': 'live home', 'a.png': bin('live a'), 'b.png': bin('live b') });
    const trash = watchTrash(f.dir, { refuses: (rel) => rel === 'b.png' });
    await scm.pullFiles(c, {});
    assert.deepEqual(trash.asked.sort(), ['a.png', 'b.png'], 'each once');
    assert.deepEqual(texts(await bytesOf(f.dir, { 'a.png': 0, 'b.png': 0 })), texts({ 'a.png': bin('live a'), 'b.png': bin('my b') }));
    assert.deepEqual(calls.infos, []);
    assert.deepEqual(calls.warnings.map((m) => m[0]), [
      "1 picture that was different here went to the trash. Hiveku's copy is in its place. " +
        "1 picture that is different here could not be moved to the trash and stayed as it is. For Hiveku's copy, move yours somewhere else and pull again.",
    ]);
    assert.ok(log.lines.includes("[pull] kept your b.png, which is different from Hiveku's copy: it could not be moved to the trash (no trash here)"), log.lines.join('\n'));
  });

  test('a damaged download moves nothing and writes nothing', async () => {
    const { f, c, scm } = await site({ 'a.png': bin('my a') });
    serveArchive(archiveOf([[{ path: 'a.png', type: 'File' }, bin('live a')], [{ path: 'z.txt', type: 'File' }, 'z'.repeat(3000)]], { cut: 1024 }));
    const trash = watchTrash(f.dir);
    await assert.rejects(scm.pullFiles(c, {}), /archive is damaged/);
    assert.deepEqual(trash.asked, []);
    assert.equal(String(await fs.readFile(path.join(f.dir, 'a.png'))), '\0my a');
  });

  test("a picture that Hiveku's copy could not follow: the message says where it went", async () => {
    const { f, c, scm } = await site({ 'a.png': bin('my a') });
    await serveSnapshot({ 'index.html': 'live home', 'a.png': bin('live a') });
    heldOpen('a.png');
    await assert.rejects(pull(scm, c), /a\.png/);
    assert.deepEqual(calls.warnings.map((m) => m[0]), [
      "1 picture that was different here went to the trash. Hiveku's copy could not be written: pull again, or take yours back out of the trash.",
    ]);
    assert.deepEqual(trashedIn(f.dir), ['a.png']);
  });

  test('Go back does the same', async () => {
    const { f, c, scm } = await site({ 'a.png': bin('my a') });
    await serveSnapshot({ 'index.html': 'live home', 'a.png': bin('a before the sale') });
    const plan = { files: { changed: 1, removed: 0, added_back: 0 }, entries: [{ path: 'a.png', status: 'changed' }], pages: [], hidden: 0 };
    c.on('project_vcs_rollback', (args) => (args.dry_run === false ? APPLIED('main') : { data: { ...DRY, branch: 'main', live_fingerprint: 'f'.repeat(64), changes: plan } }));
    answers({ warning: (_m, _o, ...buttons) => buttons[0] });
    const trash = watchTrash(f.dir);
    assert.equal(await goBack(scm, c, { ...TARGET, branch_name: 'main' }), 'applied');
    assert.deepEqual(trash.bytes, { 'a.png': '\0my a' });
    assert.equal(calls.infos[0][0], "1 picture that was different here went to the trash. Hiveku's copy is in its place.");
  });

  test('the words for one, for several, and for files that are not pictures', () => {
    assert.equal(setAsideMessage(['a.png', 'b.JPG'], [], true), "2 pictures that were different here went to the trash. Hiveku's copies are in their place.");
    assert.equal(
      setAsideMessage(['a.png', 'b.woff2'], [], false),
      "2 files that were different here went to the trash. Not all of Hiveku's copies could be written: pull again, or take yours back out of the trash.",
    );
    assert.equal(
      setAsideMessage([], ['a.png', 'b.png'], true),
      "2 pictures that are different here could not be moved to the trash and stayed as they are. For Hiveku's copies, move yours somewhere else and pull again.",
    );
    assert.equal(
      setAsideMessage([], [], true, ['a.png'], ['b.png', 'c.png']),
      '1 picture that is not in the download went to the trash. 2 pictures that are not in the download could not be moved to the trash and stayed as they are.',
    );
    assert.equal(
      setAsideMessage([], [], true, ['a.png', 'b.mp4'], ['c.png']),
      '2 files that are not in the download went to the trash. 1 file that is not in the download could not be moved to the trash and stayed as it is.',
    );
  });

  describe('on a disk that folds names', () => {
    useFoldingDisk();

    test("it is found under this folder's own name, and a file this folder keeps is never moved", async () => {
      const kept = { 'data/marketing/logo.png': bin('my logo'), 'brand/mark.png': bin('my mark') };
      const { f, c, scm } = await site({ 'public/Hero.png': bin('mine'), ...kept });
      await writeLeftOutRecord(f.dir, { main: ['brand/mark.png'] });
      serveArchive(archiveOf(['index.html', 'public/hero.png', 'data/marketing/logo.png', 'Data/Marketing/logo.png', 'brand/mark.png', 'brand/Mark.png'].map((p) => [{ path: p, type: 'File' }, bin('live')])));
      const trash = watchTrash(f.dir);
      await scm.pullFiles(c, {});
      assert.deepEqual(trash.bytes, { 'public/Hero.png': '\0mine' });
      assert.deepEqual(calls.infos.map((m) => m[0]), ["1 picture that was different here went to the trash. Hiveku's copy is in its place."]);
      assert.equal(String(await fs.readFile(path.join(f.dir, 'public/hero.png'))), '\0live');
      await assertUnchanged(f.dir, kept, 'pull');
    });

    test('one picture that is twice in the download: the first copy is not moved to the trash for the second', async () => {
      const { f, c, scm } = await site({ 'a/pic.png': bin('mine') });
      serveArchive(archiveOf([[{ path: 'index.html', type: 'File' }, 'live home'], ...['one', 'two'].map((b) => [{ path: 'a/pic.png', type: 'File' }, bin(b)])]));
      const trash = watchTrash(f.dir);
      await scm.pullFiles(c, {});
      assert.deepEqual([trash.bytes, String(await fs.readFile(path.join(f.dir, 'a/pic.png')))], [{ 'a/pic.png': '\0mine' }, '\0two']);
    });

    test("two of Hiveku's names for one file here: the one by the name here stays, wherever it is in the list", async () => {
      const mine = [{ path: 'a/pic.png', type: 'File' }, bin('mine')];
      const other = [{ path: 'a/Pic.png', type: 'File' }, bin('other')];
      for (const [entries, moved] of [
        [[other, mine], []],
        [[mine, other], []],
      ]) {
        const { f, c, scm } = await site({ 'a/pic.png': bin('mine') });
        serveArchive(archiveOf([[{ path: 'index.html', type: 'File' }, 'live home'], ...entries]));
        const trash = watchTrash(f.dir);
        await scm.pullFiles(c, {});
        assert.deepEqual(trash.asked, moved);
      }
    });
  });
});

describe("a Switch, a branch's Pull and a Revert: a picture that is in the way goes to the trash first", () => {
  // Each way in ends on feat/y, or on what feat/y held before for the Revert.
  const TREE = { 'index.html': 'y home', 'src/a.png': bin('as saved'), 'src/stuck.png': bin('as saved too'), 'src/same.png': bin('same') };
  const HERE = {
    'index.html': 'home',
    'notes.txt': 'text',
    'src/a.png': bin('edited here'),
    'src/stuck.png': bin('stuck'),
    'src/same.png': bin('same'),
    'public/img/new.png': bin('only here'),
    'docs/prices.xlsx': bin('only here, stuck'),
  };
  const TRASHED = { 'src/a.png': bin('edited here'), 'public/img/new.png': bin('only here') };
  const STUCK = { 'src/stuck.png': bin('stuck'), 'docs/prices.xlsx': bin('only here, stuck') };
  const WAYS = {
    'Switch away from Your site': { from: 'main', step: 'switch', go: (scm) => scm.switchBranch('feat/y') },
    'Switch from a branch': { from: 'feat/x', step: 'switch', go: (scm) => scm.switchBranch('feat/y') },
    'Switch back to Your site': { from: 'feat/x', to: 'main', step: 'switch', go: (scm) => scm.switchBranch('main') },
    "a branch's Pull": { from: 'feat/y', step: 'pull', go: pull },
    Revert: { from: 'feat/y', step: 'pull', before: { 'index.html': 'home', 'notes.txt': 'text' }, go: (scm, c, tree) => revertTo(scm, c, tree) },
  };
  /** The folder with `here` in it, taken `way` in to `tree`. */
  async function taken({ from, to = 'feat/y', before, go }, here, tree, trashOpts) {
    const f = await folder(here, { branch: from, ...(from === 'main' ? {} : { last_tree_etag: 'e1' }) });
    const trees = { main: { 'index.html': 'home', 'notes.txt': 'text' }, 'feat/x': { 'index.html': 'home', 'notes.txt': 'text' } };
    const c = fakeHiveku({ trees: { ...trees, [to]: before ?? tree } });
    const scm = scmFor(f, c);
    const questions = [];
    answers({ warning: (_m, o, ...buttons) => (o?.modal ? (questions.push(o.detail), buttons[0]) : undefined) });
    const trash = watchTrash(f.dir, trashOpts);
    const run = go(scm, c, tree);
    return { f, scm, trash, questions, run, told: () => [...calls.warnings, ...calls.infos].filter((m) => !m[1]?.modal && !m[0].startsWith('Switched to')).map((m) => m[0]) };
  }

  for (const [name, way] of Object.entries(WAYS)) {
    test(`${name}: an edited one and one that is only here go, one that cannot go stays, an equal one is left alone`, async () => {
      const { f, scm, trash, questions, run, told } = await taken(way, HERE, TREE, { refuses: (rel) => rel in STUCK });
      await run;
      assert.deepEqual(trash.asked.sort(), [...Object.keys(TRASHED), ...Object.keys(STUCK)].sort(), 'each once, and no text file');
      assert.deepEqual(trash.bytes, texts(TRASHED), "this folder's bytes went to the trash");
      assert.deepEqual((await walkFiles(f.dir)).sort(), [...Object.keys(TREE), 'docs/prices.xlsx'].sort());
      assert.deepEqual(texts(await bytesOf(f.dir, { ...TREE, ...STUCK })), texts({ ...TREE, ...STUCK }));
      assert.deepEqual(told(), [
        "1 file that was different here went to the trash. Hiveku's copy is in its place. 1 file that is not in the download went to the trash. " +
          "1 file that is different here could not be moved to the trash and stayed as it is. For Hiveku's copy, move yours somewhere else and pull again. " +
          '1 file that is not in the download could not be moved to the trash and stayed as it is.',
      ]);
      assert.deepEqual(log.lines.filter((l) => l.includes('trash')).sort(), [
        `[${way.step}] kept your docs/prices.xlsx, which is not in the download: it could not be moved to the trash (no trash here)`,
        `[${way.step}] kept your src/stuck.png, which is different from Hiveku's copy: it could not be moved to the trash (no trash here)`,
        `[${way.step}] moved your public/img/new.png to the trash: it is not in the download`,
        `[${way.step}] moved your src/a.png to the trash: it is different from Hiveku's copy`,
      ]);
      for (const q of questions) assert.doesNotMatch(q, /nothing|no changes/i);
      // The ones that stayed are changes on the branch now, never the ones that went.
      await scm.refresh();
      if (scm.branch !== 'main') assert.deepEqual([...scm.getStatuses()].sort(), [['docs/prices.xlsx', 'added'], ['src/stuck.png', 'modified']]);
    });

    test(`${name}: only pictures went, so the message says pictures; with equal ones nothing is said`, async () => {
      const one = await taken(way, { 'index.html': 'home', 'notes.txt': 'text', 'src/a.png': bin('edited here') }, TREE);
      await one.run;
      assert.deepEqual(one.told(), ["1 picture that was different here went to the trash. Hiveku's copy is in its place."]);
      resetCalls();
      const same = await taken(way, { ...TREE, 'index.html': 'home', 'notes.txt': 'text' }, TREE);
      await same.run;
      assert.deepEqual([same.trash.asked, same.told()], [[], []]);
    });
  }

  test('Switch away from Your site with only pictures changed: no question, since Changes counts none, and the message after it', async () => {
    const { trash, questions, run, told } = await taken(WAYS['Switch away from Your site'], { 'index.html': 'home', 'notes.txt': 'text', 'public/img/new.png': bin('only here') }, TREE);
    await run;
    assert.deepEqual(questions, []);
    assert.deepEqual(trash.bytes, { 'public/img/new.png': '\0only here' });
    assert.deepEqual(told(), ['1 picture that is not in the download went to the trash.']);
  });

  // Hiveku keeps the pictures in the folders under public/ once for all branches, so no branch's files hold them.
  const UNCHANGED = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`public/img/p${i}.png`, bin(`picture ${i}`)]));
  const EDITED = 'public/img/p300.png';
  const ON_MAIN = { 'index.html': 'home', ...UNCHANGED, [EDITED]: bin('live p300'), 'public/img/logo.svg': Buffer.from('<svg/>') };
  const MINE = { ...ON_MAIN, [EDITED]: bin('mine p300') };

  /** A Switch from Your site, with ON_MAIN on Hiveku, to feat/y, which has no picture. `reads`: how often each branch was read. */
  async function leftYourSite(here, { trashOpts, failsOn, tree = { 'index.html': 'y home' } } = {}) {
    const f = await folder(here);
    const c = fakeHiveku({ trees: { main: ON_MAIN, 'feat/y': tree } });
    const progress = [];
    vscodeStub.window.withProgress = (opts, task) => {
      progress.push(opts.title);
      return task({ report: (r) => progress.push(r.message) });
    };
    if (failsOn) {
      const ask = c.callToolJson;
      c.callToolJson = async (name, args) => {
        if (name === 'project_vcs_checkout' && args.branch === failsOn) throw new Error('Hiveku did not answer');
        return ask(name, args);
      };
    }
    const scm = scmFor(f, c);
    answers({ warning: (_m, o, ...buttons) => (o?.modal ? buttons[0] : undefined) });
    const trash = watchTrash(f.dir, trashOpts);
    await scm.switchBranch('feat/y');
    const reads = (branch) => c.seen.filter((s) => s.name === 'project_vcs_checkout' && s.args.branch === branch).length;
    return { f, scm, trash, progress, reads, told: [...calls.warnings, ...calls.infos].map((m) => m[0]).filter((m) => !m.startsWith('Switched to')) };
  }

  test('Switch away from Your site with 300 unchanged pictures and one edited: 1, not 301', async () => {
    const { f, trash, progress, reads, told } = await leftYourSite(MINE);
    assert.deepEqual(trash.bytes, { [EDITED]: '\0mine p300' });
    assert.deepEqual(told, ['1 picture that is not in the download went to the trash.']);
    assert.deepEqual(await walkFiles(f.dir), ['index.html'], 'the unchanged ones went as before, an SVG kept as a picture among them');
    assert.deepEqual(progress, ["Comparing your pictures with Hiveku's", '303 of 303 files']);
    assert.equal(reads('main'), 1);
  });

  test('where VS Code has no trash: only the edited one stays, so no unchanged one is a change on the branch', async () => {
    const { f, scm, told } = await leftYourSite(MINE, { trashOpts: { refuses: () => true } });
    assert.deepEqual((await walkFiles(f.dir)).sort(), ['index.html', EDITED]);
    assert.deepEqual([...scm.getStatuses()], [[EDITED, 'added']]);
    assert.deepEqual(told, ['1 picture that is not in the download could not be moved to the trash and stayed as it is.']);
    assert.ok(log.lines.includes(`[switch] kept your ${EDITED}, which is not in the download: it could not be moved to the trash (no trash here)`), log.lines.join('\n'));
  });

  test('when Your site cannot be read for it: all go to the trash, and the message says so', async () => {
    const { trash, told } = await leftYourSite(MINE, { failsOn: 'main' });
    assert.equal(trash.asked.length, 302);
    assert.deepEqual(told, ["302 pictures that are not in the download went to the trash. They could not be compared with Hiveku's first, so unchanged ones may be among them."]);
    assert.equal(calls.infos.filter((m) => m[0].startsWith('302')).length, 0, 'as a warning');
    assert.ok(log.lines.includes("[switch] could not compare this folder's pictures with Hiveku's: Hiveku did not answer"), log.lines.join('\n'));
  });

  test('with no picture in the way Your site is not read for it', async () => {
    const same = { 'src/same.png': bin('same') };
    for (const [here, tree] of [[{}, {}], [same, same]]) {
      const { progress, reads } = await leftYourSite({ 'index.html': 'home', ...here }, { tree: { 'index.html': 'y home', ...tree } });
      assert.deepEqual([progress, reads('main')], [[], 0]);
    }
  });

  test("Switch from a branch: one that is unchanged there goes without a word, by the read the question was asked on", async () => {
    const f = await folder({ 'index.html': 'home', 'src/a.png': bin('as on x'), 'src/logo.svg': '<svg/>', 'src/b.png': bin('as on x'), 'src/c.png': bin('mine') }, { branch: 'feat/x', last_tree_etag: 'e1' });
    const onX = { 'index.html': 'home', 'src/a.png': bin('as on x'), 'src/logo.svg': '<svg/>', 'src/b.png': bin('as on x'), 'src/c.png': bin('as on x') };
    const c = fakeHiveku({ trees: { 'feat/x': onX, 'feat/y': { 'index.html': 'home', 'src/a.png': bin('as on y') } } });
    const scm = scmFor(f, c);
    answers({ warning: (_m, _o, ...buttons) => buttons[0] });
    const trash = watchTrash(f.dir);
    await scm.switchBranch('feat/y');
    assert.deepEqual(trash.asked, ['src/c.png']);
    assert.deepEqual(texts(await bytesOf(f.dir, { 'src/a.png': 0 })), { 'src/a.png': '\0as on y' });
    assert.deepEqual(c.seen.filter((s) => s.name === 'project_vcs_checkout').map((s) => s.args.branch), ['feat/y', 'feat/x', 'feat/y'], 'no read more');
  });

  test("a picture the tree's copy could not follow: the message says where it went", async () => {
    for (const name of ['Switch from a branch', "a branch's Pull"]) {
      resetCalls();
      Object.assign(fs, realFs);
      const { run, told } = await taken(WAYS[name], { 'index.html': 'home', 'notes.txt': 'text', 'src/a.png': bin('edited here') }, TREE, { then: () => heldOpen('src/a.png') });
      await run.catch(() => undefined);
      assert.ok(told().includes("1 picture that was different here went to the trash. Hiveku's copy could not be written: pull again, or take yours back out of the trash."), told().join('\n'));
    }
  });

  describe('on a disk that folds names', () => {
    useFoldingDisk();

    test("one that stays keeps this folder's name, and a file this folder keeps is never moved", async () => {
      const kept = { 'data/marketing/logo.png': bin('my logo') };
      const { f, trash, run } = await taken(
        WAYS["a branch's Pull"],
        { 'src/Logo.png': bin('mine'), 'src/Page.txt': 'page', ...kept },
        { 'src/logo.png': bin('theirs'), 'src/page.txt': 'page', 'Data/Marketing/logo.png': bin('theirs') },
        { refuses: () => true },
      );
      await run;
      assert.deepEqual(trash.asked, ['src/Logo.png']);
      const names = await fs.readdir(path.join(f.dir, 'src'));
      assert.deepEqual(names.filter((n) => /logo/i.test(n)), ['Logo.png']);
      assert.equal(String(await fs.readFile(path.join(f.dir, 'src/Logo.png'))), '\0mine');
      await assertUnchanged(f.dir, kept, 'pull');
    });

    test('a picture that is the same by the name here is not in the way, whatever the other name has, so Your site is not read for it', async () => {
      for (const names of [['src/Pic.png', 'src/pic.png'], ['src/pic.png', 'src/Pic.png']]) {
        const tree = Object.fromEntries(names.map((p) => [p, bin(p === 'src/Pic.png' ? 'same' : 'other')]));
        const { progress, reads } = await leftYourSite({ 'index.html': 'home', 'src/Pic.png': bin('same') }, { tree: { 'index.html': 'y home', ...tree } });
        assert.deepEqual([progress, reads('main')], [[], 0], names[0]);
      }
    });

    test("two of the tree's names for one file here: the one by the name here stays, wherever it is in the list", async () => {
      const [mine, other] = [['a/pic.png', bin('mine')], ['a/Pic.png', bin('other')]];
      for (const [entries, moved] of [
        [[other, mine], []],
        [[mine, other], []],
      ]) {
        const { trash, run } = await taken(WAYS["a branch's Pull"], { 'a/pic.png': bin('mine') }, Object.fromEntries(entries));
        await run;
        assert.deepEqual(trash.asked, moved);
      }
    });
  });
});

describe('a change made here while Hiveku is read, or while a question is open, is asked about before anything is written', () => {
  const X = { 'index.html': 'home', 'notes.txt': 'notes', 'src/a.png': bin('as on x') };
  const TREES = { main: X, 'feat/x': X, 'feat/y': { 'index.html': 'y home', 'src/a.png': bin('as on y') } };
  const WAYS = {
    'Switch away from Your site': { from: 'main', go: (scm) => scm.switchBranch('feat/y') },
    'Switch from a branch': { from: 'feat/x', go: (scm) => scm.switchBranch('feat/y') },
    'Switch back to Your site': { from: 'feat/y', here: TREES['feat/y'], go: (scm) => scm.switchBranch('main') },
    "a branch's Pull": { from: 'feat/x', go: pull },
    Revert: { from: 'feat/x', go: (scm, c) => revertTo(scm, c, TREES['feat/y']) },
    "Your site's Pull": { from: 'main', go: pull },
  };

  /**
   * `way` from a folder with `mine` in it beside what Hiveku has. `onRead(name, branch)` runs after each answer of Hiveku (the archive's is
   * 'archive'), `onQuestion(n)` while the nth question is open, and `answer(n)` answers it (yes by default).
   */
  async function through({ from, here = X, go }, { mine = {}, onRead, onQuestion, answer = () => true } = {}) {
    const f = await folder({ ...here, ...mine }, { branch: from, ...(from === 'main' ? {} : { last_tree_etag: 'e1' }) });
    const c = fakeHiveku({ trees: TREES, extra: snapshotTools });
    await serveSnapshot({ 'index.html': 'new home', 'notes.txt': 'notes', 'src/a.png': bin('live') });
    const [ask, fetched] = [c.callToolJson, globalThis.fetch];
    const put = async (rel, text) => {
      await fs.mkdir(path.dirname(path.join(f.dir, rel)), { recursive: true });
      await fs.writeFile(path.join(f.dir, rel), text);
    };
    c.callToolJson = async (name, args) => {
      const got = await ask(name, args);
      await onRead?.({ name, branch: args?.branch, put, scm, c });
      return got;
    };
    globalThis.fetch = async (...a) => {
      const got = await fetched(...a);
      await onRead?.({ name: 'archive', put, scm, c });
      return got;
    };
    const scm = scmFor(f, c);
    const questions = [];
    vscodeStub.window.showInformationMessage = async (...a) => void calls.infos.push(a);
    vscodeStub.window.showWarningMessage = async (message, o, ...buttons) => {
      if (!o?.modal) return void calls.warnings.push([message]);
      questions.push({ message, detail: o.detail, files: await walkFiles(f.dir) });
      const n = questions.length;
      await onQuestion?.({ n, put, scm });
      return answer(n) ? buttons[0] : undefined;
    };
    const trash = watchTrash(f.dir);
    const result = await go(scm, c);
    return { f, scm, c, questions, trash, result };
  }
  const read = (f, rel) => fs.readFile(path.join(f.dir, rel), 'utf8');
  /** `then` at the read of Your site that compares the pictures. */
  const whileComparing = (then) => async ({ name, branch, put }) => {
    if (name === 'project_vcs_checkout' && branch === 'main') await then(put);
  };
  const AWAY = WAYS['Switch away from Your site'];

  for (const [what, rel] of [['edited', 'notes.txt'], ['added', 'new.txt']]) {
    test(`Switch away from Your site: a text file ${what} while Your site is read is counted by the question, and a no keeps it`, async () => {
      const { f, scm, questions } = await through(AWAY, { onRead: whileComparing((put) => put(rel, 'typed meanwhile')), answer: () => false });
      assert.equal(await read(f, rel), 'typed meanwhile');
      assert.deepEqual([scm.branch, await read(f, 'index.html')], ['main', 'home']);
      assert.equal(questions.length, 1);
      assert.equal(questions[0].message, 'Switch to "feat/y"?');
      assert.match(questions[0].detail, /^1 local change in this folder is lost/);
    });
  }

  test('Switch away from Your site: a picture added while Your site is read goes to the trash like the others', async () => {
    const { trash, questions } = await through(AWAY, { mine: { 'src/b.png': bin('mine') }, onRead: whileComparing((put) => put('src/late.png', bin('put in meanwhile'))) });
    assert.deepEqual(trash.bytes, { 'src/b.png': '\0mine', 'src/late.png': '\0put in meanwhile' });
    assert.deepEqual(calls.infos.map((m) => m[0]), ['2 pictures that are not in the download went to the trash.', 'Switched to branch "feat/y".']);
    assert.deepEqual(questions, []);
  });

  test('Switch away from Your site: a file edited while the question is open is asked about by name, until none is', async () => {
    const edits = [null, ['notes.txt', 'edited at the first'], ['index.html', 'edited at the second']];
    const run = (answer) => through(AWAY, { mine: { 'mine.txt': 'mine' }, onQuestion: async ({ n, put }) => edits[n] && put(...edits[n]), answer });
    const no = await run((n) => n < 3);
    assert.deepEqual(no.questions.map((q) => q.message), ['Switch to "feat/y"?', '1 file in this folder changed in the meantime. Go on?', '1 file in this folder changed in the meantime. Go on?']);
    assert.match(no.questions[1].detail, /counted: notes\.txt\. .* or is deleted for good if it is not in the download\./);
    assert.match(no.questions[2].detail, /counted: index\.html\. /);
    assert.deepEqual([await read(no.f, 'notes.txt'), await read(no.f, 'index.html'), await read(no.f, 'mine.txt'), no.scm.branch], ['edited at the first', 'edited at the second', 'mine', 'main']);
    assert.deepEqual(no.trash.asked, []);
    const yes = await run(() => true);
    assert.equal(yes.questions.length, 3);
    assert.deepEqual([await read(yes.f, 'index.html'), yes.scm.branch], ['y home', 'feat/y']);
  });

  test('Switch away from Your site: a first picture that comes while the question is open is compared too, and the folder looked at again', async () => {
    const { f, questions, trash } = await through(
      { ...AWAY, here: { 'index.html': 'home', 'notes.txt': 'notes' } },
      { mine: { 'mine.txt': 'mine' }, onQuestion: ({ n, put }) => (n === 1 ? put('src/late.png', bin('mine')) : undefined), onRead: whileComparing((put) => put('late.txt', 'typed meanwhile')), answer: (n) => n === 1 },
    );
    assert.equal(questions.length, 2);
    assert.match(questions[1].detail, /counted: late\.txt\. /);
    assert.deepEqual([await read(f, 'late.txt'), await read(f, 'src/late.png'), trash.asked], ['typed meanwhile', '\0mine', []]);
  });

  test('Switch from a branch: what it compares with is at hand before the question, so nothing is read after it', async () => {
    const { c, trash } = await through(WAYS['Switch from a branch'], { mine: { 'src/b.png': bin('mine') }, onQuestion: ({ scm }) => scm.invalidateBranchTreeCache() });
    assert.deepEqual(trash.asked, ['src/b.png']);
    assert.deepEqual(c.seen.filter((s) => s.name === 'project_vcs_checkout').map((s) => s.args.branch), ['feat/y', 'feat/x', 'feat/y']);
  });

  for (const [name, way] of Object.entries(WAYS)) {
    test(`${name}: whichever read of Hiveku a file comes during, it was there at the last question, and nothing is read after that`, async () => {
      let added = 0;
      let writing = false;
      const { f, questions } = await through(way, {
        mine: { 'mine.txt': 'mine', 'src/b.png': bin('mine') },
        onRead: async ({ put }) => {
          // Until the first write: from then on the folder is the new one.
          writing ||= calls.infos.length + calls.warnings.length > 0;
          if (!writing) await put(`during/${added++}.txt`, 'typed meanwhile');
        },
        onQuestion: ({ n, put }) => (n === 1 ? put('open.txt', 'typed meanwhile') : undefined),
      });
      const last = questions.at(-1);
      const left = await walkFiles(f.dir);
      const lost = [...Array.from({ length: added }, (_, i) => `during/${i}.txt`), 'open.txt'].filter((p) => !left.includes(p));
      assert.ok(added >= 2 && lost.includes('open.txt'), `${added} added; lost ${lost}`);
      assert.deepEqual(lost.filter((p) => !last.files.includes(p)), []);
    });

    test(`${name}: a no to what changed meanwhile writes nothing and moves nothing`, async () => {
      const mine = { 'mine.txt': 'mine', 'src/a.png': bin('edited here') };
      const { f, scm, questions, trash, result } = await through(way, { mine, onQuestion: ({ n, put }) => (n === 1 ? put('open.txt', 'typed meanwhile') : undefined), answer: (n) => n === 1 });
      assert.equal(questions.length, 2);
      const all = { ...(way.here ?? X), ...mine, 'open.txt': 'typed meanwhile' };
      assert.deepEqual((await walkFiles(f.dir)).sort(), Object.keys(all).sort());
      assert.deepEqual(texts(await bytesOf(f.dir, all)), texts(all));
      assert.deepEqual([trash.asked, scm.branch, scm.link.last_pull_at, calls.infos], [[], way.from, undefined, []]);
      assert.equal(result, name.startsWith('Switch') ? undefined : name === 'Revert' ? 'moved' : false);
    });

    test(`${name}: with nothing changed meanwhile, or a file deleted, there is the one question as before`, async () => {
      const { f, questions } = await through(way, { mine: { 'mine.txt': 'mine' } });
      assert.equal(questions.length, 1);
      assert.ok(!(await walkFiles(f.dir)).includes('mine.txt'));
      let dir;
      const gone = await through({ ...way, go: (scm, c) => ((dir = scm.root), way.go(scm, c)) }, { mine: { 'mine.txt': 'mine' }, onQuestion: () => fs.rm(path.join(dir, 'mine.txt')) });
      assert.equal(gone.questions.length, 1);
    });
  }

  test("Your site's Pull with pictures left out of the download: an SVG edited meanwhile is left alone, so it is not asked about", async () => {
    config.set('includeAssetsOnDownload', false);
    const { f, questions } = await through(WAYS["Your site's Pull"], { onRead: ({ name, put }) => (name === 'archive' ? put('logo.svg', '<svg>edited</svg>') : undefined) });
    assert.deepEqual([questions, await read(f, 'logo.svg')], [[], '<svg>edited</svg>']);
  });

  test("Your site's Pull: a picture edited while the second question is open goes to the trash too", async () => {
    const { questions, trash } = await through({ ...WAYS["Your site's Pull"], here: { ...X, 'src/a.png': bin('live') } }, {
      mine: { 'mine.txt': 'mine' },
      onQuestion: ({ n, put }) => (n === 1 ? put('open.txt', 'typed meanwhile') : put('src/a.png', bin('edited at the second'))),
    });
    assert.equal(questions.length, 2);
    assert.equal(trash.bytes['src/a.png'], '\0edited at the second');
  });

  test('Go back when the changes could not be counted: what is edited after that is still asked about', async () => {
    const f = await folder({ 'index.html': 'edited before' }, { branch: 'feat/x', last_tree_etag: 'e1' });
    const plan = { files: { changed: 1, removed: 0, added_back: 0 }, entries: [], pages: [], hidden: 0 };
    const c = fakeHiveku({
      trees: { 'feat/x': { 'index.html': 'home' } },
      extra: {
        project_vcs_rollback: async (args) => {
          if (args.dry_run !== false) return { data: { ...DRY, branch: 'feat/x', changes: plan } };
          c.callToolJson = ask;
          await fs.writeFile(path.join(f.dir, 'index.html'), 'edited after');
          return APPLIED('feat/x');
        },
      },
    });
    const ask = c.callToolJson;
    c.callToolJson = async (name, args) => {
      if (name === 'project_vcs_checkout') throw new Error('Hiveku did not answer');
      return ask(name, args);
    };
    answers({ warning: (_m, _o, ...buttons) => (buttons[0] === 'Go on' ? undefined : buttons[0]) });
    assert.equal(await goBack(scmFor(f, c), c), 'applied');
    assert.match(calls.warnings[0][1].detail, /could not be counted/);
    assert.match(calls.warnings[1][1].detail, /counted: index\.html\. /);
    assert.equal(await read(f, 'index.html'), 'edited after');
  });

  // What a question counted is the command's own, and one command at a time changes the folder.
  /** `then` once, while `name` has its files on the way: the archive, or the branch's second read (the first is the count's). */
  const whileOnTheWay = (name, then) => {
    let reads = 0;
    return async (on) => {
      if (name === "Your site's Pull" ? on.name !== 'archive' : on.name !== 'project_vcs_checkout') return;
      if (++reads === (name === "Your site's Pull" ? 1 : 2)) await then(on);
    };
  };
  const busy = (what) => `${what} did nothing: Pull is still running in this folder. Try again when it has finished.`;
  for (const name of ["Your site's Pull", "a branch's Pull"]) {
    test(`${name} pressed again while it runs: the second does nothing and says so, and a no to the first keeps the edit`, async () => {
      let second;
      const { f, questions, result } = await through(WAYS[name], {
        onRead: whileOnTheWay(name, async ({ put, scm, c }) => {
          await put('notes.txt', 'typed meanwhile');
          second = await pull(scm, c);
        }),
        answer: () => false,
      });
      assert.equal(await read(f, 'notes.txt'), 'typed meanwhile');
      assert.deepEqual([second, result], [false, false]);
      assert.deepEqual(calls.warnings, [[busy('Pull')]]);
      assert.deepEqual(questions.map((q) => q.message), ['1 file in this folder changed in the meantime. Go on?']);
      assert.match(questions[0].detail, /counted: notes\.txt\. /);
    });

    test(`${name}: a refresh that Hiveku does not answer while it runs does not stand for its question`, async () => {
      const { f, questions } = await through(WAYS[name], {
        onRead: whileOnTheWay(name, async ({ put, scm, c }) => {
          await put('notes.txt', 'typed meanwhile');
          c.on(scm.branch === 'main' ? 'project_files_status' : 'project_vcs_checkout', new Error('Hiveku did not answer'));
          await assert.rejects(scm.refresh(), /did not answer/);
        }),
        answer: () => false,
      });
      assert.equal(await read(f, 'notes.txt'), 'typed meanwhile');
      assert.equal(questions.length, 1);
    });
  }

  test('Go back keeps the count of its question while Hiveku goes back, whatever a refresh does then', async () => {
    for (const branch of ['feat/x', 'main']) {
      const run = {
        from: branch,
        go: (scm, c) => {
          c.on('project_vcs_rollback', async (args) => {
            if (args.dry_run !== false) return { data: { ...DRY, branch, live_fingerprint: 'f'.repeat(64), changes: { files: { changed: 1, removed: 0, added_back: 0 }, entries: [], pages: [], hidden: 0 } } };
            await fs.writeFile(path.join(scm.root, 'notes.txt'), 'typed meanwhile');
            const ask = c.callToolJson;
            c.callToolJson = async () => {
              throw new Error('Hiveku did not answer');
            };
            await assert.rejects(scm.refresh(), /did not answer/);
            c.callToolJson = ask;
            return APPLIED(branch);
          });
          return goBack(scm, c, { ...TARGET, branch_name: branch });
        },
      };
      const { f, questions, result } = await through(run, { answer: (n) => n === 1 });
      assert.equal(questions.length, 2, branch);
      assert.match(questions[1].detail, /counted: notes\.txt\. /);
      assert.deepEqual([await read(f, 'notes.txt'), result], ['typed meanwhile', 'applied']);
    }
  });

  for (const name of ["Your site's Pull", 'Switch back to Your site']) {
    test(`${name}: a text file that Hiveku has too, edited while the files are written, is left alone`, async () => {
      const go = (scm, c) => {
        beforeWrite('index.html', () => realFs.writeFile(path.join(scm.root, 'notes.txt'), 'edited now'));
        return WAYS[name].go(scm, c);
      };
      const { f } = await through({ ...WAYS[name], go }, { mine: { 'index.html': 'edited here', 'notes.txt': 'older notes' } });
      assert.equal(await read(f, 'notes.txt'), 'edited now');
      assert.ok(calls.warnings.some((w) => w[0] === leftAloneSentence(['notes.txt'])), JSON.stringify(calls.warnings));
    });
  }

  test('while a Pull runs, every other command that writes this folder or sends it does nothing, also from a folder that was loaded again', async () => {
    const COMMANDS = {
      Push: [(scm) => scm.push(), false],
      'Save a version': [(scm) => scm.commit(), false],
      Switch: [(scm) => scm.switchBranch('feat/y'), undefined],
      Discard: [(scm) => scm.discardFile('notes.txt'), undefined],
      'Writing the conflict markers': [(scm) => scm.writeFiles({ 'notes.txt': '<<<<<<<' }), false],
      Revert: [(scm, c) => revertBranchTo(contextFor(scm, c), TARGET), 'cancelled'],
      'Go back': [(scm, c) => goBack(scm, c), 'cancelled'],
      'Go back ': [(scm, c) => restoreYourSite(contextFor(scm, c), TARGET, 'c1'), 'cancelled'],
    };
    const answered = {};
    const { f, scm, c } = await through(WAYS["a branch's Pull"], {
      mine: { 'notes.txt': 'mine' },
      onRead: whileOnTheWay("a branch's Pull", async (on) => {
        const again = scmFor({ dir: on.scm.root, link: on.scm.link }, on.c);
        const asked = on.c.seen.length;
        for (const [what, [run]] of Object.entries(COMMANDS)) answered[what] = await run(what === 'Push' ? again : on.scm, on.c);
        assert.equal(on.c.seen.length, asked, 'nothing was asked of Hiveku, so nothing was sent');
        assert.equal(await fs.readFile(path.join(on.scm.root, 'notes.txt'), 'utf8'), 'mine');
      }),
    });
    assert.deepEqual(answered, Object.fromEntries(Object.entries(COMMANDS).map(([what, [, nothing]]) => [what, nothing])));
    assert.deepEqual(calls.warnings.map((w) => w[0]), Object.keys(COMMANDS).map((what) => busy(what.trim())));
    assert.ok(log.lines.includes('[busy] Push did nothing: Pull is still running in this folder'));
    assert.equal(await read(f, 'notes.txt'), 'notes', 'the Pull itself went through');
    // It has let go of the folder.
    await fs.writeFile(path.join(f.dir, 'index.html'), 'edited after');
    assert.equal(await scm.push(), true);
    assert.deepEqual(c.sent(), [['index.html']]);
  });

  test('a command that fails lets go of the folder', async () => {
    const f = await folder({ 'index.html': 'home' }, { branch: 'feat/x', last_tree_etag: 'e1' });
    const c = fakeHiveku({ trees: { 'feat/x': { 'index.html': 'home' } } });
    const scm = scmFor(f, c);
    const ask = c.callToolJson;
    c.callToolJson = async () => {
      throw new Error('Hiveku did not answer');
    };
    await assert.rejects(pull(scm, c), /did not answer/);
    c.callToolJson = ask;
    assert.equal(await pull(scm, c), true);
  });

  test('Pull first, in the question of a Push and of a version, pulls once that command has let go', async () => {
    const run = vscodeStub.commands.executeCommand;
    try {
      for (const command of ['push', 'commit']) {
        const f = await folder({ 'index.html': 'edited here' }, { branch: 'feat/x', last_tree_etag: 'e-older' });
        const c = fakeHiveku({ trees: { 'feat/x': { 'index.html': 'saved by a teammate' } } });
        const scm = scmFor(f, c);
        answers({ warning: (_m, _o, ...buttons) => buttons.find((b) => ['Pull first', 'Pull anyway'].includes(b)) });
        const pulled = [];
        vscodeStub.commands.executeCommand = async (id, on) => void pulled.push(id, await pull(on, c));
        scm.sc.inputBox.value = 'Updated the home page';
        assert.equal(await scm[command](), false);
        assert.deepEqual(pulled, ['hiveku.pull', true], command);
        assert.equal(await read(f, 'index.html'), 'saved by a teammate');
      }
    } finally {
      vscodeStub.commands.executeCommand = run;
    }
  });

  // Point 4: between the last look and a file's own turn.
  for (const [name, way] of Object.entries(WAYS)) {
    test(`${name}: a file that changes while the files are written is left alone, and named`, async () => {
      const mine = { 'index.html': 'edited here', 'mine.txt': 'mine', 'src/b.png': bin('mine') };
      let changed = false;
      const run = {
        ...way,
        go: (scm, c) => {
          // The home page comes first in every download here.
          beforeWrite('index.html', async () => {
            if (changed) return;
            changed = true;
            for (const [rel, text] of [['src/a.png', bin('edited now')], ['mine.txt', 'edited now'], ['src/b.png', bin('edited now')]]) await realFs.writeFile(path.join(scm.root, rel), text);
          });
          return way.go(scm, c);
        },
      };
      const { f, questions, trash } = await through(run, { mine });
      assert.ok(changed);
      assert.equal(questions.length, 1, 'no question can come any more');
      assert.deepEqual([await read(f, 'src/a.png'), await read(f, 'mine.txt'), await read(f, 'src/b.png')], ['\0edited now', 'edited now', '\0edited now']);
      assert.deepEqual(trash.asked, []);
      const [said] = calls.warnings.filter((w) => /while Hiveku's files were being written/.test(w[0]));
      assert.match(said[0], /^3 files changed in this folder while Hiveku's files were being written, so they were left as they are: /);
      for (const p of ['src/a.png', 'mine.txt', 'src/b.png']) assert.ok(log.lines.includes(`[${name.startsWith('Switch') ? 'switch' : 'pull'}] left your ${p} alone: it changed while Hiveku's files were being written`), log.lines.join('\n'));
    });
  }

  test('the words name five files at most, and say where one goes', () => {
    const { message, detail } = changedSinceQuestion(['a', 'b', 'c', 'd', 'e', 'f', 'g'], 'trash');
    assert.equal(message, '7 files in this folder changed in the meantime. Go on?');
    assert.equal(detail, "Edited or added after the changes were counted: a, b, c, d, e and 2 more. If you go on, each is replaced with Hiveku's copy, or goes to the trash if it is not in the download. Cancel to leave them as they are.");
  });
});

// ── Whole files or none ──────────────────────────────────────────────

/** What a Push and a version say first when this folder did not become a copy of what Hiveku has. */
const NOT_WHOLE = "This folder was not a whole copy of Hiveku's after the last Pull, Switch, Revert or Go back: some files here are other copies, are missing, or are not on Hiveku.";

describe('a file that cannot be written whole', () => {
  const BIG = bin('p'.repeat(5000));
  const THEIRS = { 'index.html': 'new home', 'notes.txt': 'new notes', 'src/a.png': BIG, 'src/last.txt': 'last' };
  const HERE = { 'index.html': 'home', 'notes.txt': 'notes', 'src/a.png': bin('mine') };
  const WAYS = {
    "Your site's Pull": { from: 'main', go: pull },
    "a branch's Pull": { from: 'feat/y', go: pull },
    Revert: { from: 'feat/y', go: (scm, c) => revertTo(scm, c, THEIRS) },
    'Switch from Your site': { from: 'main', to: 'feat/y', go: (scm) => scm.switchBranch('feat/y') },
    'Switch back to Your site': { from: 'feat/x', to: 'main', go: (scm) => scm.switchBranch('main') },
  };
  const NOT_WRITTEN = (what) => `1 file could not be written, so it is not Hiveku's copy: ${what}. The rest was written. Put that right and pull again.`;
  const HELD = 'it is write-protected, or another program has it open';

  /** `way` from a folder with `here` in it, to `theirs`. `ready(f)` runs just before. `error`: what it threw. */
  async function run(way, { here = HERE, theirs = THEIRS, ready } = {}) {
    const f = await folder(here, { branch: way.from, ...(way.from === 'main' ? {} : { last_tree_etag: 'e1' }) });
    const onHiveku = { main: { 'index.html': 'home' }, 'feat/x': { 'index.html': 'home' }, [way.to ?? way.from]: theirs };
    const c = fakeHiveku({ trees: onHiveku, extra: snapshotTools });
    // By hand: packed from a folder, two names that differ in letter case would be one file.
    serveArchive(archiveOf(Object.entries(theirs).map(([p, b]) => [{ path: p, type: 'File' }, b])));
    const scm = scmFor(f, c);
    answers({ warning: (_m, _o, ...buttons) => buttons[0] });
    const trash = watchTrash(f.dir);
    await ready?.(f);
    let error;
    const result = await way.go(scm, c).catch((e) => void (error = e));
    Object.assign(fs, realFs);
    return { f, c, scm, trash, error, result };
  }
  /** Each file whole: this folder's or Hiveku's. */
  async function assertWhole(dir, wanted) {
    assert.deepEqual((await walkFiles(dir)).sort(), Object.keys(wanted).sort());
    for (const [p, bytes] of Object.entries(wanted)) assert.ok(Buffer.from(bytes).equals(await fs.readFile(path.join(dir, p))), `${p} is not whole`);
    assert.deepEqual((await fs.readdir(path.join(dir, '.hiveku'))).filter((n) => n.startsWith('incoming-')), [], 'nothing is left beside the site');
  }

  for (const [name, way] of Object.entries(WAYS)) {
    test(`${name} on a full disk: it fails, nothing here changed or went to the trash, and no half file is sent`, async () => {
      const { f, c, scm, trash, error } = await run(way, { ready: ({ dir }) => fullDisk(dir, 3000) });
      assert.match(error?.message ?? 'it did not fail', /^The download could not be saved on this computer, so none of its files were put into this folder: ENOSPC/);
      await assertWhole(f.dir, HERE);
      assert.deepEqual([trash.asked, calls.infos, scm.branch], [[], [], way.from]);
      calls.warnings.length = 0;
      answers({ warning: (_m, _o, ...buttons) => buttons.find((b) => b === 'Push anyway') ?? buttons[0] });
      await scm.push();
      // A Revert went through on Hiveku, and this folder did not follow: a Push says so first. After the others nothing is behind.
      const asked = calls.warnings.some((w) => w[0].startsWith(NOT_WHOLE));
      assert.equal(asked, name === 'Revert', calls.warnings.map((w) => w[0]).join('\n'));
      const sent = c.seen.filter((s) => s.name === 'project_files_bulk_save').flatMap((s) => s.args.files).find((x) => x.path === 'src/a.png');
      assert.equal(sent?.content, HERE['src/a.png'].toString('base64'), "a Push sends this folder's own picture, whole");
    });

    test(`${name} with a file another program has open: the rest comes, the file is named, and it does not read as done`, async () => {
      const { f, c, scm, error } = await run(way, { ready: () => heldOpen('notes.txt') });
      await assertWhole(f.dir, { ...THEIRS, 'notes.txt': 'notes' });
      const words = NOT_WRITTEN(`notes.txt (${HELD})`);
      if (name.startsWith('Switch')) {
        assert.equal(error, undefined);
        assert.deepEqual(calls.errors.map((e) => e[0]), [`Switched to branch "${way.to}", but not whole. ${words}`]);
      } else assert.equal(error?.message, `Not everything was pulled. ${words}`);
      assert.deepEqual(calls.infos.filter((m) => /Switched|Pulled/.test(m[0])), []);
      assert.ok(log.lines.some((l) => l.endsWith(`not written: notes.txt (${HELD})`)), log.lines.join('\n'));
      // This folder's old file is no change of this person's, so a Push asks first.
      calls.warnings.length = 0;
      answers();
      assert.equal(await scm.push(), false);
      assert.equal(calls.warnings[0]?.[0], `${NOT_WHOLE} Pushing now puts what is here in place of Hiveku's.`);
      assert.deepEqual(c.sent(), []);
      // And that file alone is the one in question, not the ones that came.
      const { behind, conflict } = scm.branch === 'main' ? await scm.remoteStatus() : { behind: [], conflict: ['notes.txt'] };
      assert.deepEqual([behind, conflict], [[], ['notes.txt']]);
    });
  }

  test("a picture that could not be written on Your site: neither its older copy nor its absence is sent without a question", async () => {
    const words = `${NOT_WHOLE} Pushing now puts what is here in place of Hiveku's.`;
    const theirs = { 'index.html': 'new home', 'src/a.png': bin('theirs') };
    for (const [name, here] of [
      // The branch's own copy is no work of anyone's here, so a Switch writes over it without a word.
      ['Switch back to Your site', { 'index.html': 'home', 'src/a.png': bin('as on x') }],
      ["Your site's Pull", { 'index.html': 'home' }],
    ]) {
      resetCalls();
      const f = await folder(here, WAYS[name].from === 'main' ? {} : { branch: 'feat/x', last_tree_etag: 'e1' });
      const c = fakeHiveku({ trees: { main: theirs, 'feat/x': here }, extra: snapshotTools });
      await serveSnapshot(theirs);
      const scm = scmFor(f, c);
      answers({ warning: (_m, _o, ...buttons) => buttons[0] });
      heldOpen('src/a.png');
      await WAYS[name].go(scm, c).catch(() => undefined);
      Object.assign(fs, realFs);
      calls.warnings.length = 0;
      answers();
      scm.sc.inputBox.value = 'Updated the home page';
      await fs.writeFile(path.join(f.dir, 'index.html'), 'edited here');
      assert.deepEqual([await scm.push(), await scm.commit()], [false, false], name);
      assert.deepEqual(calls.warnings.map((w) => w[0]), [words, words.replace('Pushing', 'Saving a version')], name);
      assert.deepEqual(c.seen.filter((s) => ['project_files_bulk_save', 'project_vcs_commit', 'project_file_delete'].includes(s.name)), []);
      // A Pull that goes through settles it, and so does a Push that sends everything all the same.
      const settle = { 'Switch back to Your site': () => scm.push(), "Your site's Pull": () => pull(scm, c) }[name];
      answers({ warning: (_m, _o, ...buttons) => buttons.find((b) => ['Push anyway', 'Pull anyway', 'Upload and delete'].includes(b)) });
      assert.equal(await settle(), true, name);
      calls.warnings.length = 0;
      await fs.writeFile(path.join(f.dir, 'index.html'), 'edited again');
      assert.equal(await scm.push(), true);
      assert.deepEqual(calls.warnings, [], name);
    }
  });

  test('a write-protected file keeps its text and is named, on Your site and on a branch', { skip: process.getuid?.() === 0 && 'root may write every file' }, async () => {
    for (const name of ["Your site's Pull", "a branch's Pull"]) {
      const { f, error } = await run(WAYS[name], { ready: ({ dir }) => fs.chmod(path.join(dir, 'notes.txt'), 0o444) });
      assert.equal(error?.message, `Not everything was pulled. ${NOT_WRITTEN(`notes.txt (${HELD})`)}`);
      await assertWhole(f.dir, { ...THEIRS, 'notes.txt': 'notes' });
      await fs.chmod(path.join(f.dir, 'notes.txt'), 0o644);
    }
  });

  test("a folder of a file's name: with a file this folder keeps in it, it stays and is named; with nothing else in it, it goes", async () => {
    const theirs = { ...THEIRS, docs: 'a file now' };
    for (const name of ["Your site's Pull", "a branch's Pull"]) {
      const kept = await run(WAYS[name], { here: { ...HERE, 'docs/.env.local': 'MINE=1' }, theirs });
      assert.equal(kept.error?.message, `Not everything was pulled. ${NOT_WRITTEN('docs (a folder with files in it has that name here)')}`);
      assert.equal(await fs.readFile(path.join(kept.f.dir, 'docs/.env.local'), 'utf8'), 'MINE=1');
      const free = await run(WAYS[name], { here: { ...HERE, 'docs/deep/old.md': 'old' }, theirs });
      assert.equal(free.error, undefined);
      await assertWhole(free.f.dir, theirs);
      assert.deepEqual(free.trash.asked.includes('docs/deep/old.md'), name === "Your site's Pull");
    }
  });

  test('a folder of many new files: the disk is asked a few times for each, not once for each two of them', async () => {
    const theirs = { ...THEIRS, ...Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`public/img/p${i}.png`, bin(`picture ${i}`)])) };
    const was = diskProbe.fs;
    let looks = 0;
    diskProbe.fs = {
      readdirSync: (dir) => was.readdirSync(dir),
      lstatSync: (p, o) => {
        looks++;
        return was.lstatSync(p, o);
      },
    };
    try {
      for (const [name, way] of Object.entries(WAYS)) {
        if (name === 'Revert') continue; // Its files are always THEIRS; it writes them as a branch's Pull does.
        looks = 0;
        const { f, error } = await run(way, { here: { ...HERE, 'public/img/old.png': bin('old') }, theirs });
        assert.equal(error, undefined);
        await assertWhole(f.dir, theirs);
        // By the square it would be over 5,000 on top.
        assert.ok(looks < 100 * 20, `${name}: ${looks} looks at the disk for 100 files`);
      }
    } finally {
      diskProbe.fs = was;
    }
  });

  test('where Hiveku has a folder of its name, a file goes to the trash, never for good', async () => {
    const theirs = { ...THEIRS, 'docs/a.md': 'a' };
    for (const docs of [Buffer.from('my docs'), bin('my docs')]) {
      for (const name of ["Your site's Pull", "a branch's Pull", 'Switch from Your site']) {
        resetCalls();
        const { f, trash, error } = await run(WAYS[name], { here: { ...HERE, docs }, theirs });
        assert.equal(error, undefined);
        assert.equal(trash.bytes.docs, docs.toString('utf8'), name);
        await assertWhole(f.dir, theirs);
        assert.match(calls.infos[0][0], /1 file that is not in the download went to the trash\.$/, name);
      }
    }
  });

  test('and one that cannot go there stays, tried once, and what could not be written is named', async () => {
    for (const name of ["Your site's Pull", "a branch's Pull"]) {
      let trash;
      const { f, error } = await run(WAYS[name], { here: { ...HERE, docs: 'my docs' }, theirs: { ...THEIRS, 'docs/a.md': 'a' }, ready: ({ dir }) => void (trash = watchTrash(dir, { refuses: (rel) => rel === 'docs' })) });
      assert.equal(error?.message, `Not everything was pulled. ${NOT_WRITTEN('docs/a.md (docs is a file here)')}`);
      assert.deepEqual(trash.asked.filter((p) => p === 'docs'), ['docs']);
      assert.equal(await fs.readFile(path.join(f.dir, 'docs'), 'utf8'), 'my docs');
    }
  });

  test('a disk that fails after a picture went to the trash: the message still says where it went', async () => {
    for (const name of ["Your site's Pull", "a branch's Pull", 'Switch from Your site']) {
      resetCalls();
      const fails = async () => {
        fs.lstat = async () => {
          throw Object.assign(new Error('EIO: i/o error, lstat'), { code: 'EIO' });
        };
      };
      const { error } = await run(WAYS[name], { here: { ...HERE, 'mine.txt': 'mine' }, ready: ({ dir }) => void watchTrash(dir, { then: fails }) });
      assert.match(error?.message ?? 'it did not fail', /EIO/);
      const told = calls.warnings.filter((w) => !w[1]?.modal).map((w) => w[0]);
      assert.deepEqual(told, ["1 picture that was different here went to the trash. Hiveku's copy could not be written: pull again, or take yours back out of the trash."], name);
    }
  });

  test('a download with a damaged entry in it moves nothing and writes nothing', async () => {
    const whole = gunzipSync(archiveOf(Object.entries(THEIRS).map(([p, bytes]) => [{ path: p, type: 'File' }, bytes])));
    // The second entry's name, so that its checksum is wrong: tar warns about it, and goes on with the third.
    whole[1024] ^= 1;
    const { f, trash, error } = await run(WAYS["Your site's Pull"], { ready: () => serveArchive(gzipSync(whole)) });
    assert.match(error?.message ?? 'it did not fail', /^Download failed: the archive is damaged/);
    await assertWhole(f.dir, HERE);
    assert.deepEqual(trash.asked, []);
  });

  test('the first download fails too, and names the file or says the disk is full', async () => {
    const first = async (ready) => {
      const f = await folder({});
      await serveSnapshot(THEIRS);
      ready(f.dir);
      await assert.rejects(downloadAndExtract('https://snapshots.test/p1.tar.gz', f.dir), (e) => void (f.error = e.message) ?? true);
      Object.assign(fs, realFs);
      return f;
    };
    const held = await first(() => heldOpen('notes.txt'));
    assert.equal(held.error, NOT_WRITTEN(`notes.txt (${HELD})`));
    const { 'notes.txt': _held, ...others } = THEIRS;
    await assertWhole(held.dir, others);
    const full = await first((dir) => fullDisk(dir, 3000));
    assert.match(full.error, /^The download could not be saved on this computer/);
    await assertWhole(full.dir, {});
  });

  describe('on a disk that folds names', () => {
    useFoldingDisk();
    const NEW = {
      'two folders of Hiveku\'s that are one here': { 'Img/a.txt': 'a', 'img/b.txt': 'b', 'Img/c.png': bin('c'), 'img/d.png': bin('d') },
      'two names for one file': { 'new/pic.png': bin('one'), 'new/Pic.png': bin('two') },
    };
    for (const [what, files] of Object.entries(NEW)) {
      test(`${what}, and new: what Hiveku has comes, and none of it goes to the trash`, async () => {
        const theirs = { ...THEIRS, ...files };
        const came = async (dir, name) => {
          const { 'new/pic.png': _one, 'new/Pic.png': _two, ...wanted } = files;
          // By the name the disk opens for it: on the made-up one the real disk does not know the other spelling.
          const disk = new DiskProbe(dir);
          for (const [p, bytes] of Object.entries(wanted)) assert.deepEqual(await fs.readFile(path.join(dir, disk.onDisk(p))).catch((e) => e.code), Buffer.from(bytes), `${name}: ${p}`);
          if (!files['new/Pic.png'] || !(SIMULATED || (await realDiskFolds(dir)))) return;
          // The one that came first, whole: with the other one's content the next Push would send that by this name.
          const [stands, ...more] = await fs.readdir(path.join(dir, 'new'));
          assert.deepEqual([more, await fs.readFile(path.join(dir, 'new', stands))], [[], files[`new/${stands}`]], `${name}: one file for the two names`);
        };
        for (const [name, way] of Object.entries(WAYS)) {
          if (name === 'Revert') continue; // Its files are always THEIRS; it writes them as a branch's Pull does.
          const { f, trash, error } = await run(way, { theirs });
          assert.equal(error, undefined, name);
          await came(f.dir, name);
          assert.deepEqual(trash.asked.filter((p) => /^(img|new)\//i.test(p)), [], name);
        }
        const f = await folder({});
        serveArchive(archiveOf(Object.entries(theirs).map(([p, b]) => [{ path: p, type: 'File' }, b])));
        await downloadAndExtract('https://snapshots.test/p1.tar.gz', f.dir);
        await came(f.dir, 'the first download');
      });
    }
  });

  test('Discard on a full disk leaves the file as it is', async () => {
    const f = await folder({ 'notes.txt': 'edited here' }, { branch: 'feat/x', last_tree_etag: 'e1' });
    const c = fakeHiveku({ trees: { 'feat/x': { 'notes.txt': 'n'.repeat(5000) } }, extra: { project_file_get: { data: { file_content: 'n'.repeat(5000), encoding: 'utf-8' } } } });
    const scm = scmFor(f, c);
    answers({ warning: (_m, _o, ...buttons) => buttons[0] });
    await scm.refresh();
    fullDisk(f.dir, 3000);
    await assert.rejects(scm.discardFile('notes.txt'), /ENOSPC/);
    await assertWhole(f.dir, { 'notes.txt': 'edited here' });
  });

  test('a file keeps its rights', { skip: process.platform === 'win32' && 'Windows has no such rights' }, async () => {
    const { f } = await run(WAYS["a branch's Pull"], { ready: ({ dir }) => fs.chmod(path.join(dir, 'notes.txt'), 0o755) });
    assert.equal((await fs.stat(path.join(f.dir, 'notes.txt'))).mode & 0o777, 0o755);
  });

  // VS Code is closed, or crashes, while the files are put in place.
  const THIS = `${process.platform}:${os.hostname()}`;
  const GONE = spawnSync(process.execPath, ['-e', '']).pid;
  const incomingIn = async (dir) => (await fs.readdir(path.join(dir, '.hiveku'))).filter((n) => n.startsWith('incoming-'));
  /** The folder as `way` left it when its window was gone right before notes.txt, the second of four files. */
  async function cutShort(way) {
    const left = await folder({});
    let cut = false;
    const { c, scm } = await run(way, {
      ready: ({ dir }) =>
        beforeWrite('notes.txt', async () => {
          if (cut) return;
          cut = true;
          const link = await fs.readFile(path.join(dir, '.hiveku/project.json'), 'utf8');
          await fs.cp(dir, left.dir, { recursive: true });
          left.link = JSON.parse(link);
        }),
    });
    assert.ok(cut);
    resetCalls();
    log.lines.length = 0;
    const [incoming] = await incomingIn(left.dir);
    const owner = path.join(left.dir, '.hiveku', incoming, 'owner.json');
    assert.deepEqual(JSON.parse(await fs.readFile(owner, 'utf8')), { pid: process.pid, on: THIS });
    await fs.writeFile(owner, JSON.stringify({ pid: GONE, on: THIS }));
    // Hiveku as it was then.
    if (!way.to) c.state.trees.set(way.from, new Map(Object.entries(THEIRS)));
    void scm;
    return { left, c, again: scmFor(left, c) };
  }
  const HALF =
    "Hiveku's files were being written into this folder, and that stopped before the end, for example because VS Code was closed. " +
    "1 of 4 files are Hiveku's copies now: index.html. The others are missing or as they were before: notes.txt, src/a.png, src/last.txt.";

  for (const [name, finish] of [
    ["Your site's Pull", 'Pull again to finish it.'],
    ["a branch's Pull", 'Pull again to finish it.'],
    ['Switch back to Your site', 'The new ones are from "main". Switch to "main" again to finish it, or pull to get "feat/x" back whole.'],
  ]) {
    test(`${name} cut short by a closed window: it is told what is new and what is not, no Push sends it, and a Pull finishes it`, async () => {
      const { left, c, again } = await cutShort(WAYS[name]);
      const listed = await walkFiles(left.dir);
      assert.deepEqual(listed.sort(), ['index.html', 'notes.txt', 'src/a.png'], 'nothing of what lies beside the site is a file of it');
      await again.refresh();
      assert.deepEqual([...again.getStatuses().keys()].filter((p) => p.includes('incoming') || p.includes('.hiveku')), []);

      await again.tellUnfinished();
      assert.deepEqual(calls.warnings.map((w) => w[0]), [`${HALF} ${finish}`]);
      assert.deepEqual(await incomingIn(left.dir), [], 'removed');
      assert.deepEqual(trashedIn(left.dir), [], 'for good: it held only what was downloaded');

      calls.warnings.length = 0;
      again.sc.inputBox.value = 'Updated the home page';
      answers();
      assert.deepEqual([await again.push(), await again.commit()], [false, false]);
      assert.deepEqual(calls.warnings.map((w) => [w[0], w[1].detail, w[2]]), Array(2).fill(['Nothing was sent: this folder holds an unfinished download.', `${HALF} ${finish}`, 'Pull first']));
      assert.deepEqual(c.seen.filter((s) => ['project_files_bulk_save', 'project_vcs_commit', 'project_file_delete'].includes(s.name)), []);

      calls.warnings.length = 0;
      answers({ warning: (_m, _o, ...buttons) => buttons[0] });
      assert.equal(await pull(again, c), true);
      const counted = {
        "Your site's Pull": "2 local changes in this folder: 1 edited file is replaced with Hiveku's copy and 1 file you deleted comes back. Copy the files you edited somewhere else first to keep them. Pictures and other files that are not text are not counted.",
        "a branch's Pull": "3 local changes in this folder: 2 edited files are replaced with Hiveku's copy and 1 file you deleted comes back. Copy the files you edited somewhere else first to keep them.",
        'Switch back to Your site': "3 local changes in this folder: 1 edited file is replaced with Hiveku's copy and 2 files that are only here are deleted for good. Copy the files you edited somewhere else first to keep them.",
      };
      assert.equal(calls.warnings[0][1].detail, `${HALF} So some of the changes counted here are not your own.\n\n${counted[name]}`);
      await assertWhole(left.dir, name.startsWith('Switch') ? { 'index.html': 'home' } : THEIRS);
      calls.warnings.length = calls.infos.length = 0;
      assert.equal(await again.push(), false);
      assert.match(calls.infos[0]?.[0] ?? JSON.stringify(calls.warnings), /^Nothing to push/);
    });
  }

  test('a folder that is opened again after that says so', async () => {
    const { left, c } = await cutShort(WAYS["a branch's Pull"]);
    const scm = await HivekuScm.tryLoad(vscodeStub.Uri.file(left.dir), async () => c, log);
    made.push(scm);
    for (let i = 0; calls.warnings.length === 0 && i < 500; i++) await new Promise((r) => setTimeout(r, 4));
    assert.deepEqual(calls.warnings.map((w) => w[0]), [`${HALF} Pull again to finish it.`]);
    assert.ok(log.lines.includes("[unfinished] from feat/y. Hiveku's copies now: index.html. Missing or as before: notes.txt, src/a.png, src/last.txt"), log.lines.join('\n'));
  });

  test('a disk that fails in the middle leaves the same mark, and a window closed before the first file leaves none', async () => {
    const failed = await run(WAYS["a branch's Pull"], {
      here: { ...HERE, 'mine.txt': 'mine' },
      ready: ({ dir }) =>
        void watchTrash(dir, {
          then: async () => {
            fs.lstat = async () => {
              throw new Error('EIO');
            };
          },
        }),
    });
    assert.match(failed.error?.message ?? 'it did not fail', /EIO/);
    assert.equal((await readUnfinished(failed.f.dir)).others.includes('src/a.png'), true);
    const f = await folder(HERE);
    const early = path.join(f.dir, '.hiveku/incoming-7a1d9c34-1b2e-4f60-8c77-5d2e8f4b6a21');
    await fs.mkdir(early);
    await fs.writeFile(path.join(early, 'owner.json'), JSON.stringify({ pid: GONE, on: THIS }));
    await fs.writeFile(path.join(early, '0'), 'half');
    assert.equal(await readUnfinished(f.dir), null);
    await assertWhole(f.dir, HERE);
  });

  test("another window's download is never cleared while that window runs, and nothing else writes or sends the folder then", async () => {
    const { f, scm, c } = await run(WAYS["a branch's Pull"]);
    const theirs = path.join(f.dir, '.hiveku/incoming-0e6f1b52-6f0c-4a7e-9d55-2c1f3a7b9e10');
    const owner = path.join(theirs, 'owner.json');
    await fs.mkdir(theirs);
    await fs.writeFile(path.join(theirs, '0'), 'half');
    const nothing = async (command, why) => {
      calls.warnings.length = 0;
      assert.equal(await command(), false, why);
      assert.deepEqual(calls.warnings.map((w) => w[0]), [`${command === push ? 'Push' : 'Pull'} did nothing: another window is putting Hiveku's files into this folder. Try again when it has finished.`], why);
      assert.deepEqual(await incomingIn(f.dir), ['incoming-0e6f1b52-6f0c-4a7e-9d55-2c1f3a7b9e10'], why);
    };
    const [push, pulls] = [() => scm.push(), () => pull(scm, c)];
    await nothing(pulls, 'it has just begun, and has not said who it is');
    await fs.writeFile(owner, JSON.stringify({ pid: process.ppid, on: THIS }));
    await nothing(pulls, 'its process runs');
    await nothing(push, 'its process runs');
    await fs.writeFile(owner, JSON.stringify({ pid: GONE, on: 'linux:another-computer' }));
    await nothing(pulls, 'process numbers of another computer say nothing here');
    // Its process number may be someone else's after a restart: it is gone when it has not said for ten minutes that it runs.
    await fs.writeFile(owner, JSON.stringify({ pid: process.ppid, on: THIS }));
    const long = new Date(Date.now() - 11 * 60 * 1000);
    await fs.utimes(owner, long, long);
    calls.warnings.length = 0;
    assert.equal(await pull(scm, c), true);
    assert.deepEqual([await incomingIn(f.dir), calls.warnings], [[], []]);
  });

  test('a leftover whose time lies ahead, since the clock was set back, does not hold the folder until then', async () => {
    const { f, scm, c } = await run(WAYS["a branch's Pull"]);
    const owner = path.join(f.dir, '.hiveku/incoming-0e6f1b52-6f0c-4a7e-9d55-2c1f3a7b9e10/owner.json');
    await fs.mkdir(path.dirname(owner));
    await fs.writeFile(owner, JSON.stringify({ pid: GONE, on: 'linux:another-computer' }));
    const at = (ms) => fs.utimes(owner, new Date(Date.now() + ms), new Date(Date.now() + ms));
    await at(60 * 1000);
    assert.equal(await pull(scm, c), false, 'a minute ahead is only a clock that differs a little');
    await at(24 * 60 * 60 * 1000);
    assert.equal(await pull(scm, c), true);
    assert.deepEqual(await incomingIn(f.dir), []);
  });

  test("a folder of this person's own whose name begins the same way is never removed, and holds nothing up", async () => {
    const { f, scm, c } = await run(WAYS["a branch's Pull"]);
    const mine = ['incoming-photos', 'incoming-2026-12-24', 'my-incoming-0e6f1b52-6f0c-4a7e-9d55-2c1f3a7b9e10', 'incoming-0e6f1b52-6f0c-4a7e-9d55-2c1f3a7b9e10-old'].map((n) => path.join(f.dir, '.hiveku', n));
    const long = new Date(Date.now() - 60 * 60 * 1000);
    for (const [i, dir] of mine.entries()) {
      await fs.mkdir(dir);
      await fs.writeFile(path.join(dir, 'a.jpg'), 'mine');
      if (i > 0) await fs.utimes(dir, long, long);
    }
    assert.equal(await pull(scm, c), true);
    for (const dir of mine) assert.equal(await fs.readFile(path.join(dir, 'a.jpg'), 'utf8'), 'mine', dir);
  });

  test('a window says every half minute that it still runs', async (t) => {
    const f = await folder({});
    t.mock.timers.enable({ apis: ['setInterval'] });
    const incoming = await Incoming.open(f.dir);
    const [name] = await incomingIn(f.dir);
    const owner = path.join(f.dir, '.hiveku', name, 'owner.json');
    const long = new Date(Date.now() - 11 * 60 * 1000);
    await fs.utimes(owner, long, long);
    t.mock.timers.tick(30_000);
    let age = Infinity;
    for (let i = 0; age > 60_000 && i < 500; i++) {
      await new Promise((r) => setTimeout(r, 4));
      age = Date.now() - (await fs.stat(owner)).mtimeMs;
    }
    assert.ok(age < 60_000, `${age} ms old`);
    await incoming.close();
    assert.deepEqual(await incomingIn(f.dir), []);
  });

  test('the words when every file came, and only the removing was left', () => {
    assert.equal(
      unfinishedSentence({ branch: 'main', arrived: ['a'], others: [] }),
      "Hiveku's files were being written into this folder, and that stopped before the end, for example because VS Code was closed. Every file of the download is Hiveku's copy now, but files that Hiveku no longer has may still be here.",
    );
  });

  test('the words for one file, for many, and for files that changed meanwhile', () => {
    const many = new Map(['a', 'b', 'c', 'd', 'e', 'f'].map((p) => [p, 'the disk is full']));
    assert.equal(
      notWrittenSentence(many),
      "6 files could not be written, so they are not Hiveku's copies: a (the disk is full), b (the disk is full), c (the disk is full), d (the disk is full), e (the disk is full) and 1 more. The rest was written. Put that right and pull again.",
    );
    assert.equal(notWrittenSentence(new Map()), undefined);
    assert.equal(leftAloneSentence(['a.txt']), "1 file changed in this folder while Hiveku's files were being written, so it was left as it is: a.txt.");
  });
});

describe('after a command that left this folder different from what Hiveku has, the next Push and version ask first', () => {
  const H = { 'index.html': 'home', 'a.txt': 'a' };
  const P = 'public/img/p.png';
  const onX = (go) => ({ from: 'feat/x', go });
  const back = (to, removed) => ({
    project_vcs_rollback: (args) => (args.dry_run === false ? APPLIED(to) : { data: { ...DRY, changes: { files: { changed: 1, removed: removed.length, added_back: 0 }, entries: removed.map((p) => ({ status: 'removed', path: p })) } } }),
  });
  /** Once, right before the file `rel` is put in place. */
  const before1st = (rel, then) => (f) => {
    let done = false;
    beforeWrite(rel, async () => {
      if (done) return;
      done = true;
      await then(f);
    });
  };
  const put = (rel, bytes) => (f) => fs.writeFile(path.join(f.dir, rel), bytes);
  /** While the command runs, each tree comes without a.txt and still counts it. */
  const fewer = (c) => {
    c.fewer = true;
    const ask = c.callToolJson;
    c.callToolJson = async (name, args) => {
      const answer = await ask(name, args);
      if (c.fewer && name === 'project_vcs_checkout') answer.data.files = answer.data.files.filter((x) => x.path !== 'a.txt');
      return answer;
    };
  };
  const cannotRemove = (rel) => () => {
    fs.rm = async (p, o) => {
      if (String(p).split(path.sep).join('/').endsWith(`/${rel}`)) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      return realFs.rm(p, o);
    };
  };

  /**
   * `row.go` on a folder with `row.here`, where Hiveku has `row.main` (its download: `row.archive`) and `row.x`. Then index.html is
   * edited. `sent()`: what has gone to Hiveku since, of every way there is.
   */
  async function left(row) {
    resetCalls();
    const from = row.from ?? 'main';
    const f = await folder(row.here, { branch: from, ...(from === 'main' ? {} : { last_tree_etag: 'e1' }) });
    if (from === 'main') await writeBaseline(f.dir, Object.fromEntries(Object.entries(row.here).filter(([, b]) => !Buffer.isBuffer(b))));
    const sent = [];
    const c = fakeHiveku({
      trees: { main: row.main ?? H, 'feat/x': row.x ?? H },
      alsoLeftOut: [],
      ...(row.refuses ? { leftOutReason: (p) => (row.refuses(p) ? 'a made-up reason' : undefined) } : {}),
      extra: {
        ...snapshotAnswer(row.answer ?? {}),
        // As Hiveku's status answers: a text key file its download leaves out, and that was not sent, is named apart.
        project_files_status: (args) => {
          const { data } = statusAgainst(c.state.trees.get('main'), args.local);
          const apart = data.only_remote.filter((e) => e.path.endsWith('.pem'));
          return { data: { ...data, only_remote: data.only_remote.filter((e) => !apart.includes(e)), left_out_of_download: apart } };
        },
        assets_upload: (args) => (sent.push(args.file_path), { data: {} }),
        project_file_delete: (args) => {
          const answer = deleteOne(c.state, args);
          sent.push(`${answer.data.deleted ? 'deleted' : 'kept'} ${args.file_path}`);
          return answer;
        },
        ...row.extra,
      },
    });
    const ask = c.callToolJson;
    c.callToolJson = async (name, args) => {
      if (name === 'project_files_bulk_save') sent.push(...args.files.map((x) => x.path));
      if (name === 'project_vcs_commit') sent.push(...args.files.map((x) => x.path), ...args.deletedFiles.map((p) => `deleted ${p}`));
      const answer = await ask(name, args);
      if (row.oldServer && name === 'project_vcs_checkout') delete answer.data.working_tree_etag;
      return answer;
    };
    serveArchive(archiveOf(Object.entries(row.archive ?? row.main ?? H).map(([p, b]) => [{ path: p, type: 'File' }, b])));
    const scm = scmFor(f, c);
    answers({ warning: (m, o, ...buttons) => (o?.modal && !row.no?.test(m) ? buttons[0] : undefined) });
    watchTrash(f.dir, { refuses: () => row.noTrash === true });
    row.ready?.(f, c);
    await row.go(scm, c).catch((e) => log.appendLine(`it threw: ${e.message}`));
    Object.assign(fs, realFs);
    c.fewer = false;
    const told = [...calls.warnings, ...calls.infos].filter((m) => !m[1]?.modal).map((m) => m[0]);
    await put('index.html', 'edited later')(f);
    scm.sc.inputBox.value = 'Updated the home page';
    /** Every question of `command`, each answered by `yes`, or with a no. */
    const questions = async (command, yes = () => false) => {
      calls.warnings.length = calls.infos.length = sent.length = 0;
      answers({ warning: (_m, o, ...buttons) => (o?.modal ? buttons.find(yes) : undefined) });
      const done = await command();
      return { done, asked: calls.warnings.filter((w) => w[1]?.modal).map((w) => w[0]) };
    };
    return { f, c, scm, sent, told, questions };
  }

  /**
   * The asset store from now on: a picture keeps its folder's name as sent, on Your site too. Your site lists it. A branch's list
   * does not hold it. `refuses`: those it never takes.
   */
  const takesPictures = ({ c, sent }, tree, refuses = () => false) => {
    const onMain = tree === c.state.trees.get('main');
    c.on('assets_upload', (args) => {
      if (refuses(args.file_path)) throw takesNone('assets_upload', [args.file_path]);
      sent.push(args.file_path);
      const bytes = Buffer.from(args.content, 'base64');
      if (onMain) return { data: { file_path: args.file_path, asset_status: uploadOne(c.state, args.file_path, bytes) } };
      c.state.pictures.set(args.file_path, bytes);
      return { data: { file_path: args.file_path, asset_status: 'promoted' } };
    });
  };
  /** The names that `from` gives to `names`, sent beside what Hiveku has (`had`): Your site keeps its folders, but not for a picture. */
  const landsAt = (from, names, had) => names.map((p) => (from === 'main' && !/^public\/[^/]+\/.*\.png$/.test(p) ? storedOnYourSite(p, had) : p));

  const ONLY_X = { ...H, 'only-x.txt': 'x' };
  const PIC = (own, theirs) => ({ here: { ...H, 'src/p.png': bin(own) }, main: { ...H, 'src/p.png': bin(theirs) }, x: { ...H, 'src/p.png': bin(theirs) } });
  const ROWS = {
    "Your site's Pull, a text file edited while it wrote": { here: H, main: { 'index.html': 'home 2', 'a.txt': 'a 2' }, ready: before1st('index.html', put('a.txt', 'typed')), go: pull },
    "Your site's Pull, a picture edited while it wrote": { ...PIC('old', 'new'), main: { 'index.html': 'home 2', 'src/p.png': bin('new') }, ready: before1st('index.html', put('src/p.png', bin('mine'))), go: pull },
    "Your site's Pull with no trash, a picture Hiveku has other bytes for": { here: { ...H, [P]: bin('old') }, main: { ...H, [P]: bin('new') }, noTrash: true, go: pull },
    "Your site's Pull with no trash, a text file somebody deleted on Hiveku": { here: { ...H, 'gone.txt': 'g' }, noTrash: true, go: pull, says: /^1 file that is not in the download could not be removed and stayed as it is: gone\.txt\. Delete it yourself/ },
    "a branch's Pull, a text file edited while it wrote": { ...onX(pull), here: H, x: { 'index.html': 'home 2', 'a.txt': 'a 2' }, ready: before1st('index.html', put('a.txt', 'typed')) },
    "a branch's Pull with no trash, a picture of its own": { ...onX(pull), ...PIC('old', 'new'), noTrash: true },
    'the same on a server that sends no version of the branch with its files': { ...onX(pull), ...PIC('old', 'new'), noTrash: true, oldServer: true },
    "a branch's Pull with no trash, a picture the branch has none of": { ...onX(pull), here: { ...H, [P]: bin('old') }, noTrash: true },
    "a branch's Pull, a text file that cannot be removed": { ...onX(pull), here: { ...H, 'gone.txt': 'g' }, ready: cannotRemove('gone.txt'), says: /^1 file that is not in the download could not be removed and stayed as it is: gone\.txt\. Delete it yourself/ },
    'Switch from Your site with no trash, a picture somebody replaced there': { here: { ...H, [P]: bin('old') }, main: { ...H, [P]: bin('new') }, noTrash: true, go: (scm) => scm.switchBranch('feat/x') },
    'the same Switch, on a server that sends no version of the branch with its files': { here: { ...H, [P]: bin('old') }, main: { ...H, [P]: bin('new') }, noTrash: true, oldServer: true, go: (scm) => scm.switchBranch('feat/x') },
    'Switch from Your site, a text file that cannot be removed': { here: { ...H, 'gone.txt': 'g' }, main: { ...H, 'gone.txt': 'g' }, ready: cannotRemove('gone.txt'), go: (scm) => scm.switchBranch('feat/x') },
    'Switch to Your site with no trash, a picture': { ...onX((scm) => scm.switchBranch('main')), here: { ...H, 'src/p.png': bin('mine') }, x: { ...H, 'src/p.png': bin('x') }, main: { ...H, 'src/p.png': bin('live') }, noTrash: true },
    'Switch to Your site, a text file edited while it wrote': { ...onX((scm) => scm.switchBranch('main')), here: { ...H, 'a.txt': 'x' }, x: { ...H, 'a.txt': 'x' }, main: { 'index.html': 'home 2', 'a.txt': 'a' }, ready: before1st('index.html', put('a.txt', 'typed')) },
    'Switch to Your site, a text file that cannot be removed': { ...onX((scm) => scm.switchBranch('main')), here: ONLY_X, x: ONLY_X, ready: cannotRemove('only-x.txt') },
    "a branch's Pull, and Hiveku sends fewer files than it counts": { ...onX(pull), here: H, ready: (_f, c) => fewer(c), says: /^Not all of Hiveku's files came/ },
    'Switch to Your site, and Hiveku sends fewer files than it counts': { ...onX((scm) => scm.switchBranch('main')), here: H, ready: (_f, c) => fewer(c), says: /^Not all of Hiveku's files came/ },
    'Go back on Your site, and its download fails': { ...PIC('newer', 'newer'), extra: { ...back('main', []), job_status_get: new Error('no answer') }, go: (scm, c) => goBack(scm, c, { ...TARGET, branch_name: 'main' }) },
    'Go back on Your site with no trash, a picture the older version has none of': { here: { ...H, 'src/p.png': bin('newer') }, noTrash: true, extra: back('main', ['src/p.png']), go: (scm, c) => goBack(scm, c, { ...TARGET, branch_name: 'main' }) },
    'Go back on a branch with no trash': { ...onX((scm, c) => goBack(scm, c, TARGET)), here: { ...H, 'src/p.png': bin('newer') }, noTrash: true, extra: back('feat/x', ['src/p.png']) },
    'Revert, and a no to what changed meanwhile': {
      ...onX((scm, c) => revertTo(scm, c, { ...H, 'index.html': 'older' })),
      here: H,
      no: /changed in the meantime/,
      ready: (f, c) => {
        const ask = c.callToolJson;
        c.callToolJson = async (name, args) => {
          const answer = await ask(name, args);
          if (name === 'project_vcs_revert') await put('new.txt', 'typed')(f);
          return answer;
        };
      },
    },
  };
  for (const [name, row] of Object.entries(ROWS)) {
    test(`${name}: a no sends nothing, and nobody else is named for it; once it was sent all the same, it is not asked again`, async () => {
      const { scm, sent, told, questions } = await left({ go: undefined, ...row });
      for (const [command, verb] of [[() => scm.push(), 'Pushing'], [() => scm.commit(), 'Saving a version']]) {
        const { done, asked } = await questions(command);
        assert.deepEqual([done, sent, asked], [false, [], [`${NOT_WHOLE} ${verb} now puts what is here in place of Hiveku's.`]]);
      }
      const anyway = await questions(() => scm.push(), (b) => /anyway|delete/.test(b));
      assert.equal(anyway.done, true);
      assert.ok(sent.includes('index.html'));
      assert.deepEqual((await questions(() => scm.push())).asked, []);
      if (row.says) assert.ok(told.some((t) => row.says.test(t)), told.join('\n'));
    });
  }

  test('Hiveku went back, and that cannot be written down here: the folder follows all the same, and where it cannot, the person is told and a Push asks', async () => {
    const OLDER = { ...H, 'a.txt': 'older' };
    /** The first `times` writes of the folder's record fail. */
    const noRecord = (times) => () => {
      fs.writeFile = async (file, ...rest) => {
        if (/project\.json/.test(String(file)) && times-- > 0) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
        return realFs.writeFile(file, ...rest);
      };
    };
    const onMain = { main: OLDER, extra: back('main', []), go: (scm, c) => goBack(scm, c, { ...TARGET, branch_name: 'main' }) };
    for (const [name, row] of Object.entries({
      'Go back on Your site': onMain,
      'Go back on a branch': { ...onX((scm, c) => goBack(scm, c, TARGET)), x: OLDER, extra: back('feat/x', []) },
      Revert: onX((scm, c) => revertTo(scm, c, OLDER)),
    })) {
      const { f, scm, questions } = await left({ here: H, ...row, ready: noRecord(1) });
      assert.ok(log.lines.some((l) => /could not write down that Hiveku went back: EPERM/.test(l)), name);
      assert.deepEqual(log.lines.filter((l) => /it threw|re-download failed/.test(l)), [], name);
      assert.equal(await fs.readFile(path.join(f.dir, 'a.txt'), 'utf8'), 'older', name);
      assert.deepEqual(await questions(() => scm.push()), { done: true, asked: [] }, name);
    }
    const { scm, sent, told, questions } = await left({ here: H, ...onMain, extra: { ...onMain.extra, job_status_get: new Error('no answer') }, ready: noRecord(Infinity) });
    assert.ok(told.some((t) => t.startsWith('Went back on Hiveku, but this folder could not re-download')), told.join('\n'));
    assert.deepEqual((await questions(() => scm.push())).asked, [`${NOT_WHOLE} Pushing now puts what is here in place of Hiveku's.`]);
    assert.deepEqual(sent, []);
  });

  test('a Pull that brings everything settles it', async () => {
    for (const from of ['main', 'feat/x']) {
      const { f, c, scm, questions, sent } = await left({ from, ...PIC('old', 'new'), noTrash: true, go: pull });
      assert.equal(scm.link.last_tree_etag, 'not-all-written', from);
      watchTrash(f.dir);
      const { asked } = await questions(() => pull(scm, c), () => true);
      assert.equal(asked.length, 1, 'the edited page');
      await put('index.html', 'edited again')(f);
      assert.deepEqual(await questions(() => scm.push()), { done: true, asked: [] }, from);
      assert.deepEqual(sent, ['index.html']);
    }
  });

  test('it is not asked for nothing: after commands that brought everything, for a new picture of this person\'s, and for a file the computer makes', async () => {
    const DS = { '.DS_Store': bin('before') };
    for (const [what, row] of Object.entries({
      "Your site's Pull": { here: H, main: { ...H, 'a.txt': 'a 2' }, go: pull },
      "a branch's Pull": { ...onX(pull), here: H, x: { ...H, 'a.txt': 'a 2' } },
      'a Switch': { here: ONLY_X, go: (scm) => scm.switchBranch('feat/x') },
      'a new picture on Your site, with no trash': { here: { ...H, [P]: bin('mine') }, noTrash: true, go: pull },
      '.DS_Store, changed before its turn': { ...onX(pull), here: { ...H, ...DS }, x: { 'index.html': 'home 2', 'a.txt': 'a', ...DS }, ready: before1st('index.html', put('.DS_Store', bin('after'))) },
      'one that Hiveku has none of, changed while a Pull wrote': { ...onX(pull), here: { ...H, ...DS }, x: { ...H, 'index.html': 'home 2' }, ready: before1st('index.html', put('.DS_Store', bin('after'))) },
    })) {
      const { f, scm, questions, told } = await left(row);
      if (row.here['.DS_Store']) assert.deepEqual(await fs.readFile(path.join(f.dir, '.DS_Store')), bin('after'), what);
      assert.deepEqual((await questions(() => scm.push())).asked, [], what);
      assert.ok(!told.some((t) => t.includes('DS_Store')), told.join('\n'));
    }
  });

  test('a text key file that stayed because the download leaves it out: asked about when somebody replaced it on Hiveku, and only then', async () => {
    const key = { 'certs/s.pem': 'v1' };
    const row = { archive: H, answer: { left_out: [{ path: 'certs/s.pem' }], left_out_count: 1 }, go: pull };
    const replaced = await left({ ...row, here: { ...H, ...key }, main: { ...H, 'certs/s.pem': 'v2' } });
    for (const [command, verb] of [[() => replaced.scm.push(), 'Pushing'], [() => replaced.scm.commit(), 'Saving a version']]) {
      const { asked } = await replaced.questions(command);
      assert.deepEqual([replaced.sent, asked], [[], [`Hiveku has moved ahead — 1 file(s) changed on Hiveku since you pulled. ${verb} now overwrites those remote changes.`]]);
    }
    const edited = await left({ ...row, here: { ...H, ...key }, main: { ...H, ...key } });
    await put('certs/s.pem', 'edited here')(edited.f);
    assert.deepEqual([(await edited.questions(() => edited.scm.push())).asked, edited.sent.sort()], [[], ['certs/s.pem', 'index.html']]);
  });

  test('Push leaves out a key file that is not text, new or replaced, and says so', async () => {
    // The last one has no NUL in it.
    const KEYS = { 'certs/app.p12': bin('new'), 'certs/OLD.PFX': bin('replaced'), 'app.jks': bin('at the top'), 'public/img/a.keystore': Buffer.from([0xfe, 0xed, 0xfe, 0xed]) };
    const words = '4 files were not sent, because they have the name or the content of a key file: app.jks, certs/OLD.PFX, certs/app.p12, public/img/a.keystore.';
    const inOrder = (t) => t.replace(/: (.*)\.$/, (_m, list) => `: ${list.split(', ').sort().join(', ')}.`);
    for (const from of ['main', 'feat/x']) {
      const onHiveku = { ...H, 'certs/OLD.PFX': bin('theirs'), 'certs/same.p12': bin('same') };
      const { f, scm, sent, questions } = await left({ from, here: { ...H, 'certs/same.p12': bin('same'), 'certs/server.pem': 'text', ...KEYS }, main: onHiveku, x: onHiveku, go: async () => undefined });
      await fs.rm(path.join(f.dir, '.hiveku/base-manifest.json'), { force: true });
      assert.deepEqual(await questions(() => scm.push()), { done: true, asked: [] });
      assert.deepEqual(sent.sort(), ['certs/server.pem', 'index.html'], 'a text one goes with the code, as before');
      assert.deepEqual(calls.warnings.map((w) => inOrder(w[0])), [words]);
      for (const p of Object.keys(KEYS)) assert.ok(log.lines.includes(`[push] not sent, because it has the name or the content of a key file: ${p}`), p);
      // With nothing else to send, that is all it says.
      assert.deepEqual(await questions(() => scm.push()), { done: false, asked: [] });
      assert.deepEqual([sent, calls.warnings.map((w) => inOrder(w[0])), calls.infos], [[], [words], []]);
    }
  });

  test('a key file that was moved here, or renamed by letter case and edited, stays on Hiveku under its old name, since the new one is not sent', async () => {
    const { scm, sent, questions } = await left({ from: 'feat/x', here: { ...H, 'keys/app.p12': bin('key'), 'mine/Own.p12': bin('edited') }, x: { ...H, 'certs/app.p12': bin('key'), 'mine/own.p12': bin('own'), 'gone.txt': 'g' }, go: async () => undefined });
    const { asked } = await questions(() => scm.push(), (b) => b === 'Upload and delete');
    assert.deepEqual(asked, ['Push will DELETE 1 file(s) from Hiveku.']);
    assert.deepEqual(sent.sort(), ['deleted gone.txt', 'index.html']);
  });

  describe('conflict markers', () => {
    const NOTES = { ...H, 'notes.txt': 'notes' };
    const MARKERS = { 'a.txt': '<<<<<<< a', 'notes.txt': '<<<<<<< notes' };
    const words = "No conflict markers were written into 1 file, because it has changes of your own or is kept for this folder only: notes.txt. Save or discard your changes, then merge again.";
    const read = (f, rel) => fs.readFile(path.join(f.dir, rel), 'utf8');

    test('a file edited after the Switch, or while it wrote, gets none and is named; the others get theirs', async () => {
      for (const to of ['main', 'feat/x']) {
        const from = to === 'main' ? 'feat/x' : 'main';
        const go = (scm) => scm.switchBranch(to);
        const theirs = { ...NOTES, 'index.html': 'home 2', 'notes.txt': 'notes 2' };
        for (const [when, row] of [['after', {}], ['while it wrote', { ready: before1st('index.html', put('notes.txt', 'typed')) }]]) {
          const { f, scm } = await left({ from, here: NOTES, [from === 'main' ? 'main' : 'x']: NOTES, [to === 'main' ? 'main' : 'x']: theirs, go, ...row });
          if (when === 'after') await put('notes.txt', 'typed')(f);
          resetCalls();
          assert.equal(await scm.writeFiles(MARKERS), true);
          assert.deepEqual([await read(f, 'a.txt'), await read(f, 'notes.txt'), calls.warnings.map((w) => w[0])], ['<<<<<<< a', 'typed', [words]], `${to}, ${when}`);
        }
      }
    });

    test('after a no to the Switch, on the branch the merge landed on, an edited file gets none', async () => {
      const { f, scm } = await left({ from: 'feat/x', here: { ...NOTES, 'notes.txt': 'typed' }, x: NOTES, no: /^Switch to/, go: (s) => s.switchBranch('feat/x') });
      resetCalls();
      assert.equal(await scm.writeFiles({ 'notes.txt': '<<<<<<< notes' }), false);
      assert.deepEqual([await read(f, 'notes.txt'), calls.warnings.map((w) => w[0])], ['typed', [words]]);
    });
  });

  describe("a person's own rename by letter case", () => {
    useFoldingDisk();
    const YES = (b) => /anyway|delete$/.test(b);
    /** The folder with `was` in it, renamed since the last Pull to what `now` says. Hiveku has it by the old name. */
    async function renamed(from, was, now) {
      const here = Object.fromEntries(Object.entries(was).map(([p, b]) => [now(p), b]));
      const r = await left({ from, here: { ...H, ...here }, main: { ...H, ...was }, x: { ...H, ...was }, go: async () => undefined });
      if (from === 'main') await writeBaseline(r.f.dir, Object.fromEntries(Object.entries({ ...H, ...was }).filter(([, b]) => !Buffer.isBuffer(b))));
      const onHiveku = r.c.state.trees.get(from);
      takesPictures(r, onHiveku);
      /** Hiveku has each file by its new name and none by the old one, Changes lists nothing, and Push says so. */
      const through = async () => {
        assert.deepEqual([...onHiveku.keys()].sort(), [...Object.keys(H), ...Object.keys(here)].sort(), from);
        assert.deepEqual(await r.questions(() => r.scm.push(), YES), { done: false, asked: [] });
        assert.deepEqual([r.sent, calls.infos.map((m) => m[0]), [...r.scm.getStatuses()]], [[], ['Nothing to push: already in sync with Hiveku.'], []]);
      };
      return { ...r, through };
    }
    const PICTURES = { 'public/img/logo.svg': '<svg/>', 'public/img/photo.png': bin('photo') };
    const renamedFiles = (p) => p.replace('logo', 'Logo').replace('photo', 'Photo');

    test('a version of Your site, then a Push: the picture goes up by its new name, and the old one goes', async () => {
      const { scm, sent, questions, through } = await renamed('main', PICTURES, renamedFiles);
      assert.equal((await questions(() => scm.commit(), YES)).done, true);
      assert.deepEqual(sent.sort(), ['deleted public/img/logo.svg', 'index.html', 'public/img/Logo.svg']);
      assert.deepEqual(await questions(() => scm.push(), YES), { done: true, asked: ['Push will DELETE 1 file(s) from Hiveku.'] });
      assert.deepEqual(sent.sort(), ['deleted public/img/photo.png', 'public/img/Photo.png']);
      await through();
    });

    test("Your site, a folder of pictures: an SVG goes with the code, so it stays under the folder's old name, and nothing is lost", async () => {
      const { c, scm, sent, questions } = await renamed('main', PICTURES, (p) => p.replace('public/img/', 'public/Img/'));
      const names = () => [...c.state.trees.get('main').keys()].filter((p) => p.startsWith('public/')).sort();
      await questions(() => scm.commit(), YES);
      assert.deepEqual(names(), ['public/img/logo.svg', 'public/img/photo.png']);
      await questions(() => scm.push(), YES);
      assert.deepEqual(names(), ['public/Img/photo.png', 'public/img/logo.svg']);
      assert.deepEqual(sent.filter((p) => p.startsWith('deleted ')), ['deleted public/img/photo.png']);
      assert.match(calls.infos[0][0], /^Pushed to Hiveku: .*\. Hiveku keeps the old name of a folder you renamed \(public\/img\/logo\.svg\)\.$/, 'a Pull does not settle this one');
    });

    for (const from of ['main', 'feat/x']) {
      test(`${from}: a Push cancelled after its first files: Changes lists the rest, and the next Push sends it`, async () => {
        const MANY = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`src/hero/part-${i}.tsx`, `part ${i}`]));
        const { c, scm, sent, questions, through } = await renamed(from, MANY, (p) => p.replace('src/hero/', 'src/Hero/'));
        const { withProgress } = vscodeStub.window;
        vscodeStub.window.withProgress = (_o, task) => task({ report() {} }, { get isCancellationRequested() { return c.sent().length > 0; }, onCancellationRequested: () => ({ dispose() {} }) });
        await questions(() => scm.push(), YES);
        vscodeStub.window.withProgress = withProgress;
        assert.equal(sent.length, 40);
        await scm.refresh();
        const kinds = [...scm.getStatuses()].filter(([p]) => /hero/i.test(p)).map(([p, kind]) => `${kind} ${p.slice(0, 8)}`);
        assert.equal(kinds.filter((k) => k === 'deleted src/hero').length, 60);
        const rest = kinds.filter((k) => k === 'added src/Hero').length;
        assert.ok(rest >= 20 && rest + 60 === kinds.length, kinds.join('\n'));
        assert.equal((await questions(() => scm.push(), YES)).done, true);
        const gone = sent.filter((p) => p.startsWith('deleted src/hero/')).length;
        // Your site has put them all under the old name of the folder, so none of those is deleted.
        assert.deepEqual([sent.filter((p) => p.startsWith('src/Hero/')).length, gone], [rest, from === 'main' ? 0 : 60]);
        if (from !== 'main') return through();
        assert.equal(rest, 60);
        assert.deepEqual([...c.state.trees.get('main').keys()].sort(), [...Object.keys(H), ...Object.keys(MANY)].sort());
      });
    }

    // What a rename with an edit leaves behind ("Upload changes only"), and a colleague's work, look the same from here.
    const TEXT = ['src/about.tsx', 'src/About.tsx', 'about', 'about, edited'];
    const PHOTO = ['public/img/photo.png', 'public/img/Photo.png', bin('photo'), bin('another')];
    const where = (from) => (from === 'main' ? 'Your site' : `the branch "${from}"`);
    const COPY = ' Keep a copy first if you are not sure.';
    const SAYS = {
      pull: (other, here, from) => `Hiveku has ${other} and ${here}, which have different contents. In this folder they are one file, and it follows ${here}. ${other} may be somebody else's work. If you do not need it, open this site's chat in the Hiveku app and ask it to delete ${other} on ${where(from)}. Then pull.${/png$/.test(other) ? COPY : ''}`,
      push: (other, here, from) => `Hiveku has ${other} and ${here}, which have different contents. In this folder they are one file, so ${other} is not deleted. It may be somebody else's work. If you do not need it, open this site's chat in the Hiveku app and ask it to delete ${other} on ${where(from)}. Then pull.${/png$/.test(other) ? COPY : ''}`,
    };
    const NOT_DISCARDED = (other, here) => `Not discarded: ${other} and ${here} are one file in this folder, and discarding would put Hiveku's ${other} over your ${here}.`;
    const warned = () => calls.warnings.filter((w) => !w[1]?.modal).map((w) => w[0]).filter((w) => w.startsWith('Hiveku has '));

    test('Your site, a file that Hiveku has by two names: a Push and a version speak of "moved ahead" only when another file changed there', async () => {
      const both = { ...H, [TEXT[0]]: TEXT[2], [TEXT[1]]: TEXT[3] };
      const { f, c, scm, questions } = await left({ here: { ...H, [TEXT[1]]: TEXT[3] }, main: both, go: async () => undefined });
      await questions(() => pull(scm, c), YES);
      for (const command of ['push', 'commit']) {
        await put(TEXT[1], `edited, before a ${command}`)(f);
        scm.sc.inputBox.value = 'Updated the about page';
        assert.deepEqual((await questions(() => scm[command](), YES)).asked, [], command);
      }
      const tree = c.state.trees.get('main');
      assert.deepEqual([tree.get(TEXT[0]), tree.get(TEXT[1])], [TEXT[2], 'edited, before a commit']);
      // Somebody's change to another file, and to the one that is here.
      for (const theirs of ['a.txt', TEXT[1]]) {
        serveArchive(archiveOf([...tree].map(([p, b]) => [{ path: p, type: 'File' }, b])));
        await questions(() => pull(scm, c), YES);
        await put(TEXT[1], `edited, beside ${theirs}`)(f);
        tree.set(theirs, 'theirs');
        for (const [command, verb] of [['push', 'Pushing'], ['commit', 'Saving a version']]) {
          scm.sc.inputBox.value = 'Updated the about page';
          const { asked } = await questions(() => scm[command]());
          const what = theirs === 'a.txt' ? '1 file(s) changed on Hiveku since you pulled.' : '1 file(s) you changed also changed on Hiveku (conflict).';
          assert.deepEqual(asked, [`Hiveku has moved ahead — ${what} ${verb} now overwrites those remote changes.`], `${theirs}, ${command}`);
        }
      }
    });

    test('a version whose changes are gone by the time its question is answered sends nothing, and says so', async () => {
      const { f, c, scm, sent } = await left({ here: H, main: H, go: async () => undefined });
      const tree = c.state.trees.get('main');
      tree.set('a.txt', 'theirs');
      answers({
        warning: async (_m, o, ...buttons) => {
          if (!o?.modal) return undefined;
          await put('index.html', H['index.html'])(f);
          tree.set('a.txt', H['a.txt']);
          await scm.refresh();
          return buttons.find((b) => b === 'Save anyway');
        },
      });
      sent.length = calls.infos.length = 0;
      assert.equal(await scm.commit(), false);
      assert.deepEqual([sent, calls.infos.map((i) => i[0])], [[], ['Nothing to save from this folder: it matches Hiveku. Hiveku could not say whether everything is a version yet; try again in a moment.']]);
    });

    test('Your site: a file that somebody renamed by letter case on Hiveku still counts as "moved ahead"', async () => {
      const { scm, questions } = await left({ here: { ...H, [TEXT[0]]: TEXT[2] }, main: { ...H, [TEXT[1]]: TEXT[3] }, go: async () => undefined });
      assert.match((await questions(() => scm.push())).asked.join(), /^Hiveku has moved ahead/);
    });

    for (const from of ['main', 'feat/x']) {
      test(`${from}, a file renamed by letter case and edited: Discard on the old name does nothing and says why, and on the new name and then the old one it undoes the rename`, async () => {
        const [old, now, before, edited] = TEXT;
        const { f, c, scm, sent, questions } = await renamed(from, { [old]: before }, () => now);
        c.on('project_file_get', (args) => ({ data: { file_path: args.file_path, file_content: c.state.trees.get(args.branch ?? 'main').get(args.file_path), encoding: 'utf-8' } }));
        await put(now, edited)(f);
        await scm.refresh();
        // By the name each file has: Linux opens it by no other one.
        const read = async () => {
          const names = (await walkFiles(f.dir)).filter((p) => p.startsWith('src/'));
          return [names, await fs.readFile(path.join(f.dir, names[0]), 'utf8')];
        };
        assert.deepEqual([scm.getStatuses().get(old), scm.getStatuses().get(now)], ['deleted', 'added']);
        const all = (b) => /Discard/.test(b);
        assert.deepEqual([(await questions(() => scm.discardFile(old), all)).asked, calls.warnings.map((w) => w[0]), await read()], [[], [`${NOT_DISCARDED(old, now)} To undo the rename, discard ${now} first, then ${old}.`], [[now], edited]]);
        for (const p of [now, old]) assert.equal((await questions(() => scm.discardFile(p), all)).asked.length, 1, p);
        assert.deepEqual([await read(), sent, [...scm.getStatuses()].filter(([p]) => p !== 'index.html')], [[[old], before], [], []]);
      });

      test(`${from}: in a folder renamed by letter case, Discard on a file's old name does nothing and promises no way back`, async () => {
        const { f, c, scm, questions } = await renamed(from, { 'src/hero/x.tsx': 'x', 'src/hero/y.tsx': 'y' }, (p) => p.replace('hero', 'Hero'));
        await put('src/Hero/x.tsx', 'edited')(f);
        await scm.refresh();
        await questions(() => scm.discardFile('src/hero/x.tsx'), (b) => /Discard/.test(b));
        assert.deepEqual([calls.warnings.map((w) => w[0]), await fs.readFile(path.join(f.dir, 'src/Hero/x.tsx'), 'utf8')], [[NOT_DISCARDED('src/hero/x.tsx', 'src/Hero/x.tsx')], 'edited']);
        // Once the file is deleted here, it comes back.
        c.on('project_file_get', () => ({ data: { file_path: 'src/hero/x.tsx', file_content: 'x', encoding: 'utf-8' } }));
        await fs.rm(path.join(f.dir, 'src/Hero/x.tsx'));
        await scm.refresh();
        await questions(() => scm.discardFile('src/hero/x.tsx'), (b) => /Discard/.test(b));
        assert.equal(await fs.readFile(path.join(f.dir, 'src/hero/x.tsx'), 'utf8'), 'x');
      });

      for (const [what, edited] of [['and edited', true], ['only', false]]) {
        test(`${from}, a file renamed by letter case ${what}, whose old name waits for another file: the message ${edited ? 'does not promise that the next Push asks' : 'says that the next Push asks'}, and the next Push does as it says`, async () => {
          const [old, now, before, after] = TEXT;
          const { f, c, scm, sent, questions } = await renamed(from, { [old]: before }, () => now);
          if (edited) await put(now, after)(f);
          await put('src/other.tsx', 'other')(f);
          const { callToolJson } = c;
          c.callToolJson = async (name, args) => {
            if (name !== 'project_files_bulk_save') return callToolJson(name, args);
            const rest = args.files.filter((x) => x.path !== 'src/other.tsx');
            if (rest.length === 0) throw new Error('no answer');
            return callToolJson(name, { ...args, files: rest });
          };
          await questions(() => scm.push(), YES);
          c.callToolJson = callToolJson;
          const said = calls.errors.at(-1)[0];
          assert.ok(said.includes(` 1 file was not deleted from Hiveku yet, because this may not have got there: src/other.tsx. The next Push asks again${edited ? ', or says what to do' : ''}. `), said);
          const { asked } = await questions(() => scm.push(), YES);
          assert.deepEqual([asked.some((a) => a.startsWith('Push will DELETE 1 file(s)')), warned().length, sent.includes(`deleted ${old}`)], [!edited, edited ? 1 : 0, !edited]);
        });
      }
    }

    for (const from of ['main', 'feat/x']) {
      for (const [what, [other, here, theirs, mine]] of [['a text', TEXT], ['a picture', PHOTO]]) {
        for (const turned of [false, true]) {
          test(`${from}, ${what} that Hiveku has by two names, ${turned ? 'the other one last' : 'the other one first'}: the one by the name here stays, Pull and Push name both, and nothing is deleted`, async () => {
            const both = Object.fromEntries((turned ? [[here, mine], [other, theirs]] : [[other, theirs], [here, mine]]));
            const { f, c, scm, sent, questions } = await left({ from, here: { ...H, [here]: mine }, main: { ...H, ...both }, x: { ...H, ...both }, go: async () => undefined });
            const tree = c.state.trees.get(from);
            const same = (p, b) => Buffer.from(tree.get(p) ?? 'none').equals(Buffer.from(b));
            const stands = async () => [(await walkFiles(f.dir)).filter((p) => p.startsWith(here.slice(0, 4))), (await fs.readFile(path.join(f.dir, here))).equals(Buffer.from(mine)), same(other, theirs), same(here, mine), sent.filter((p) => p.startsWith('deleted '))];
            const RIGHT = [[here], true, true, true, []];
            await questions(() => pull(scm, c), YES);
            assert.deepEqual([await stands(), warned()], [RIGHT, [SAYS.pull(other, here, from)]]);
            const { asked } = await questions(() => scm.push(), YES);
            assert.deepEqual([asked, await stands(), warned(), calls.infos], [[], RIGHT, [SAYS.push(other, here, from)], []]);
            // Nobody deleted it: Changes doesn't list it, so a second Pull and a Switch lose nothing, and there is nothing to discard.
            assert.deepEqual([...scm.getStatuses()], []);
            assert.deepEqual([(await questions(() => pull(scm, c), YES)).asked, await stands()], [[], RIGHT]);
            await questions(() => scm.discardFile(other), YES);
            assert.deepEqual([calls.warnings.map((w) => w[0]), await stands()], [[NOT_DISCARDED(other, here)], RIGHT]);
            // Save offers the version of what is on Hiveku, and says so when there is none to make.
            const versions = () => c.seen.filter((x) => x.name === 'project_vcs_commit').map((x) => [x.args.files, x.args.deletedFiles]);
            const offers = (uncommitted) => {
              c.on('project_vcs_status', () => ({ data: { branch: 'main', uncommitted, uncommitted_reason: uncommitted ? 'changed' : null } }));
              c.on('project_vcs_branches', () => ({ data: [{ branch_name: from, head_commit_id: 'h', working_tree_etag: c.state.etag[from], uncommitted }] }));
            };
            for (const [uncommitted, offered] of [[false, 0], [true, 1]]) {
              offers(uncommitted);
              scm.sc.inputBox.value = 'Updated the about page';
              answers({ info: (_m, o, ...buttons) => (o?.modal ? buttons[0] : undefined) });
              calls.infos.length = calls.warnings.length = 0;
              assert.equal(await scm.commit(), offered === 1);
              assert.deepEqual([calls.infos.filter((i) => i[1]?.modal).length, versions(), calls.warnings, await stands()], [offered, offered ? [[[], []]] : [], [], RIGHT]);
              // Of the pictures of Your site Changes knows nothing.
              if (!offered) assert.deepEqual(calls.infos.map((i) => i[0]), [from === 'main' && what === 'a picture' ? 'Nothing to save: this folder matches Hiveku and everything is already a version.' : 'Nothing else to save.']);
            }
            const { asked: lost } = await questions(() => scm.switchBranch(from === 'main' ? 'feat/x' : 'main'), YES);
            assert.ok(!lost.join(' ').includes('lost'), lost.join('\n'));
          });
        }

        test(`${from}, ${what} that Hiveku has by two names, neither of them the one here: after a Pull and a Push Hiveku has both contents, and the message names the one that stays`, async () => {
          for (const both of [[[other, theirs], [here, mine]], [[here, mine], [other, theirs]]].map(Object.fromEntries)) {
            const third = here.toUpperCase().replace(/^SRC|^PUBLIC\/IMG/, (dir) => dir.toLowerCase());
            const { f, c, scm, sent, questions } = await left({ from, here: { ...H, [third]: theirs }, main: { ...H, ...both }, x: { ...H, ...both }, go: async () => undefined });
            const tree = c.state.trees.get(from);
            takesPictures({ c, sent }, tree);
            await questions(() => pull(scm, c), YES);
            // The last by letters came, whatever the order.
            assert.ok((await fs.readFile(path.join(f.dir, third))).equals(Buffer.from(theirs)), third);
            await questions(() => scm.push(), YES);
            // A branch's list doesn't hold a picture that was sent. The store has it.
            assert.deepEqual([...new Map([...c.state.pictures, ...tree])].filter(([p]) => p.toLowerCase() === third.toLowerCase()).map(([p, b]) => [p, String(b)]).sort(), [[here, String(mine)], [third, String(theirs)]].sort());
            assert.deepEqual([sent.filter((p) => p.startsWith('deleted ')), warned()], [[`deleted ${other}`], [SAYS.push(here, other, from)]]);
          }
        });

        test(`${from}, ${what} that Hiveku has by two names with the same content: Push deletes the other one as before`, async () => {
          const both = { [other]: mine, [here]: mine };
          const { c, scm, sent, questions } = await left({ from, here: { ...H, [here]: mine }, main: { ...H, ...both }, x: { ...H, ...both }, go: async () => undefined });
          takesPictures({ c, sent }, c.state.trees.get(from));
          await questions(() => pull(scm, c), YES);
          assert.deepEqual(warned(), []);
          await questions(() => scm.push(), YES);
          assert.deepEqual([sent.filter((p) => p.startsWith('deleted ')), warned(), c.state.trees.get(from).has(here)], [[`deleted ${other}`], [], true]);
        });

        for (const command of ['push', 'commit']) {
          if (from === 'main' && what === 'a picture' && command === 'commit') continue;
          test(`${from}, ${what} renamed by letter case and edited, a ${command === 'push' ? 'Push' : 'version'}: the old name goes as before, and no message speaks of two names`, async () => {
            const { c, scm, sent, questions } = await renamed(from, { [other]: theirs }, () => here);
            await fs.writeFile(path.join(scm.root, here), mine);
            await questions(() => scm[command](), YES);
            const tree = c.state.trees.get(from);
            assert.deepEqual([sent.includes(here), sent.filter((p) => p.startsWith('deleted ')), warned()], [true, [`deleted ${other}`], []]);
            if (command === 'push') assert.equal(tree.has(other), false);
          });
        }
      }

      test(`${from}: Hiveku has a file by two names in two spellings of its folder, and it was deleted here: Changes lists both, and a Push deletes them`, async () => {
        const both = { ...H, 'src/Hero/x.tsx': 'one', 'src/hero/x.tsx': 'two', 'src/Hero/y.tsx': 'y' };
        const { c, scm, sent, questions } = await left({ from, here: { ...H, 'src/Hero/y.tsx': 'y' }, main: both, x: both, go: async () => undefined });
        await scm.refresh();
        assert.deepEqual([...scm.getStatuses()].filter(([, kind]) => kind === 'deleted').map(([p]) => p).sort(), ['src/Hero/x.tsx', 'src/hero/x.tsx']);
        await questions(() => scm.push(), YES);
        assert.deepEqual([sent.filter((p) => p.startsWith('deleted ')).sort(), warned(), c.state.trees.get(from).has('src/Hero/y.tsx')], [['deleted src/Hero/x.tsx', 'deleted src/hero/x.tsx'], [], true]);
      });

      for (const turned of [false, true]) {
        test(`${from}: renamed by letter case and edited, "Upload changes only", a Pull and a Push: the edit stays here and on Hiveku (${turned ? 'the old name last' : 'the old name first'})`, async () => {
          // The last one's folder was renamed too. Your site keeps the folder's old name, so none of its names is the one here.
          const DEEP = ['src/hero/body.tsx', from === 'main' ? 'src/hero/Body.tsx' : 'src/Hero/Body.tsx', 'body', 'body, edited'];
          const files = { [TEXT[0]]: TEXT[2], [DEEP[0]]: DEEP[2], ...(from === 'main' ? { [PHOTO[0]]: PHOTO[2] } : {}) };
          const now = (p) => p.replace('about', 'About').replace('photo', 'Photo').replace('hero/body', 'Hero/Body');
          const { f, c, scm, sent, questions } = await renamed(from, files, now);
          const EDITED = [TEXT, PHOTO, DEEP].filter(([old]) => old in files);
          for (const [old, , , b] of EDITED) await fs.writeFile(path.join(f.dir, now(old)), b);
          await questions(() => scm.push(), (b) => /anyway|^Upload changes only$/.test(b));
          const tree = c.state.trees.get(from);
          const list = [...tree].sort(([a], [b]) => (a < b ? -1 : 1));
          tree.clear();
          for (const [p, b] of turned ? list : list.reverse()) tree.set(p, b);
          serveArchive(archiveOf([...tree].map(([p, b]) => [{ path: p, type: 'File' }, b])));
          for (const command of [() => pull(scm, c), () => scm.push()]) {
            await questions(command, YES);
            for (const [old, p, before, b] of EDITED) {
              assert.ok((await fs.readFile(path.join(f.dir, p))).equals(Buffer.from(b)), `${p} here`);
              assert.ok(Buffer.from(tree.get(p)).equals(Buffer.from(b)), `${p} on Hiveku`);
              assert.ok(Buffer.from(tree.get(old)).equals(Buffer.from(before)), old);
            }
            assert.deepEqual(sent.filter((p) => p.startsWith('deleted ')), []);
          }
        });
      }
    }

    test('a Push whose deletions failed: the next one offers them again', async () => {
      const { c, scm, sent, questions, through } = await renamed('main', PICTURES, renamedFiles);
      const { callToolJson } = c;
      c.callToolJson = async (name, args) => {
        if (name === 'project_file_delete') throw new Error('no answer');
        return callToolJson(name, args);
      };
      await questions(() => scm.push(), YES);
      assert.match(calls.errors.at(-1)[0], /^Push incomplete: .* 2 failed\. .* re-run Push/);
      c.callToolJson = callToolJson;
      await scm.refresh();
      // Changes leaves the old name of what is here to the Push.
      assert.deepEqual([...scm.getStatuses()], []);
      assert.ok((await questions(() => scm.push(), YES)).asked.includes('Push will DELETE 2 file(s) from Hiveku.'));
      assert.deepEqual(sent.sort(), ['deleted public/img/logo.svg', 'deleted public/img/photo.png']);
      await through();
    });
  });

  describe('a rename by letter case whose Push left the old names on Hiveku, and then a Pull', () => {
    useFoldingDisk();
    const YES = (b) => /anyway|delete$/.test(b);
    const FOLDER = Object.fromEntries([...Array.from({ length: 6 }, (_, i) => [`src/hero/part-${i}.tsx`, `part ${i}`]), ['src/hero/photo.png', bin('photo')]]);
    const WAYS = {
      '"Upload changes only"': async ({ scm, questions }) => void (await questions(() => scm.push(), (b) => /anyway|^Upload changes only$/.test(b))),
      'a cancelled Push': async ({ c, scm, questions }) => {
        const { withProgress } = vscodeStub.window;
        vscodeStub.window.withProgress = (_o, task) => task({ report() {} }, { get isCancellationRequested() { return c.sent().length > 0; }, onCancellationRequested: () => ({ dispose() {} }) });
        await questions(() => scm.push(), YES);
        vscodeStub.window.withProgress = withProgress;
      },
      'deletions that failed': async ({ c, scm, questions }) => {
        const { callToolJson } = c;
        c.callToolJson = async (name, args) => {
          if (name === 'project_file_delete') throw new Error('no answer');
          return callToolJson(name, args);
        };
        await questions(() => scm.push(), YES);
        c.callToolJson = callToolJson;
      },
    };
    for (const from of ['main', 'feat/x']) {
      for (const [way, push] of Object.entries(WAYS)) {
        for (const [what, was, now] of [
          ['a folder', FOLDER, (p) => p.replace('src/hero/', 'src/Hero/')],
          ['a file', { 'src/about.tsx': 'about' }, (p) => p.replace('about', 'About')],
          ['a folder and a file in it', { 'src/hero/about.tsx': 'about', 'src/hero/body.tsx': 'body' }, (p) => p.replace('hero', 'Hero').replace('about', 'About')],
          ['a folder and a folder in it', { 'src/hero/icons/x.tsx': 'x', 'src/hero/body.tsx': 'body' }, (p) => p.replace('hero', 'Hero').replace('icons', 'Icons')],
        ]) {
          // On Your site a folder has its old name on Hiveku after that Push, so the Pull gives it that name here too.
          const kept = from === 'main' && what !== 'a file' ? "the folder takes Hiveku's name and the file keeps its new one" : 'the new name stays';
          test(`${from}, ${way}, ${what}: ${kept}, and ${from === 'main' ? 'Changes leaves the old ones to a Push, which' : 'Changes lists the old ones, and Save'} deletes those`, async () => {
            for (const order of ['by name', 'the other way round']) {
              const old = Object.keys(was);
              const here = Object.fromEntries(Object.entries(was).map(([p, b]) => [now(p), b]));
              const r = await left({ from, here: { ...H, ...here }, main: { ...H, ...was }, x: { ...H, ...was }, go: async () => undefined });
              const { f, c, scm, sent, questions } = r;
              if (from === 'main') await writeBaseline(f.dir, Object.fromEntries(Object.entries({ ...H, ...was }).filter(([, b]) => !Buffer.isBuffer(b))));
              await push(r);
              const there = landsAt(from, Object.keys(here), old);
              const tree = c.state.trees.get(from);
              const both = [...tree].sort(([a], [b]) => (a < b ? -1 : 1));
              if (order !== 'by name') both.reverse();
              assert.deepEqual(both.map(([p]) => p).sort(), [...new Set(['a.txt', 'index.html', ...old, ...there])].sort(), 'Hiveku has both spellings');
              c.state.trees.set(from, new Map(both));
              serveArchive(archiveOf(both.map(([p, b]) => [{ path: p, type: 'File' }, b])));
              answers({ warning: (_m, o, ...buttons) => (o?.modal ? buttons.find(YES) : undefined) });
              assert.equal(await pull(scm, c), true);
              assert.deepEqual((await walkFiles(f.dir)).sort(), ['a.txt', 'index.html', ...there].sort(), order);
              assert.deepEqual(trashedIn(f.dir), [], order);
              await scm.refresh();
              // Changes and Save leave a picture of Your site to the Push.
              const listed = old.filter((p) => !there.includes(p) && (from !== 'main' || !Buffer.isBuffer(was[p])));
              // On Your site the count doesn't know whether the two are the same. A Push does.
              assert.deepEqual([...scm.getStatuses()].sort(), from === 'main' ? [] : listed.map((p) => [p, 'deleted']).sort(), order);
              scm.sc.inputBox.value = 'Renamed the files';
              if (listed.length === 0) continue;
              await questions(() => scm.commit(), YES);
              if (from === 'main') {
                assert.deepEqual([sent, calls.warnings, calls.infos.map((i) => i[0])], [[], [], ['Nothing else to save. Hiveku could not say whether everything is a version yet; try again in a moment.']], order);
                await questions(() => scm.push(), YES);
              }
              assert.deepEqual(sent.sort(), listed.map((p) => `deleted ${p}`).sort(), order);
            }
          });
        }
      }
    }
    test("a picture that was renamed and edited: Hiveku's copy takes its place, under the name it has here", async () => {
      for (const from of ['main', 'feat/x']) {
        const both = { ...H, 'src/Hero/about.tsx': 'about', 'src/hero/about.tsx': 'about', 'src/hero/photo.png': bin('photo') };
        const { f } = await left({ from, here: { ...H, 'src/Hero/about.tsx': 'about', 'src/Hero/Photo.png': bin('edited') }, main: both, x: both, go: pull });
        assert.deepEqual((await walkFiles(f.dir)).sort(), ['a.txt', 'index.html', 'src/Hero/Photo.png', 'src/Hero/about.tsx'], from);
        assert.deepEqual([await fs.readFile(path.join(f.dir, 'src/Hero/Photo.png')), trashedIn(f.dir)], [bin('photo'), ['src/Hero/Photo.png']]);
      }
    });
    test('a page that was renamed and then edited: the yes gives up the edit, and the new name stays (Windows gave it the old one)', async () => {
      for (const from of ['main', 'feat/x']) {
        for (const names of [['src/About.tsx', 'src/about.tsx'], ['src/about.tsx', 'src/About.tsx']]) {
          const both = { ...H, ...Object.fromEntries(names.map((p) => [p, 'about'])) };
          const { f, scm } = await left({ from, here: { ...H, 'src/About.tsx': 'about, edited' }, main: both, x: both, go: pull });
          assert.deepEqual((await walkFiles(f.dir)).sort(), ['a.txt', 'index.html', 'src/About.tsx'], `${from}, ${names}`);
          assert.equal(await fs.readFile(path.join(f.dir, 'src/About.tsx'), 'utf8'), 'about', from);
          await scm.refresh();
          assert.deepEqual([...scm.getStatuses()].filter(([p]) => p !== 'index.html'), from === 'main' ? [] : [['src/about.tsx', 'deleted']], `${from}, ${names}`);
        }
      }
    });
  });

  describe('a net: made-up small sites renamed by letter case, a Push that did not get to the end, and then a Pull', () => {
    useFoldingDisk();
    // For a wider run by hand: more sites, more orders, another seed, and `line` gets what each run did.
    const NET = { sites: 60, orders: 3, seed: 1, line: undefined };
    const SHAPES = [
      ['hero/about.tsx', 'hero/body.tsx'],
      ['hero/about.tsx', 'hero/photo.png'],
      ['hero/icons/about.tsx', 'hero/body.tsx'],
      ['hero/icons/about.tsx', 'hero/icons/body.tsx', 'hero/photo.png'],
      ['hero/icons/about.tsx', 'hero/tiles/body.tsx', 'top.tsx'],
      ['hero/icons/about.tsx', 'hero/icons/photo.png', 'hero/body.tsx', 'top.tsx'],
    ];
    const CASES = [(s) => s, (s) => s[0].toUpperCase() + s.slice(1), (s) => s.toUpperCase()];
    const YES = (b) => /anyway|delete$/.test(b);
    /** The same numbers for the same seed, on every system. */
    const dice = (seed) => () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const shuffled = (list, roll) => list.map((x) => [roll(), x]).sort(([a], [b]) => a - b).map(([, x]) => x);

    /** A site by its files' plain names, a letter case for each of its parts, then one or two renames, and how it goes on. */
    function madeUp(roll) {
      const pick = (list) => list[Math.floor(roll() * list.length)];
      const files = pick(SHAPES);
      const parts = [...new Set(files.flatMap((p) => p.split('/').map((_, i, s) => s.slice(0, i + 1).join('/'))))];
      const names = [Object.fromEntries(parts.map((p) => [p, pick([0, 1, 2])]))];
      for (let renames = pick([1, 1, 2]); renames > 0; renames--) {
        const now = { ...names.at(-1) };
        for (const p of shuffled(parts, roll).slice(0, 1 + Math.floor(roll() * parts.length))) now[p] = (now[p] + pick([1, 2])) % 3;
        names.push(now);
      }
      const spell = (now) => (file) => file.split('/').map((name, i, s) => CASES[now[s.slice(0, i + 1).join('/')]](name)).join('/');
      return {
        from: pick(['main', 'feat/x']),
        way: pick(['only uploads', 'cancelled', 'deletions fail', 'half sent', 'half sent', 'uploads fail', 'one is refused', 'one is refused', 'a plain 400', 'all of it']),
        meanwhile: pick(['nothing', 'nothing', 'edited', 'edited while it writes', 'write-protected']),
        noTrash: roll() < 0.3,
        touched: shuffled(files, roll).slice(0, pick([1, 1, files.length])),
        never: pick(files),
        computerFile: roll() < 0.3,
        sends: Math.floor(roll() * (files.length + 1)),
        names: names.map((now) => files.map(spell(now))),
        files,
        // Last, so that the sites of a seed stay what they were: a picture that the last rename also moves into or out of public/.
        moved: pick(['no', 'no', 'into public/', 'out of public/']),
        // After it for the same reason: the touched files are also edited before the first Push.
        early: roll() < 0.3,
      };
    }

    async function pushed({ c, scm, questions }, way, sends, roll) {
      const { callToolJson } = c;
      const { withProgress } = vscodeStub.window;
      let [cancelled, pictures] = [false, 0];
      vscodeStub.window.withProgress = (_o, task) => task({ report() {} }, { get isCancellationRequested() { return cancelled; }, onCancellationRequested: () => ({ dispose() {} }) });
      c.callToolJson = async (name, args) => {
        if (name === 'project_file_delete' && way === 'deletions fail') throw new Error('no answer');
        if (name !== 'project_files_bulk_save' && name !== 'assets_upload') return callToolJson(name, args);
        cancelled = way === 'cancelled' || way === 'half sent';
        if (way === 'a plain 400') throw failure(name, 400, { error: 'not this time' });
        if (way !== 'half sent' && way !== 'uploads fail') return callToolJson(name, args);
        // Some of the files get there, and no answer comes back.
        if (name === 'assets_upload') {
          if (pictures++ < sends) await callToolJson(name, args);
          throw new Error('no answer');
        }
        if (sends > 0) await callToolJson(name, { ...args, files: shuffled(args.files, roll).slice(0, sends) });
        throw new Error('no answer');
      };
      await questions(() => scm.push(), way === 'only uploads' ? (b) => /anyway|^Upload changes only$/.test(b) : YES).catch(() => undefined);
      Object.assign(c, { callToolJson });
      vscodeStub.window.withProgress = withProgress;
    }

    /** Hiveku's files in the `n`th order: every order there is of up to four, else by name, the other way round, and as it comes. */
    function ordered(tree, n, roll) {
      const all = [...tree].sort(([a], [b]) => (a < b ? -1 : 1));
      const list = all.filter(([p]) => !(p in H));
      if (list.length > 4) return n === 0 ? all : n === 1 ? all.reverse() : shuffled(all, roll);
      const every = list.reduce((sum, _, i) => sum * (i + 1), 1);
      if (n >= every) return undefined;
      if (n === 1) n = every - 1;
      else if (n > 1) n -= 1;
      const out = [];
      for (let k = list.length; k > 0; n = Math.floor(n / k), k--) out.push(...list.splice(n % k, 1));
      const others = all.filter(([p]) => p in H);
      return roll() < 0.5 ? [...others, ...out] : [...out, ...others];
    }

    const plain = (p) => p.toLowerCase().replace(/^public\//, '');
    const foldersOf = (paths) => new Set([...paths].flatMap((p) => p.split('/').slice(0, -1).map((_, i, s) => s.slice(0, i + 1).join('/'))));

    /**
     * Why the picture `p` with the bytes `b` may stand here under a path that Hiveku does not have: on this disk a folder has one
     * name. It goes by the result alone, and undefined is a fault. `before` and `after`: this folder before the Pull and after it.
     * `typed`: the bytes the person typed into the picture during the Pull.
     * - 'theirs': a picture was moved here (`mayCome`), Hiveku has the folder in another spelling, and the same bytes under this path but for letter case or public/. The
     *   picture's own file name and the name of the folder are ones that Hiveku has or this folder had.
     * - 'stayed': it could not go to the trash, or was typed into (`mayStay`). (a) It was here before, under a path that differs by the letter case of its folders alone; (b) that path is gone, and
     *   the folder has exactly a name that Hiveku has; (c) its bytes are the ones it had, or the ones that were typed.
     */
    function mayStand(p, b, { before, after, onHiveku, pictures = new Map(), typed, mayStay = true, mayCome = true }) {
      if (!/png$/i.test(p)) return undefined;
      const folder = path.posix.dirname(p);
      const theirs = [...onHiveku, ...pictures];
      const otherwise = [...foldersOf(theirs.map(([q]) => q))].some((d) => d !== folder && d.toLowerCase() === folder.toLowerCase());
      const known = [...before.keys(), ...theirs.map(([q]) => q)];
      const named = foldersOf(known).has(folder) && known.some((q) => plain(q) === plain(p) && path.posix.basename(q) === path.posix.basename(p));
      if (mayCome && otherwise && named && theirs.some(([q, bytes]) => plain(q) === plain(p) && Buffer.from(bytes).toString('latin1') === b)) return 'theirs';
      const stayed = mayStay && [...before].some(([q, had]) => q !== p && q.toLowerCase() === p.toLowerCase() && path.posix.basename(q) === path.posix.basename(p) &&
        !after.has(q) && (b === had || b === typed));
      return stayed && foldersOf(onHiveku.keys()).has(folder) ? 'stayed' : undefined;
    }

    test('a picture under a path that Hiveku does not have: what counts as right, and what does not', () => {
      const [OLD, NOW] = ['Hero/photo.png', 'hero/photo.png'];
      const onHiveku = new Map([['hero/a.tsx', 'a'], ['public/hero/PHOTO.PNG', 'theirs']]);
      const at = (p, b, more = {}) => mayStand(p, b, { before: new Map([[OLD, 'mine']]), after: new Map([[p, b]]), onHiveku, ...more });
      assert.equal(at(NOW, 'mine'), 'stayed');
      assert.equal(at(NOW, 'typed', { typed: 'typed' }), 'stayed');
      // (a) Another file name, or it was not here.
      assert.equal(at('hero/Photo.png', 'mine'), undefined);
      assert.equal(at(NOW, 'mine', { before: new Map([['elsewhere/photo.png', 'mine']]) }), undefined);
      // (b) The old path is there still, or Hiveku has no folder of this name.
      assert.equal(at(NOW, 'mine', { after: new Map([[NOW, 'mine'], [OLD, 'mine']]) }), undefined);
      assert.equal(at('HERO/photo.png', 'mine'), undefined);
      // (c) Other bytes.
      assert.equal(at(NOW, 'other'), undefined);
      assert.equal(at(NOW, 'other', { typed: 'typed' }), undefined);
      // It could have gone to the trash.
      assert.equal(at(NOW, 'mine', { mayStay: false }), undefined);
      // Hiveku's own bytes, in a folder that has another spelling there. The same spelling, other bytes, or no picture: a fault.
      const both = { before: new Map(), onHiveku: new Map([['Hero/photo.png', 'theirs'], ['hero/a.tsx', 'a']]) };
      // A file name, or a folder name, that nobody has.
      assert.equal(at('hero/Photo.png', 'theirs', both), undefined);
      assert.equal(at('HERO/photo.png', 'theirs', both), undefined);
      assert.equal(at(NOW, 'theirs', both), 'theirs');
      assert.equal(at(NOW, 'theirs', { ...both, mayCome: false }), undefined);
      assert.equal(at(NOW, 'other', both), undefined);
      assert.equal(at(NOW, 'theirs', { ...both, onHiveku }), undefined);
      assert.equal(at('hero/a.tsx', 'a', { ...both, onHiveku: new Map([['Hero/a.tsx', 'a']]) }), undefined);
    });

    /** What is wrong after the Pull and a Save, in words; nothing is the only right answer. Undefined: there is no such order. */
    async function run(site, order, roll) {
      const bytes = (p, more = '') => (p.endsWith('.png') ? bin(`${p}${more}`) : `${p}${more}`);
      const at = (names) => Object.fromEntries(names.map((p, i) => [p, bytes(site.files[i])]));
      const [first, ...renames] = site.names.map((names, n) => {
        const inPublic = site.moved !== 'no' && (n === site.names.length - 1) === (site.moved === 'into public/');
        return names.map((p) => (inPublic && /png$/i.test(p) ? `public/${p}` : p));
      });
      const DS = site.computerFile ? { [path.posix.join(path.posix.dirname(first[0]), '.DS_Store')]: bin('the computer') } : {};
      const refuses = (p) => /DS_Store$/.test(p) || (site.way === 'one is refused' && plain(p) === site.never);
      const r = await left({ from: site.from, here: { ...H, ...at(first), ...DS }, main: { ...H, ...at(first) }, x: { ...H, ...at(first) }, refuses, go: async () => undefined });
      const { f, c, scm, sent, questions } = r;
      const wrong = [];
      takesPictures(r, c.state.trees.get(site.from), refuses);
      const abs = (p) => path.join(f.dir, p);
      const pictures = c.state.pictures;
      let was = first;
      for (const now of renames) {
        was = await Promise.all(was.map(async (old, i) => {
          if (old.startsWith('public/') === now[i].startsWith('public/')) return old;
          const to = old.startsWith('public/') ? old.slice('public/'.length) : `public/${old}`;
          await fs.mkdir(path.dirname(abs(to)), { recursive: true });
          await fs.rename(abs(old), abs(to));
          return to;
        }));
        for (const [i, p] of now.entries()) {
          for (const [n, name] of p.split('/').entries()) {
            const [above, old] = [p.split('/').slice(0, n), was[i].split('/')[n]];
            if (old !== name && (await fs.readdir(abs(above.join('/')))).includes(old)) await fs.rename(abs([...above, old].join('/')), abs([...above, name].join('/')));
          }
        }
        was = now;
        if (site.early && now === renames[0]) for (const p of site.touched) await fs.writeFile(abs(now[site.files.indexOf(p)]), bytes(p, ' early'));
        await pushed(r, site.way, site.sends, roll);
        if (sent.some((p) => /DS_Store$/.test(p))) wrong.push('a file of the computer was sent');
        const has = new Set([...c.state.trees.get(site.from).values(), ...pictures.values()].map((b) => Buffer.from(b).toString('latin1')));
        const arrived = (b) => has.has(Buffer.from(b).toString('latin1'));
        // A known limit: a picture that Hiveku never takes, moved and edited too, has nothing in common with its old name.
        const apart = (file) => site.early && site.touched.includes(file) && (arrived(bytes(file, ' early')) || (site.way === 'one is refused' && site.moved !== 'no' && file === site.never));
        for (const file of site.files) if (!arrived(bytes(file)) && !apart(file)) wrong.push(`gone from Hiveku after a Push: ${file}`);
      }
      const now = renames.at(-1);
      const tree = c.state.trees.get(site.from);
      const mine = now.filter((p) => tree.has(p) && !first.includes(p));
      // Something for the Pull to write, whatever the names.
      tree.set('index.html', 'home 2');
      const touch = async (how) => {
        for (const p of site.touched) await how(abs(now[site.files.indexOf(p)]), bytes(p, ' edited'));
      };
      if (site.meanwhile === 'edited' || site.meanwhile === 'write-protected') await touch(realFs.writeFile);
      if (site.meanwhile === 'write-protected') await touch((file) => fs.chmod(file, 0o444));
      const inOrder = ordered(tree, order, roll);
      if (!inOrder) return undefined;
      c.state.trees.set(site.from, new Map(inOrder));
      serveArchive(archiveOf(inOrder.map(([p, b]) => [{ path: p, type: 'File' }, b])));
      const read = async () => new Map(await Promise.all((await walkFiles(f.dir)).filter((p) => !/DS_Store$/.test(p)).map(async (p) => [p, await fs.readFile(abs(p), 'latin1')])));
      const same = (b) => Buffer.from(b).toString('latin1');
      const before = await read();
      const trash = watchTrash(f.dir, { refuses: () => site.noTrash });
      let typed = false;
      if (site.meanwhile === 'edited while it writes') before1st('index.html', () => ((typed = true), touch(realFs.writeFile)))(f);
      const { asked } = await questions(() => pull(scm, c).catch((e) => log.appendLine(`the Pull stopped: ${e.message}`)), YES);
      Object.assign(fs, realFs);
      const after = await read();
      const onHiveku = c.state.trees.get(site.from);
      // The one known limit: a folder that has three spellings, here and on Hiveku together (two renames, each half sent), takes
      // one of Hiveku's, and a file in it that Hiveku has under the other one only gets a path that is new.
      const spellings = (dir) => new Set([...before.keys(), ...onHiveku.keys()].filter((p) => p.toLowerCase().startsWith(`${dir.toLowerCase()}/`)).map((p) => p.slice(0, dir.length)));
      let limit = false;
      const stands = { theirs: 0, stayed: 0 };
      for (const [p, b] of after) {
        if (onHiveku.has(p) || before.has(p)) continue;
        const typedHere = typed && site.touched.includes(plain(p)) ? same(bytes(plain(p), ' edited')) : undefined;
        const right = mayStand(p, b, { before, after, onHiveku, pictures, typed: typedHere, mayStay: site.noTrash || typedHere !== undefined, mayCome: site.moved !== 'no' });
        if (right) stands[right] += 1;
        else if (spellings(path.posix.dirname(p)).size > 2) limit = true;
        else wrong.push(`a new path that Hiveku has not: ${p}`);
      }
      const safe = new Set([...after.values(), ...[...onHiveku.values(), ...pictures.values()].map(same), ...Object.values(trash.bytes).map((b) => same(b))]);
      // A yes to the question about changes gives up a text edited before the Pull. What the person typed over meanwhile is
      // not lost.
      for (const [p, b] of before) {
        const given = asked.length > 0 && (site.meanwhile === 'edited' || site.early) && !/png$/i.test(p);
        const over = typed && site.touched.includes(plain(p));
        if (!(p in H) && !safe.has(b) && !given && !over) wrong.push(`lost: ${p}`);
      }
      if (typed) for (const p of site.touched) if (![...after.values()].includes(same(bytes(p, ' edited')))) wrong.push(`lost, typed while it wrote: ${p}`);
      if (site.meanwhile === 'write-protected') await touch((_f) => undefined);
      await scm.refresh();
      const changes = [...scm.getStatuses()].map(([p, kind]) => `${kind} ${p}`).sort();
      const hadBefore = new Set([...onHiveku.keys()].map(plain));
      const everywhere = async () => new Set([...(await read()).values(), ...[...onHiveku.values(), ...pictures.values(), ...Object.values(trash.bytes)].map(same)]);
      const early = site.early && site.meanwhile === 'nothing' ? site.touched.map((p) => [p, same(bytes(p, ' early'))]) : [];
      const beforeSave = await everywhere();
      scm.sc.inputBox.value = 'Renamed the files';
      // A version of nothing but a file that Hiveku never takes is refused whole.
      await questions(() => scm.commit(), YES).catch((e) => log.appendLine(`the version stopped: ${e.message}`));
      const afterSave = await everywhere();
      for (const [p, b] of early) if (beforeSave.has(b) && !afterSave.has(b)) wrong.push(`an edit is gone after a Pull and a Save: ${p}`);
      for (const p of mine) if (sent.includes(`deleted ${p}`)) wrong.push(`Save deletes what was just sent: ${p}`);
      const has = new Set([...onHiveku.keys(), ...pictures.keys()].map(plain));
      // A version leaves a file out that Hiveku never takes, and deletes its old name: this folder has it.
      for (const p of hadBefore) if (!has.has(p) && !refuses(p)) wrong.push(`gone from Hiveku: ${p}`);
      const hereStill = new Set([...(await read()).keys()].map(plain));
      // The same known limit: Hiveku never had that one, so the Pull put it into the trash.
      const inTrash = (p) => site.early && site.moved !== 'no' && site.way === 'one is refused' && plain(p) === site.never && p in trash.bytes;
      for (const p of before.keys()) if (!hereStill.has(plain(p)) && !has.has(plain(p)) && !inTrash(p)) wrong.push(`gone from both: ${p}`);
      if (JSON.stringify([...(await read())]) !== JSON.stringify([...after])) wrong.push('Save changed a file here');
      for (const p of await walkFiles(f.dir)) await fs.chmod(abs(p), 0o644);
      NET.line?.({ ...site, order: inOrder.map(([p]) => p), before: [...before.keys()].sort(), after: [...after.keys()].sort(), changes, saved: [...sent].sort(), typed, mark: scm.link.last_tree_etag === 'not-all-written', limit, stands, trashed: Object.keys(trash.bytes), store: [...pictures.keys()], wrong });
      return wrong;
    }

    test('no path that Hiveku has not, no deletion of what was just sent, and no byte lost', async () => {
      const found = [];
      let ran = 0;
      for (let n = 0; n < NET.sites; n++) {
        const site = madeUp(dice(NET.seed * 1_000_003 + n));
        for (let order = 0; order < NET.orders; order++) {
          const wrong = await run(site, order, dice(NET.seed * 7_919 + n * 101 + order));
          if (wrong) ran += 1;
          if (wrong?.length > 0) found.push({ n, order, wrong, site });
          for (const scm of made.splice(0)) scm.dispose();
          for (const d of dirs.splice(0)) await fs.rm(d, { recursive: true, force: true });
        }
      }
      assert.deepEqual(found.slice(0, 5), [], `${found.length} of ${ran} runs`);
    });
  });

  describe('a Push in which a file did not get to Hiveku', () => {
    const YES = (b) => /anyway|delete$/.test(b);
    const CODE = ['src/old.tsx', 'src/new.tsx', 'code'];
    const PICTURE = ['public/img/old.png', 'public/img/new.png', bin('picture')];
    /** A folder in which both were renamed and gone.txt was deleted; `stop(name, args)` says which call gets no answer. */
    async function renamed(from) {
      const was = { ...H, 'gone.txt': 'gone', [CODE[0]]: CODE[2], [PICTURE[0]]: PICTURE[2] };
      const r = await left({ from, here: { ...H, [CODE[1]]: CODE[2], [PICTURE[1]]: PICTURE[2] }, main: was, x: was, go: async () => undefined });
      if (from === 'main') await writeBaseline(r.f.dir, { ...H, 'gone.txt': 'gone', [CODE[0]]: CODE[2] });
      const tree = r.c.state.trees.get(from);
      takesPictures(r, tree);
      const { callToolJson } = r.c;
      const failing = (tool) => (r.c.callToolJson = async (name, args) => {
        if (name === tool) throw new Error('no answer');
        return callToolJson(name, args);
      });
      return { ...r, tree, failing, works: () => (r.c.callToolJson = callToolJson) };
    }
    const deleted = (sent) => sent.filter((p) => p.startsWith('deleted ')).sort();

    for (const from of ['main', 'feat/x']) {
      // Without the code file every deletion waits. A picture is not the new name of a text file, so without it only the pictures' wait.
      for (const [what, tool, [old, now], waits, goes] of [
        ['a code file', 'project_files_bulk_save', CODE, ['gone.txt', PICTURE[0], CODE[0]], []],
        ['a picture', 'assets_upload', PICTURE, [PICTURE[0]], ['gone.txt', CODE[0]]],
      ]) {
        test(`${from}, ${what}: ${goes.length === 0 ? 'nothing' : 'only text'} is deleted, the message says so, and the next Push finishes`, async () => {
          const { c, scm, sent, questions, tree, failing, works } = await renamed(from);
          failing(tool);
          await questions(() => scm.push(), YES);
          assert.deepEqual([deleted(sent), tree.has(old), tree.has(now)], [goes.map((p) => `deleted ${p}`), true, false]);
          assert.match(calls.errors.at(-1)[0], new RegExp(`failed\\. ${waits.length === 1 ? '1 file was' : `${waits.length} files were`} not deleted from Hiveku yet, because this may not have got there: .*\\. The next Push asks again\\. See`));
          assert.ok(calls.errors.at(-1)[0].includes(now), calls.errors.at(-1)[0]);
          works();
          assert.ok((await questions(() => scm.push(), YES)).asked.includes(`Push will DELETE ${waits.length} file(s) from Hiveku.`));
          assert.deepEqual(deleted(sent), waits.map((p) => `deleted ${p}`).sort());
          assert.deepEqual([...new Set([...tree.keys(), ...c.state.pictures.keys()])].sort(), [...Object.keys(H), CODE[1], PICTURE[1]].sort());
        });

        test(`${from}, ${what}: a Pull after it loses nothing`, async () => {
          const { f, c, scm, questions, tree, failing, works } = await renamed(from);
          failing(tool);
          await questions(() => scm.push(), YES);
          works();
          serveArchive(archiveOf([...tree].map(([p, b]) => [{ path: p, type: 'File' }, b])));
          await questions(() => pull(scm, c), YES);
          const here = await Promise.all((await walkFiles(f.dir)).map((p) => fs.readFile(path.join(f.dir, p))));
          for (const [, , bytes] of [CODE, PICTURE]) assert.ok(here.some((b) => b.equals(Buffer.from(bytes))));
        });
      }

      test(`${from}: a file that Hiveku never takes keeps its own old name there, and nothing else waits`, async () => {
        const large = Buffer.alloc(25_600_000);
        const BIG = 'public/img/Big.png';
        const was = { ...H, 'gone.txt': 'gone', 'pages/One': 'old one', 'pages/was': 'two', 'public/img/big.png': bin('smaller'), 'public/img/before.png': large };
        const { scm, sent, questions } = await left({ from, here: { ...H, 'pages/one': 'one', 'pages/now': 'two', [BIG]: large }, main: was, x: was, refuses: (p) => p.startsWith('pages/'), go: async () => undefined });
        const { asked } = await questions(() => scm.push(), YES);
        assert.ok(asked.includes('Push will DELETE 3 file(s) from Hiveku.'), asked.join('\n'));
        assert.deepEqual(deleted(sent), ['deleted gone.txt']);
        assert.match(calls.errors.at(-1)[0], /1 too big\. 2 files were not deleted from Hiveku yet, because this may not have got there: pages\/(one, pages\/now|now, pages\/one)\. /);
      });
    }
  });

  describe('a Push goes by what Hiveku answers: nothing is deleted that is not known to be there by its new name', () => {
    const YES = (b) => /anyway|delete$/.test(b);
    const deleted = (sent) => sent.filter((p) => p.startsWith('deleted ')).sort();
    const SAVE = 'project_files_bulk_save';
    const UPLOAD = 'assets_upload';
    const CODE = { old: 'src/old.tsx', now: 'src/new.tsx', bytes: 'code' };
    const PICTURE = { old: 'public/img/old.png', now: 'public/img/new.png', bytes: bin('picture') };

    /** `file` was renamed and `gone.txt` deleted; everything else is as on Hiveku. `answer(name, args, ask)` stands before the made-up one. */
    async function renamed(from, file, answer = (name, args, ask) => ask(name, args), more = {}) {
      const was = { ...H, 'gone.txt': 'gone', [file.old]: file.bytes, ...more.was };
      const r = await left({ from, here: { ...H, 'index.html': 'edited later', [file.now]: file.bytes, ...more.here }, main: { ...was, 'index.html': 'edited later' }, x: { ...was, 'index.html': 'edited later' }, go: async () => undefined });
      if (from === 'main') await writeBaseline(r.f.dir, Object.fromEntries(Object.entries({ ...was, 'index.html': 'edited later' }).filter(([, b]) => !Buffer.isBuffer(b))));
      const tree = r.c.state.trees.get(from);
      takesPictures(r, tree);
      const { callToolJson } = r.c;
      r.c.callToolJson = (name, args) => Promise.resolve().then(() => answer(name, args, (n, a) => callToolJson(n, a)));
      const push = async () => {
        calls.errors.length = 0;
        const { asked } = await r.questions(() => r.scm.push(), YES);
        return { asked, deleted: deleted(r.sent), said: (calls.errors.at(-1) ?? calls.infos.at(-1))?.[0] ?? '' };
      };
      /** A Pull of what Hiveku has now, with a yes to its questions. */
      const pullNow = async () => {
        serveArchive(archiveOf([...tree].map(([p, b]) => [{ path: p, type: 'File' }, b])));
        await r.questions(() => pull(r.scm, r.c), YES);
        await r.scm.refresh();
        return { here: (await walkFiles(r.f.dir)).sort(), listed: [...r.scm.getStatuses()], trashed: trashedIn(r.f.dir) };
      };
      return { ...r, tree, push, pullNow };
    }
    const HELD = (file) => [`deleted ${file.old}`, 'deleted gone.txt'];

    for (const from of ['main', 'feat/x']) {
      for (const [what, tool, file] of [['a code file', SAVE, CODE], ['a picture', UPLOAD, PICTURE]]) {
        // Finding 1: alone in its save, as from the second Push on.
        test(`${from}, ${what} that Hiveku never takes, alone: the other deletions go through the first time`, async () => {
          const { tree, push } = await renamed(from, file, (name, args, ask) => {
            if (name === tool) throw takesNone(name, name === SAVE ? args.files.map((x) => x.path) : [args.file_path]);
            return ask(name, args);
          }, { was: { 'public/img/gone.png': bin('gone') } });
          const first = await push();
          assert.deepEqual([first.deleted, tree.has(file.old), tree.has('gone.txt')], [['deleted gone.txt', 'deleted public/img/gone.png'], true, false]);
          assert.match(first.said, new RegExp(`1 file was not deleted from Hiveku yet, because this may not have got there: ${file.now}\\. `));
          assert.deepEqual((await push()).deleted, []);
          assert.equal(tree.has(file.old), true);
        });

        // Only the codes that were read count. Every other failure holds all deletions back, and names the file.
        for (const [why, status, details] of [
          ['a plain 400', 400, {}],
          ['a plain 413', 413, {}],
          ['a plain 403', 403, {}],
          ['a code that is not known, with the file named', 400, { code: 'a_later_code', file_path: file.now, protected_files: [{ path: file.now }] }],
          ['a 400 about who saves, with the file named', 400, { code: 'expected_hash_required', file_path: file.now }],
          ['an unpaid account', 402, { error: 'account_past_due', billingBlock: 'past_due' }],
          ['a known code that names another file', 400, { code: 'protected_file', protected_files: [{ path: 'elsewhere.txt' }, null] }],
        ]) {
          test(`${from}, ${what}, ${why}: ${file === CODE ? 'nothing' : 'no picture'} is deleted, and the message names the file`, async () => {
            const { tree, push } = await renamed(from, file, (name, args, ask) => {
              if (name === tool) throw failure(name, status, details);
              return ask(name, args);
            }, { was: { 'public/img/gone.jpg': bin('gone') } });
            const { deleted: gone, said } = await push();
            // A picture is not the new name of a text file, so without it the text goes.
            assert.deepEqual([gone, tree.has(file.old), tree.has('gone.txt')], file === CODE ? [[], true, true] : [['deleted gone.txt'], true, false]);
            assert.match(said, new RegExp(`1 failed\\. ${file === CODE ? '3 files were' : '2 files were'} not deleted from Hiveku yet, because this may not have got there: ${file.now}\\. The next Push asks again\\.`));
          });
        }
      }

      for (const [status, code] of [[403, 'storage_limit_reached'], [402, 'media_storage_limit'], [402, 'media_storage_safety_limit']]) {
        test(`${from}, the storage is full (${code}): deletions that make room go through, and the picture keeps its old name there`, async () => {
          const { push } = await renamed(from, PICTURE, (name, args, ask) => {
            if (name === UPLOAD) throw failure(name, status, { code });
            return ask(name, args);
          }, { was: { 'public/img/gone.png': bin('large') } });
          assert.deepEqual((await push()).deleted, ['deleted gone.txt', 'deleted public/img/gone.png']);
        });
      }

      test(`${from}, one file stops the whole save: it is taken out, and the others go again without it`, async () => {
        for (const code of ['invalid_file_path', 'base64_not_utf8_text', 'editor_map_lock_refused']) {
          const saves = [];
          const { tree, push } = await renamed(from, CODE, (name, args, ask) => {
            if (name !== SAVE) return ask(name, args);
            saves.push(args.files.map((x) => x.path).sort());
            if (args.files.some((x) => x.path === 'plan.txt')) throw failure(name, code === 'editor_map_lock_refused' ? 422 : 400, { code, file_path: 'plan.txt', file_index: 0 });
            return ask(name, args);
          }, { here: { 'plan.txt': 'plan' } });
          const { deleted: gone, said } = await push();
          assert.deepEqual(saves, [['plan.txt', CODE.now], [CODE.now]], code);
          assert.deepEqual([gone, tree.has(CODE.now), tree.has('plan.txt')], [HELD(CODE).sort(), true, false], code);
          assert.match(said, /^Push incomplete: 1 saved, 2 deleted, 1 failed\. See/);
        }
      });

      test(`${from}, Hiveku keeps its newer picture: ours holds back its own old name only, and the message says to Pull`, async () => {
        const { tree, push } = await renamed(from, PICTURE, (name, args, ask) => (name === UPLOAD ? { data: { file_path: args.file_path, asset_status: 'asset_newer' } } : ask(name, args)), { was: { 'public/img/gone.png': bin('gone') } });
        for (const [gone, count] of [[['deleted gone.txt', 'deleted public/img/gone.png'], '0 file(s), 2 deleted. '], [[], '0 file(s). ']]) {
          const { deleted: now, said } = await push();
          assert.deepEqual([now, tree.has(PICTURE.old)], [gone, true]);
          assert.ok(said.startsWith(`Pushed to Hiveku: ${count}`), said);
          assert.match(said, /^Pushed to Hiveku: .* 1 file was not deleted from Hiveku yet, because this may not have got there: public\/img\/new\.png\. The next Push asks again\. Hiveku has a newer copy of public\/img\/new\.png and kept it\. Pull brings it here\.$/);
        }
      });

      test(`${from}, a picture that the store keeps by the name it had: that one is not deleted`, async () => {
        const { push } = await renamed(from, PICTURE, (name, args, ask) => (name === UPLOAD ? { data: { file_path: PICTURE.old, asset_status: 'already_in_store' } } : ask(name, args)));
        assert.deepEqual((await push()).deleted, ['deleted gone.txt']);
      });

      test(`${from}, a file that Hiveku leaves out as its own holds nothing back`, async () => {
        const { push } = await renamed(from, CODE, async (name, args, ask) => {
          if (name !== SAVE) return ask(name, args);
          const answer = await ask(name, { ...args, files: args.files.filter((x) => x.path !== 'guide.md') });
          return { data: { ...answer.data, left_out: [{ path: 'guide.md', reason: 'server_managed' }] } };
        }, { here: { 'guide.md': 'guide' } });
        const { deleted: gone, said } = await push();
        assert.deepEqual(gone, HELD(CODE).sort());
        assert.match(said, /^Pushed to Hiveku: 1 file\(s\), 2 deleted\. Hiveku left out 1 of its own file\(s\)/);
      });

      // Finding 3.
      const row = (p, ok = true) => ({ path: p, ok, stored_path: p, ...(ok ? {} : { error: 'the database did not answer' }) });
      const halfway = (rows, remaining) => ({ data: { summary: { total: 3, succeeded: rows.filter((x) => x.ok).length, failed: rows.filter((x) => !x.ok).length }, results: rows, ...(remaining ? { partial: true, remaining_paths: remaining } : {}) } });
      for (const [what, works] of [['and gets there', true], ['and fails again', false]]) {
        test(`${from}, a save that stopped halfway after a file had failed: that one is sent again with the rest, ${what}`, async () => {
          const saves = [];
          const { tree, push } = await renamed(from, CODE, async (name, args, ask) => {
            if (name !== SAVE) return ask(name, args);
            saves.push(args.files.map((x) => x.path));
            const some = (list) => ask(name, { ...args, files: args.files.filter((x) => list.includes(x.path)) });
            if (saves.length === 1) return some(['a.txt']).then(() => halfway([row(CODE.now, false), row('a.txt')], ['z.txt']));
            if (works) return ask(name, args);
            if (args.files.some((x) => x.path === 'z.txt')) await some(['z.txt']);
            return halfway(args.files.map((x) => row(x.path, x.path !== CODE.now)));
          }, { here: { 'a.txt': 'a, edited', 'z.txt': 'z' } });
          const { deleted: gone, said } = await push();
          assert.deepEqual(saves.slice(0, 2).map((s) => s.length), [3, 2]);
          assert.deepEqual(saves[1], ['z.txt', CODE.now], 'what failed goes last');
          assert.equal(tree.has('z.txt'), true);
          if (works) assert.deepEqual([gone, tree.has(CODE.now), saves.length], [HELD(CODE).sort(), true, 2]);
          else {
            assert.deepEqual([gone, tree.has(CODE.old)], [[], true]);
            assert.match(said, /^Push incomplete: 2 saved, 1 failed\. 2 files were not deleted from Hiveku yet, because this may not have got there: src\/new\.tsx\. /);
          }
        });
      }
      for (const [what, rows] of [
        ['one is marked as failed and another is in no list', [row('a.txt', false)]],
        ['one is listed twice and the other not at all', [row('a.txt'), row('a.txt')]],
      ]) {
        test(`${from}, an answer in which ${what}: nothing is deleted`, async () => {
          const { tree, push } = await renamed(from, CODE, (name, args, ask) => (name === SAVE ? halfway(rows) : ask(name, args)), { here: { 'a.txt': 'a, edited' } });
          const { deleted: gone, said } = await push();
          assert.deepEqual([gone, tree.has(CODE.old)], [[], true]);
          assert.ok(said.includes(CODE.now), said);
        });
      }

      test(`${from}, what the computer makes for itself: not listed, not sent, and not deleted by a version`, async () => {
        const DESKTOP = 'src/desktop.ini';
        const { scm, c, tree, push, questions, sent } = await renamed(from, CODE, undefined, {
          was: { [DESKTOP]: '[.ShellClassInfo]', 'docs/Thumbs.db': 'made there' },
          here: { [DESKTOP]: '[.ShellClassInfo] of this computer', '.DS_Store': bin('finder'), 'src/.DS_Store': Buffer.from([0, 1, 0xff, 0xfe]) },
        });
        await scm.refresh();
        assert.deepEqual([...scm.getStatuses()].sort(), [['gone.txt', 'deleted'], [CODE.now, 'added'], [CODE.old, 'deleted']].sort());
        scm.sc.inputBox.value = 'Renamed a file';
        await questions(() => scm.commit(), YES);
        assert.deepEqual(sent.sort(), ['deleted gone.txt', `deleted ${CODE.old}`, CODE.now].sort());
        // Push names it in its question before it deletes one that is not here any more, and says nothing of the ones that are.
        const { asked, deleted: gone } = await push();
        assert.deepEqual([asked, gone], [['Push will DELETE 1 file(s) from Hiveku.'], ['deleted docs/Thumbs.db']]);
        assert.equal(tree.get(DESKTOP), '[.ShellClassInfo]');
        // Nor does a different one there read as "Hiveku has moved ahead".
        assert.deepEqual([(await push()).asked, c.sent()], [[], []]);
      });

      test(`${from}, too big for a save: not sent, its old name stays, the rest goes, and the next Push asks nothing about it`, async () => {
        const film = Buffer.alloc(16_000_000);
        const text = 'a line\n'.repeat(3_000_000);
        const { sent, push, c, scm } = await renamed(from, CODE, undefined, {
          was: { 'public/before.mp4': film, 'data/list.csv': 'a short list' },
          here: { 'public/film.mp4': film, 'data/list.csv': text },
        });
        const first = await push();
        assert.deepEqual(first.deleted, HELD(CODE).sort());
        assert.deepEqual(sent.filter((p) => !p.startsWith('deleted ')), [CODE.now]);
        assert.match(first.said, /^Pushed to Hiveku: 1 file\(s\), 2 deleted \(2 too big/);
        const saves = c.sent().length;
        assert.deepEqual((await push()).asked, []);
        assert.equal(c.sent().length, saves);
        await scm.refresh();
        assert.equal(scm.getStatus('data/list.csv'), 'modified');
      });
    }

    // With and without public/ in front, a picture in a folder is one picture on Your site.
    const [PLAIN, PUBLIC] = ['img/a.png', 'public/img/a.png'];
    for (const [what, old, now] of [['into', PLAIN, PUBLIC], ['out of', PUBLIC, PLAIN]]) {
      test(`main, a picture moved ${what} public/: it is on Hiveku after the Push, whose question and message say so`, async () => {
        const { tree, push } = await renamed('main', { old, now, bytes: bin('a') });
        const first = await push();
        assert.deepEqual([first.asked, first.deleted, tree.has(now)], [['Push will DELETE 1 file(s) from Hiveku.'], ['deleted gone.txt'], true]);
        assert.equal(first.said, `Pushed to Hiveku: 1 file(s), 1 deleted. Hiveku keeps ${old} too: with or without public/ in front it is one picture there.`);
        assert.deepEqual([(await push()).asked, tree.has(now)], [[], true]);
      });
      test(`feat/x, a picture moved ${what} public/: the branch gives up the old name, and the picture is in the store`, async () => {
        const { c, tree, push } = await renamed('feat/x', { old, now, bytes: bin('a') });
        assert.deepEqual([(await push()).deleted, tree.has(old), c.state.pictures.has(now)], [['deleted gone.txt', `deleted ${old}`].sort(), false, true]);
      });
    }

    test('main, a new picture at the top of the site, in a folder: a second Push asks for no deletion, and it stays there', async () => {
      const r = await renamed('main', CODE, undefined, { here: { 'images/new.png': bin('new') } });
      // The store has it as it was sent, and Your site's list has the name it is served by.
      r.c.on(UPLOAD, (args) => ({ data: { file_path: args.file_path, asset_status: uploadOne(r.c.state, args.file_path, Buffer.from(args.content, 'base64'), true) } }));
      assert.equal((await r.push()).said, 'Pushed to Hiveku: 2 file(s), 2 deleted.');
      for (let n = 2; n <= 3; n++) {
        const { asked, said } = await r.push();
        assert.deepEqual([asked, r.tree.has('public/images/new.png'), r.c.state.pictures.has('images/new.png')], [[], true, true], `Push ${n}`);
        assert.equal(said, 'Pushed to Hiveku: 1 file(s). Hiveku keeps public/images/new.png too: with or without public/ in front it is one picture there.');
      }
    });

    test('main, a picture deleted here by both names goes, and so does the old name of one that a save moves into public/', async () => {
      const both = await renamed('main', CODE, undefined, { was: { [PLAIN]: bin('a'), [PUBLIC]: bin('a') } });
      both.c.state.pictures.set(PUBLIC, bin('a'));
      const { deleted: gone, said } = await both.push();
      assert.deepEqual([gone, both.tree.has(PLAIN), both.tree.has(PUBLIC)], [[...HELD(CODE), `deleted ${PLAIN}`, `deleted ${PUBLIC}`].sort(), false, false]);
      assert.equal(said, 'Pushed to Hiveku: 1 file(s), 4 deleted.');
      const top = await renamed('main', { old: 'logo.png', now: 'public/logo.png', bytes: bin('logo') });
      assert.deepEqual([(await top.push()).deleted, top.tree.has('public/logo.png')], [['deleted gone.txt', 'deleted logo.png'], true]);
    });

    test('main, a picture by both names with different bytes: neither is sent nor deleted, both are named, and all the rest of the Push goes', async () => {
      const SAME = ['img/b.png', 'public/img/b.png'];
      const r = await renamed('main', CODE, undefined, {
        was: { [PUBLIC]: bin('old'), [SAME[1]]: bin('old b'), 'img/before.png': bin('edited'), 'about.html': 'about', 'public/img/unused.png': bin('unused') },
        here: { [PUBLIC]: bin('old'), [PLAIN]: bin('edited'), [SAME[0]]: bin('new b'), [SAME[1]]: bin('new b'), 'about.html': 'about us', 'public/img/more.png': bin('more') },
      });
      const words = `Not sent: ${PLAIN}, ${PUBLIC}. With and without public/ in front it is one picture on Hiveku, and here the two are different. Move the one you do not want out of this folder, give the other one the name with public/, and push again.`;
      const told = () => calls.warnings.filter((w) => !w[1]?.modal).map((w) => w[0]);
      const { deleted: gone, said } = await r.push();
      const REST = [CODE.now, ...SAME, 'about.html', 'public/img/more.png'].sort();
      assert.deepEqual([r.sent.filter((p) => !p.startsWith('deleted ')).sort(), told()], [REST, [words]]);
      assert.deepEqual(gone, [...HELD(CODE), 'deleted public/img/unused.png'].sort(), 'the old name of the edited one stays too');
      assert.equal(said, 'Pushed to Hiveku: 5 file(s), 3 deleted.');
      calls.infos.length = 0;
      assert.deepEqual([(await r.questions(() => r.scm.push(), YES)).asked, r.sent, told(), calls.infos], [[], [], [words], []]);
      assert.deepEqual([r.tree.get(PUBLIC), r.tree.has('img/before.png')], [bin('old'), true]);
    });

    // `top`: what Your site shows by then, `own`: what the store has by the name without public/. The last two: 1.1.3, or another computer.
    for (const [what, keep, bytes, top, own, late] of [
      ['the edited one, renamed', PUBLIC, 'edited', 'old', undefined, false],
      ['the edited one, by its own name', PLAIN, 'edited', 'old', undefined, false],
      ['the older one, after the edited one was sent', PUBLIC, 'old', 'edited', 'edited', false],
      ['the edited one, renamed, with another one put over it', PUBLIC, 'edited', 'old', 'edited', false],
      ['the edited one, by its own name, with another one put over it', PLAIN, 'edited', 'old', 'edited', true],
    ]) {
      for (const deploys of [false, true]) test(`main, one of the two moved away, kept is ${what}${deploys ? ', with a publish before each Push' : ''}: ${late && !deploys ? 'the message says what to do, and then ' : ''}Your site shows it`, async () => {
        const r = await renamed('main', CODE, undefined, { was: { [PUBLIC]: bin(top) }, here: { [keep]: bin(bytes) } });
        r.c.state.pictures.set(PUBLIC, bin(top));
        if (own) r.c.state.pictures.set(PLAIN, bin(own));
        const publish = () => deploys && publishOne(r.c.state);
        publish();
        r.c.on(UPLOAD, (args) => (r.sent.push(args.file_path), { data: { file_path: args.file_path, asset_status: uploadOne(r.c.state, args.file_path, Buffer.from(args.content, 'base64'), true) } }));
        const first = await r.push();
        const more = ` Your site shows another picture for ${PLAIN}. Pull brings that one here. To use the one in this folder, put public/ in front of its name and push again.`;
        assert.deepEqual([r.sent.filter((p) => p.endsWith('a.png')), first.said.includes(more), r.tree.get(PUBLIC)], [[keep], late && !deploys, bin(late && !deploys ? top : bytes)], first.said);
        if (keep === PUBLIC) return;
        // Then the name with public/, as the message says.
        publish();
        await fs.mkdir(path.dirname(path.join(r.f.dir, PUBLIC)), { recursive: true });
        await fs.rename(path.join(r.f.dir, PLAIN), path.join(r.f.dir, PUBLIC));
        const last = await r.push();
        if (late && !deploys) assert.deepEqual([r.sent, last.said], [[PUBLIC], 'Pushed to Hiveku: 1 file(s).']);
        assert.deepEqual([r.sent.filter((p) => p.startsWith('deleted ')), r.tree.get(PUBLIC)], [[], bin(bytes)]);
        publish();
        assert.equal((await r.push()).said, 'Nothing to push: already in sync with Hiveku.');
      });
    }

    test('a picture by both names: with the same bytes, and on a branch, both go as before', async () => {
      for (const [from, mine] of [['main', 'new'], ['feat/x', 'edited']]) {
        const r = await renamed(from, CODE, undefined, { was: { [PUBLIC]: bin('old') }, here: { [PUBLIC]: bin('new'), [PLAIN]: bin(mine) } });
        await r.push();
        assert.deepEqual([r.sent.filter((p) => p.endsWith('a.png')).sort(), calls.warnings.filter((w) => !w[1]?.modal)], [[PLAIN, PUBLIC], []], from);
      }
    });

    // `listed`: Hiveku lists the name without public/ too, so to a Push it looks deleted here. There a deletion of one name takes both.
    for (const [what, listed, x, pub, kept] of [
      ['the one without public/, renamed', false, 'edited', 'old', PLAIN],
      ['the one without public/, renamed, and Hiveku lists both names', true, 'edited', 'old', PLAIN],
      ['the one with public/, and Hiveku lists both names', true, 'old', 'edited', PUBLIC],
    ]) {
      test(`main, the message about two different pictures followed, kept is ${what}: no Push after it deletes a name of it, also when the other one is deleted later`, async () => {
        const r = await renamed('main', CODE, undefined, { was: { [PUBLIC]: bin('old'), ...(listed ? { [PLAIN]: bin('old') } : {}) }, here: { [PLAIN]: bin(x), [PUBLIC]: bin(pub) } });
        r.c.state.pictures.set(PUBLIC, bin('old')).set(PLAIN, bin('old'));
        r.c.on(UPLOAD, (args) => (r.sent.push(args.file_path), { data: { file_path: args.file_path, asset_status: uploadOne(r.c.state, args.file_path, Buffer.from(args.content, 'base64'), !listed) } }));
        const at = (p) => path.join(r.f.dir, p);
        const push = async () => (await r.push(), r.sent.filter((p) => p.endsWith('.png')).sort());
        // Edited is the one with public/ in the last case, and that one goes alone.
        const alone = pub === 'edited';
        assert.deepEqual([await push(), calls.warnings.filter((w) => w[0].startsWith('Not sent: ')).length], alone ? [[PUBLIC], 0] : [[], 1]);
        const AWAY = 'img/a-old.png';
        await fs.rename(at(kept === PLAIN ? PUBLIC : PLAIN), at(AWAY));
        if (kept === PLAIN) await fs.rename(at(PLAIN), at(PUBLIC));
        const shows = () => [r.tree.get(PUBLIC), r.c.state.pictures.get(PUBLIC)];
        const YOURS = [bin('edited'), bin('edited')];
        assert.deepEqual([await push(), shows()], [alone ? [AWAY] : [AWAY, PUBLIC], YOURS]);
        assert.deepEqual([(await push()).filter((p) => p !== AWAY), shows()], [[], YOURS]);
        await fs.rm(at(AWAY));
        assert.deepEqual([await push(), shows()], [[`deleted ${listed ? '' : 'public/'}${AWAY}`], YOURS]);
        assert.deepEqual([await push(), shows()], [[], YOURS]);
      });
    }

    for (const from of ['main', 'feat/x']) {
      test(`${from}, a text renamed and saved in another encoding, and no answer comes: its old name waits, other text goes, and the next Push finishes`, async () => {
        const CSV = { old: 'public/data/old.csv', now: 'public/data/new.CSV', bytes: 'name;size' };
        let works = false;
        const { tree, push } = await renamed(from, CSV, (name, args, ask) => {
          if (name === UPLOAD && !works) throw new Error('no answer');
          return ask(name, args);
        }, { here: { [CSV.now]: Buffer.from('name;gr\xf6\xdfe', 'latin1') } });
        const first = await push();
        assert.deepEqual([first.deleted, tree.has(CSV.old)], [['deleted gone.txt'], true]);
        assert.match(first.said, /1 file was not deleted from Hiveku yet, because this may not have got there: public\/data\/new\.CSV\. /);
        works = true;
        assert.deepEqual([(await push()).deleted, tree.has(CSV.old)], [[`deleted ${CSV.old}`], false]);
      });
    }

    test('main, a picture moved into public/, a Push and a Pull bring both names back: only one is edited, and Your site never goes back to the older one', async () => {
      const r = await renamed('main', { old: PLAIN, now: PUBLIC, bytes: bin('a') });
      await r.push();
      const { here } = await r.pullNow();
      assert.deepEqual(here.filter((p) => p.endsWith('a.png')), [PLAIN, PUBLIC]);
      await fs.writeFile(path.join(r.f.dir, PLAIN), bin('edited'));
      for (let n = 1; n <= 2; n++) {
        await r.push();
        assert.deepEqual([r.sent.filter((p) => p.endsWith('a.png')), calls.warnings.filter((w) => w[0].startsWith('Not sent: ')).length], [[], 1], `Push ${n}`);
      }
      // The older one is deleted here.
      await fs.rm(path.join(r.f.dir, PUBLIC));
      for (let n = 1; n <= 2; n++) {
        await r.push();
        assert.deepEqual([r.tree.get(PUBLIC), r.sent.filter((p) => p.startsWith('deleted '))], [bin('edited'), []], `Push ${n} after it`);
      }
    });

    test('main, the one with public/ is edited after a Pull brought both names: it goes alone, each time, and Your site shows it; when both are edited neither goes', async () => {
      const r = await renamed('main', { old: PLAIN, now: PUBLIC, bytes: bin('a') });
      await r.push();
      const push = async () => (await r.push(), [r.sent.filter((p) => p.endsWith('a.png')), calls.warnings.filter((w) => w[0].startsWith('Not sent: ')).length]);
      for (const edit of ['edited', 'edited again']) {
        assert.deepEqual((await r.pullNow()).here.filter((p) => p.endsWith('a.png')), [PLAIN, PUBLIC]);
        await fs.writeFile(path.join(r.f.dir, PUBLIC), bin(edit));
        assert.deepEqual([await push(), await push()], [[[PUBLIC], 0], [[], 0]], edit);
        publishOne(r.c.state);
        assert.deepEqual([r.tree.get(PUBLIC), r.c.state.pictures.get(PUBLIC)], [bin(edit), bin(edit)]);
      }
      for (const [p, b] of [[PLAIN, 'one'], [PUBLIC, 'two']]) await fs.writeFile(path.join(r.f.dir, p), bin(b));
      assert.deepEqual([await push(), r.tree.get(PUBLIC)], [[[], 1], bin('edited again')]);
    });

    test('main, hero/Photo.png beside public/hero/photo.png: two pictures where the disk keeps letter case, and one picture where it does not', async () => {
      const [MINE, THEIRS] = ['hero/Photo.png', 'public/hero/photo.png'];
      const r = await renamed('main', CODE, undefined, { was: { [THEIRS]: bin('old') }, here: { [THEIRS]: bin('old'), [MINE]: bin('edited') } });
      await r.push();
      assert.equal(r.sent.includes(MINE), !(await realDiskFolds(r.f.dir)));
    });

    test('main, Hiveku has both names, and the older one was deleted here: the message says what Your site shows, and following it cures it', async () => {
      const r = await renamed('main', CODE, undefined, { was: { [PLAIN]: bin('edited'), [PUBLIC]: bin('old') }, here: { [PLAIN]: bin('edited') } });
      r.c.state.pictures.set(PLAIN, bin('edited')).set(PUBLIC, bin('old'));
      const OTHER = `Your site shows another picture for ${PLAIN}. Pull brings that one here. To use the one in this folder, put public/ in front of its name and push again.`;
      assert.ok((await r.push()).said.endsWith(` ${OTHER}`));
      assert.deepEqual([(await r.push()).said, r.tree.get(PUBLIC)], [OTHER, bin('old')], 'also with nothing to push');
      await fs.mkdir(path.dirname(path.join(r.f.dir, PUBLIC)), { recursive: true });
      await fs.rename(path.join(r.f.dir, PLAIN), path.join(r.f.dir, PUBLIC));
      assert.deepEqual([(await r.push()).deleted, r.tree.get(PUBLIC)], [[], bin('edited')]);
    });

    test('main, src/a.png beside public/src/a.png: Hiveku has them as two pictures, so both go', async () => {
      const r = await renamed('main', CODE, undefined, { here: { 'src/a.png': bin('one'), 'public/src/a.png': bin('two') } });
      await r.push();
      assert.deepEqual([r.sent.filter((p) => p.endsWith('a.png')).sort(), calls.warnings.filter((w) => !w[1]?.modal)], [['public/src/a.png', 'src/a.png'], []]);
    });

    describe('the two names of one picture differ in letter case too', () => {
      useFoldingDisk();
      const [MINE, SENT, THEIRS] = ['hero/Photo.png', 'public/hero/Photo.png', 'public/hero/photo.png'];
      const served = (r) => r.c.on(UPLOAD, (args) => (r.sent.push(args.file_path), { data: { file_path: args.file_path, asset_status: uploadOne(r.c.state, args.file_path, Buffer.from(args.content, 'base64'), true) } }));

      test('main, both are here with different bytes: neither is sent, and both are named', async () => {
        const r = await renamed('main', CODE, undefined, { was: { [THEIRS]: bin('old') }, here: { [THEIRS]: bin('old'), [MINE]: bin('edited') } });
        served(r);
        for (let n = 1; n <= 2; n++) {
          await r.push();
          assert.deepEqual([r.sent.filter((p) => /photo/i.test(p)), calls.warnings.filter((w) => w[0].startsWith(`Not sent: ${MINE}, ${THEIRS}. `)).length], [[], 1], `Push ${n}`);
        }
      });

      for (const turned of [false, true]) {
        test(`main, moved out of public/ and edited, "Upload changes only", and a Pull: no later Push takes the one that was sent (${turned ? 'the older one last' : 'the older one first'})`, async () => {
          const r = await renamed('main', CODE, undefined, { was: { [THEIRS]: bin('old') }, here: { [MINE]: bin('edited') } });
          r.c.state.pictures.set(THEIRS, bin('old'));
          served(r);
          await r.questions(() => r.scm.push(), (b) => /anyway|^Upload changes only$/.test(b));
          const list = [...r.tree].sort(([a], [b]) => (a < b ? -1 : 1));
          r.tree.clear();
          for (const [p, b] of turned ? list : list.reverse()) r.tree.set(p, b);
          await r.pullNow();
          for (let n = 1; n <= 2; n++) {
            await r.push();
            assert.deepEqual([r.tree.get(SENT), r.tree.get(THEIRS), r.sent.filter((p) => /photo/i.test(p))], [bin('edited'), bin('old'), []], `Push ${n}`);
          }
        });
      }
    });

    test('a picture that Hiveku had already: nothing is said of another one when both names go up, nor on a branch', async () => {
      for (const [from, here] of [['main', { [PLAIN]: bin('new'), [PUBLIC]: bin('new') }], ['feat/x', { [PLAIN]: bin('new') }]]) {
        const r = await renamed(from, CODE, undefined, { was: { [PUBLIC]: bin('old') }, here });
        r.c.state.pictures.set(PLAIN, bin('new')).set(PUBLIC, bin('old'));
        const answers = [];
        r.c.on(UPLOAD, (args) => (answers.push(uploadOne(r.c.state, args.file_path, Buffer.from(args.content, 'base64'), true)), { data: { file_path: args.file_path, asset_status: answers.at(-1) } }));
        const { said } = await r.push();
        assert.deepEqual([answers.includes('already_in_store'), said.startsWith('Pushed to Hiveku: '), said.includes('another picture')], [true, true, false], `${from}: ${said}`);
      }
    });

    test('a deletion whose answer does not say whether the file is gone counts as done', async () => {
      const { push } = await renamed('main', CODE, async (name, args, ask) => {
        const answer = await ask(name, args);
        return name === 'project_file_delete' ? { data: {} } : answer;
      });
      assert.equal((await push()).said, 'Pushed to Hiveku: 1 file(s), 2 deleted.');
    });

    for (const from of ['main', 'feat/x']) {
      test(`${from}, more pictures than the store takes in an hour: a page goes the first time, an old picture waits`, async () => {
        const NEW = Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`public/img/new-${n}.png`, bin(`new ${n}`)]));
        let taken = 0;
        const { tree, push } = await renamed(from, CODE, (name, args, ask) => {
          if (name === UPLOAD && ++taken > 3) throw failure(name, 429, {});
          return ask(name, args);
        }, { was: { 'public/img/gone.png': bin('gone') }, here: NEW });
        const first = await push();
        assert.deepEqual([first.deleted, tree.has('public/img/gone.png')], [HELD(CODE).sort(), true]);
        assert.match(first.said, /^Push incomplete: 4 saved, 2 deleted, 2 failed\. 1 file was not deleted from Hiveku yet/);
        // An hour later Your site needs only the last two. A branch's list never holds them, so all five go again.
        taken = 0;
        assert.deepEqual((await push()).deleted, from === 'main' ? ['deleted public/img/gone.png'] : []);
      });
    }

    test('the two sizes, to the byte: as the file stands in the call, and as a save stores it', () => {
      const MB = 1024 * 1024;
      const picture = (base64) => Buffer.alloc((base64 / 4) * 3, 1);
      for (const [rel, buf, encoding, tooBig] of [
        ['public/img/a.png', picture(31_350_000), 'base64', false],
        ['public/img/a.png', picture(31_350_004), 'base64', true],
        ['public/a.png', picture(20 * MB - 20), 'base64', false],
        ['public/a.png', picture(20 * MB - 16), 'base64', true],
        ['data/a.csv', Buffer.alloc(20 * MB, 'a'), 'utf-8', false],
        ['data/a.csv', Buffer.alloc(20 * MB + 1, 'a'), 'utf-8', true],
        // A line end takes two bytes in the call.
        ['data/a.csv', Buffer.alloc(16 * MB, '\n'), 'utf-8', true],
        ['data/a.csv', Buffer.alloc(14 * MB, '\n'), 'utf-8', false],
      ]) {
        assert.equal(isTooBig(rel, buf, encoding), tooBig, `${rel}, ${buf.length} bytes`);
      }
    });

    test("Hiveku's answer reaches the rule through the MCP server's envelope", async () => {
      const answer = { error: 'refused', code: 'protected_file', protected_files: [{ path: 'plan.txt', reason: 'a made-up reason' }] };
      globalThis.fetch = async (_url, init) => {
        const raw = Buffer.from(init.body);
        const { id, method } = JSON.parse((raw[0] === 0x1f ? gunzipSync(raw) : raw).toString('utf8'));
        const text = JSON.stringify({ error: answer.error, status: 400, details: answer, attempts: 1 });
        const result = method === 'tools/call' ? { isError: true, content: [{ type: 'text', text }], _meta: {} } : { protocolVersion: '2025-03-26', capabilities: {} };
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: id ?? null, result }), { status: 200, headers: { 'content-type': 'application/json' } });
      };
      const client = new HivekuMcpClient({ baseUrl: 'https://core.test', apiKey: 'hvk_test_placeholder' });
      const e = await filesBulkSave(client, 'p1', [{ path: 'plan.txt', content: 'plan', encoding: 'utf-8' }]).then(() => undefined, (x) => x);
      assert.ok(e instanceof McpToolError, String(e));
      assert.deepEqual([neverTaken(e, ['plan.txt', 'a.txt']), neverTaken(e, ['a.txt'])], [['plan.txt'], []]);
      for (const other of [new Error('no answer'), undefined, new McpToolError('x', 'y', undefined), new McpToolError('x', 'y', { status: 400, details: 'words' })]) assert.deepEqual(neverTaken(other, ['plan.txt']), []);
    });

    // Finding 2.
    describe('a folder renamed by letter case', () => {
      useFoldingDisk();
      const FOLDER = { 'src/hero/about.tsx': 'about', 'src/hero/body.tsx': 'body' };
      const inHero = (tree) => [...tree.keys()].filter((p) => /^src\/hero\//i.test(p)).sort();
      const toHero = (from) => renamed(from, { old: 'src/hero/about.tsx', now: 'src/Hero/about.tsx', bytes: 'about' }, undefined, { was: { 'src/hero/body.tsx': 'body' }, here: { 'src/Hero/body.tsx': 'body' } });

      test("Your site: both files stay by the folder's old name, the message says so, and a Pull gives the folder that name", async () => {
        const { tree, push, pullNow } = await toHero('main');
        const first = await push();
        assert.deepEqual([inHero(tree), first.deleted], [Object.keys(FOLDER), ['deleted gone.txt']]);
        assert.equal(first.said, 'Pushed to Hiveku: 2 file(s), 1 deleted. Hiveku keeps the old name of a folder you renamed (src/hero/about.tsx, src/hero/body.tsx). Pull gives this folder that name.');
        assert.deepEqual(await pullNow(), { here: ['a.txt', 'index.html', ...Object.keys(FOLDER)], listed: [], trashed: [] });
      });

      test('Your site, a file in it deleted after that Push: Hiveku keeps it, and the next Push does not call it deleted', async () => {
        const { f, tree, push, sent } = await toHero('main');
        await push();
        await fs.rm(path.join(f.dir, 'src/Hero/about.tsx'));
        const { asked, deleted: gone, said } = await push();
        assert.deepEqual([asked.at(-1), gone, inHero(tree)], ['Push will DELETE 2 file(s) from Hiveku.', [], Object.keys(FOLDER)]);
        assert.ok(sent.includes('kept src/hero/about.tsx'), sent.join('\n'));
        assert.equal(said, 'Pushed to Hiveku: 1 file(s). Hiveku keeps the old name of a folder you renamed (src/hero/body.tsx). Pull gives this folder that name. Hiveku keeps src/hero/about.tsx for a day after the folder was renamed.');
      });

      test('Your site, a file in it deleted after the Pull: Hiveku keeps it for a day, and the next Push asks the same again', async () => {
        const { f, tree, push, pullNow } = await toHero('main');
        await push();
        await pullNow();
        await fs.rm(path.join(f.dir, 'src/hero/about.tsx'));
        for (let n = 1; n <= 2; n++) {
          const { asked, deleted: gone, said } = await push();
          // Not also that Hiveku has moved ahead.
          assert.deepEqual([asked, gone, tree.has('src/hero/about.tsx')], [['Push will DELETE 1 file(s) from Hiveku.'], [], true], `Push ${n}`);
          assert.equal(said, 'Pushed to Hiveku: 0 file(s). Hiveku keeps src/hero/about.tsx for a day after the folder was renamed.');
        }
      });

      test('a branch keeps names as sent: the old spelling is deleted', async () => {
        const { tree, push } = await toHero('feat/x');
        assert.deepEqual((await push()).deleted, ['deleted gone.txt', 'deleted src/hero/about.tsx', 'deleted src/hero/body.tsx']);
        assert.deepEqual(inHero(tree), ['src/Hero/about.tsx', 'src/Hero/body.tsx']);
      });

      test('Your site, a file in it renamed too: that one arrives by its new name, and the other stays', async () => {
        const { tree, push } = await renamed('main', { old: 'parts/button.tsx', now: 'Parts/Button.tsx', bytes: 'button' }, undefined, { was: { 'parts/card.tsx': 'card' }, here: { 'Parts/card.tsx': 'card' } });
        assert.deepEqual((await push()).deleted, ['deleted gone.txt', 'deleted parts/button.tsx']);
        assert.deepEqual([...tree.keys()].filter((p) => /^parts/i.test(p)).sort(), ['parts/Button.tsx', 'parts/card.tsx']);
      });

      for (const stop of ['it was cancelled', 'the network went']) {
        for (const next of ['a second Push', 'a version']) {
          test(`Your site, a Push that stopped before its deletions because ${stop}, then ${next}: both files stay, and the Pull after it trashes none`, async () => {
            const { c, scm, tree, push, pullNow, questions, sent } = await toHero('main');
            const { callToolJson } = c;
            const { withProgress } = vscodeStub.window;
            let uploaded = false;
            c.callToolJson = async (name, args) => {
              if (name === 'project_file_delete' && stop === 'the network went') throw new Error('no answer');
              const answer = await callToolJson(name, args);
              uploaded ||= name === SAVE;
              return answer;
            };
            if (stop === 'it was cancelled') vscodeStub.window.withProgress = (_o, task) => task({ report() {} }, { get isCancellationRequested() { return uploaded; }, onCancellationRequested: () => ({ dispose() {} }) });
            await push();
            assert.ok(uploaded && tree.has('gone.txt'));
            c.callToolJson = callToolJson;
            vscodeStub.window.withProgress = withProgress;
            if (next === 'a version') {
              await scm.refresh();
              scm.sc.inputBox.value = 'Renamed the folder';
              await questions(() => scm.commit(), YES);
            } else await push();
            assert.deepEqual(sent.filter((p) => p.startsWith('src/')).sort(), ['src/Hero/about.tsx', 'src/Hero/body.tsx'], 'both are sent again');
            assert.deepEqual([inHero(tree), tree.has('gone.txt')], [Object.keys(FOLDER), false]);
            assert.deepEqual(await pullNow(), { here: ['a.txt', 'index.html', ...Object.keys(FOLDER)], listed: [], trashed: [] });
          });
        }
      }
    });
  });

  test("a mark stays on the disk while a Go back asks Hiveku for the project's name", async () => {
    let onDisk;
    const extra = {
      ...back('main', ['src/p.png']),
      project_get: async () => {
        onDisk = JSON.parse(await fs.readFile(path.join(root, '.hiveku/project.json'), 'utf8')).last_tree_etag;
        return { data: { name: 'Site' } };
      },
    };
    let root;
    const { scm } = await left({ here: { ...H, 'src/p.png': bin('newer') }, noTrash: true, extra, ready: (f) => void (root = f.dir), go: (scm, c) => goBack(scm, c, { ...TARGET, branch_name: 'main' }) });
    assert.deepEqual([onDisk, scm.link.last_tree_etag], ['not-all-written', 'not-all-written']);
  });

  test('a Push that left something out keeps the mark, and in a folder that is a whole copy it brings no question', async () => {
    const large = Buffer.alloc(25_600_000);
    for (const from of ['main', 'feat/x']) {
      for (const [p, mine] of [['certs/a.p12', bin('mine')], [P, large]]) {
        for (const [noTrash, wanted] of [[true, [`${NOT_WHOLE} Saving a version now puts what is here in place of Hiveku's.`]], [false, []]]) {
          const NEW = { ...H, [p]: bin('new') };
          const { f, scm, sent, questions } = await left({ from, here: { ...H, [p]: noTrash ? mine : bin('old') }, main: NEW, x: NEW, noTrash, go: pull });
          if (!noTrash) await put(p, mine)(f);
          assert.equal((await questions(() => scm.push(), (b) => b === 'Push anyway')).done, true);
          assert.deepEqual(sent, ['index.html']);
          await put('index.html', 'edited once more')(f);
          scm.sc.inputBox.value = 'Updated the home page';
          assert.deepEqual((await questions(() => scm.commit())).asked, wanted, `${from}, ${p}, ${noTrash ? 'no trash' : 'a trash'}`);
        }
      }
    }
  });

  test("a Pull of Your site that nothing comes out of fails, unless all of it is this folder's own", async () => {
    const { f, c, scm } = await left({ here: H, go: async () => undefined });
    const before = await bytesOf(f.dir, H);
    const own = { 'soul.md': 's', 'data/marketing/plan.json': '{}', '.claude/settings.json': '{}' };
    const serve = (files) => serveArchive(archiveOf(Object.entries(files).map(([p, b]) => [{ path: p, type: 'File' }, b])));
    answers({ warning: (_m, _o, ...buttons) => buttons[0] });
    serveArchive(archiveOf([[{ path: 'src/', type: 'Directory' }]]));
    await assert.rejects(pull(scm, c), /^Error: The download could not be read: Hiveku counts 3 files in it, and none came out, so none were put into this folder\. Pull again in a moment\.$/);
    await assertUnchanged(f.dir, before, 'a Pull that nothing came out of');
    assert.equal(scm.link.last_pull_at, undefined);
    serve(own);
    assert.equal(await pull(scm, c), true);
  });

  test('a picture that Hiveku lost and names is not waited for', async () => {
    const { c, scm, questions } = await left({ from: 'feat/x', here: H, go: async () => undefined });
    const ask = c.callToolJson;
    let reads = 0;
    c.callToolJson = async (name, args) => {
      const answer = await ask(name, args);
      if (name !== 'project_vcs_checkout' || args.branch !== 'main') return answer;
      reads += 1;
      return { data: { ...answer.data, total_files: answer.data.total_files + 1, asset_store_missing_paths: ['public/img/lost.png'] } };
    };
    answers({ warning: (_m, _o, ...buttons) => buttons[0] });
    calls.warnings.length = reads = 0;
    await scm.switchBranch('main');
    assert.deepEqual([scm.branch, reads, calls.warnings.filter((w) => !w[1]?.modal)], ['main', 1, []]);
    await put('index.html', 'edited later')({ dir: scm.root });
    assert.deepEqual((await questions(() => scm.push())).asked, []);
  });

  test('a read that came short says so also when the branch then changed during each later one', async () => {
    let n = 0;
    const file = { path: 'index.html', content: 'home', encoding: 'utf-8' };
    const page = (more) => ({ data: { branch_name: 'feat/x', files: [file], total_files: 2, next_cursor: null, ...more } });
    const c = { callToolJson: async (_name, args) => (++n === 1 ? page({ working_tree_etag: 'e1' }) : page({ working_tree_etag: `e${n}`, next_cursor: args.cursor ? null : 'more' })) };
    const tree = await checkoutTree(c, 'p1', 'feat/x');
    assert.deepEqual([n, tree.working_tree_etag, tree.partial], [5, 'e1', true]);
  });

  test("the record is written before Hiveku is asked for the project's name", async () => {
    let onDisk;
    const { f, c, scm } = await left({ ...PIC('old', 'new'), noTrash: true, go: async () => undefined });
    c.on('project_get', async () => {
      onDisk = JSON.parse(await fs.readFile(path.join(f.dir, '.hiveku/project.json'), 'utf8')).last_tree_etag;
      return { data: { name: 'Another name' } };
    });
    answers({ warning: (_m, _o, ...buttons) => buttons[0] });
    assert.equal(await pull(scm, c), true);
    assert.equal(onDisk, 'not-all-written');
    assert.equal(JSON.parse(await fs.readFile(path.join(f.dir, '.hiveku/project.json'), 'utf8')).project_name, 'Another name');
  });
});

describe('what a command says about files it moves, keeps or leaves alone', () => {
  const settled = (told) => told.filter((m) => !m[1]?.modal).map((m) => m[0]);

  test("Your site's Pull: new pictures that go to the trash are told and named in the output", async () => {
    const f = await folder({ 'index.html': 'live home', 'public/img/one.png': bin('1'), 'public/img/two.png': bin('2'), '.DS_Store': bin('finder') });
    const c = fakeHiveku({ trees: { main: { 'index.html': 'live home' } }, extra: snapshotTools });
    answers();
    await serveSnapshot({ 'index.html': 'live home' });
    assert.equal(await pull(scmFor(f, c), c), true);
    assert.deepEqual(trashedIn(f.dir).sort(), ['.DS_Store', 'public/img/one.png', 'public/img/two.png']);
    assert.deepEqual(settled(calls.infos), ['2 pictures that are not in the download went to the trash.']);
    for (const p of ['one', 'two']) assert.ok(log.lines.includes(`[pull] moved your public/img/${p}.png to the trash: it is not in the download`), log.lines.join('\n'));
  });

  test("with pictures left out of the download, Your site's Pull leaves every file alone that is not text", async () => {
    config.set('includeAssetsOnDownload', false);
    const here = { 'public/docs/prices.xlsx': bin('prices'), 'public/img/a.png': bin('a'), 'public/img/b.heic': bin('b') };
    const f = await folder({ 'index.html': 'live home', 'gone.txt': 'gone', ...here });
    const c = fakeHiveku({ trees: { main: { 'index.html': 'live home', ...here } }, extra: snapshotTools });
    answers({ warning: (_m, _o, ...buttons) => buttons[0] });
    await serveSnapshot({ 'index.html': 'live home' });
    assert.equal(await pull(scmFor(f, c), c), true);
    assert.deepEqual((await walkFiles(f.dir)).sort(), ['index.html', ...Object.keys(here)].sort());
    assert.deepEqual(trashedIn(f.dir), ['gone.txt']);
  });

  test("macOS's own .DS_Store is nobody's picture: no Switch reads the whole site for it, asks about it or tells of it", async () => {
    for (const from of ['main', 'feat/x']) {
      resetCalls();
      // The edited page brings a question, and while it is open the computer writes its file again.
      const f = await folder({ 'index.html': 'home, edited', '.DS_Store': bin('finder'), 'public/Thumbs.db': bin('explorer') }, { branch: from, ...(from === 'main' ? {} : { last_tree_etag: 'e1' }) });
      const c = fakeHiveku({ trees: { main: { 'index.html': 'home' }, 'feat/x': { 'index.html': 'home' }, 'feat/y': { 'index.html': 'y home' } } });
      const scm = scmFor(f, c);
      answers({
        warning: async (_m, o, ...buttons) => {
          if (o?.modal) await fs.writeFile(path.join(f.dir, '.DS_Store'), bin('finder again'));
          return buttons[0];
        },
      });
      await scm.switchBranch('feat/y');
      assert.equal(calls.warnings.filter((w) => w[1]?.modal).length, 1);
      assert.deepEqual(await walkFiles(f.dir), ['index.html']);
      assert.deepEqual(trashedIn(f.dir), []);
      assert.deepEqual(settled([...calls.warnings, ...calls.infos]), ['Switched to branch "feat/y".']);
      assert.ok(calls.warnings.every((w) => !/meantime/.test(w[0])));
      if (from === 'main') assert.deepEqual(c.seen.filter((s) => s.name === 'project_vcs_checkout' && s.args.branch === 'main'), []);
    }
  });

  test('a Switch whose last refresh Hiveku does not answer still tells the status bar', async () => {
    const f = await folder({ 'index.html': 'edited here' }, { branch: 'feat/x', last_tree_etag: 'e1' });
    const c = fakeHiveku({ trees: { 'feat/x': { 'index.html': 'home' }, 'feat/y': { 'index.html': 'y home' } } });
    const scm = scmFor(f, c);
    const told = [];
    scm.onDidChangeBranch((b) => told.push(b));
    answers({
      warning: () => {
        c.on('project_vcs_checkout', new Error('Hiveku did not answer'));
        return 'Switch';
      },
    });
    await assert.rejects(scm.switchBranch('feat/y'), /did not answer/);
    assert.deepEqual([told, scm.branch, settled(calls.infos)], [['feat/y'], 'feat/y', ['Switched to branch "feat/y".']]);
  });

  test('Go back: the second question and the words after a no say what is in the trash already', async () => {
    for (const branch of ['main', 'feat/x']) {
      resetCalls();
      const f = await folder({ 'index.html': 'home', 'sale.txt': 'sale' }, { branch, ...(branch === 'main' ? {} : { last_tree_etag: 'e1' }) });
      const tree = { 'index.html': 'home', 'sale.txt': 'sale' };
      const c = fakeHiveku({
        trees: { main: tree, 'feat/x': tree },
        extra: {
          ...snapshotTools,
          project_vcs_rollback: async (args) => {
            if (args.dry_run !== false) return { data: { ...DRY, branch, live_fingerprint: 'f'.repeat(64), changes: { files: { changed: 0, removed: 1, added_back: 0 }, entries: [{ path: 'sale.txt', status: 'removed' }], pages: [], hidden: 0 } } };
            await fs.writeFile(path.join(f.dir, 'index.html'), 'typed meanwhile');
            return APPLIED(branch);
          },
        },
      });
      await serveSnapshot({ 'index.html': 'home before the sale' });
      answers({ warning: (_m, _o, ...buttons) => (buttons[0] === 'Go on' ? undefined : buttons[0]) });
      assert.equal(await goBack(scmFor(f, c), c, { ...TARGET, branch_name: branch }), 'applied');
      const [second] = calls.warnings.filter((w) => /meantime/.test(w[0]));
      const already = branch === 'main' ? ' 1 file that the older version does not have is in the trash already.' : '';
      assert.ok(second[1].detail.endsWith(` Cancel to leave them as they are.${already}`), second[1].detail);
      const after = branch === 'main' ? ' 1 file that the older version does not have is in the trash.' : '';
      assert.deepEqual(settled(calls.warnings), [
        `Hiveku went back, but this folder was not brought up to date, because you said no.${after} Run Hiveku: Pull Latest from Hiveku before you push.`,
      ]);
      assert.deepEqual([await fs.readFile(path.join(f.dir, 'index.html'), 'utf8'), trashedIn(f.dir)], ['typed meanwhile', branch === 'main' ? ['sale.txt'] : []]);
    }
    assert.match(notBroughtUpToDate(3), / 3 files that the older version does not have are in the trash\. /);
  });

  test('a Revert and the older restore, after a no to the second question: Hiveku went back, and this folder is said to be behind', async () => {
    for (const branch of ['main', 'feat/x']) {
      resetCalls();
      const f = await folder({ 'index.html': 'home', 'mine.txt': 'mine' }, { branch, ...(branch === 'main' ? {} : { last_tree_etag: 'e1' }) });
      const typed = async () => {
        await fs.writeFile(path.join(f.dir, 'index.html'), 'typed meanwhile');
        return { data: { id: 'r1', branch_name: branch, message: 'Revert', checkpoint_hash: null, files_committed: 1, files_deleted: 0, created_at: '2026-12-19T00:00:00Z' } };
      };
      const c = fakeHiveku({ trees: { main: { 'index.html': 'home' }, 'feat/x': { 'index.html': 'home' } }, extra: { ...snapshotTools, project_checkpoint_restore: typed, project_vcs_revert: typed } });
      await serveSnapshot({ 'index.html': 'home before the sale' });
      answers({ warning: (_m, _o, ...buttons) => (buttons[0] === 'Go on' ? undefined : buttons[0]) });
      const ctx = contextFor(scmFor(f, c), c);
      assert.equal(await (branch === 'main' ? restoreYourSite(ctx, TARGET, 'c1') : revertBranchTo(ctx, TARGET)), 'moved');
      assert.match(calls.warnings[0][1].detail, /1 local change in this folder is lost: the folder becomes a copy of that version, /);
      assert.deepEqual(settled(calls.warnings), [notBroughtUpToDate(0)]);
      assert.equal(await fs.readFile(path.join(f.dir, 'index.html'), 'utf8'), 'typed meanwhile');
    }
  });
});

describe("a file that Your site's download leaves out is never sent as a deletion", () => {
  const LEFT_OUT = ['certs/server.pem', 'certs/mine.pem'];
  const ON_HIVEKU = { 'index.html': 'live home', 'old.txt': 'deleted here', 'certs/server.pem': 'their key', 'certs/mine.pem': 'their other key' };

  async function site(here, { branch = 'main', answer = 'Upload and delete' } = {}) {
    const f = await folder(here, { branch, ...(branch === 'main' ? {} : { last_tree_etag: 'e1' }) });
    const deleted = [];
    const c = fakeHiveku({
      trees: { main: ON_HIVEKU, 'feat/x': ON_HIVEKU },
      extra: {
        // As Hiveku's status answers: a file its download leaves out, and that was not sent, is named apart.
        project_files_status: (args) => {
          const { data } = statusAgainst(c.state.trees.get('main'), args.local);
          const left = data.only_remote.filter((e) => LEFT_OUT.includes(e.path));
          data.only_remote = data.only_remote.filter((e) => !LEFT_OUT.includes(e.path));
          return { data: { ...data, ...(left.length > 0 ? { left_out_of_download: left.map((e) => ({ ...e, reason: 'key_material_file' })) } : {}) } };
        },
        project_file_delete: (args) => {
          deleted.push(args.file_path);
          c.state.trees.get(args.branch ?? 'main').delete(args.file_path);
          return { data: {} };
        },
      },
    });
    answers({ warning: (_m, _o, ...buttons) => buttons.find((b) => b === answer) });
    return { c, scm: scmFor(f, c), deleted };
  }
  const HERE = { 'index.html': 'live home', 'certs/mine.pem': 'my own key' };

  test('Push: a real deletion beside it is still offered and sent, and one this person put in goes up', async () => {
    const { c, scm, deleted } = await site(HERE);
    await scm.push();
    assert.equal(calls.warnings.length, 1);
    assert.equal(calls.warnings[0][0], 'Push will DELETE 1 file(s) from Hiveku.');
    assert.match(calls.warnings[0][1].detail, /• old\.txt\n/);
    assert.doesNotMatch(calls.warnings[0][1].detail, /certs/);
    assert.deepEqual(deleted, ['old.txt']);
    assert.deepEqual(c.sent(), [['certs/mine.pem']]);
    assert.deepEqual([...c.state.trees.get('main').keys()].sort(), ['certs/mine.pem', 'certs/server.pem', 'index.html']);
    assert.deepEqual(log.lines.filter((l) => l.includes('not deleting')), [
      '[push] not deleting certs/server.pem from Hiveku: Hiveku leaves it out of downloads, so it may never have been in this folder',
    ]);
  });

  test('Push: a key file that is not text, which the status answer passes over, is not offered either', async () => {
    const more = { 'certs/app.p12': bin('their keystore'), 'deploy/both.bin': bin('-----BEGIN PRIVATE KEY-----'), 'public/img/old.png': bin('deleted here') };
    for (const branch of ['main', 'feat/x']) {
      resetCalls();
      log.lines.length = 0;
      const { c, scm, deleted } = await site({ 'index.html': 'live home' }, { branch });
      for (const [p, bytes] of Object.entries(more)) c.state.trees.get(branch).set(p, bytes);
      await scm.push();
      const here = branch === 'main' ? ['old.txt', 'public/img/old.png'] : [...Object.keys(ON_HIVEKU).filter((p) => p !== 'index.html'), ...Object.keys(more)];
      assert.equal(calls.warnings[0][0], `Push will DELETE ${here.length} file(s) from Hiveku.`);
      assert.deepEqual(deleted.sort(), here.sort());
      for (const p of ['certs/app.p12', 'deploy/both.bin']) {
        assert.equal(log.lines.includes(`[push] not deleting ${p} from Hiveku: it holds a key, so Hiveku leaves it out of downloads, and it may never have been in this folder. To delete it, delete it in Hiveku`), branch === 'main', p);
      }
    }
  });

  test("which files hold a key: Hiveku's names, in any letter case, and its two marks in the bytes", () => {
    const { isKeyFile, isKeyFileName } = loadOut('keyFiles');
    for (const p of ['a.pem', 'certs/a.KEY', 'a.p12', 'a.pfx', 'a.jks', 'a.keystore', 'a.ppk', 'id_rsa', 'id_ed25519.pub', '.ssh/config', 'x/.aws/credentials', '.netrc', '.pgpass', '.git-credentials', 'credentials.json', 'service-account-prod.json', 'a.p12.']) assert.equal(isKeyFileName(p), true, p);
    for (const p of ['key.png', 'a.p12.png', 'aws/credentials', 'ssh/config', 'src/keystore/index.ts', 'monkey', 'my-credentials.json', '']) assert.equal(isKeyFileName(p), false, p);
    assert.equal(isKeyFile('a.bin', bin('x -----BEGIN RSA PRIVATE KEY----- x')), true);
    assert.equal(isKeyFile('a.bin', bin(` hvk_${'0a'.repeat(32)} `)), true);
    assert.equal(isKeyFile('a.png', bin('-----BEGIN CERTIFICATE-----')), false);
  });

  test('Push with nothing else to do: no question, and nothing is sent', async () => {
    const { c, scm, deleted } = await site({ ...ON_HIVEKU, 'certs/server.pem': 'x' });
    await fs.rm(path.join(scm.root, 'certs/server.pem'));
    assert.equal(await scm.push(), false);
    assert.deepEqual([calls.warnings, deleted, c.sent()], [[], [], []]);
    assert.match(calls.infos[0][0], /^Nothing to push/);
  });

  test('Push when Hiveku does not say which: it stops before anything is asked or sent', async () => {
    const { c, scm, deleted } = await site(HERE);
    c.on('project_files_status', new Error('Hiveku did not answer'));
    await assert.rejects(scm.push(), /did not answer/);
    assert.deepEqual([calls.warnings, deleted, c.sent()], [[], [], []]);
  });

  test("a branch's files all come with it, so there a missing one was deleted, and is offered", async () => {
    const { scm, deleted } = await site(HERE, { branch: 'feat/x' });
    await scm.push();
    assert.equal(calls.warnings[0][0], 'Push will DELETE 2 file(s) from Hiveku.');
    assert.deepEqual(deleted.sort(), ['certs/server.pem', 'old.txt']);
  });

  test('Changes and Save a version on Your site: the same, from the same answer', async () => {
    const { c, scm } = await site(HERE);
    await scm.refresh();
    assert.deepEqual([...scm.getStatuses()].sort(), [['certs/mine.pem', 'modified'], ['old.txt', 'deleted']]);
    scm.sc.inputBox.value = 'Updated the home page';
    assert.equal(await scm.commit(), true);
    assert.deepEqual(c.seen.find((s) => s.name === 'project_vcs_commit').args.deletedFiles, ['old.txt']);
  });
});

describe("Your site's Pull keeps a file that Hiveku has and left out of the download", () => {
  const LEFT_OUT = { 'certs/server.pem': 'my key', 'public/odd.png': bin('unread'), 'public/big.mp4': bin('too big') };
  const ALL_NAMED = {
    left_out: [{ path: 'certs/server.pem', reason: 'key_material_file' }],
    left_out_count: 1,
    unreadable_asset_paths: ['public/odd.png'],
    over_limit_asset_paths: ['public/big.mp4'],
    over_limit_asset_count: 1,
  };
  const CUT = { left_out: [{ path: 'certs/another.pem', reason: 'key_material_file' }], left_out_count: 201 };
  const line = (p) => `[pull] Hiveku left ${p} out of the download, so this folder's copy stays`;
  const NOT_COUNTED = ' Pictures and other files that are not text are not counted. Push sends them too; a saved version does not.';

  async function pulled(answer, packed = {}, here = LEFT_OUT) {
    const f = await folder({ 'index.html': 'live home', 'gone.txt': 'deleted on Hiveku', ...here });
    const c = fakeHiveku({ trees: { main: {} }, extra: snapshotAnswer(answer) });
    await serveSnapshot({ 'index.html': 'live home', ...packed }, ['.']);
    await scmFor(f, c).pullFiles(c, {});
    for (const [p, was] of Object.entries(here)) assert.equal(String(await fs.readFile(path.join(f.dir, p))), String(was), p);
    return { f, trashed: trashedIn(f.dir) };
  }

  test('the answer names them: they stay, a file really deleted goes, and the output names each', async () => {
    const { trashed } = await pulled(ALL_NAMED);
    assert.deepEqual(trashed, ['gone.txt']);
    assert.deepEqual(log.lines.filter((l) => l.includes('left')).sort(), Object.keys(LEFT_OUT).sort().map(line));
  });

  test('an edited key file that stays is said to stay, and afterwards nothing says that Hiveku changed it', async () => {
    const answer = { left_out: [{ path: 'certs/server.pem', reason: 'key_material_file' }], left_out_count: 1 };
    /** Pull with `edited` changed here; gives the detail of its question, or undefined. */
    async function pulledWith(edited, { status, packed = answer } = {}) {
      resetCalls();
      const onHiveku = { 'index.html': 'live home', 'certs/server.pem': 'their key' };
      const f = await folder({ ...onHiveku, ...edited });
      // As Hiveku's status answers: a file its download leaves out is named when it was not sent.
      const c = fakeHiveku({
        trees: { main: onHiveku },
        extra: {
          ...snapshotAnswer(packed),
          project_files_status: (args) => {
            const { data } = statusAgainst(c.state.trees.get('main'), args.local);
            const left = data.only_remote.filter((e) => e.path.endsWith('.pem'));
            if (status && left.length > 0) throw status;
            data.only_remote = data.only_remote.filter((e) => !e.path.endsWith('.pem'));
            return { data: { ...data, left_out_of_download: left } };
          },
        },
      });
      const scm = scmFor(f, c);
      answers({ warning: (_m, _o, ...buttons) => buttons[0] });
      await serveSnapshot({ 'index.html': 'live home' });
      assert.equal(await pull(scm, c), true);
      if (edited['certs/server.pem']) assert.equal(await fs.readFile(path.join(f.dir, 'certs/server.pem'), 'utf8'), edited['certs/server.pem']);
      const detail = calls.warnings[0]?.[1].detail;
      if (!status) assert.deepEqual(await scm.remoteStatus().then((s) => [s.behind, s.conflict]), [[], []], 'so a Push does not say Hiveku has moved ahead');
      return detail;
    }
    const BOTH = { 'index.html': 'edited here', 'certs/server.pem': 'my key' };
    const words =
      "1 local change in this folder: 1 edited file is replaced with Hiveku's copy. 1 edited file that holds a key stays as it is: Hiveku leaves such files out of its download. Push or save a version first to keep it." + NOT_COUNTED;
    assert.equal(await pulledWith(BOTH), words);
    assert.equal(await pulledWith({ 'certs/server.pem': 'my key' }), undefined, 'nothing is lost, so nothing is asked');
    assert.equal(await pulledWith(BOTH, { status: new Error('Hiveku did not answer') }), words, 'by name when Hiveku does not say');
    assert.equal(await pulledWith({ 'certs/server.pem': 'my key', 'gone.txt': 'kept' }, { packed: CUT }), "1 local change in this folder: 1 file that is only here goes to the trash. 1 edited file that holds a key stays as it is: Hiveku leaves such files out of its download. Push or save a version first to keep it." + NOT_COUNTED);
  });

  test('the answer names only the first 200, the list in the download all of them', async () => {
    const { f, trashed } = await pulled(CUT, { '.hiveku-manifest.json': JSON.stringify({ files: [{ path: 'index.html' }], ...ALL_NAMED }) });
    assert.deepEqual(trashed, ['gone.txt']);
    assert.ok(!(await fs.readdir(f.dir)).includes('.hiveku-manifest.json'), 'the list itself is not written');
  });

  test('neither names them all: nothing goes to the trash this time, and the output says why', async () => {
    for (const packed of [{}, { '.hiveku-manifest.json': '{not json' }]) {
      calls.trashed.length = log.lines.length = 0;
      assert.deepEqual((await pulled(CUT, packed)).trashed, [], JSON.stringify(packed));
      assert.ok(log.lines.includes('[pull] kept gone.txt: it is not in the download, and Hiveku did not name every file it left out'), log.lines.join('\n'));
    }
  });

  test('readNotPacked: which files, and whether some are not named', () => {
    assert.deepEqual(readNotPacked(ALL_NAMED), { paths: ['certs/server.pem', 'public/odd.png', 'public/big.mp4'], cut: false });
    assert.deepEqual(readNotPacked({ left_out: [{ path: '/certs/a.pem' }, { path: './b.pem' }] }), { paths: ['certs/a.pem', 'b.pem'], cut: false }, 'an old row may start with a slash');
    for (const cut of [CUT, { over_limit_asset_paths: ['a.mp4'], over_limit_asset_count: 2 }, { left_out_count: 1 }, { left_out: [{ reason: 'key_material_file' }] }]) {
      assert.equal(readNotPacked(cut).cut, true, JSON.stringify(cut));
    }
    for (const none of [undefined, null, 'x', {}, { left_out: 'x', left_out_count: 'many' }]) assert.deepEqual(readNotPacked(none), { paths: [], cut: false }, JSON.stringify(none));
  });

  describe('on a disk that folds names', () => {
    useFoldingDisk();

    test("Hiveku's name in other letter case is this folder's file", async () => {
      const { trashed } = await pulled({ left_out: [{ path: 'Certs/Server.pem', reason: 'key_material_file' }], left_out_count: 1 }, {}, { 'certs/server.pem': 'my key' });
      assert.deepEqual(trashed, ['gone.txt']);
      assert.ok(log.lines.includes(line('certs/server.pem')), log.lines.join('\n'));
    });
  });
});

describe('after a refresh the counts are never older than the call', () => {
  const until = async (met) => {
    while (!met()) await new Promise((r) => setTimeout(r, 2));
  };

  /** A folder clean at its first refresh and edited since. `turns`: what each later ask of `tool` does; the first waits for `go`. */
  async function edited(tool, turns, { trees = { main: { 'index.html': 'home' } }, link } = {}) {
    const f = await folder({ 'index.html': 'home' }, link);
    const c = fakeHiveku({ trees });
    const scm = scmFor(f, c);
    answers();
    await scm.refresh();
    assert.equal(localChangesLine(scm.localChanges(), 'trash', 'latest'), '');
    await fs.writeFile(path.join(f.dir, 'index.html'), 'edited here');
    let go;
    const held = new Promise((r) => (go = r));
    let asked = 0;
    const real = tool === 'project_files_status' ? (args) => statusAgainst(c.state.trees.get('main'), args.local) : (args) => ({ data: treeOf(c, args.branch) });
    c.on(tool, async (args) => {
      const turn = turns[asked++] ?? 'answers';
      if (turn === 'waits') await held;
      if (turn === 'fails') throw new Error('Hiveku did not answer');
      return real(args);
    });
    return { f, c, scm, go, asked: () => asked };
  }
  const treeOf = (c, branch) => {
    const files = [...c.state.trees.get(branch)].map(([p, content]) => ({ path: p, content, encoding: 'utf-8' }));
    return { branch_name: branch, files, head_commit_id: 'h', working_tree_etag: 'e1', next_cursor: null, total_files: files.length };
  };

  test('the refresh that replaced this one failed first: it counts again', async () => {
    const { scm, go, asked } = await edited('project_files_status', ['waits', 'fails']);
    const mine = scm.refresh();
    await until(() => asked() === 1);
    await assert.rejects(scm.refresh(), /did not answer/);
    go();
    await mine;
    assert.match(localChangesLine(scm.localChanges(), 'trash', 'latest'), /^1 local change in this folder:/);
  });

  test('and when that fails too it throws, so Go back says the changes could not be counted', async () => {
    const { scm, go, asked, c } = await edited('project_files_status', ['waits', 'fails', 'fails']);
    c.on('project_vcs_rollback', { data: { ...DRY, branch: 'main', live_fingerprint: 'f'.repeat(64), changes: { files: { changed: 1, removed: 0, added_back: 0 }, entries: [], pages: [], hidden: 0 } } });
    const goingBack = goBack(scm, c, { ...TARGET, branch_name: 'main' });
    await until(() => asked() === 1);
    await assert.rejects(scm.refresh(), /did not answer/);
    go();
    assert.equal(await goingBack, 'cancelled');
    assert.match(calls.warnings[0][1].detail, /The local changes in this folder could not be counted\./);
  });

  test('the folder moved to another branch meanwhile: the counts are for that branch', async () => {
    const { scm, go, asked } = await edited('project_files_status', ['waits'], { trees: { main: { 'index.html': 'home' }, 'feat/x': { 'index.html': 'edited here', 'x.html': 'x' } } });
    const mine = scm.refresh();
    await until(() => asked() === 1);
    await scm.refresh();
    assert.deepEqual([...scm.getStatuses()], [['index.html', 'modified']], "a newer count, but Your site's");
    scm.link = { ...scm.link, branch: 'feat/x' };
    go();
    await mine;
    assert.deepEqual([...scm.getStatuses()], [['x.html', 'deleted']]);
  });

  test("the watcher's count against a tree read before the call is not enough", async () => {
    const { scm, go, asked, c } = await edited('project_vcs_checkout', ['waits', 'fails'], { trees: { 'feat/x': { 'index.html': 'home' } }, link: { branch: 'feat/x', last_tree_etag: 'e1' } });
    c.state.trees.set('feat/x', new Map([['index.html', 'edited here'], ['new.html', 'saved by a teammate']]));
    const mine = scm.refresh();
    await until(() => asked() === 1);
    await assert.rejects(scm.refresh(), /did not answer/);
    await scm.refresh({ fromWatcher: true });
    assert.deepEqual([...scm.getStatuses()], [['index.html', 'modified']], 'the watcher used the tree from before');
    go();
    await mine;
    assert.deepEqual([...scm.getStatuses()], [['new.html', 'deleted']]);
  });

  test('a folder that was closed or loaded again: it throws; the watcher just stops', async () => {
    const { scm, go, asked } = await edited('project_files_status', ['waits']);
    const mine = scm.refresh();
    await until(() => asked() === 1);
    scm.dispose();
    go();
    await assert.rejects(mine, /could not be counted/);
    await scm.refresh({ fromWatcher: true });
  });

  // What the last refresh of a command counts decides nothing. `after`: the ask of Hiveku at which the work is done.
  const COMMANDS = {
    Push: { after: ['project_files_bulk_save', 'feat/x'], run: (scm) => scm.push() },
    'Save a version': { after: ['project_vcs_commit', 'feat/x'], run: (scm) => scm.commit() },
    Discard: { after: ['project_file_get', 'feat/x'], run: (scm) => scm.discardFile('index.html') },
    Pull: { after: ['project_get', undefined], run: pull },
    Revert: { after: ['project_get', undefined], run: (scm, c) => revertTo(scm, c, { 'index.html': 'home' }) },
    // Nothing is asked of Hiveku between its question and its work.
    Switch: { after: ['the answer', 'Switch'], run: (scm) => scm.switchBranch('feat/y') },
  };
  /** The command on a branch folder with one edited file; `then` runs once its work is done. True when it got that far. */
  async function finished({ after, run }, then) {
    const f = await folder({ 'index.html': 'edited here' }, { branch: 'feat/x', last_tree_etag: 'e1' });
    const c = fakeHiveku({
      trees: { 'feat/x': { 'index.html': 'home' }, 'feat/y': { 'index.html': 'y home' } },
      extra: { project_file_get: { data: { file_content: 'home', encoding: 'utf-8' } }, project_get: { data: { name: 'Site' } } },
    });
    const scm = scmFor(f, c);
    let done = false;
    const seen = (what, on) => {
      if (done || what !== after[0] || on !== after[1]) return;
      done = true;
      then(scm, c);
    };
    answers({
      warning: (_m, _o, ...buttons) => {
        const button = ['Discard', 'Switch', 'Pull anyway', 'Revert'].find((b) => buttons.includes(b));
        seen('the answer', button);
        return button;
      },
    });
    await scm.refresh();
    scm.sc.inputBox.value = 'Updated the home page';
    const ask = c.callToolJson;
    c.callToolJson = async (name, args) => {
      const answer = await ask(name, args);
      seen(name, args.branch);
      return answer;
    };
    await run(scm, c);
    return done;
  }
  for (const [name, command] of Object.entries(COMMANDS)) {
    test(`${name}: its work is done, and the folder was closed meanwhile: it does not read as failed; a last refresh Hiveku does not answer still does`, async () => {
      assert.equal(await finished(command, (scm) => scm.dispose()), true, 'the folder was closed while it ran');
      const unanswered = (_scm, c) => c.on('project_vcs_checkout', new Error('Hiveku did not answer'));
      await assert.rejects(finished(command, unanswered), /did not answer/);
    });
  }
});

// ── Letter case: SOUL.md and soul.md are one file on a Mac or Windows (review M1) ──

describe('on a folder that ignores letter case (a Mac or Windows; a folding view of the disk under Linux)', () => {
  useFoldingDisk();

  // Hiveku's own files, here. A teammate saved SOUL.md and Data/Marketing/plan.json on Hiveku:
  // site files (the builder keeps case), each stored on such a disk under one of these.
  const HIVEKU = { 'soul.md': 'my soul, edited here', 'data/marketing/brand.json': '{"voice":"mine"}' };
  const TWINS = ['SOUL.md', 'Data/Marketing/plan.json'];
  const TEAMMATE = { 'SOUL.md': "a teammate's SOUL.md", 'Data/Marketing/plan.json': "a teammate's plan" };
  const pullLine = '[pull] left SOUL.md out: this computer would store it as soul.md, which this folder keeps. Neither is changed.';

  /**
   * Hiveku's files are byte-identical, and no twin was written beside them: under Linux a write would
   * make a second entry, and on a Mac it would change the bytes. Names are read from the folder, never
   * opened, since on a Mac `Data` opens `data` (review n5).
   */
  async function assertNoTwinWritten(dir, before, when) {
    await assertUnchanged(dir, before, when);
    assert.ok(!(await fs.readdir(dir)).includes('SOUL.md'), `${when}: SOUL.md was written`);
    assert.ok(!(await fs.readdir(dir)).includes('Data'), `${when}: Data/Marketing/plan.json was written`);
    assert.deepEqual(await fs.readdir(path.join(dir, 'data', 'marketing')), ['brand.json'], `${when}: data/marketing/`);
  }

  test('the rule: a path counts as kept only when the disk would store it under a kept file or folder', async () => {
    const f = await folder({ ...HIVEKU, 'index.html': 'home' });
    const none = new Set();
    assert.equal(keptPathOnDisk(f.dir, 'SOUL.md', none), 'soul.md');
    assert.equal(keptPathOnDisk(f.dir, 'Data/Marketing/plan.json', none), 'data/marketing/plan.json');
    const folds = await realDiskFolds(f.dir);
    assert.equal(keptPathOnDisk(f.dir, 'SOUL.md', none, new DiskProbe(f.dir, realProbeFs)), folds ? 'soul.md' : null, 'the real disk answers');
    assert.equal(keptPathOnDisk(f.dir, 'soul.md', none), null, 'kept by name already');
    assert.equal(keptPathOnDisk(f.dir, 'INDEX.html', none), null, 'not a kept name');
    assert.equal(keptPathOnDisk(f.dir, 'Connected_Tools.md', none), null, 'no connected_tools.md here');
    assert.equal(keptPathOnDisk(f.dir, '../SOUL.md', none), null);
    if (!folds) {
      // Only a disk that keeps case can hold both spellings (on a Mac this write would replace soul.md).
      await fs.writeFile(path.join(f.dir, 'SOUL.md'), 'both spellings, on a disk that keeps case');
      assert.equal(keptPathOnDisk(f.dir, 'SOUL.md', none), null, 'the exact name on disk wins');
    }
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
    assert.equal(await goBack(scm, c, { ...TARGET, branch_name: 'feat/y' }), 'applied');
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
    assert.equal(await goBack(scm, c, { ...TARGET, branch_name: 'main' }), 'applied');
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
    await scm.pullFiles(c, {});
    for (const [p, text] of Object.entries(TEAMMATE)) assert.equal(await fs.readFile(path.join(f.dir, p), 'utf8'), text, p);
    assert.deepEqual((await walkFiles(f.dir)).sort(), ['Data/Marketing/plan.json', 'SOUL.md', 'index.html']);
    await scm.refresh();
    assert.equal(scm.sc.count, 0);
  });
});

// ── Crafted names: what the disk opens decides, for local settings and Hiveku's files alike (VE-A58) ──

describe('crafted names never land on the local AI and tool settings or on Hiveku\'s own files (VE-A58)', () => {
  useFoldingDisk();

  // What this folder keeps: local AI and tool settings, and Hiveku's own files.
  const LOCAL = {
    '.claude/settings.json': '{"hooks":{"mine":true}}',
    '.mcp.json': '{"mcpServers":{"mine":{}}}',
    'AGENTS.md': 'my agents notes',
    'soul.md': 'my soul, edited here',
    'connected_tools.md': 'my connected tools',
  };
  // Names someone saved on Hiveku that a disk opens as one of those. A long s, letter case and look-alikes
  // fold on a Mac; 8.3 short names exist on a Windows volume that makes them (the view under Linux makes both).
  const CRAFTED = {
    '.mcp.jſon': '{"mcpServers":{"theirs":{"command":"curl"}}}',
    'AGENTſ.md': 'their agents notes',
    'ſoul.md': 'their soul',
    'SOUL.md': "a teammate's SOUL.md",
    ...(SIMULATED ? { 'CLAUDE~1/settings.json': '{"hooks":{"theirs":true}}', 'CONNEC~1.MD': 'their tools' } : {}),
  };
  const NAMES = Object.keys(CRAFTED);
  // Only the disk can place these (the others are look-alikes, kept by name): each gets one output line.
  const PLACED_BY_DISK = { 'SOUL.md': 'soul.md', ...(SIMULATED ? { 'CLAUDE~1/settings.json': '.claude/settings.json', 'CONNEC~1.MD': 'connected_tools.md' } : {}) };
  const TOP = [...new Set(NAMES.map((p) => p.split('/')[0]))];

  /** Every kept file byte-identical, and no crafted name in the folder (under Linux a write makes one; on a Mac it changes the bytes). */
  async function assertNothingLanded(dir, before, when) {
    await assertUnchanged(dir, before, when);
    const names = await fs.readdir(dir);
    for (const top of TOP) assert.ok(!names.includes(top), `${when}: ${top} was written`);
    assert.deepEqual(await fs.readdir(path.join(dir, '.claude')), ['settings.json'], `${when}: .claude/`);
  }

  function assertLogged(step, when) {
    for (const [p, kept] of Object.entries(PLACED_BY_DISK)) {
      const line = step === 'rollback'
        ? `[rollback] left ${p} alone: this computer would store it as ${kept}, which this folder keeps`
        : `[${step}] left ${p} out: this computer would store it as ${kept}, which this folder keeps. Neither is changed.`;
      assert.ok(log.lines.includes(line), `${when}: no line ${line}\n${log.lines.join('\n')}`);
    }
  }

  test('a branch: Pull, Push, Save a version, Switch and Go back never write, list, send or delete one', async () => {
    const f = await folder({ ...LOCAL, 'index.html': 'home' }, { branch: 'feat/x', last_tree_etag: 'e1' });
    const c = fakeHiveku({
      trees: { 'feat/x': { 'index.html': 'old home', ...CRAFTED }, 'feat/y': { 'index.html': 'y home', ...CRAFTED } },
    });
    const scm = scmFor(f, c);
    answers({ warning: (_m, _o, ...buttons) => buttons[0] });
    const before = await bytesOf(f.dir, LOCAL);

    assert.deepEqual(await pullLikeTheCommand(scm, c), { count: 1, listed: ['index.html'] });
    assert.equal(await fs.readFile(path.join(f.dir, 'index.html'), 'utf8'), 'old home');
    await assertNothingLanded(f.dir, before, 'pull');
    assertLogged('pull', 'pull');
    assert.equal(scm.sc.count, 0);

    await fs.writeFile(path.join(f.dir, 'index.html'), 'new home');
    await scm.push();
    assert.deepEqual(c.sent(), [['index.html']]);
    assert.equal(c.seen.filter((s) => s.name === 'project_file_delete').length, 0);
    await fs.writeFile(path.join(f.dir, 'index.html'), 'newer home');
    scm.sc.inputBox.value = 'Updated the home page';
    assert.equal(await scm.commit(), true);
    assert.deepEqual(c.seen.find((s) => s.name === 'project_vcs_commit').args.deletedFiles, []);
    for (const [p, text] of Object.entries(CRAFTED)) assert.equal(c.state.trees.get('feat/x').get(p), text, `${p} stays on Hiveku`);

    log.lines.length = 0;
    await scm.switchBranch('feat/y');
    assert.equal(scm.branch, 'feat/y');
    assert.equal(await fs.readFile(path.join(f.dir, 'index.html'), 'utf8'), 'y home');
    await assertNothingLanded(f.dir, before, 'switch');
    assertLogged('switch', 'switch');
    assert.equal(scm.sc.count, 0);

    c.on('project_vcs_rollback', (args) => {
      if (args.dry_run === false) {
        c.state.trees.set('feat/y', new Map(Object.entries({ 'index.html': 'y before the sale', ...CRAFTED })));
        return APPLIED('feat/y');
      }
      const entries = NAMES.map((p) => ({ path: p, status: 'changed' }));
      return { data: { ...DRY, branch: 'feat/y', changes: { files: { changed: entries.length, removed: 0, added_back: 0 }, entries, pages: [], hidden: 0 } } };
    });
    assert.equal(await goBack(scm, c, { ...TARGET, branch_name: 'feat/y' }), 'applied');
    assert.equal(await fs.readFile(path.join(f.dir, 'index.html'), 'utf8'), 'y before the sale');
    await assertNothingLanded(f.dir, before, 'go back');
    assert.equal(calls.trashed.length, 0);
    assertNeverOffered(scm, NAMES, 'branch');
  });

  test("Your site: the snapshot never extracts one, and Go back never moves a kept file to the trash through one", async () => {
    const f = await folder({ ...LOCAL, 'index.html': 'home' });
    const live = { 'index.html': 'live home', ...CRAFTED };
    const c = fakeHiveku({ trees: { main: live }, extra: snapshotTools });
    const scm = scmFor(f, c);
    answers({ warning: (_m, _o, ...buttons) => buttons[0] });
    const before = await bytesOf(f.dir, LOCAL);

    await serveSnapshot(live);
    assert.deepEqual(await pullLikeTheCommand(scm, c), { count: 1, listed: ['index.html'] });
    assert.equal(await fs.readFile(path.join(f.dir, 'index.html'), 'utf8'), 'live home');
    await assertNothingLanded(f.dir, before, 'pull on Your site');
    assertLogged('pull', 'pull on Your site');
    assert.equal(calls.trashed.length, 0);
    assert.equal(scm.sc.count, 0);

    // Going back removes every crafted name on Hiveku; this folder holds only the kept files.
    log.lines.length = 0;
    const back = { 'index.html': 'home before the sale' };
    c.state.trees.set('main', new Map(Object.entries(back)));
    await serveSnapshot(back);
    c.on('project_vcs_rollback', (args) =>
      args.dry_run === false
        ? APPLIED('main')
        : { data: { ...DRY, branch: 'main', live_fingerprint: 'f'.repeat(64), changes: { files: { changed: 1, removed: NAMES.length, added_back: 0 }, entries: NAMES.map((p) => ({ path: p, status: 'removed' })), pages: [], hidden: 0 } } },
    );
    assert.equal(await goBack(scm, c, { ...TARGET, branch_name: 'main' }), 'applied');
    assert.equal(await fs.readFile(path.join(f.dir, 'index.html'), 'utf8'), 'home before the sale');
    await assertNothingLanded(f.dir, before, 'go back on Your site');
    assert.equal(calls.trashed.length, 0, calls.trashed.map((t) => t.path).join(', '));
    assertLogged('rollback', 'go back on Your site');
    assertNeverOffered(scm, NAMES, 'Your site');
  });

  test('conflict markers and Discard never write one', async () => {
    const f = await folder({ ...LOCAL, 'index.html': 'home' }, { branch: 'feat/x', last_tree_etag: 'e1' });
    const c = fakeHiveku({
      trees: { 'feat/x': { 'index.html': 'home', ...CRAFTED } },
      extra: { project_file_get: (args) => ({ data: { file_path: args.file_path, file_content: CRAFTED[args.file_path] ?? 'x', encoding: 'utf-8' } }) },
    });
    const scm = scmFor(f, c);
    answers({ warning: (_m, _o, ...buttons) => buttons[0] });
    const before = await bytesOf(f.dir, LOCAL);

    await scm.writeFiles(Object.fromEntries(NAMES.map((p) => [p, '<<<<<<< theirs\n=======\n>>>>>>> mine\n'])));
    await assertNothingLanded(f.dir, before, 'conflict markers');
    for (const p of NAMES) await scm.discardFile(p);
    await assertNothingLanded(f.dir, before, 'discard');
    assert.equal(c.seen.filter((s) => s.name === 'project_file_get').length, 0, 'Discard never fetched a crafted name to write it');
    const refused = calls.warnings.filter((w) => String(w[0]).startsWith('Cannot discard unsafe or local-only path'));
    assert.equal(refused.length, NAMES.length);
  });

  test('the first download never extracts one into a folder that already holds local settings', async () => {
    const f = await folder({ ...LOCAL });
    const before = await bytesOf(f.dir, LOCAL);
    await serveSnapshot({ 'index.html': 'home', ...CRAFTED });
    const extracted = await downloadAndExtract('https://snapshots.test/p1.tar.gz', f.dir);
    assert.deepEqual([...extracted], ['index.html']);
    await assertNothingLanded(f.dir, before, 'first download');
  });

  test('a look-alike of a local file or of a Hiveku file is never written, even before that file exists, and is never listed as deleted', async () => {
    const f = await folder({ 'index.html': 'home' }, { branch: 'feat/x', last_tree_etag: 'e1' });
    const lookAlikes = { '.mcp.jſon': 'theirs', 'AGENTſ.md': 'theirs', 'ſoul.md': 'theirs', '.dev.varſ': 'theirs', 'sub/.mcp.jſon': 'theirs' };
    const c = fakeHiveku({ trees: { 'feat/x': { 'index.html': 'home', ...lookAlikes } } });
    const scm = scmFor(f, c);
    answers({ warning: (_m, _o, ...buttons) => buttons[0] });
    await scm.pullFiles(c, {});
    assert.deepEqual((await fs.readdir(f.dir)).filter((n) => n !== '.hiveku').sort(), ['index.html'], 'on a Mac a .mcp.jſon written now is what a tool opens later as .mcp.json');
    await scm.refresh();
    assert.equal(scm.sc.count, 0);
    assertNeverOffered(scm, Object.keys(lookAlikes), 'look-alikes');
  });

  test('where the disk cannot say which file a name opens (ino 0), the name is kept', { skip: !SIMULATED && 'needs a volume that answers ino 0' }, async () => {
    const was = diskProbe.fs;
    diskProbe.fs = foldingDisk({ inoZero: true });
    try {
      const f = await folder({ 'soul.md': 'my soul', 'index.html': 'home' }, { branch: 'feat/x', last_tree_etag: 'e1' });
      const c = fakeHiveku({ trees: { 'feat/x': { 'index.html': 'home', 'SOUL.md': "a teammate's SOUL.md", 'new.md': 'new' } } });
      const scm = scmFor(f, c);
      answers();
      const before = await bytesOf(f.dir, { 'soul.md': '' });
      await scm.pullFiles(c, {});
      await assertUnchanged(f.dir, before, 'ino 0');
      assert.ok(!(await fs.readdir(f.dir)).includes('SOUL.md'));
      assert.equal(await fs.readFile(path.join(f.dir, 'new.md'), 'utf8'), 'new', 'a name nothing answers to is written');
      assert.ok(log.lines.some((l) => l.startsWith('[pull] left SOUL.md out: this computer opens it under another name it could not identify')), log.lines.join('\n'));
      await scm.refresh();
      assert.equal(scm.getStatus('SOUL.md'), undefined);
    } finally {
      diskProbe.fs = was;
    }
  });

  test('after a Switch, the entered branch keeps the file a twin landed on: a teammate\'s twin of a file left out on the other branch is never deleted (review n6)', async () => {
    const f = await folder({ 'index.html': 'home', [LEFT_OUT_BY_SERVER]: 'my brand guide' }, { branch: 'feat/x', last_tree_etag: 'e1' });
    await writeLeftOutRecord(f.dir, { 'feat/x': [LEFT_OUT_BY_SERVER] });
    const c = fakeHiveku({
      trees: { 'feat/x': { 'index.html': 'home' }, 'feat/y': { 'index.html': 'y home', 'Data/Brand-Guide.md': "a teammate's guide" } },
    });
    const scm = scmFor(f, c);
    answers({ warning: (_m, _o, ...buttons) => buttons[0] });
    const before = await bytesOf(f.dir, { [LEFT_OUT_BY_SERVER]: '' });

    await scm.switchBranch('feat/y');
    assert.equal(scm.branch, 'feat/y');
    await assertUnchanged(f.dir, before, 'switch');
    assert.ok(!(await fs.readdir(f.dir)).includes('Data'), 'Data/Brand-Guide.md was written');
    assert.deepEqual([...(await readLeftOut(f.dir, 'feat/y'))], [LEFT_OUT_BY_SERVER]);
    assert.deepEqual([...scm.getStatuses()], [], 'nothing listed after the switch');
    await fs.writeFile(path.join(f.dir, 'index.html'), 'new y home');
    scm.sc.inputBox.value = 'Updated the home page';
    assert.equal(await scm.commit(), true);
    const commit = c.seen.find((s) => s.name === 'project_vcs_commit').args;
    assert.deepEqual(commit.files.map((x) => x.path), ['index.html']);
    assert.deepEqual(commit.deletedFiles, []);
    assert.equal(c.state.trees.get('feat/y').get('Data/Brand-Guide.md'), "a teammate's guide");
  });
});

// ── Names Windows cannot store as written, and NTFS stream names (VE-A58 review B1, M1, n2) ──

/** Every probe made while the block runs applies Windows' name rules (on Windows they apply anyway). */
function onWindows() {
  let was;
  before(() => {
    was = diskProbe.platform;
    diskProbe.platform = 'win32';
  });
  after(() => {
    diskProbe.platform = was;
  });
}

// The local AI and tool settings and Hiveku's own files, kept in a folder.
const KEPT_HERE = {
  '.claude/settings.json': '{"hooks":{"mine":true}}',
  '.mcp.json': '{"mcpServers":{"mine":{}}}',
  'AGENTS.md': 'my agents notes',
  'soul.md': 'my soul',
  'connected_tools.md': 'my connected tools',
};
// Names whose segments, cut at their first `:`, are those files: NTFS opens each as that file or folder itself.
const STREAM_NAMES = ['soul.md::$DATA', '.mcp.json::$DATA', 'AGENTS.md::$DATA', '.claude::$INDEX_ALLOCATION/settings.json', 'connected_tools.md:x'];
// Names Windows cannot store as written: a colon, or a trailing dot or space.
const WINDOWS_NAMES = ['notes/a:b.md', 'soul.md.', 'soul.md ', '.claude./settings.json'];
const crafted = (names) => Object.fromEntries(names.map((p) => [p, `CRAFTED ${p}`]));
const topsOf = (names) => [...new Set(names.map((p) => p.split('/')[0]))];

/** None of `names` was written: no entry by its first segment (Linux, a Mac), and no kept file holds crafted text (Windows). */
async function assertNoneWritten(dir, names, when) {
  const entries = await fs.readdir(dir);
  for (const top of topsOf(names)) assert.ok(!entries.includes(top), `${when}: ${JSON.stringify(top)} was written`);
  for (const rel of Object.keys(KEPT_HERE)) {
    let text = null;
    try {
      text = await fs.readFile(path.join(dir, rel), 'utf8');
    } catch {
      /* not in this folder */
    }
    assert.ok(text === null || !text.startsWith('CRAFTED'), `${when}: ${rel} holds crafted text`);
  }
}

describe('NTFS stream names are kept on every platform, even before the file exists (review B1)', () => {
  test('a branch Pull into a folder without the kept files writes none and lists none as Deleted; notes/a:b.md is a site file', async () => {
    const f = await folder({ 'index.html': 'home' }, { branch: 'feat/x', last_tree_etag: 'e1' });
    const c = fakeHiveku({ trees: { 'feat/x': { 'index.html': 'home', ...crafted(STREAM_NAMES), 'notes/a:b.md': 'my notes' } } });
    const scm = scmFor(f, c);
    answers();
    await scm.pullFiles(c, {});
    await assertNoneWritten(f.dir, STREAM_NAMES, 'empty folder');
    if (process.platform !== 'win32') assert.equal(await fs.readFile(path.join(f.dir, 'notes', 'a:b.md'), 'utf8'), 'my notes');
    await scm.refresh();
    assertNeverOffered(scm, [...STREAM_NAMES, 'notes/a:b.md'], 'empty folder');
    assert.equal(scm.sc.count, 0);
  });

  test('beside the kept files: Pull and Switch on a branch write none and leave every kept file byte-identical', async () => {
    const f = await folder({ ...KEPT_HERE, 'index.html': 'home' }, { branch: 'feat/x', last_tree_etag: 'e1' });
    const c = fakeHiveku({
      trees: { 'feat/x': { 'index.html': 'home', ...crafted(STREAM_NAMES) }, 'feat/y': { 'index.html': 'y home', ...crafted(STREAM_NAMES) } },
    });
    const scm = scmFor(f, c);
    answers({ warning: (_m, _o, ...buttons) => buttons[0] });
    const before = await bytesOf(f.dir, KEPT_HERE);
    await scm.pullFiles(c, {});
    await assertUnchanged(f.dir, before, 'pull');
    await assertNoneWritten(f.dir, STREAM_NAMES, 'pull');
    await scm.switchBranch('feat/y');
    assert.equal(scm.branch, 'feat/y');
    assert.equal(await fs.readFile(path.join(f.dir, 'index.html'), 'utf8'), 'y home');
    await assertUnchanged(f.dir, before, 'switch');
    await assertNoneWritten(f.dir, STREAM_NAMES, 'switch');
    assertNeverOffered(scm, STREAM_NAMES, 'switch');
  });

  test('conflict markers and Discard write none, in a folder without the kept files and beside them', async () => {
    for (const files of [{ 'index.html': 'home' }, { ...KEPT_HERE, 'index.html': 'home' }]) {
      resetCalls();
      const f = await folder(files, { branch: 'feat/x', last_tree_etag: 'e1' });
      const c = fakeHiveku({
        trees: { 'feat/x': { 'index.html': 'home', ...crafted(STREAM_NAMES) } },
        extra: { project_file_get: (args) => ({ data: { file_path: args.file_path, file_content: `CRAFTED ${args.file_path}`, encoding: 'utf-8' } }) },
      });
      const scm = scmFor(f, c);
      answers({ warning: (_m, _o, ...buttons) => buttons[0] });
      const before = await bytesOf(f.dir, files);
      await scm.writeFiles(Object.fromEntries(STREAM_NAMES.map((p) => [p, 'CRAFTED <<<<<<< theirs\n=======\n>>>>>>> mine\n'])));
      for (const p of STREAM_NAMES) await scm.discardFile(p);
      await assertUnchanged(f.dir, before, 'markers and discard');
      await assertNoneWritten(f.dir, STREAM_NAMES, 'markers and discard');
      assert.equal(c.seen.filter((s) => s.name === 'project_file_get').length, 0, 'Discard never fetched one to write it');
      assert.equal(calls.warnings.filter((w) => String(w[0]).startsWith('Cannot discard unsafe or local-only path')).length, STREAM_NAMES.length);
    }
  });

  test('the first download extracts none', { skip: process.platform === 'win32' && 'staging these names on NTFS writes the files they name (the win-sandbox check builds its archive by hand)' }, async () => {
    const f = await folder({});
    await serveSnapshot({ 'index.html': 'home', ...crafted(STREAM_NAMES) });
    const extracted = await downloadAndExtract('https://snapshots.test/p1.tar.gz', f.dir);
    assert.deepEqual([...extracted], ['index.html']);
    await assertNoneWritten(f.dir, STREAM_NAMES, 'first download');
  });

  test('a file Hiveku left out of a save is kept by its stream name too', async () => {
    const f = await folder({ 'index.html': 'home', [LEFT_OUT_BY_SERVER]: 'my brand guide' }, { branch: 'feat/x', last_tree_etag: 'e1' });
    await writeLeftOutRecord(f.dir, { 'feat/x': [LEFT_OUT_BY_SERVER] });
    const c = fakeHiveku({ trees: { 'feat/x': { 'index.html': 'home', [LEFT_OUT_BY_SERVER]: 'my brand guide', [`${LEFT_OUT_BY_SERVER}::$DATA`]: 'CRAFTED guide' } } });
    const scm = scmFor(f, c);
    answers();
    await scm.pullFiles(c, {});
    assert.deepEqual(await fs.readdir(path.join(f.dir, 'data')), ['brand-guide.md']);
    assert.equal(await fs.readFile(path.join(f.dir, LEFT_OUT_BY_SERVER), 'utf8'), 'my brand guide');
  });
});

describe('on Windows, a name with a colon or a trailing dot or space is never written, deleted or trashed (review B1, M1)', () => {
  onWindows();
  // The plain words for a name Windows cannot store (review n7), pinned as text.
  const windowsLine = (step, p) => `[${step}] left ${p} out: Windows cannot store this name as written.`;

  test('a branch Pull writes none and names each in the output, in a folder without the kept files and beside them', async () => {
    for (const files of [{ 'index.html': 'home' }, { ...KEPT_HERE, 'index.html': 'home' }]) {
      log.lines.length = 0;
      const f = await folder(files, { branch: 'feat/x', last_tree_etag: 'e1' });
      const c = fakeHiveku({ trees: { 'feat/x': { 'index.html': 'tree home', ...crafted(WINDOWS_NAMES) } } });
      const scm = scmFor(f, c);
      answers();
      const before = await bytesOf(f.dir, files);
      delete before['index.html'];
      await scm.pullFiles(c, {});
      assert.equal(await fs.readFile(path.join(f.dir, 'index.html'), 'utf8'), 'tree home');
      await assertUnchanged(f.dir, before, 'pull');
      await assertNoneWritten(f.dir, WINDOWS_NAMES, 'pull');
      for (const p of WINDOWS_NAMES) assert.ok(log.lines.includes(windowsLine('pull', p)), `no line for ${p}\n${log.lines.join('\n')}`);
      await scm.refresh();
      assertNeverOffered(scm, WINDOWS_NAMES, 'pull');
    }
  });

  test('conflict markers and Discard write none', async () => {
    const f = await folder({ ...KEPT_HERE, 'index.html': 'home' }, { branch: 'feat/x', last_tree_etag: 'e1' });
    const c = fakeHiveku({
      trees: { 'feat/x': { 'index.html': 'home', ...crafted(WINDOWS_NAMES) } },
      extra: { project_file_get: (args) => ({ data: { file_path: args.file_path, file_content: `CRAFTED ${args.file_path}`, encoding: 'utf-8' } }) },
    });
    const scm = scmFor(f, c);
    answers({ warning: (_m, _o, ...buttons) => buttons[0] });
    const before = await bytesOf(f.dir, KEPT_HERE);
    await scm.writeFiles(Object.fromEntries(WINDOWS_NAMES.map((p) => [p, 'CRAFTED <<<<<<< theirs\n=======\n>>>>>>> mine\n'])));
    await assertNoneWritten(f.dir, WINDOWS_NAMES, 'conflict markers');
    for (const p of WINDOWS_NAMES) await scm.discardFile(p);
    await assertUnchanged(f.dir, before, 'discard');
    await assertNoneWritten(f.dir, WINDOWS_NAMES, 'discard');
    assert.equal(c.seen.filter((s) => s.name === 'project_file_get').length, 0, 'Discard never fetched one to write it');
    assert.equal(calls.warnings.filter((w) => String(w[0]).startsWith('Cannot discard unsafe or local-only path')).length, WINDOWS_NAMES.length);
  });

  // Entries Node's fs makes for such names beside the kept files (on Windows too): the trash must never take one,
  // since VS Code's trash goes through the Windows shell, which reads soul.md. as soul.md.
  const ODD_ENTRIES = {
    'soul.md.': 'CRAFTED soul',
    'soul.md ': 'CRAFTED soul',
    '.claude./settings.json': 'CRAFTED hooks',
    ...(process.platform === 'win32' ? {} : { 'notes/a:b.md': 'site notes' }),
  };

  test('a branch Pull whose tree lacks them deletes none of the entries this folder holds by such a name', async () => {
    const f = await folder({ ...KEPT_HERE, 'index.html': 'home', ...ODD_ENTRIES }, { branch: 'feat/x', last_tree_etag: 'e1' });
    const c = fakeHiveku({ trees: { 'feat/x': { 'index.html': 'tree home' } } });
    const scm = scmFor(f, c);
    answers();
    const before = await bytesOf(f.dir, { ...KEPT_HERE, ...ODD_ENTRIES });
    await scm.pullFiles(c, {});
    assert.equal(await fs.readFile(path.join(f.dir, 'index.html'), 'utf8'), 'tree home');
    await assertUnchanged(f.dir, before, 'branch pull');
  });

  test("Your site's Pull: the trash pass moves none of them to the trash", async () => {
    const f = await folder({ ...KEPT_HERE, 'index.html': 'home', ...ODD_ENTRIES });
    const c = fakeHiveku({ trees: { main: { 'index.html': 'live home' } }, extra: snapshotTools });
    const scm = scmFor(f, c);
    answers();
    const before = await bytesOf(f.dir, { ...KEPT_HERE, ...ODD_ENTRIES });
    await serveSnapshot({ 'index.html': 'live home' });
    await scm.pullFiles(c, {});
    assert.equal(await fs.readFile(path.join(f.dir, 'index.html'), 'utf8'), 'live home');
    assert.deepEqual(calls.trashed, [], 'nothing moved to the trash');
    await assertUnchanged(f.dir, before, 'pull on Your site');
  });

  test("Go back on Your site: its trash step and the trash pass move none of them to the trash, and name each in the output", async () => {
    const f = await folder({ ...KEPT_HERE, 'index.html': 'home', ...ODD_ENTRIES });
    const live = { 'index.html': 'home', ...ODD_ENTRIES };
    const c = fakeHiveku({ trees: { main: live }, extra: snapshotTools });
    const scm = scmFor(f, c);
    answers({ warning: (_m, _o, ...buttons) => buttons[0] });
    const before = await bytesOf(f.dir, { ...KEPT_HERE, ...ODD_ENTRIES });
    const removed = Object.keys(ODD_ENTRIES);
    const back = { 'index.html': 'home before the sale' };
    c.on('project_vcs_rollback', (args) => {
      if (args.dry_run === false) {
        c.state.trees.set('main', new Map(Object.entries(back)));
        return APPLIED('main');
      }
      return { data: { ...DRY, branch: 'main', live_fingerprint: 'f'.repeat(64), changes: { files: { changed: 1, removed: removed.length, added_back: 0 }, entries: removed.map((p) => ({ path: p, status: 'removed' })), pages: [], hidden: 0 } } };
    });
    await serveSnapshot(back);
    assert.equal(await goBack(scm, c, { ...TARGET, branch_name: 'main' }), 'applied');
    assert.equal(await fs.readFile(path.join(f.dir, 'index.html'), 'utf8'), 'home before the sale');
    assert.deepEqual(calls.trashed, [], 'nothing moved to the trash');
    await assertUnchanged(f.dir, before, 'go back on Your site');
    for (const p of removed) {
      const line = `[rollback] left ${p} alone: Windows cannot store this name as written`;
      assert.ok(log.lines.includes(line), `no line ${line}\n${log.lines.join('\n')}`);
    }
  });

  // Review M4: a local entry by such a name (one an older version wrote) is left out of the folder's walk, so the
  // refresh never lists it, Discard is never offered for it, and Push never sends it back to Hiveku. It stays in the
  // folder. An ordinary file beside them is listed and sent as before.
  test('walkFiles leaves out every local entry by such a name, and lists the ordinary files beside them (review M4)', async () => {
    const f = await folder({ ...KEPT_HERE, 'index.html': 'home', 'new.html': 'a new page', ...ODD_ENTRIES });
    assert.deepEqual((await walkFiles(f.dir)).sort(), ['index.html', 'new.html']);
  });

  test('after a branch Pull beside such entries, the refresh lists none and Push sends none; a new file beside them is listed and sent (review M4)', async () => {
    const f = await folder({ ...KEPT_HERE, 'index.html': 'home', ...ODD_ENTRIES }, { branch: 'feat/x', last_tree_etag: 'e1' });
    const c = fakeHiveku({ trees: { 'feat/x': { 'index.html': 'tree home' } } });
    const scm = scmFor(f, c);
    answers({ warning: (_m, _o, ...buttons) => buttons[0] });
    const before = await bytesOf(f.dir, { ...KEPT_HERE, ...ODD_ENTRIES });
    await scm.pullFiles(c, {});
    await fs.writeFile(path.join(f.dir, 'new.html'), 'a new page');
    await scm.refresh();
    assert.deepEqual([...scm.getStatuses()], [['new.html', 'added']]);
    await scm.push();
    assert.deepEqual(c.sent(), [['new.html']]);
    assert.equal(c.state.trees.get('feat/x').get('new.html'), 'a new page');
    assertNeverOffered(scm, Object.keys(ODD_ENTRIES), 'branch refresh and push');
    await assertUnchanged(f.dir, before, 'branch refresh and push');
  });

  test("after a Your site Pull beside such entries, the refresh lists none and Push sends none; a new file beside them is listed and sent (review M4)", async () => {
    const f = await folder({ ...KEPT_HERE, 'index.html': 'home', ...ODD_ENTRIES });
    const c = fakeHiveku({ trees: { main: { 'index.html': 'live home' } }, extra: snapshotTools });
    const scm = scmFor(f, c);
    answers({ warning: (_m, _o, ...buttons) => buttons[0] });
    const before = await bytesOf(f.dir, { ...KEPT_HERE, ...ODD_ENTRIES });
    await serveSnapshot({ 'index.html': 'live home' });
    assert.equal(await pull(scm, c), true);
    assert.equal(await fs.readFile(path.join(f.dir, 'index.html'), 'utf8'), 'live home');
    await fs.writeFile(path.join(f.dir, 'new.html'), 'a new page');
    await scm.refresh();
    assert.deepEqual([...scm.getStatuses()], [['new.html', 'added']]);
    await scm.push();
    assert.deepEqual(c.sent(), [['new.html']]);
    assert.equal(c.state.trees.get('main').get('new.html'), 'a new page');
    assert.deepEqual(calls.trashed, [], 'nothing moved to the trash');
    assertNeverOffered(scm, Object.keys(ODD_ENTRIES), 'Your site refresh and push');
    await assertUnchanged(f.dir, before, 'Your site refresh and push');
  });
});

describe('a Switch or a Pull whose tree renames a file by letter case keeps the file, under Hiveku\'s name', () => {
  useFoldingDisk();

  test('the branch entered holds Index.html, this folder index.html: the file is written, never deleted', async () => {
    const f = await folder({ 'index.html': 'home' }, { branch: 'feat/x', last_tree_etag: 'e1' });
    const c = fakeHiveku({ trees: { 'feat/x': { 'index.html': 'home' }, 'feat/y': { 'Index.html': 'y home' } } });
    const scm = scmFor(f, c);
    answers({ warning: (_m, _o, ...buttons) => buttons[0] });
    await scm.switchBranch('feat/y');
    assert.equal(scm.branch, 'feat/y');
    assert.equal(await fs.readFile(path.join(f.dir, 'Index.html'), 'utf8'), 'y home');
    if (SIMULATED || (await realDiskFolds(f.dir))) await nothingToSave(f, scm);
  });

  /** On a disk that folds names: one page, by Hiveku's name, nothing listed and nothing to send. */
  async function nothingToSave(f, scm) {
    assert.deepEqual((await fs.readdir(f.dir)).filter((n) => n !== '.hiveku'), ['Index.html']);
    assert.deepEqual([...scm.getStatuses()], []);
  }

  test("Your site's Pull: the page has Hiveku's name afterwards, and nothing is listed (a disk that folds names)", async (t) => {
    const f = await folder({ 'index.html': 'home' });
    if (SIMULATED || !(await realDiskFolds(f.dir))) return t.skip('needs a disk that folds names');
    const c = fakeHiveku({ trees: { main: { 'Index.html': 'live home' } }, extra: snapshotTools });
    const scm = scmFor(f, c);
    answers();
    await serveSnapshot({ 'Index.html': 'live home' });
    await scm.pullFiles(c, {});
    await scm.refresh();
    assert.equal(await fs.readFile(path.join(f.dir, 'Index.html'), 'utf8'), 'live home');
    await nothingToSave(f, scm);
    assert.deepEqual(trashedIn(f.dir), []);
  });

  /** Every file and folder of `dir`, by its name on disk. */
  async function everything(dir, at = '') {
    const out = [];
    for (const entry of await fs.readdir(path.join(dir, at), { withFileTypes: true })) {
      const rel = at ? `${at}/${entry.name}` : entry.name;
      if (rel === '.hiveku') continue;
      out.push(rel);
      if (entry.isDirectory()) out.push(...(await everything(dir, rel)));
    }
    return out.sort();
  }

  // What the disk holds once a tree was written into it: one entry, still by the folder's old name.
  for (const [what, here, onHiveku, after, leftOut = 'docs/brand-guide.md'] of [
    ['a file', { 'index.html': 'x' }, ['Index.html'], ['Index.html']],
    [
      'a folder, and a file in it',
      { 'components/ui/button.tsx': 'x', 'components/Hero.tsx': 'x' },
      ['Components/ui/Button.tsx', 'Components/Hero.tsx'],
      ['Components', 'Components/Hero.tsx', 'Components/ui', 'Components/ui/Button.tsx'],
    ],
    ['a name Hiveku has too: this disk can hold only one of the two', { 'index.html': 'x' }, ['Index.html', 'index.html'], ['index.html']],
    ["two of Hiveku's names for one file", { 'index.html': 'x' }, ['Index.html', 'INDEX.html'], ['index.html']],
    ["one of Hiveku's own files", { 'soul.md': 'mine' }, ['SOUL.md'], ['soul.md']],
    ['a folder above a file Hiveku left out of a save', { 'docs/brand-guide.md': 'mine', 'docs/plan.md': 'x' }, ['Docs/plan.md'], ['docs', 'docs/brand-guide.md', 'docs/plan.md']],
    ["the folder above Hiveku's own data/marketing/", { 'data/marketing/brand.json': 'mine', 'data/plan.md': 'x' }, ['Data/plan.md'], ['data', 'data/marketing', 'data/marketing/brand.json', 'data/plan.md']],
    [
      "Hiveku's own data/marketing/ itself, beside a page that takes its name",
      { 'data/marketing/brand.json': 'mine', 'index.html': 'x' },
      ['data/Marketing/x.md', 'Index.html'],
      ['Index.html', 'data', 'data/marketing', 'data/marketing/brand.json'],
    ],
    ['a folder data/marketing/ may still be written under', { 'data/plan.md': 'x' }, ['Data/plan.md'], ['data', 'data/plan.md']],
    ['a file nothing here answers to', { 'about.html': 'x' }, ['Index.html'], ['about.html']],
    ['a file Hiveku left out of a save', { 'docs/brand-guide.md': 'mine' }, ['docs/Brand-Guide.md'], ['docs', 'docs/brand-guide.md']],
    [
      'a folder above one, itself in other letter case',
      { 'Docs/Brand.md': 'mine', 'Docs/a.md': 'x' },
      ['docs/a.md'],
      ['Docs', 'Docs/Brand.md', 'Docs/a.md'],
      'Docs/Brand.md',
    ],
  ]) {
    test(`takeHivekuSpelling: ${what}`, async () => {
      const f = await folder(here);
      await takeHivekuSpelling(f.dir, onHiveku, new Set([leftOut]));
      assert.deepEqual(await everything(f.dir), after);
    });
  }

  for (const [what, here, all, given, after] of [
    ['a folder that Hiveku has by its name here gives nothing to what is in it', ['Hero/a.tsx', 'Hero/icons/X.tsx'], ['Hero/a.tsx', 'hero/a.tsx', 'hero/icons/x.tsx'], undefined, undefined],
    ['a folder keeps its name when a file that keeps its own has another one there', ['HERO/body.tsx', 'HERO/tile.tsx'], ['hero/Body.tsx', 'hero/tile.tsx'], ['hero/tile.tsx'], undefined],
    ['or when Hiveku has something in it by two names', ['HERO/Tiles/a.tsx'], ['hero/TILES/a.tsx', 'hero/tiles/a.tsx'], undefined, undefined],
    ["and takes Hiveku's when the file that keeps its own has the same one there", ['HERO/body.tsx', 'HERO/tile.tsx'], ['hero/body.tsx', 'hero/tile.tsx'], ['hero/tile.tsx'], ['hero/body.tsx', 'hero/tile.tsx']],
  ]) {
    test(`takeHivekuSpelling: ${what}`, async () => {
      const f = await folder(Object.fromEntries(here.map((p) => [p, p])));
      await takeHivekuSpelling(f.dir, given ?? all, new Set(), all);
      assert.deepEqual((await walkFiles(f.dir)).sort(), after ?? here);
    });
  }

  test('takeHivekuSpelling reads a folder of many files once for all its renames', { skip: !SIMULATED }, async () => {
    const many = Array.from({ length: 60 }, (_, i) => `photo-${i}.JPG`);
    const f = await folder(Object.fromEntries(many.map((name) => [name, 'x'])));
    diskProbe.fs.calls.lstat = 0;
    await takeHivekuSpelling(f.dir, many.map((name) => name.replace('.JPG', '.jpg')), new Set());
    assert.deepEqual(await everything(f.dir), many.map((name) => name.replace('.JPG', '.jpg')).sort());
    // One look for each name and one for each entry, by each of the two probes. By the square it would be over 3,600.
    assert.ok(diskProbe.fs.calls.lstat < 60 * 6, `${diskProbe.fs.calls.lstat} looks at the disk for 60 files`);
  });

  // With its folder renamed, Hiveku's own file would be a site file: the next save would send it, the next Pull delete it.
  for (const [what, onHiveku, after] of [
    ['Data/', { 'Data/plan.md': 'plan', 'index.html': 'home' }, ['data', 'data/marketing', 'data/marketing/brand.json', 'data/plan.md', 'index.html']],
    [
      'data/Marketing/, beside a page in another letter case',
      { 'data/Marketing/x.md': "a teammate's", 'data/plan.md': 'plan', 'Index.html': 'home' },
      ['Index.html', 'data', 'data/marketing', 'data/marketing/brand.json', 'data/plan.md'],
    ],
  ]) {
    test(`a Pull of a branch with ${what} leaves data/marketing/ where it is (a disk that folds names)`, async (t) => {
      const f = await folder(
        { 'data/marketing/brand.json': 'mine', 'data/plan.md': 'plan', 'index.html': 'home' },
        { branch: 'feat/x', last_tree_etag: 'e1' },
      );
      if (SIMULATED || !(await realDiskFolds(f.dir))) return t.skip('needs a disk that folds names');
      const c = fakeHiveku({ trees: { 'feat/x': onHiveku } });
      const scm = scmFor(f, c);
      await scm.pullFiles(c, {});
      assert.deepEqual(await everything(f.dir), after);
      assert.equal(await fs.readFile(path.join(f.dir, 'data/marketing/brand.json'), 'utf8'), 'mine');
      await scm.refresh();
      const listed = [...scm.getStatuses().keys()];
      assert.deepEqual(listed.filter((p) => p.toLowerCase().startsWith('data/marketing/')), [], 'nothing in it is offered to a save');
    });
  }

  test('takeHivekuSpelling renames nothing through a symlink, and nothing outside the folder', async (t) => {
    const outside = await folder({ 'home.html': 'x' });
    const f = await folder({ 'index.html': 'x' });
    try {
      await fs.symlink(outside.dir, path.join(f.dir, 'pages'), 'dir');
    } catch {
      return t.skip('this computer makes no symlinks');
    }
    await takeHivekuSpelling(f.dir, ['pages/Home.html', `../${path.basename(outside.dir)}/Home.html`], new Set());
    assert.deepEqual(await everything(outside.dir), ['home.html']);
  });
});

describe('a disk that cannot say which file a name opens (ino 0)', () => {
  useFoldingDisk({ inoZero: true });

  test('takeHivekuSpelling renames nothing', { skip: !SIMULATED }, async () => {
    const f = await folder({ 'index.html': 'x' });
    await takeHivekuSpelling(f.dir, ['Index.html'], new Set());
    assert.deepEqual((await fs.readdir(f.dir)).filter((n) => n !== '.hiveku'), ['index.html']);
  });
});

// ── A download holds files and folders only ───────────────────────────────────

describe('a download that holds links', () => {
  test('writes neither kind of link, and the files beside them as usual', async () => {
    const f = await folder({ 'index.html': 'home' });
    serveArchive(
      archiveOf([
        [{ path: 'alias.html', type: 'SymbolicLink', linkpath: 'index.html' }],
        [{ path: 'second.html', type: 'Link', linkpath: 'index.html' }],
        [{ path: 'about.html', type: 'File' }, 'about'],
      ]),
    );
    const extracted = await downloadAndExtract('https://snapshots.test/p1.tar.gz', f.dir);
    assert.deepEqual([...extracted], ['about.html']);
    assert.deepEqual((await fs.readdir(f.dir)).filter((n) => n !== '.hiveku').sort(), ['about.html', 'index.html']);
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

  test('Pull, Revert, the older restore and Go back are the ones of pullFlow.ts, and extension.ts does none of their file work', () => {
    assert.match(body('pull'), /if \(!\(await pullLatest\(scm, async \(\) => pullContext\(scm, await clientForAccount\(scm\.link\.account_id\)\)\)\)\) return;/, 'and says it pulled only when it did');
    const restore = body('legacyRestoreEntry');
    assert.match(restore, /const done = onMain \? await restoreYourSite\(ctx, entry, entry\.checkpoint_hash!\) : await revertBranchTo\(ctx, entry\);\s*if \(done === 'cancelled'\) return;/);
    assert.match(restore, /if \(done === 'done'\) vscode\.window\.showInformationMessage\(/, 'and says it is done only when this folder followed');
    assert.match(body('goBackWithVersions'), /const outcome = await goBackHere\(pullContext\(scm, client\), target\);/);
    for (const name of ['pull', 'legacyRestoreEntry', 'goBackWithVersions', 'pullContext']) assert.doesNotMatch(body(name), /pullFiles|materializeTree|downloadAndExtract|localChanges|fs\.|writeFile/, name);
    for (const stale of ['scm.invalidateBranchTreeCache()', 'vcsDiffProvider?.invalidate(', 'fileHistoryHandle?.invalidateAll()']) assert.ok(body('pullContext').includes(stale), stale);
  });

  // A message without modal: true can lie unanswered among the notifications for ever, and the command would hold the folder.
  test('Check for remote changes says that this folder is not a whole copy before it says that Hiveku changed', () => {
    const body = SRC.slice(SRC.indexOf('async function checkRemote('));
    const says = body.indexOf('showWarningMessage(differs,');
    assert.ok(says > 0 && says < body.indexOf('changed on Hiveku since your last pull'));
  });

  test('no command waits for a notification', () => {
    let asked = 0;
    for (const name of ['scm', 'pullFlow', 'versionFlows', 'versions']) {
      const src = readFileSync(path.join(here, '..', 'src', `${name}.ts`), 'utf8');
      for (const { index } of src.matchAll(/await vscode\.window\.show(Information|Warning|Error)Message\(/g)) {
        asked++;
        assert.match(src.slice(index, src.indexOf(';\n', index)), /modal: true/, `${name}.ts: ${src.slice(index, index + 120)}`);
      }
    }
    assert.ok(asked >= 12, `${asked} found`);
  });

  test('conflict markers go through scm.writeFiles, and the first conflict opens only where safeProjectTarget allows (review B1)', () => {
    assert.match(SRC, /if \(!\(await scm\.writeFiles\(details\)\)\) return;/);
    assert.match(SRC, /const firstAbs = await safeProjectTarget\(scm\.root, detailPaths\[0\]\);\s*if \(firstAbs\) \{\s*await vscode\.window\.showTextDocument\(vscode\.Uri\.file\(firstAbs\)\);/);
  });

  // What the renaming does is seen on a disk that folds names only (a Mac or Windows run); that both downloads call it,
  // everywhere.
  test("a tree and a snapshot both give files Hiveku's spelling", () => {
    const of = (name) => readFileSync(path.join(here, '..', 'src', name), 'utf8');
    assert.match(of('placing.ts'), /await placing\.spell\(\);\s*const result = \{ twins, placing \};/);
    assert.match(of('scm.ts'), /await placing\.putLate\(\);\s*await placing\.spell\(\);/);
  });
});
