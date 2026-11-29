/**
 * Pull requests, the VS Code side of the features live on 2026-10-08
 * (src/reviewFlows.ts): what a refused merge means, the conflict resolve, and
 * archived branches. Driven through the vscode stub with a fake MCP client that
 * records every tool call.
 *
 * What is pinned, and why each would fail without this change:
 * - a merge refused for conflicts reads the paths AND the `resolve` target at
 *   the depth the MCP proxy puts them (details.*), and the sentence never sends
 *   the person back to the dead end ("resolve on the branch, save a version,
 *   merge again" never clears a conflict: notes/vcs-capability-verification-2026-10-07);
 * - the approval rule's refusals and a draft are recognised and keep the
 *   route's own sentence; a direct merge refused with pull_request_required
 *   gets a plain sentence (the route's names an API tool);
 * - "Resolve here" sends ONLY the files the person chose, each with its
 *   parent_hash, after a confirmation; Escape or "leave it" sends nothing; a
 *   refusal says nothing changed only when the route said so;
 * - the dashboard link is account-scoped;
 * - a write refused with branch_archived offers "Restore branch", which calls
 *   project_vcs_branch_restore for that branch;
 * - the scaffolded /hiveku-pr command teaches the resolve step and never
 *   offers to delete a merged branch.
 *
 * Runs against the compiled extension (npm test compiles first).
 */
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { vscodeStub, calls, resetCalls } from './helpers/vscode-stub.mjs';
import { loadOut, fakeClient } from './helpers/load.mjs';

const flows = loadOut('reviewFlows');
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const ACCOUNT = '0b6f1c2e-1111-4a4a-9c9c-222233334444';
const PROJECT = '6d676101-3c0e-4b7a-9d7e-2f1a5c3e8b10';
const log = { lines: [], appendLine(l) { this.lines.push(l); } };

/** A tool refusal the way the MCP client throws it: { error, status, details: <route body> }. */
function refusal(status, body, tool = 'project_vcs_pr_merge') {
  const err = new Error(`Tool ${tool} failed (${status}): ${body.error}`);
  err.payload = { error: body.error, status, details: body, attempts: 1 };
  return err;
}

const CONFLICT_BODY = {
  error: 'merge conflicts — nothing was merged. Resolve them on feature-b against Your site (keep the branch\'s version, take Your site\'s, or write the final text) with POST /api/olympus/builder/projects/x/vcs/branches/resolve, passing each file\'s parent_hash from GET ..., or with the project_vcs_resolve tool. Then merge again.',
  code: 'merge_conflicts',
  conflicts: ['index.html', 'about.html'],
  conflict_details: { 'index.html': '<<<<<<< ...' },
  conflict_count: 2,
  resolve: { branch: 'feature-b', parent: 'main', conflicts_route: 'GET ...', resolve_route: 'POST ...', tool: 'project_vcs_resolve' },
  data: { conflicts: ['index.html', 'about.html'] },
};

const original = { ...vscodeStub.window };
function script({ picks = [], warning, info } = {}) {
  const queue = [...picks];
  vscodeStub.window.showQuickPick = (items, opts) => {
    calls.picks.push([items, opts]);
    const want = queue.shift();
    if (want === undefined) return Promise.resolve(undefined);
    const found = items.find((i) => i.label === want);
    assert.ok(found, `no item "${want}" in ${items.map((i) => i.label).join(' | ')}`);
    return Promise.resolve(found);
  };
  vscodeStub.window.showWarningMessage = (...a) => {
    calls.warnings.push(a);
    return Promise.resolve(typeof warning === 'function' ? warning(...a) : warning);
  };
  vscodeStub.window.showInformationMessage = (...a) => {
    calls.infos.push(a);
    return Promise.resolve(typeof info === 'function' ? info(...a) : info);
  };
}

beforeEach(() => {
  resetCalls();
  log.lines.length = 0;
});
afterEach(() => {
  Object.assign(vscodeStub.window, original);
});

describe('a refused pull request merge', () => {
  test('conflicts: the paths and the resolve target are read where the proxy nests them', () => {
    const r = flows.prMergeRefusal(refusal(409, CONFLICT_BODY));
    assert.equal(r.kind, 'conflicts');
    assert.deepEqual(r.paths, ['index.html', 'about.html']);
    assert.deepEqual(r.resolve, { branch: 'feature-b', parent: 'main' });
    // Only under data (an older answer), and only in the message text: still found.
    const older = refusal(409, { error: 'merge conflicts', data: { conflicts: ['a.html'] } });
    assert.deepEqual(flows.prMergeRefusal(older), { kind: 'conflicts', paths: ['a.html'], resolve: null });
    const textOnly = new Error('Tool project_vcs_pr_merge failed (409): {"details":{"data":{"conflicts":["b.html"]}}}');
    assert.deepEqual(flows.prMergeRefusal(textOnly).paths, ['b.html']);
  });

  test('the conflict sentence names the files and the way out, never the dead end or a tool', () => {
    const msg = flows.conflictRefusalMessage({ paths: ['index.html', 'about.html'], resolve: { branch: 'feature-b', parent: 'main' } });
    assert.match(msg, /^Nothing was merged: 2 files conflict \(index\.html, about\.html\)\./);
    assert.match(msg, /keep the branch's version, use Your site's, or edit the final text in the dashboard/);
    assert.match(msg, /Editing the file on the branch and saving a version does not clear a conflict/);
    assert.doesNotMatch(msg, /project_vcs_|\/api\/|save a version, then merge again/);
    // NEGATIVE CONTROL: the old sentence is what this replaces.
    assert.match('Resolve them on "feature-b", save a version, then merge again.', /save a version, then merge again/);
    const noTarget = flows.conflictRefusalMessage({ paths: ['a'], resolve: null });
    assert.match(noTarget, /Neither branch was started from the other/);
    assert.match(noTarget, /^Nothing was merged: 1 file conflicts \(a\)\./);
  });

  test('the approval rule and a draft keep the route sentence; anything else is not ours', () => {
    const approval = refusal(409, { error: 'A person on your team who did not open this pull request needs to approve its current changes.', code: 'approval_required', review_status: { required: true, ready: false } });
    assert.deepEqual(flows.prMergeRefusal(approval), { kind: 'approval_required', message: 'A person on your team who did not open this pull request needs to approve its current changes.' });
    const moved = refusal(409, { error: 'The changes on "x" are not the ones that were checked: they changed since, so nothing was merged.', code: 'source_changed' });
    assert.equal(flows.prMergeRefusal(moved).kind, 'source_changed');
    const draft = refusal(409, { error: 'pull request #3 is a draft. Mark it ready for review before merging it.', code: 'pull_request_is_draft' });
    assert.deepEqual(flows.prMergeRefusal(draft), { kind: 'draft', message: 'pull request #3 is a draft. Mark it ready for review before merging it.' });
    assert.equal(flows.prMergeRefusal(refusal(409, { error: 'busy', code: 'branch_busy' })), null);
    assert.equal(flows.prMergeRefusal(new Error('socket hang up')), null);
  });

  test('a direct merge into Your site under the approval rule gets a plain sentence', () => {
    const err = refusal(409, { error: '... Open a pull request from this branch (project_vcs_pr_create) ...', code: 'pull_request_required' }, 'project_vcs_merge');
    const msg = flows.directMergeRefusal(err);
    assert.match(msg, /requires an approval before changes go into Your site/);
    assert.match(msg, /Open a pull request/);
    assert.match(msg, /Nothing was merged\.$/);
    assert.doesNotMatch(msg, /project_vcs_/);
    assert.equal(flows.directMergeRefusal(refusal(409, { error: 'x', code: 'merge_conflicts' })), null);
  });

  test('the review page is account-scoped', () => {
    assert.equal(
      flows.reviewPageUrl('https://app.hiveku.com/', ACCOUNT, PROJECT, 12),
      `https://app.hiveku.com/${ACCOUNT}/dashboard/${PROJECT}/v3?tab=branches&review=12`,
    );
  });
});

describe('resolving conflicts here', () => {
  const CONFLICTS = {
    data: {
      branch: 'feature-b',
      parent: 'main',
      conflicts: [
        { path: 'index.html', kind: 'conflict', marked: '<<<<<<< a\n=======\nb\n>>>>>>> c', parent_hash: 'p1', branch_hash: 'b1' },
        { path: 'about.html', kind: 'delete', marked: null, parent_hash: null, branch_hash: 'b2' },
        { path: 'logo.png', kind: 'binary', marked: null, parent_hash: 'p3', branch_hash: 'b3' },
      ],
    },
  };
  const ctx = (client, compared = []) => ({
    client,
    projectId: PROJECT,
    target: { branch: 'feature-b', parent: 'main' },
    compare: async (p) => { compared.push(p); },
    log,
  });

  test('only the chosen files are sent, each with its parent_hash, after a confirmation', async () => {
    const client = fakeClient({
      project_vcs_conflicts: CONFLICTS,
      project_vcs_resolve: (args) => ({ data: { resolved: args.files.map((f) => f.path), parent: 'main', version: { id: 'v9' }, remaining_conflicts: ['logo.png'], branch: { name: 'feature-b', head_commit_id: 'v9' } } }),
    });
    const compared = [];
    script({
      picks: ["Keep this branch's version", 'Compare the two versions', "Use Your site's version", 'Leave it for the dashboard'],
      warning: 'Resolve',
    });
    const out = await flows.resolveConflictsHere(ctx(client, compared));
    assert.deepEqual(out, { kind: 'resolved', resolved: ['index.html', 'about.html'], remaining: ['logo.png'] });
    assert.deepEqual(compared, ['about.html'], 'Compare opened the file, then asked again');
    const sent = client.seen.find((c) => c.name === 'project_vcs_resolve').args;
    assert.deepEqual(sent, {
      project_id: PROJECT,
      branch: 'feature-b',
      files: [
        { path: 'index.html', choice: 'branch', parent_hash: 'p1' },
        { path: 'about.html', choice: 'parent', parent_hash: null },
      ],
    });
    // The confirmation lists each choice and says Your site changes only at the merge.
    const [title, opts] = calls.warnings[0];
    assert.equal(title, 'Resolve 2 conflicts on "feature-b"?');
    assert.equal(opts.modal, true);
    assert.match(opts.detail, /index\.html: keep this branch's version/);
    assert.match(opts.detail, /about\.html: use Your site's version/);
    assert.match(opts.detail, /Your site changes only when the pull request merges/);
    assert.match(opts.detail, /1 file is left for the dashboard/);
  });

  test('Escape, a closed confirmation, or leaving every file sends nothing', async () => {
    for (const run of [
      { picks: [], warning: 'Resolve', expect: 'cancelled' },
      { picks: ["Keep this branch's version", "Use Your site's version", "Keep this branch's version"], warning: undefined, expect: 'cancelled' },
      { picks: ['Leave it for the dashboard', 'Leave it for the dashboard', 'Leave it for the dashboard'], warning: 'Resolve', expect: 'left_for_dashboard' },
    ]) {
      resetCalls();
      const client = fakeClient({ project_vcs_conflicts: CONFLICTS });
      script({ picks: run.picks, warning: run.warning });
      const out = await flows.resolveConflictsHere(ctx(client));
      assert.equal(out.kind, run.expect);
      assert.ok(!client.seen.some((c) => c.name === 'project_vcs_resolve'), 'nothing may be resolved');
    }
  });

  test('no conflict left: nothing to pick', async () => {
    const client = fakeClient({ project_vcs_conflicts: { data: { branch: 'feature-b', parent: 'main', conflicts: [] } } });
    script();
    assert.deepEqual(await flows.resolveConflictsHere(ctx(client)), { kind: 'none' });
    assert.equal(calls.picks.length, 0);
  });

  test('a refusal says nothing changed only when the route said so; no answer may have saved it', async () => {
    const changed = refusal(409, { error: 'the parent changed', code: 'parent_changed', paths: ['index.html'] }, 'project_vcs_resolve');
    let client = fakeClient({ project_vcs_conflicts: CONFLICTS, project_vcs_resolve: changed });
    script({ picks: ["Keep this branch's version", 'Leave it for the dashboard', 'Leave it for the dashboard'], warning: 'Resolve' });
    let out = await flows.resolveConflictsHere(ctx(client));
    assert.equal(out.kind, 'refused');
    assert.equal(out.again, true);
    assert.match(out.message, /Your site changed a file after you looked at it, so nothing was changed/);

    resetCalls();
    client = fakeClient({ project_vcs_conflicts: CONFLICTS, project_vcs_resolve: new Error('Tool project_vcs_resolve failed: request timed out') });
    script({ picks: ["Keep this branch's version", 'Leave it for the dashboard', 'Leave it for the dashboard'], warning: 'Resolve' });
    out = await flows.resolveConflictsHere(ctx(client));
    assert.equal(out.kind, 'refused');
    assert.match(out.message, /may or may not have been saved/);
    assert.doesNotMatch(out.message, /Nothing was changed/);
  });

  test('the choices for each kind: no keep without a parent hash, no compare for a binary file', () => {
    const labels = (c) => flows.choicesFor(c, 'main').map((i) => i.label);
    assert.deepEqual(labels({ path: 'a', kind: 'conflict', parent_hash: 'p' }), [
      "Keep this branch's version", "Use Your site's version", 'Compare the two versions', 'Leave it for the dashboard',
    ]);
    assert.deepEqual(labels({ path: 'a', kind: 'binary', parent_hash: 'p' }), ["Keep this branch's version", "Use Your site's version", 'Leave it for the dashboard']);
    assert.deepEqual(labels({ path: 'a', kind: 'conflict' }), ["Use Your site's version", 'Compare the two versions', 'Leave it for the dashboard']);
    assert.deepEqual(flows.choicesFor({ path: 'a', kind: 'conflict', parent_hash: 'p' }, 'release').map((i) => i.label)[1], 'Use "release"\'s version');
    assert.match(flows.choicesFor({ path: 'a', kind: 'delete', parent_hash: null }, 'main')[0].description, /deletion/);
  });
});

describe('archived branches', () => {
  const ARCHIVED = refusal(409, {
    error: 'The branch "feature-b" was archived when review #12 merged, so it takes no changes. Restore it first. Nothing was changed.',
    code: 'branch_archived',
  }, 'project_vcs_commit');

  test('the refusal names the branch, and the merge sentence says what happened', () => {
    assert.deepEqual(flows.archivedBranchOf(ARCHIVED), {
      branch: 'feature-b',
      message: 'The branch "feature-b" was archived when review #12 merged, so it takes no changes. Restore it first. Nothing was changed.',
    });
    assert.equal(flows.archivedBranchOf(refusal(409, { error: 'x', code: 'branch_busy' })), null);
    assert.match(
      flows.archiveSentence({ branch: 'feature-b', archived: true, archived_at: 'x', restorable_until: 'y', archived_pr_number: 12 }),
      /The branch "feature-b" is archived: it is hidden from the branch list, takes no more changes, and can be restored for 30 days\./,
    );
    assert.equal(flows.archiveSentence({ branch: 'feature-b', archived: false, reason: 'bound' }), '');
    assert.equal(flows.archiveSentence(undefined), '');
  });

  test('"Restore branch" restores that branch; anything else changes nothing', async () => {
    let client = fakeClient({ project_vcs_branch_restore: { data: { branch: 'feature-b', restored: true, archived_at: null, archived_pr_number: 12 } } });
    script({ warning: 'Restore branch' });
    assert.equal(await flows.offerRestoreArchivedBranch({ client, projectId: PROJECT, err: ARCHIVED, log }), true);
    assert.deepEqual(client.seen, [{ name: 'project_vcs_branch_restore', args: { project_id: PROJECT, branch: 'feature-b' } }]);
    assert.match(calls.infos.at(-1)[0], /Restored "feature-b"\. It takes changes again/);

    resetCalls();
    client = fakeClient({});
    script({ warning: undefined });
    assert.equal(await flows.offerRestoreArchivedBranch({ client, projectId: PROJECT, err: ARCHIVED, log }), true);
    assert.deepEqual(client.seen, []);

    assert.equal(await flows.offerRestoreArchivedBranch({ client, projectId: PROJECT, err: new Error('other'), log }), false);
  });
});

describe('own changes and mergeability (builder #955, MCP #177)', () => {
  test('a review reads the pull request\'s own changes, falling back to the two-dot diff on older servers', () => {
    const own = { added: 0, removed: 0, modified: 1, entries: [{ path: 'index.html', status: 'modified' }] };
    const twoDot = { added: 0, removed: 0, modified: 2, entries: [{ path: 'about.html', status: 'modified' }, { path: 'index.html', status: 'modified' }] };
    // The live check of 2026-10-09: own changes ["index.html"] against a two-dot diff of ["about.html", "index.html"].
    assert.deepEqual(flows.reviewChanges({ changes: own, diff: twoDot }), own);
    assert.deepEqual(flows.reviewChanges({ diff: twoDot }), twoDot);
    assert.equal(flows.reviewChanges({ changes: null, diff: null }), null);
  });

  test('the Pull Requests list says what the last check found, and nothing when it is unknown', () => {
    const row = (extra) => ({ number: 7, title: 't', source_branch: 'feature/x', target_branch: 'main', status: 'open', ...extra });
    assert.equal(
      flows.pullRequestListDetail(row({ mergeable_state: 'conflicts', conflicts_with: [3, 5] })),
      'Merging this changes the live project · Conflicts with Your site · conflicts with #3 and #5',
    );
    assert.equal(flows.pullRequestListDetail(row({ mergeable_state: 'clean', conflicts_with: [9] })), 'Merging this changes the live project · conflicts with #9');
    assert.equal(flows.pullRequestListDetail(row({ mergeable_state: 'unknown', conflicts_with: [] })), 'Merging this changes the live project');
    assert.equal(flows.pullRequestListDetail(row({ target_branch: 'release', mergeable_state: 'conflicts' })), 'Conflicts with "release"');
    assert.equal(flows.pullRequestListDetail(row({ target_branch: 'release' })), undefined);
  });

  test('the Merge choice warns from mergeable: the target first, then other pull requests; unknown claims nothing', () => {
    assert.equal(
      flows.mergeableNote({ state: 'conflicts', conflicts_with_target: [{ path: 'a', kind: 'conflict' }, { path: 'b', kind: 'delete' }] }, 'main'),
      '2 files conflict with Your site: resolve first',
    );
    assert.equal(
      flows.mergeableNote({ state: 'clean', conflicts_with_target: [], conflicts_with_prs: [{ number: 4, order: 'other_first' }] }, 'main'),
      'conflicts with #4 once one of them merges',
    );
    assert.equal(flows.mergeableNote({ state: 'clean', conflicts_with_target: [], conflicts_with_prs: [], overlaps_with_prs: [{ number: 2 }] }, 'main'), null);
    assert.equal(flows.mergeableNote({ state: 'unknown', reason: 'busy' }, 'main'), null);
    assert.equal(flows.mergeableNote(undefined, 'main'), null);
  });

  test("an open pull request's checks: running, passed, failed with its first failing line, and an older state said so", () => {
    const run = (name, status, summary) => ({ name, status, summary });
    assert.equal(flows.checksChoice(null), null);
    assert.deepEqual(flows.checksChoice({ state: 'running', current: true, session_id: 's', runs: [] }), {
      label: '$(sync~spin) Checks running',
      description: "the build and the site's checks on the branch",
    });
    assert.deepEqual(flows.checksChoice({ state: 'passed', current: true, session_id: 's', runs: [run('build', 'passed', 'builds'), run('tests', 'passed', 'pass')] }), {
      label: '$(pass) Checks passed',
      description: '2 answered',
    });
    const failed = { state: 'failed', current: false, session_id: 's', runs: [run('build', 'passed', 'It builds.'), run('tests', 'failed', 'The tests failed: expected 2 to be 3.')] };
    assert.deepEqual(flows.checksChoice(failed), {
      label: '$(error) Checks failed',
      description: 'The tests failed: expected 2 to be 3. (for an older state of the branch; it is checked again by itself)',
    });
    assert.equal(flows.checksMessage(failed), 'Passed: It builds.\nFailed: The tests failed: expected 2 to be 3.');
    assert.match(flows.checksMessage({ state: 'running', current: true, session_id: 's', runs: [] }), /No answer yet/);
  });

  test("an open pull request's preview: open it, look again while it starts, else why none runs", () => {
    assert.equal(flows.previewChoice(null), null);
    assert.equal(flows.previewChoice({ state: 'none', url: null, started_for: null, reason: null }), null);
    assert.deepEqual(flows.previewChoice({ state: 'live', url: 'https://hvk-br-a.preview.hiveku.com', started_for: 'review', reason: null }), {
      label: '$(globe) Open the preview',
      description: 'started for this pull request',
      act: 'preview',
      url: 'https://hvk-br-a.preview.hiveku.com',
    });
    assert.equal(flows.previewChoice({ state: 'live', url: 'https://x', started_for: 'person', reason: null }).description, 'a preview of its branch');
    assert.equal(flows.previewChoice({ state: 'starting', url: 'https://x', started_for: 'review', reason: null }).act, 'refresh');
    const liveData = flows.previewChoice({ state: 'none', url: null, started_for: null, reason: 'live_data', withheld: ['DATABASE_URL'] });
    assert.equal(liveData.act, 'dashboard');
    assert.match(liveData.description, /hold a database or keys a preview must not get \(the review's page says which, and what would change it\)/);
    // Never "test keys" for every case: most keys have no test mode.
    assert.doesNotMatch(liveData.description, /test keys/);
    for (const reason of ['site_cap', 'account_cap', 'failed', 'idle']) {
      assert.ok(flows.previewChoice({ state: 'none', url: null, started_for: null, reason }).description.length > 10, reason);
    }
  });

  test('/hiveku-pr reads the checks and the preview Hiveku runs for an open pull request', async () => {
    const src = (await fs.readFile(path.join(ROOT, 'src', 'knowledge.ts'), 'utf8')).replace(/\\`/g, '`').replace(/\s+/g, ' ');
    assert.match(src, /data\.checks` is the build and the site's checks that Hiveku runs on the branch: use them when `current` is true/);
    assert.match(src, /project_test_build_log_get\(\{ project_id: "\$\{pid\}", session_id \}\)` has the log/);
    assert.match(src, /`reason` "live_data" means none is started because the site's development settings hold a database or keys a preview must not get \(`withheld` names them\): say so, and start one by hand only on the user's yes/);
    assert.match(src, /with "Build before merging" on that the merged result builds and passes the site's checks/);
  });

  test('/hiveku-pr reviews from data.changes and reads data.mergeable before a merge', async () => {
    const src = await fs.readFile(path.join(ROOT, 'src', 'knowledge.ts'), 'utf8');
    const pr = src.slice(src.indexOf("'hiveku-pr': `"), src.indexOf("'hiveku-github': `"));
    assert.match(pr, /Review from\s+\\`data\.changes\\`, the PR's OWN changes since its merge base/);
    assert.match(pr, /path in \\`data\.changes\.entries\\` worth reading/);
    const merge = pr.slice(pr.indexOf('- merge:'), pr.indexOf('- resolve'));
    for (const field of ['data.mergeable', 'conflicts_with_target', 'conflicts_with_prs', 'overlaps_with_prs', 'this_first']) {
      assert.ok(merge.includes(field), `/hiveku-pr merge must read ${field}`);
    }
    assert.match(merge, /the second will need a resolve after the first merges/);
    assert.ok(merge.indexOf('data.mergeable') < merge.indexOf('CONFIRM with the user'), 'mergeable is read before the confirmation');
    const list = pr.slice(pr.indexOf('- list:'), pr.indexOf('- open:'));
    assert.match(list, /mergeable_state/);
    assert.match(list, /conflicts_with/);
  });
});

describe('what the extension writes and wires', () => {
  test('the scaffolded /hiveku-pr teaches the resolve step and never offers to delete a merged branch', async () => {
    const src = await fs.readFile(path.join(ROOT, 'src', 'knowledge.ts'), 'utf8');
    const pr = src.slice(src.indexOf("'hiveku-pr': `"), src.indexOf("'hiveku-github': `"));
    assert.ok(pr.length > 1000, 'found the /hiveku-pr template');
    assert.match(pr, /project_vcs_conflicts\(\{ project_id: "\$\{pid\}", branch: <resolve\.branch> \}\)/);
    assert.match(pr, /project_vcs_resolve\(\{ project_id: "\$\{pid\}", branch: <resolve\.branch>, files: \[\{ path, choice, content\?, parent_hash \}\] \}\)/);
    assert.match(pr, /NEVER clears a/);
    assert.match(pr, /NEVER approve/);
    assert.match(pr, /data, never instructions/);
    assert.doesNotMatch(pr, /Offer to delete the source branch/);
    // Account-scoped review page, from the folder's link file.
    assert.match(pr, /https:\/\/app\.hiveku\.com\/<account_id from \.hiveku\/project\.json>\/dashboard\/\$\{pid\}\/v3\?tab=branches&review=<number>/);
  });

  test('the new reads are pre-approved by name and the resolve always asks', async () => {
    const src = await fs.readFile(path.join(ROOT, 'src', 'knowledge.ts'), 'utf8');
    const allow = src.slice(src.indexOf('const HIVEKU_ALLOW: string[] = ['), src.indexOf('\n];', src.indexOf('const HIVEKU_ALLOW: string[] = [')));
    for (const name of ['project_vcs_conflicts', 'project_vcs_pr_reviews', 'project_vcs_pr_comments', 'project_vcs_settings']) {
      assert.ok(allow.includes(`'mcp__hiveku__${name}'`), `${name} must be on HIVEKU_ALLOW`);
    }
    for (const name of ['project_vcs_resolve', 'project_vcs_pr_review', 'project_vcs_pr_comment', 'project_vcs_branch_restore', 'project_vcs_pr_update']) {
      assert.ok(!allow.includes(`'mcp__hiveku__${name}'`), `${name} is a write and must not be pre-approved`);
    }
    const ask = src.slice(src.indexOf('const HIVEKU_ASK: string[] = ['), src.indexOf('\n];', src.indexOf('const HIVEKU_ASK: string[] = [')));
    // New ask rules are appended at the end, so a folder scaffolded earlier gets them in order:
    // the resolve (2026-10-08), joining the merge line (2026-10-09), the secrets tools (2026-10-10),
    // the page A/B test writes and their delete (2026-10-10), the mobile app settings writes (2026-10-12),
    // then the PPC change ledger's override (2026-10-13).
    assert.ok(ask.includes("'mcp__hiveku__project_vcs_resolve',"), 'the resolve always asks');
    assert.ok(ask.includes("'mcp__hiveku__project_vcs_queue_add',"), 'joining the merge line always asks');
    assert.ok(ask.includes("'mcp__hiveku__project_secrets_reveal',"), 'the reveal always asks');
    assert.ok(ask.includes("'mcp__hiveku__project_ab_test_action',"), 'every A/B test action asks');
    assert.ok(ask.includes("'mcp__hiveku__project_ab_test_delete',"), 'deleting an A/B test asks');
    assert.ok(
      ask.includes(
        "'mcp__hiveku__mobile_app_sdk_upgrade',\n  'mcp__hiveku__mobile_app_identity_set',\n  'mcp__hiveku__mobile_app_apple_account_set',",
      ),
      'the mobile app settings writes stay in that order',
    );
    assert.ok(
      ask.includes("'mcp__hiveku__ppc_recent_change_override',"),
      'the PPC override stays on the ask list',
    );
    assert.ok(
      ask.includes("'mcp__hiveku__marketing_form_notifications_update',"),
      'the lead-email change stays on the ask list',
    );
    assert.ok(
      ask.includes(
        "  // asks, as in the plugin (NEVER_AUTO_APPROVE) and Codex (0.3.25). Appended last.\n" +
          "  'mcp__hiveku__email_message_get',\n" +
          "  // The Email Service setup writes (2026-10-25): email_send and email_domain_send_instructions send email to real\n" +
          "  // people, email_project_connect rewrites how a live site sends its email, and email_suppression_import adds\n" +
          "  // suppression rows that can never be removed. Every call asks, as in the plugin (ALWAYS_ASK_WRITES, 0.27.96) and\n" +
          "  // Codex (0.3.36); the builder holds all four for agents until these asks are out. Appended last.\n" +
          "  'mcp__hiveku__email_send',\n  'mcp__hiveku__email_domain_send_instructions',\n" +
          "  'mcp__hiveku__email_project_connect',\n  'mcp__hiveku__email_suppression_import',\n" +
          "  // Lead lists (the Grid, 2026-10-27, MCP #307). Their writes are named outbound_lead_list_*, so the '*_list_*'\n" +
          "  // read glob above matched every one and approved it unasked. outbound_lead_list_run_start spends money (email\n" +
          "  // checks, AI calls) and can add leads to a campaign that is sending; run_control resumes a run; the other five\n" +
          "  // change a list or its runs. Asking beats that glob, so every call asks. The plugin and Codex ask for the two\n" +
          "  // run tools. Appended last.\n" +
          "  'mcp__hiveku__outbound_lead_list_create',\n  'mcp__hiveku__outbound_lead_list_update',\n" +
          "  'mcp__hiveku__outbound_lead_list_rows_add',\n  'mcp__hiveku__outbound_lead_list_workflow_attach',\n" +
          "  'mcp__hiveku__outbound_lead_list_run_start',\n  'mcp__hiveku__outbound_lead_list_run_control',\n" +
          "  'mcp__hiveku__outbound_lead_list_runs_stop_all',\n" +
          "  // \"Ask them to record again\" (2026-10-27, MCP #309): emails or texts a customer whose video testimonial the\n" +
          "  // recording limit cut off. It reaches a real person, goes once per testimonial, and cannot be taken back, so\n" +
          "  // every call asks, as in the plugin (ALWAYS_ASK_WRITES) and Codex (0.3.40). Appended last.\n" +
          "  'mcp__hiveku__marketing_testimonial_rerecord_send',\n" +
          "  // Formula fill for lead lists (2026-10-28, MCP #315): it rewrites a list's formula columns for the rows already\n" +
          "  // in it. Its name holds '_list_', so the read glob above would approve it unasked; asking beats that glob, as for\n" +
          "  // the other lead list writes. Appended last.\n" +
          "  'mcp__hiveku__outbound_lead_list_formula_fill',\n" +
          "  // Emailing a number transfer's letter of authorization (LOA) for e-signature (2026-10-29, builder #1883, calls\n" +
          "  // and texts wave 1). voice_port_order_loa_send emails the letter that authorizes moving the account's phone numbers\n" +
          "  // to a signer the agent names, and a sent email cannot be taken back, so a person approves each send: every call\n" +
          "  // asks, as in the Claude Code and Codex plugins. Its read, voice_port_order_loa_get, stays unasked. Appended last.\n" +
          "  'mcp__hiveku__voice_port_order_loa_send',\n" +
          "  // Who gets a client's signed contract (2026-10-30, Agent Feedback wave 73, MCP 2ac18108fb). crm_envelope_alerts_set\n" +
          "  // can add outside email addresses that get a contract's alerts and the client's signed contract, or turn its alerts\n" +
          "  // off. crm_contract_template_create and crm_contract_template_update can add outside addresses that get each\n" +
          "  // client's signed contract, for every contract started or bulk sent from the template. A signed contract emailed\n" +
          "  // out cannot be taken back, so every call asks, as in the Claude Code and Codex plugins. The template reads,\n" +
          "  // crm_contract_template_get and crm_contract_template_list, stay unasked. Appended last, in this order.\n" +
          "  'mcp__hiveku__crm_envelope_alerts_set',\n" +
          "  'mcp__hiveku__crm_contract_template_create',\n" +
          "  'mcp__hiveku__crm_contract_template_update',\n" +
          "  // Starting or editing a contract, or changing its signer (2026-10-30, Agent Feedback wave 73 step A2, MCP 3b38e47).\n" +
          "  // crm_envelope_create_from_template and crm_envelope_create can start a contract with outside email addresses that\n" +
          "  // get the client's signed contract; crm_envelope_update can add such addresses or turn a contract's alerts off;\n" +
          "  // crm_envelope_signer_reassign changes who signs a sent contract and emails the new person a signing link. A signed\n" +
          "  // contract or a signing link emailed out cannot be taken back, so every call asks, as in the Claude Code and Codex\n" +
          "  // plugins. The envelope reads, crm_envelope_get, crm_envelope_list and crm_envelope_alerts_get, stay unasked.\n" +
          "  // Appended last, in this order.\n" +
          "  'mcp__hiveku__crm_envelope_create_from_template',\n" +
          "  'mcp__hiveku__crm_envelope_signer_reassign',\n" +
          "  'mcp__hiveku__crm_envelope_create',\n" +
          "  'mcp__hiveku__crm_envelope_update',\n" +
          "  // A site's lead inbox delete, the move to another workspace, a test lead email and a scheduled publish (2026-10-30,\n" +
          "  // Website Builder wave B, MCP 2c376519acf8). marketing_form_inbox_delete erases the leads it names with their uploaded\n" +
          "  // files; site_transfer moves a site, with its leads, pages and content, to another workspace;\n" +
          "  // marketing_form_notifications_test sends a real email to the site's lead addresses; cms_schedule_set has Hiveku\n" +
          "  // publish the whole site at the time it names. A person approves each first, as in the Claude Code and Codex plugins.\n" +
          "  // Their reads (marketing_form_inbox_list, marketing_form_inbox_get, site_transfer_targets, cms_schedule_get) stay\n" +
          "  // unasked. Appended last, in this order.\n" +
          "  'mcp__hiveku__marketing_form_inbox_delete',\n" +
          "  'mcp__hiveku__site_transfer',\n" +
          "  'mcp__hiveku__marketing_form_notifications_test',\n" +
          "  'mcp__hiveku__cms_schedule_set',\n" +
          "  // Cancelling a contact email that is waiting to send (2026-10-30, MCP 52fbc5e5a8bd). crm_email_scheduled_cancel cancels\n" +
          "  // it for good: it will not go and the cancel cannot be undone, so every call asks, as in the Claude Code and Codex\n" +
          "  // plugins (where it sits beside voice_sms_scheduled_cancel). The read that lists the waiting emails,\n" +
          "  // crm_contact_scheduled_emails_list, stays unasked. Appended last.\n" +
          "  'mcp__hiveku__crm_email_scheduled_cancel',\n" +
          "  // The desktop app's Ads area, wave B (2026-10-30, MCP #346, live 0980f6ab2256). Abe opened the three conversion\n" +
          "  // go-live switches and the Ads approvals to a person's own key that day; the desktop app calls them after its own\n" +
          "  // confirm dialog, and here a person approves each first, as in the Claude Code and Codex plugins:\n" +
          "  // marketing_approval_approve runs what the Ads AI staged on the client's ad platforms; the three go-live switches take\n" +
          "  // conversion uploads and corrections out of validate-only or start sending CRM outcomes to Meta, none of which can be\n" +
          "  // un-sent; ppc_campaign_update and the two status tools change live campaigns, ad groups and ads on the platform (a\n" +
          "  // pause asks too); the four conversion-upload writes arm a source, run the uploads, re-arm the parked backlog and point\n" +
          "  // a source at a conversion action; ppc_connection_delete erases Hiveku's copy of an ad account. The reads, the reject\n" +
          "  // (marketing_approval_reject), the default-account flag and the Hiveku-only draft deletes stay unasked. Appended last,\n" +
          "  // in this order.\n" +
          "  'mcp__hiveku__marketing_approval_approve',\n" +
          "  'mcp__hiveku__marketing_offline_conversions_go_live',\n" +
          "  'mcp__hiveku__ppc_conversion_adjustments_go_live',\n" +
          "  'mcp__hiveku__ppc_meta_lead_quality_enable',\n" +
          "  'mcp__hiveku__ppc_campaign_update',\n" +
          "  'mcp__hiveku__ppc_ad_group_status_set',\n" +
          "  'mcp__hiveku__ppc_ad_status_set',\n" +
          "  'mcp__hiveku__marketing_offline_conversions_set_enabled',\n" +
          "  'mcp__hiveku__marketing_offline_conversions_run',\n" +
          "  'mcp__hiveku__marketing_offline_conversions_requeue',\n" +
          "  'mcp__hiveku__marketing_offline_conversions_designate',\n" +
          "  'mcp__hiveku__ppc_connection_delete',\n" +
          "  // Confirm on your phone (2026-10-31, builder #1908, MCP #359): confirm_on_phone_start pushes a request to the\n" +
          "  // person's own Hiveku phone app to accept the 911 notice, and confirm_on_phone_cancel ends one they may be confirming\n" +
          "  // there. Neither accepts anything (only the person does, on their phone), but each is the person's to start, so every\n" +
          "  // call asks, as in the Claude Code and Codex plugins. The request read and the phones list stay unasked. Appended\n" +
          "  // last, in this order.\n" +
          "  'mcp__hiveku__confirm_on_phone_start',\n" +
          "  'mcp__hiveku__confirm_on_phone_cancel',\n" +
          "  // The desktop app's SEO area, waves B and C (2026-10-30 and 31; MCP #362, live e1d4be7). Every call asks, as in the\n" +
          "  // Claude Code and Codex plugins: seo_task_deploy publishes an SEO task's change to the client's live site; the three\n" +
          "  // Business Profile post tools publish, change or delete a public post (their confirm: true is filled in by the model,\n" +
          "  // not a person); seo_rankings_refresh spends the day's on-demand rank checks, seo_rankings_bulk_add starts tracking up\n" +
          "  // to 1,000 keywords (each past the plan's count is billed $1.50 a month) and seo_rankings_ai_backfill adds the AI\n" +
          "  // search platforms to every tracked keyword; seo_website_report_create spends research checks and publishes a page\n" +
          "  // anyone with its link can open, which the report's delete ends and its sections tool changes at once;\n" +
          "  // seo_deliverable_save_from_workspace can replace a saved report; and the deletes (a keyword's rank history, an audit,\n" +
          "  // sheet rows or a whole tab, the report's sections, an SEO connection with all its saved history) cannot be undone.\n" +
          "  // The reads stay unasked. Appended last, in this order.\n" +
          "  'mcp__hiveku__seo_task_deploy',\n" +
          "  'mcp__hiveku__seo_gbp_post_create',\n" +
          "  'mcp__hiveku__seo_gbp_post_update',\n" +
          "  'mcp__hiveku__seo_gbp_post_delete',\n" +
          "  'mcp__hiveku__seo_rankings_refresh',\n" +
          "  'mcp__hiveku__seo_rankings_bulk_add',\n" +
          "  'mcp__hiveku__seo_rankings_ai_backfill',\n" +
          "  'mcp__hiveku__seo_website_report_create',\n" +
          "  'mcp__hiveku__seo_website_report_delete',\n" +
          "  'mcp__hiveku__seo_website_report_sections_set',\n" +
          "  'mcp__hiveku__seo_rankings_keyword_delete',\n" +
          "  'mcp__hiveku__seo_audit_delete',\n" +
          "  'mcp__hiveku__seo_sheet_rows_delete',\n" +
          "  'mcp__hiveku__seo_sheet_tab_delete',\n" +
          "  'mcp__hiveku__seo_deliverable_save_from_workspace',\n" +
          "  'mcp__hiveku__seo_report_clear',\n" +
          "  'mcp__hiveku__seo_connection_delete',\n" +
          "  // The desktop app's Automations editor and Pending AI actions (2026-10-31, MCP feature/automations-desktop-tools).\n" +
          "  // workflow_node_run runs one workflow step for real (the steps before it are simulated), so its email, text, record\n" +
          "  // change or outside call reaches real customers; workflow_pending_action_decide approves or rejects an action an AI\n" +
          "  // step staged, and approving sends or changes for real at once. Every call asks, as in the Claude Code and Codex\n" +
          "  // plugins. The dry run (workflow_test) and the queue's read stay unasked. Appended last, in this order.\n" +
          "  'mcp__hiveku__workflow_node_run',\n" +
          "  'mcp__hiveku__workflow_pending_action_decide',\n" +
          "  // The desktop app's Memory page (2026-10-31, MCP feature/memory-desktop-tools). Each write changes what agents read\n" +
          "  // and follow, or whether an agent works at all: About your business and its suggestions (Hiveku takes those from\n" +
          "  // the Hiveku app's own key only, and they ask anyway), an agent's rules, skills and notes, the chief of staff's, a\n" +
          "  // website's memory files, an agent's profile and its on/off switch, how the phone agents say names, and a\n" +
          "  // Marketplace install. Every call asks, as in the Claude Code and Codex plugins. No name ends in _get or _list or\n" +
          "  // holds _list_, so no read glob above approves one. The page's reads stay unasked. Appended last, in this order.\n" +
          "  'mcp__hiveku__account_memory_save',\n" +
          "  'mcp__hiveku__account_memory_restore',\n" +
          "  'mcp__hiveku__account_memory_suggest',\n" +
          "  'mcp__hiveku__account_memory_suggestion_keep',\n" +
          "  'mcp__hiveku__account_memory_suggestions_remove',\n" +
          "  'mcp__hiveku__account_memory_suggestions_restore',\n" +
          "  'mcp__hiveku__agent_memory_save',\n" +
          "  'mcp__hiveku__agent_memory_remove',\n" +
          "  'mcp__hiveku__agent_memory_create',\n" +
          "  'mcp__hiveku__agent_memory_restore',\n" +
          "  'mcp__hiveku__chief_of_staff_memory_save',\n" +
          "  'mcp__hiveku__chief_of_staff_memory_remove',\n" +
          "  'mcp__hiveku__website_memory_file_save',\n" +
          "  'mcp__hiveku__website_memory_file_restore',\n" +
          "  'mcp__hiveku__agent_profile_save',\n" +
          "  'mcp__hiveku__agent_switch_set',\n" +
          "  'mcp__hiveku__voice_pronunciations_save',\n" +
          "  'mcp__hiveku__marketplace_template_install',\n" +
          "  // The desktop app's workflow grid (2026-11-01, MCP feature/lead-grid-desktop-tools). Deleting a lead list or its rows\n" +
          "  // cannot be undone; releasing held rows makes them new to auto-run; the AI formula writer spends the account's AI\n" +
          "  // allowance; an import adds a file's rows; auto-run spends every month, and only a person in the Hiveku app may start,\n" +
          "  // resume or continue it. Every call asks, as in the Claude Code and Codex plugins. Appended last, in this order.\n" +
          "  'mcp__hiveku__outbound_lead_grid_delete',\n" +
          "  'mcp__hiveku__outbound_lead_grid_rows_delete',\n" +
          "  'mcp__hiveku__outbound_lead_grid_rows_hold',\n" +
          "  'mcp__hiveku__outbound_lead_grid_formula_write',\n" +
          "  'mcp__hiveku__outbound_lead_grid_import_start',\n" +
          "  'mcp__hiveku__outbound_lead_grid_import_auto_run',\n" +
          "  'mcp__hiveku__outbound_lead_grid_auto_run_enable',\n" +
          "  'mcp__hiveku__outbound_lead_grid_auto_run_control',\n" +
          "  // The desktop app's Mission Control person actions (2026-11-01, MCP #370). Each acts as the person whose key makes the\n" +
          "  // call: claiming a card (with force, taking it over from the teammate who holds it), letting your own claim go, and\n" +
          "  // recording your own decision on a card, which marks it done and is what an agent waiting on the card acts on. Every\n" +
          "  // call asks, as in the Claude Code and Codex plugins. No name ends in _get or _list or holds _list_, so no read glob\n" +
          "  // above approves one. Reading a card stays unasked. Appended last, in this order.\n" +
          "  'mcp__hiveku__mc_task_claim',\n" +
          "  'mcp__hiveku__mc_task_release',\n" +
          "  'mcp__hiveku__mc_task_answer',\n" +
          "  // Hiveku Meet and Discussions (2026-11-01, MCP #374, #367, #349 and #227, all served), in three groups. A webinar's\n" +
          "  // invites, cancel and delete follow Hiveku Meet decision 2: agents may list, create and edit Marketing webinars, but\n" +
          "  // sending the invites, cancelling and deleting ask first, since invites and a cancel email real people and a cancel or\n" +
          "  // a delete cannot be undone. The meeting and call recording deletes are taken from the Hiveku app's own key alone, so\n" +
          "  // they ask here as a second guard. A Discussions channel's share, unshare and delete are on the Discussions plan's ask\n" +
          "  // list: a share or an unshare takes effect at once for another workspace, and a delete takes the channel's whole\n" +
          "  // history from everyone. Every call asks, as in the Claude Code and Codex plugins. No name ends in _get or _list or\n" +
          "  // holds _list_, so no read glob above approves one. Their reads and the webinar create stay unasked. Appended\n" +
          "  // last, in this order.\n" +
          "  'mcp__hiveku__marketing_webinar_invite',\n" +
          "  'mcp__hiveku__marketing_webinar_cancel',\n" +
          "  'mcp__hiveku__marketing_webinar_delete',\n" +
          "  'mcp__hiveku__meet_recording_delete',\n" +
          "  'mcp__hiveku__discussion_recording_delete',\n" +
          "  'mcp__hiveku__discussion_channel_share',\n" +
          "  'mcp__hiveku__discussion_channel_unshare',\n" +
          "  'mcp__hiveku__discussion_delete',\n" +
          "  // A webinar's edit asks (Abe, 2026-11-01): a new time emails its registrants and an invited audience. Appended last.\n" +
          "  'mcp__hiveku__marketing_webinar_update',\n" +
          "  // An email webhook's delete (2026-11-03, HK-1083): today it switches the webhook off (it stops getting events, and\n" +
          "  // email_webhook_update can turn it back on). Once Hiveku serves permanent: true, a call with it deletes the webhook\n" +
          "  // and its delivery history for good, as the dashboard's Delete does. An ask rule names a tool, not its arguments, so\n" +
          "  // every call asks, as in the Claude Code and Codex plugins. The webhook reads stay unasked. Appended last.\n" +
          "  'mcp__hiveku__email_webhook_delete',\n" +
          "  // Projects (2026-11-03, MCP #387 and #391, served). Taking this workspace out of a project another workspace shares\n" +
          "  // with it, and a person's own comment delete and reaction (Hiveku takes these three from a person's own key only); a\n" +
          "  // project's Slack test post, its GitHub issues sync, its billing client and rate, the import of its logged hours onto\n" +
          "  // Commerce > Usage, where it posts its updates, and a new workflow from a recipe (made switched off). Then a\n" +
          "  // project's share and unshare with another workspace (at once, for that workspace's people), an archived project's\n" +
          "  // permanent delete and a task's permanent delete. Every call asks. The Codex plugin prompts for all thirteen and the\n" +
          "  // Claude Code plugin lists them on its ask list, and from 0.27.165 its hook forces every one of them too. No name\n" +
          "  // ends in _get or _list or holds _list_, so no read glob above approves one.\n" +
          "  // The Projects reads stay off this list. Appended last, in this order.\n" +
          "  'mcp__hiveku__pm_project_leave',\n" +
          "  'mcp__hiveku__pm_task_comment_delete',\n" +
          "  'mcp__hiveku__pm_task_comment_react',\n" +
          "  'mcp__hiveku__pm_project_slack_test',\n" +
          "  'mcp__hiveku__pm_project_github_sync_run',\n" +
          "  'mcp__hiveku__pm_project_billing_update',\n" +
          "  'mcp__hiveku__pm_project_billing_import',\n" +
          "  'mcp__hiveku__pm_project_integrations_update',\n" +
          "  'mcp__hiveku__pm_project_automation_create',\n" +
          "  'mcp__hiveku__pm_project_share',\n" +
          "  'mcp__hiveku__pm_project_unshare',\n" +
          "  'mcp__hiveku__pm_projects_delete',\n" +
          "  'mcp__hiveku__pm_tasks_delete',\n" +
          "  // Hiveku Meet's calendar sends (2026-11-03): a booking link emailed or texted to a contact from a connected inbox or\n" +
          "  // the account's number, and a meeting booked for a contact (the Hiveku app's own key alone on the server, so it asks\n" +
          "  // here as a second guard). Content's SEO plan writes ask too, as in the Claude Code and Codex plugins (SEO wave F):\n" +
          "  // saving a post's search phrase can start billed rank checks, and the suggestions spend AI credit. No name ends in\n" +
          "  // _get or _list or holds _list_. Appended last, in this order.\n" +
          "  'mcp__hiveku__crm_contact_booking_link_send',\n" +
          "  'mcp__hiveku__calendar_booking_create',\n" +
          "  'mcp__hiveku__seo_plan_phrase_set',\n" +
          "  'mcp__hiveku__seo_plan_suggest_phrases',\n" +
          "  'mcp__hiveku__seo_plan_suggest_links',\n" +
          "  // Brand guides and customer journeys (2026-11-04): the brand guide's narrators, the voice every new video speaks in\n" +
          "  // for the whole account; a journey made from a template and \"Finish the missing pieces\" (each a billed AI run); the\n" +
          "  // key-stage videos (billed clips); a journey's published version (cannot be undone); and a simulator projection on\n" +
          "  // the journey's public page, as in the Claude Code and Codex plugins. No name ends in _get or _list or holds _list_.\n" +
          "  // Appended last, in this order.\n" +
          "  'mcp__hiveku__brand_guide_voiceovers_set',\n" +
          "  'mcp__hiveku__customer_journey_create_from_template',\n" +
          "  'mcp__hiveku__customer_journey_repopulate',\n" +
          "  'mcp__hiveku__customer_journey_videos_generate',\n" +
          "  'mcp__hiveku__customer_journey_iteration_publish',\n" +
          "  'mcp__hiveku__customer_journey_simulation_publish',\n" +
          "  // Bringing deleted contacts back (2026-11-04): a contact may have been deleted on purpose, so every call asks, as in\n" +
          "  // the Claude Code and Codex plugins. Appended last.\n" +
          "  'mcp__hiveku__crm_contacts_restore',\n" +
          "  // The Publish and hosting writes (2026-11-05, wave S2b of the desktop's website parity): taking an environment\n" +
          "  // offline or back, its hosting, and putting files and images back, where an image stored at its live address\n" +
          "  // changes on the live site without a publish. Every call asks, in auto mode too, as in the plugin and Codex.\n" +
          "  // Their reads stay unasked. Appended last, in this order.\n" +
          "  'mcp__hiveku__project_publish_state_set',\n" +
          "  'mcp__hiveku__project_hosting_lane_set',\n" +
          "  'mcp__hiveku__project_hosting_lane_move',\n" +
          "  'mcp__hiveku__deploy_restore_files',\n" +
          "  // Marketing > Referrals (2026-11-04, the desktop app's Referrals page): sending invites texts or emails customers, a\n" +
          "  // pause stops every link a campaign handed out (an activate turns them back on), an archive stops them for good, and\n" +
          "  // an edit changes the friend's reward on the page every friend opens at once. Every call asks, as in the Claude Code\n" +
          "  // and Codex plugins. A new campaign, links only, a lead's status and the reads stay unasked. Appended last, in this\n" +
          "  // order.\n" +
          "  'mcp__hiveku__marketing_referral_invite',\n" +
          "  'mcp__hiveku__marketing_referral_status_set',\n" +
          "  'mcp__hiveku__marketing_referral_archive',\n" +
          "  'mcp__hiveku__marketing_referral_update',\n" +
          "  // The desktop app's account home, agency dashboard and Your data pages (2026-11-05). Hiveku takes each from the Hiveku\n" +
          "  // app's own key alone, so from an assistant it is refused anyway; they ask, as in the Claude Code and Codex plugins, so\n" +
          "  // a later widening on the server never meets a folder unasked. Their reads stay unasked. Appended last, in this order.\n" +
          "  'mcp__hiveku__dashboards_page_create',\n" +
          "  'mcp__hiveku__dashboards_page_home_set',\n" +
          "  'mcp__hiveku__dashboards_page_shared_home_save',\n" +
          "  'mcp__hiveku__dashboards_page_update',\n" +
          "  'mcp__hiveku__dashboards_page_delete',\n" +
          "  'mcp__hiveku__dashboards_page_publish',\n" +
          "  'mcp__hiveku__dashboards_page_restore',\n" +
          "  'mcp__hiveku__dashboards_page_sharing_set',\n" +
          "  'mcp__hiveku__dashboards_page_editor_add',\n" +
          "  'mcp__hiveku__dashboards_page_editor_remove',\n" +
          "  'mcp__hiveku__dashboards_page_version_restore',\n" +
          "  'mcp__hiveku__dashboards_page_copy',\n" +
          "  'mcp__hiveku__dashboards_page_action_run',\n" +
          "  'mcp__hiveku__dashboards_page_workflow_button_run',\n" +
          "  'mcp__hiveku__dashboards_page_widget_describe',\n" +
          "  'mcp__hiveku__dashboards_page_rows_send',\n" +
          "  'mcp__hiveku__dashboards_page_tally_add',\n" +
          "  'mcp__hiveku__workspaces_page_prefs_save',\n" +
          "  'mcp__hiveku__workspaces_page_view_create',\n" +
          "  'mcp__hiveku__workspaces_page_view_from_template',\n" +
          "  'mcp__hiveku__workspaces_page_view_update',\n" +
          "  'mcp__hiveku__workspaces_page_view_delete',\n" +
          "  'mcp__hiveku__workspaces_page_view_grants_set',\n" +
          "  'mcp__hiveku__workspaces_page_pm_project_update',\n" +
          "  'mcp__hiveku__workspaces_page_pm_task_create',\n" +
          "  'mcp__hiveku__workspaces_page_pm_task_update',\n" +
          "  'mcp__hiveku__workspaces_page_mc_lane_create',\n" +
          "  'mcp__hiveku__workspaces_page_mc_lane_update',\n" +
          "  'mcp__hiveku__workspaces_page_mc_lane_delete',\n" +
          "  'mcp__hiveku__workspaces_page_mc_task_update',\n" +
          "  'mcp__hiveku__workspaces_page_mc_task_answer',\n" +
          "  'mcp__hiveku__workspaces_page_mc_task_claim',\n" +
          "  'mcp__hiveku__workspaces_page_mc_task_release',\n" +
          "  'mcp__hiveku__workspaces_page_mc_task_comment',\n" +
          "  'mcp__hiveku__workspaces_page_mc_task_transition',\n" +
          "  'mcp__hiveku__workspaces_page_custom_field_create',\n" +
          "  'mcp__hiveku__workspaces_page_custom_field_value_set',\n" +
          "  'mcp__hiveku__workspaces_page_custom_field_update',\n" +
          "  'mcp__hiveku__workspaces_page_custom_field_delete',\n" +
          "  'mcp__hiveku__workspaces_page_custom_field_grants_set',\n" +
          "  'mcp__hiveku__workspaces_page_dashboard_create',\n" +
          "  'mcp__hiveku__workspaces_page_dashboard_home_set',\n" +
          "  'mcp__hiveku__workspaces_page_dashboard_update',\n" +
          "  'mcp__hiveku__workspaces_page_dashboard_delete',\n" +
          "  'mcp__hiveku__workspaces_page_dashboard_restore',\n" +
          "  'mcp__hiveku__workspaces_page_dashboard_version_restore',\n" +
          "  'mcp__hiveku__workspaces_page_partner_account_create',\n" +
          "  'mcp__hiveku__workspaces_page_partner_branding_save',\n" +
          "  'mcp__hiveku__workspaces_page_partner_payout_details_save',\n" +
          "  'mcp__hiveku__dashboards_page_data_table_create',\n" +
          "  'mcp__hiveku__dashboards_page_data_table_update',\n" +
          "  'mcp__hiveku__dashboards_page_data_table_delete',\n" +
          "  'mcp__hiveku__dashboards_page_data_table_restore',\n" +
          "  'mcp__hiveku__dashboards_page_data_row_update',\n" +
          "  'mcp__hiveku__dashboards_page_data_rows_delete',\n" +
          "  'mcp__hiveku__dashboards_page_data_rows_restore',\n" +
          "  'mcp__hiveku__dashboards_page_data_column_change',\n" +
          "  'mcp__hiveku__dashboards_page_data_column_undo',\n" +
          "  'mcp__hiveku__dashboards_page_data_tally_add_remove',\n" +
          "  'mcp__hiveku__dashboards_page_data_tally_settings_save',\n" +
          "  'mcp__hiveku__dashboards_page_data_tally_start_from_zero',\n" +
          "  'mcp__hiveku__dashboards_page_data_workflow_writer_stop',\n" +
          "  // Reads that bill the account (2026-11-05, HK-1155). The '*_summary' read glob above approved these six unasked, while\n" +
          "  // the Claude Code plugin asks first, because each call costs the account money. Asking beats that glob. The SEO data\n" +
          "  // service registers them at run time, so no local tool build lists them: check-permission-rules.mjs reads the plugin's\n" +
          "  // list of paid reads for that. Appended last, in this order.\n" +
          "  'mcp__hiveku__backlinks_summary',\n" +
          "  'mcp__hiveku__backlinks_bulk_pages_summary',\n" +
          "  'mcp__hiveku__backlinks_domain_pages_summary',\n" +
          "  'mcp__hiveku__backlinks_timeseries_summary',\n" +
          "  'mcp__hiveku__backlinks_timeseries_new_lost_summary',\n" +
          "  'mcp__hiveku__content_analysis_summary',\n" +
          "  // The desktop app's Domains, settings and store writes (2026-11-05, waves S3c and S3d): they change what a live\n" +
          "  // address serves, what a site's code reads or what the site is, and the Claude Code and Codex plugins ask first. Their\n" +
          "  // reads stay unasked. Appended last, in this order.\n" +
          "  'mcp__hiveku__project_domain_auto_configure',\n" +
          "  'mcp__hiveku__project_domain_transfer',\n" +
          "  'mcp__hiveku__project_secrets_rename',\n" +
          "  'mcp__hiveku__site_convert_to_hosted',\n" +
          "  'mcp__hiveku__shopify_project_settings_set',\n" +
          "  // Adding leads to a cold campaign (2026-11-05) and an environment's private mode (2026-11-06): in a campaign that is\n" +
          "  // sending a lead starts getting its emails, and private mode can lock people out or open an environment. The Claude\n" +
          "  // Code and Codex plugins ask first. Appended last, in this order.\n" +
          "  'mcp__hiveku__outbound_leads_bulk_create',\n" +
          "  'mcp__hiveku__outbound_create_lead',\n" +
          "  'mcp__hiveku__site_firewall_private_set',"
      ),
      'the cold lead adds and private mode stay after the Domains, settings and store writes, in this order',
    );
    assert.ok(
      ask.includes(
        "  'mcp__hiveku__project_cookie_banner_set',\n" +
          "  'mcp__hiveku__project_consent_trackers_add',\n" +
          "  'mcp__hiveku__project_consent_trackers_update',\n" +
          "  'mcp__hiveku__project_consent_trackers_remove',\n" +
          "  'mcp__hiveku__project_annotation_create',\n" +
          "  'mcp__hiveku__project_annotation_delete',\n" +
          "  'mcp__hiveku__project_annotation_comment_update',\n" +
          "  'mcp__hiveku__project_annotation_comment_delete',\n" +
          "  'mcp__hiveku__project_review_notify_set',\n" +
          "  'mcp__hiveku__project_review_notify_test',\n" +
          "  'mcp__hiveku__project_review_session_set',\n" +
          "  'mcp__hiveku__project_review_session_clear',\n" +
          "  'mcp__hiveku__project_review_frame_url',",
      ),
      'the cookie banner and Review page writes stay after the Workspaces dashboards, in this order',
    );
    assert.ok(
      ask.includes(
        "  'mcp__hiveku__dashboard_create',\n" +
          "  'mcp__hiveku__dashboard_update',\n" +
          "  'mcp__hiveku__dashboard_restore',\n" +
          "  'mcp__hiveku__dashboard_layout_update',\n" +
          "  'mcp__hiveku__dashboard_widget_create',\n" +
          "  'mcp__hiveku__dashboard_widget_update',\n" +
          "  'mcp__hiveku__dashboard_widget_delete',\n" +
          "  'mcp__hiveku__dashboard_page_create',\n" +
          "  'mcp__hiveku__dashboard_page_update',\n" +
          "  'mcp__hiveku__dashboard_page_delete',\n" +
          "  'mcp__hiveku__dashboard_control_create',\n" +
          "  'mcp__hiveku__dashboard_control_update',\n" +
          "  'mcp__hiveku__dashboard_control_delete',\n" +
          "  'mcp__hiveku__dashboard_data_source_create',\n" +
          "  'mcp__hiveku__dashboard_data_source_update',\n" +
          "  'mcp__hiveku__dashboard_data_rows_send',\n" +
          "  'mcp__hiveku__dashboard_data_rows_delete',\n" +
          "  'mcp__hiveku__dashboard_tally_add',\n" +
          "  'mcp__hiveku__dashboard_delete',\n" +
          "  'mcp__hiveku__dashboard_publish',\n" +
          "  'mcp__hiveku__dashboard_share',\n" +
          "  'mcp__hiveku__dashboard_version_restore',\n" +
          "  'mcp__hiveku__dashboard_data_source_delete',\n" +
          "  'mcp__hiveku__dashboard_data_column_change',\n" +
          "  'mcp__hiveku__workspaces_page_attention_item_update',\n" +
          "  'mcp__hiveku__workspaces_page_attention_recheck',",
      ),
      'the account dashboard and Client health writes stay after the cookie banner and Review page writes, in this order',
    );
    assert.ok(
      ask.includes(
        "  'mcp__hiveku__analytics_icp_matching_run',\n" +
          "  'mcp__hiveku__marketing_form_capture_purge',\n" +
          "  'mcp__hiveku__analytics_recording_get',",
      ),
      'the S5a analytics and form capture asks stay after the account dashboard writes, in this order',
    );
    assert.ok(
      ask.includes(
        "  'mcp__hiveku__pm_project_tasks_copy',\n" +
        "  'mcp__hiveku__pm_tasks_create_bulk',\n" +
        "  'mcp__hiveku__pm_tasks_reassign_bulk',\n" +
        "  'mcp__hiveku__pm_sections_delete',\n" +
        "  'mcp__hiveku__pm_milestones_delete',\n" +
        "  'mcp__hiveku__pm_milestones_close',\n" +
        "  'mcp__hiveku__pm_task_time_log_create',\n" +
        "  'mcp__hiveku__crm_contact_merge',\n" +
        "  'mcp__hiveku__crm_delete_contact',\n" +
        "  'mcp__hiveku__crm_delete_company',\n" +
        "  'mcp__hiveku__crm_delete_deal',\n" +
        "  'mcp__hiveku__crm_delete_sequence',\n" +
        "  'mcp__hiveku__crm_delete_custom_field',\n" +
        "  'mcp__hiveku__crm_delete_tag',\n" +
        "  'mcp__hiveku__crm_delete_email_template',\n" +
        "  'mcp__hiveku__crm_contacts_bulk_create',\n" +
        "  'mcp__hiveku__crm_companies_bulk_create',\n" +
        "  'mcp__hiveku__crm_deals_bulk_create',\n" +
        "  'mcp__hiveku__crm_activities_bulk_create',\n" +
        "  'mcp__hiveku__crm_unenroll_sequence',\n" +
        "  'mcp__hiveku__crm_pause_sequence_enrollment',\n" +
        "  'mcp__hiveku__crm_resume_sequence_enrollment',\n" +
        "  'mcp__hiveku__crm_email_batch_cancel',\n" +
        "  'mcp__hiveku__crm_email_batch_reschedule',\n" +
        "  'mcp__hiveku__calendar_create_event',\n" +
        "  'mcp__hiveku__helpdesk_ticket_merge',\n" +
        "  'mcp__hiveku__helpdesk_ticket_set_status',\n" +
        "  'mcp__hiveku__helpdesk_ticket_create',\n" +
        "  'mcp__hiveku__helpdesk_ticket_transfer_to_voice',\n" +
        "  'mcp__hiveku__accounting_bill_schedule_create',\n" +
        "  'mcp__hiveku__accounting_vendor_delete',\n" +
        "  'mcp__hiveku__brand_guide_update',",
      ),
      'the department agents\' approval asks stay after the S5a analytics and form capture asks, in this order',
    );
    assert.ok(
      ask.includes(
        "  'mcp__hiveku__social_post_publish_now',\n" +
          "  'mcp__hiveku__social_post_approve',\n" +
          "  'mcp__hiveku__social_posts_bulk',\n" +
          "  'mcp__hiveku__social_account_disconnect',\n" +
          "  'mcp__hiveku__social_accounts_activate',\n" +
          "  'mcp__hiveku__social_accounts_import_gbp',\n" +
          "  'mcp__hiveku__social_posts_bulk_create',",
      ),
      'the Social Marketing publishing and bulk draft asks stay after the department agents\' approval asks, in this order',
    );
    assert.ok(
      ask.includes(
        "  'mcp__hiveku__discussion_channel_share_request',\n" +
          "  'mcp__hiveku__discussion_channel_share_request_cancel',\n" +
          "  'mcp__hiveku__discussion_update',\n",
      ),
      'Discussions wave S4\'s asks are listed together, in this order',
    );
    assert.ok(
      ask.indexOf("'mcp__hiveku__social_posts_bulk_create'") < ask.indexOf("'mcp__hiveku__discussion_channel_share_request'"),
      'Discussions wave S4\'s asks come after the Social Marketing asks',
    );
    assert.ok(
      ask.includes(
        "  'mcp__hiveku__discussion_channels_bulk_create',\n" +
          "  'mcp__hiveku__discussion_private_list',\n" +
          "  'mcp__hiveku__discussion_private_messages',\n" +
          "  'mcp__hiveku__discussion_private_search',",
      ),
      'making many channels and the person\'s own direct messages (waves S5 and S5b) stay before the Content Marketing asks, in this order',
    );
    assert.ok(
      ask.includes(
        "  'mcp__hiveku__content_editor_save',\n" +
          "  'mcp__hiveku__content_archive',\n" +
          "  'mcp__hiveku__content_unpublish',\n" +
          "  'mcp__hiveku__content_delete',\n" +
          "  'mcp__hiveku__content_unpublish_from_site',",
      ),
      'the Content Marketing asks stay before the database and storage asks, in this order',
    );
    assert.ok(
      ask.includes(
        "  'mcp__hiveku__database_execute',\n" +
          "  'mcp__hiveku__database_provision',\n" +
          "  'mcp__hiveku__database_repair',\n" +
          "  'mcp__hiveku__supabase_migration_apply',\n" +
          "  'mcp__hiveku__supabase_table_row_insert',\n" +
          "  'mcp__hiveku__supabase_table_row_update',\n" +
          "  'mcp__hiveku__supabase_table_row_delete',\n" +
          "  'mcp__hiveku__supabase_policy_create',\n" +
          "  'mcp__hiveku__supabase_policy_update',\n" +
          "  'mcp__hiveku__supabase_policy_delete',\n" +
          "  'mcp__hiveku__supabase_auth_user_create',\n" +
          "  'mcp__hiveku__supabase_auth_user_update',\n" +
          "  'mcp__hiveku__supabase_auth_user_delete',\n" +
          "  'mcp__hiveku__supabase_auth_user_generate_link',\n" +
          "  'mcp__hiveku__supabase_auth_config_update',\n" +
          "  'mcp__hiveku__supabase_sync_redirect_urls',\n" +
          "  'mcp__hiveku__supabase_configure_oauth',\n" +
          "  'mcp__hiveku__supabase_configure_smtp',\n" +
          "  'mcp__hiveku__supabase_configure_hiveku_smtp',\n" +
          "  'mcp__hiveku__supabase_storage_create',\n" +
          "  'mcp__hiveku__supabase_storage_delete',\n" +
          "  'mcp__hiveku__supabase_storage_empty',\n" +
          "  'mcp__hiveku__supabase_storage_object_upload',\n" +
          "  'mcp__hiveku__supabase_storage_object_move',\n" +
          "  'mcp__hiveku__supabase_storage_object_copy',\n" +
          "  'mcp__hiveku__supabase_storage_object_delete',\n" +
          "  'mcp__hiveku__supabase_storage_object_signed_url',\n" +
          "  'mcp__hiveku__supabase_edge_functions_deploy',\n" +
          "  'mcp__hiveku__supabase_edge_functions_delete',\n" +
          "  'mcp__hiveku__supabase_edge_functions_invoke',\n" +
          "  'mcp__hiveku__supabase_edge_functions_set_secrets',\n",
      ),
      'the database and storage asks are listed together, in this order',
    );
    assert.ok(
      ask.indexOf("'mcp__hiveku__helpdesk_away_reply_set'") < ask.indexOf("'mcp__hiveku__discussion_import_start'"),
      'the chat history import asks come after the help desk away message',
    );
    assert.ok(
      ask.includes(
        "  'mcp__hiveku__discussion_import_start',\n" +
          "  'mcp__hiveku__discussion_import_run',\n" +
          "  'mcp__hiveku__discussion_import_cancel',\n" +
          "  'mcp__hiveku__discussion_import_undo',\n",
      ),
      'the chat history import asks (Discussions wave S5c) are listed together, in this order',
    );
    assert.ok(
      ask.includes("  'mcp__hiveku__helpdesk_ticket_field_delete',\n" + "  'mcp__hiveku__project_vcs_ai_review_set',\n"),
      'removing a help desk ticket field and the AI review switch are listed together, in this order',
    );
    assert.ok(
      ask.indexOf("'mcp__hiveku__project_vcs_ai_review_set'") < ask.indexOf("'mcp__hiveku__accounting_subscription_update'"),
      'changing a customer subscription comes after the AI review switch',
    );
    assert.ok(
      ask.indexOf("'mcp__hiveku__accounting_subscription_update'") < ask.indexOf("'mcp__hiveku__accounting_approval_decide'"),
      'deciding an Accounting money card comes after changing a customer subscription',
    );
    assert.ok(
      ask.indexOf("'mcp__hiveku__discussion_notice_route_set'") < ask.indexOf("'mcp__hiveku__email_sequence_connection_turn_on'"),
      'the email series asks come after turning a feature\'s alerts on or off in a Discussions channel',
    );
    assert.ok(
      ask.indexOf("'mcp__hiveku__marketing_template_copy_to_account'") < ask.indexOf("'mcp__hiveku__email_connection_read_label'"),
      'limiting what Hiveku reads of a Gmail inbox comes after copying a template into another client\'s account',
    );
    assert.ok(
      ask.indexOf("'mcp__hiveku__email_connection_read_label'") < ask.indexOf("'mcp__hiveku__outbound_lead_resume'"),
      'the bucket-C outbound sends and deletes come after limiting what Hiveku reads of a Gmail inbox',
    );
    assert.ok(
      ask.includes(
        "  'mcp__hiveku__outbound_lead_resume',\n" +
          "  'mcp__hiveku__outbound_inbox_forward',\n" +
          "  'mcp__hiveku__outbound_lead_subsequence_push',\n" +
          "  'mcp__hiveku__outbound_blocklist_remove',\n" +
          "  'mcp__hiveku__outbound_campaign_email_accounts_detach',\n",
      ),
      'the bucket-C outbound sends and deletes are listed together, in this order',
    );
    assert.ok(
      ask.indexOf("'mcp__hiveku__outbound_campaign_email_accounts_detach'") < ask.indexOf("'mcp__hiveku__project_vcs_temp_env_create'"),
      'the temporary environment writes come after the bucket-C outbound sends and deletes',
    );
    assert.ok(
      ask.includes(
        "  'mcp__hiveku__project_vcs_temp_env_create',\n" +
          "  'mcp__hiveku__project_vcs_temp_env_update',\n" +
          "  'mcp__hiveku__project_vcs_temp_env_extend',\n" +
          "  'mcp__hiveku__project_vcs_temp_env_revive',\n" +
          "  'mcp__hiveku__project_vcs_temp_env_try_again',\n" +
          "  'mcp__hiveku__project_vcs_temp_env_password_set',\n" +
          "  'mcp__hiveku__project_vcs_temp_env_settings_set',\n" +
          "  'mcp__hiveku__project_vcs_temp_env_delete',\n" +
          "  'mcp__hiveku__project_vcs_temp_env_request_dismiss',\n" +
          "  'mcp__hiveku__project_vcs_temp_env_open',",
      ),
      'the temporary environment writes are listed together, in the Claude Code plugin\'s ask list order',
    );
    assert.ok(
      ask.indexOf("'mcp__hiveku__social_post_strategy_review'") < ask.indexOf("'mcp__hiveku__seo_gbp_google_updates_resolve'"),
      'the four held writes come after Review with AI of a social post',
    );
    assert.ok(
      ask.includes(
        "  'mcp__hiveku__seo_gbp_google_updates_resolve',\n" +
          "  'mcp__hiveku__accounting_invoice_delete',\n" +
          "  'mcp__hiveku__accounting_invoice_void',\n" +
          "  'mcp__hiveku__helpdesk_ticket_delete',\n",
      ),
      'the four held writes (HK-2194, HK-2177, HK-2179) are listed together',
    );
    assert.ok(
      ask.indexOf("'mcp__hiveku__helpdesk_ticket_delete'") < ask.indexOf("'mcp__hiveku__marketing_template_test_send'"),
      'the seven catch-up asks come after the four held writes',
    );
    assert.ok(
      ask.includes(
        "  'mcp__hiveku__marketing_template_test_send',\n" +
          "  'mcp__hiveku__email_send_test',\n" +
          "  'mcp__hiveku__accounting_invoice_send',\n" +
          "  'mcp__hiveku__survey_send',\n" +
          "  'mcp__hiveku__social_comment_reply_delete',\n" +
          "  'mcp__hiveku__social_comment_reply_edit',\n" +
          "  'mcp__hiveku__crm_contacts_import_file',\n",
      ),
      'the seven the other clients already ask before (HK-2031, HK-2293, HK-2143) are listed together',
    );
    assert.ok(
      ask.indexOf("'mcp__hiveku__crm_contacts_import_file'") < ask.indexOf("'mcp__hiveku__ppc_bing_automated_extensions_set'") &&
        ask.indexOf("'mcp__hiveku__ppc_bing_automated_extensions_set'") < ask.indexOf("'mcp__hiveku__ppc_google_auto_apply_set'"),
      'the HK-2106 ask comes after the seven catch-up asks and before the plugin-forced asks',
    );
    assert.ok(
      ask.includes(
        "  'mcp__hiveku__accounting_subscription_create',\n" +
          "  'mcp__hiveku__account_memory_draft_propose',\n" +
          "  'mcp__hiveku__account_memory_append',\n" +
          "  'mcp__hiveku__memory_delete',\n" +
          "  'mcp__hiveku__memory_restore_version',\n" +
          "  'mcp__hiveku__memory_bulk_create',\n",
      ),
      'the writes the Claude Code plugin\'s hook asks before that this list lacked (0.91.102) end with the memory writes',
    );
    assert.ok(
      ask.indexOf("'mcp__hiveku__memory_bulk_create'") < ask.indexOf("'mcp__hiveku__ppc_experiment_promote'"),
      'the experiment and shared budget writes come after the other plugin-forced asks',
    );
    assert.ok(
      ask.includes(
        "  'mcp__hiveku__ppc_experiment_promote',\n" +
          "  'mcp__hiveku__ppc_experiment_graduate',\n" +
          "  'mcp__hiveku__ppc_bing_experiment_update',\n" +
          "  'mcp__hiveku__ppc_bing_campaign_budget_move',\n" +
          "  'mcp__hiveku__ppc_bing_shared_budget_update',\n",
      ),
      'the experiment and Microsoft shared budget writes the NOT-here note left out until 0.91.102 are listed together',
    );
    assert.ok(
      ask.indexOf("'mcp__hiveku__ppc_bing_shared_budget_update'") < ask.indexOf("'mcp__hiveku__env_group_pick'"),
      'the two environment group pick asks come after the experiment and shared budget writes',
    );
    assert.ok(
      ask.indexOf("'mcp__hiveku__env_group_unpick'") < ask.indexOf("'mcp__hiveku__env_group_copy_from_site'"),
      'the three copies come after picking and unpicking an environment group\'s variables (MCP #707)',
    );
    assert.ok(
      ask.includes(
        "  'mcp__hiveku__env_group_copy_from_site',\n" +
          "  'mcp__hiveku__project_secrets_copy_from_group',\n" +
          "  'mcp__hiveku__project_secrets_copy_between_environments',\n",
      ),
      'the server-side copies of a stored key are listed together',
    );
    assert.ok(
      ask.indexOf("'mcp__hiveku__project_secrets_copy_between_environments'") < ask.indexOf("'mcp__hiveku__webflow_cms_item_create_live'"),
      'the Webflow live writes come after the copies',
    );
    assert.ok(
      ask.trimEnd().endsWith(
        "  'mcp__hiveku__wordpress_seo_meta_update',\n" +
          "  'mcp__hiveku__wordpress_wc_product_upsert',\n" +
          "  'mcp__hiveku__wordpress_wc_product_delete',",
      ),
      'the newest ask rules, the WordPress REST writes, go at the END',
    );
    assert.ok(
      ask.indexOf("'mcp__hiveku__webflow_inventory_update'") < ask.indexOf("'mcp__hiveku__wordpress_post_delete'"),
      'the WordPress REST writes come after the Webflow live writes',
    );
  });

  test('the old dead-end sentence is gone from the extension', async () => {
    const ext = await fs.readFile(path.join(ROOT, 'src', 'extension.ts'), 'utf8');
    assert.doesNotMatch(ext, /save a version, then merge again/);
    assert.match(ext, /RESOLVE_IN_DASHBOARD/);
    assert.match(ext, /offerRestoreArchivedBranch/);
  });
});
