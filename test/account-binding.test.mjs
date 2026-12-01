// The mark that says the extension made an account's folder (offboarding O8a,
// src/accountBinding.ts). Every folder here is planted under a fresh temporary
// folder; nothing outside it is read or written.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadOut } from './helpers/load.mjs';

const {
  readFolderBinding,
  markFolderAsExtensions,
  makeAccountFolder,
  folderIsNewOrEmpty,
  isAccountUuid,
  managedAccountsRoot,
  slugForAccount,
  siteFolderName,
  findDesktopVolumeRecord,
  findExistingAccountFolder,
  resolveAccountFolder,
  siteFolderCandidates,
  findLinkedSiteFolder,
  usableSiteFolder,
  DesktopVolumeLockedError,
  EXTENSION_BINDER,
  DESKTOP_BINDER,
} = loadOut('accountBinding');

const A = 'a0a0a0a0-0b0b-4c0c-8d0d-0e0e0e0e0e0e';
const B = 'b1b1b1b1-1c1c-4d1d-8e1e-1f1f1f1f1f1f';

async function base(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'hiveku-o8a-binding-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('a new folder gets the extension\'s mark, naming the account, with no key in it', async (t) => {
  const dir = path.join(await base(t), 'northwind-a0a0a0a0');
  await mkdir(dir);
  assert.equal(await markFolderAsExtensions(dir, { accountId: A, label: 'Northwind' }, new Date('2026-11-08T00:00:00Z')), 'marked');
  const text = await readFile(path.join(dir, '.hiveku', 'account.json'), 'utf8');
  const body = JSON.parse(text);
  assert.deepEqual(Object.keys(body).sort(), ['account_id', 'bound_at', 'bound_by', 'label', 'note', 'version']);
  assert.equal(body.account_id, A);
  assert.equal(body.bound_by, EXTENSION_BINDER);
  assert.equal(body.bound_by, 'hiveku-vscode');
  assert.equal(body.bound_at, '2026-11-08T00:00:00.000Z');
  assert.doesNotMatch(text, /hvk_|Bearer|https?:/);
  assert.deepEqual(await readFolderBinding(dir), { kind: 'bound', accountId: A, boundBy: 'hiveku-vscode' });
});

test('the mark is never written over a binding already there', async (t) => {
  const dir = path.join(await base(t), 'northwind');
  await mkdir(path.join(dir, '.hiveku'), { recursive: true });
  const desktops = JSON.stringify({ version: 1, account_id: A, bound_by: 'hiveku-desktop' });
  await writeFile(path.join(dir, '.hiveku', 'account.json'), desktops);
  assert.equal(await markFolderAsExtensions(dir, { accountId: A, label: 'Northwind' }), 'already_bound');
  assert.equal(await readFile(path.join(dir, '.hiveku', 'account.json'), 'utf8'), desktops);
});

test('the mark is never written through a link, nor for an id that is not an account id', async (t) => {
  const root = await base(t);
  const elsewhere = path.join(root, 'elsewhere');
  await mkdir(elsewhere);
  const dir = path.join(root, 'northwind');
  await mkdir(dir);
  await symlink(elsewhere, path.join(dir, '.hiveku'));
  assert.equal(await markFolderAsExtensions(dir, { accountId: A, label: 'Northwind' }), 'not_marked');
  assert.deepEqual(await readdir(elsewhere), []);

  const linked = path.join(root, 'linked-folder');
  await symlink(elsewhere, linked);
  assert.equal(await markFolderAsExtensions(linked, { accountId: A, label: 'Northwind' }), 'not_marked');
  assert.deepEqual(await readdir(elsewhere), []);

  const plain = path.join(root, 'plain');
  await mkdir(plain);
  for (const id of ['key-1a2b3c', A.toUpperCase(), '', 'acme']) {
    assert.equal(await markFolderAsExtensions(plain, { accountId: id, label: 'x' }), 'not_marked');
  }
  assert.deepEqual(await readdir(plain), []);
  assert.equal(isAccountUuid(A), true);
  assert.equal(isAccountUuid(A.toUpperCase()), false);
});

test('readFolderBinding: none, a link, an unreadable file, and whose it says it is', async (t) => {
  const root = await base(t);
  const none = path.join(root, 'none');
  await mkdir(path.join(none, '.hiveku'), { recursive: true });
  assert.deepEqual(await readFolderBinding(none), { kind: 'none' });
  assert.deepEqual(await readFolderBinding(path.join(root, 'missing')), { kind: 'none' });

  const linkedDir = path.join(root, 'linked-dir');
  await mkdir(linkedDir);
  await mkdir(path.join(root, 'real-hiveku'));
  await writeFile(path.join(root, 'real-hiveku', 'account.json'), JSON.stringify({ account_id: A, bound_by: 'hiveku-vscode' }));
  await symlink(path.join(root, 'real-hiveku'), path.join(linkedDir, '.hiveku'));
  assert.deepEqual(await readFolderBinding(linkedDir), { kind: 'link' });

  const linkedFile = path.join(root, 'linked-file');
  await mkdir(path.join(linkedFile, '.hiveku'), { recursive: true });
  await writeFile(path.join(root, 'real.json'), JSON.stringify({ account_id: A, bound_by: 'hiveku-vscode' }));
  await symlink(path.join(root, 'real.json'), path.join(linkedFile, '.hiveku', 'account.json'));
  assert.deepEqual(await readFolderBinding(linkedFile), { kind: 'link' });

  for (const [name, text] of [['broken', 'not json'], ['empty', '{}'], ['array', '[]'], ['number-id', '{"account_id": 7}']]) {
    const dir = path.join(root, name);
    await mkdir(path.join(dir, '.hiveku'), { recursive: true });
    await writeFile(path.join(dir, '.hiveku', 'account.json'), text);
    assert.deepEqual(await readFolderBinding(dir), { kind: 'unreadable' }, name);
  }

  const plugin = path.join(root, 'plugin');
  await mkdir(path.join(plugin, '.hiveku'), { recursive: true });
  await writeFile(path.join(plugin, '.hiveku', 'account.json'), JSON.stringify({ account_id: A.toUpperCase(), bound_by: 'hiveku-claude-plugin' }));
  assert.deepEqual(await readFolderBinding(plugin), { kind: 'bound', accountId: A, boundBy: 'hiveku-claude-plugin' });
});

test('folderIsNewOrEmpty: true only for a missing or empty real folder', async (t) => {
  const root = await base(t);
  assert.equal(await folderIsNewOrEmpty(path.join(root, 'missing')), true);
  const empty = path.join(root, 'empty');
  await mkdir(empty);
  assert.equal(await folderIsNewOrEmpty(empty), true);
  await writeFile(path.join(empty, '.DS_Store'), '');
  assert.equal(await folderIsNewOrEmpty(empty), true);
  const full = path.join(root, 'full');
  await mkdir(full);
  await writeFile(path.join(full, 'notes.md'), 'mine');
  assert.equal(await folderIsNewOrEmpty(full), false);
  const link = path.join(root, 'link');
  await symlink(empty, link);
  assert.equal(await folderIsNewOrEmpty(link), false);
  await writeFile(path.join(root, 'a-file'), 'x');
  assert.equal(await folderIsNewOrEmpty(path.join(root, 'a-file')), false);
});

test('makeAccountFolder marks a folder it makes, and never one that was already there with something in it', async (t) => {
  const root = await base(t);
  const made = path.join(root, 'northwind-a0a0a0a0');
  assert.equal(await makeAccountFolder(made, { accountId: A, label: 'Northwind' }), 'marked');
  assert.equal((await readFolderBinding(made)).boundBy, 'hiveku-vscode');
  // Asked again: it is there now, with the mark in it.
  assert.equal(await makeAccountFolder(made, { accountId: A, label: 'Northwind' }), 'existing');

  const empty = path.join(root, 'empty');
  await mkdir(empty);
  assert.equal(await makeAccountFolder(empty, { accountId: A, label: 'Northwind' }), 'marked');

  // Another tool's (or an older version's, or a person's) folder with files and no binding: never marked.
  const theirs = path.join(root, 'theirs');
  await mkdir(theirs);
  await writeFile(path.join(theirs, '.env'), 'OLYMPUS_API_KEY=made-up\n');
  assert.equal(await makeAccountFolder(theirs, { accountId: A, label: 'Northwind' }), 'existing');
  assert.deepEqual(await readFolderBinding(theirs), { kind: 'none' });
  assert.deepEqual(await readdir(theirs), ['.env']);
});

test('managedAccountsRoot and resolveAccountFolder: reuses Desktop folders under ~/.hiveku/accounts without touching account.json', async (t) => {
  const home = await base(t);
  const root = managedAccountsRoot(home);
  assert.equal(root, path.join(home, '.hiveku', 'accounts'));
  assert.equal(slugForAccount('Northwind Coffee', A), 'northwind-coffee-a0a0a0a0');

  // Desktop created a suffixed folder (e.g. encrypted volume mount after a collision).
  const desktopDir = path.join(root, 'northwind-coffee-a0a0a0a0-2');
  await mkdir(path.join(desktopDir, '.hiveku'), { recursive: true });
  const desktopBinding = JSON.stringify({ version: 1, account_id: A, bound_by: DESKTOP_BINDER }, null, 2);
  await writeFile(path.join(desktopDir, '.hiveku', 'account.json'), desktopBinding);

  const found = await findExistingAccountFolder(root, A, 'Northwind Coffee');
  assert.equal(found, desktopDir);

  const resolved = await resolveAccountFolder(root, { accountId: A, label: 'Northwind Coffee' });
  assert.equal(resolved.dir, desktopDir);
  assert.equal(resolved.created, 'existing');
  assert.equal(await readFile(path.join(desktopDir, '.hiveku', 'account.json'), 'utf8'), desktopBinding);
});

test('resolveAccountFolder: creates a new hiveku-vscode folder when absent, skipping names taken by another account', async (t) => {
  const home = await base(t);
  const root = managedAccountsRoot(home);
  // Occupy the canonical name with another account's Desktop folder.
  const taken = path.join(root, 'northwind-a0a0a0a0');
  await mkdir(path.join(taken, '.hiveku'), { recursive: true });
  await writeFile(path.join(taken, '.hiveku', 'account.json'), JSON.stringify({ version: 1, account_id: B, bound_by: DESKTOP_BINDER }));

  const resolved = await resolveAccountFolder(root, { accountId: A, label: 'Northwind' });
  assert.equal(resolved.dir, path.join(root, 'northwind-a0a0a0a0-2'));
  assert.equal(resolved.created, 'marked');
  assert.deepEqual(await readFolderBinding(resolved.dir), { kind: 'bound', accountId: A, boundBy: EXTENSION_BINDER });

  // Second call reuses the newly created folder.
  const again = await resolveAccountFolder(root, { accountId: A, label: 'Northwind' });
  assert.equal(again.dir, resolved.dir);
  assert.equal(again.created, 'existing');
});

test('resolveAccountFolder: refuses a symlinked ~/.hiveku/accounts root', async (t) => {
  const home = await base(t);
  const elsewhere = path.join(home, 'elsewhere');
  await mkdir(elsewhere);
  await mkdir(path.join(home, '.hiveku'), { recursive: true });
  await symlink(elsewhere, path.join(home, '.hiveku', 'accounts'));
  await assert.rejects(resolveAccountFolder(managedAccountsRoot(home), { accountId: A, label: 'Northwind' }), /not a plain directory/);
});

test('usableSiteFolder & findLinkedSiteFolder: reuses Desktop-downloaded site folders and avoids clobbering unrelated files', async (t) => {
  const accountDir = await base(t);
  const site = { id: '9233fa83-f3c9-41f9-9aa0-3df217c49069', name: 'Page Boiler v12' };
  assert.equal(siteFolderName(site), 'page-boiler-v12');
  const [first, second] = siteFolderCandidates(accountDir, site);
  assert.equal(first, path.join(accountDir, 'sites', 'page-boiler-v12'));
  assert.equal(second, path.join(accountDir, 'sites', 'page-boiler-v12-9233fa83'));

  // Fresh account folder -> picks plain candidate with link undefined.
  assert.deepEqual(await usableSiteFolder(accountDir, site), { folder: first, link: undefined });

  // Unrelated files in plain candidate -> falls back to id-suffixed candidate.
  await mkdir(first, { recursive: true });
  await writeFile(path.join(first, 'notes.txt'), 'mine');
  assert.deepEqual(await usableSiteFolder(accountDir, site), { folder: second, link: undefined });

  // Existing linked site under a renamed folder -> found and reused with its link!
  const renamed = path.join(accountDir, 'sites', 'old-site-name');
  await mkdir(path.join(renamed, '.hiveku'), { recursive: true });
  const link = {
    project_id: site.id,
    account_id: A,
    account_label: 'Northwind',
    project_name: 'Old Site Name',
    branch: 'feat/nav',
    base_url: 'https://app.hiveku.com',
  };
  await writeFile(path.join(renamed, '.hiveku', 'project.json'), JSON.stringify(link));
  const found = await findLinkedSiteFolder(accountDir, site);
  assert.equal(found?.folder, renamed);
  assert.equal(found?.link.branch, 'feat/nav');
  const usable = await usableSiteFolder(accountDir, site);
  assert.equal(usable?.folder, renamed);
  assert.equal(usable?.link?.project_id, site.id);

  // Desktop branch/version copy holding .hiveku/ref.json is never returned as the primary site folder (H2).
  const copyDir = path.join(accountDir, 'sites', 'page-boiler-v12@branch-feat');
  await mkdir(path.join(copyDir, '.hiveku'), { recursive: true });
  await writeFile(path.join(copyDir, '.hiveku', 'ref.json'), JSON.stringify({ v: 1, project_id: site.id }));
  await writeFile(path.join(copyDir, '.hiveku', 'project.json'), JSON.stringify({ ...link, branch: 'feat' }));
  assert.equal((await findLinkedSiteFolder(accountDir, site, A))?.folder, renamed);
});

test('C2: locked Desktop encrypted volume record prevents plaintext split-brain folder creation', async (t) => {
  const home = await base(t);
  const root = managedAccountsRoot(home);
  const volumesDir = path.join(home, '.hiveku', 'volumes');
  const lockedMount = path.join(root, 'northwind-a0a0a0a0');
  await mkdir(lockedMount, { recursive: true });
  await mkdir(volumesDir, { recursive: true });
  // Simulate an unmounted/locked Desktop sparsebundle record in ~/.hiveku/volumes/<id>.json
  await writeFile(
    path.join(volumesDir, `${A}.json`),
    JSON.stringify({
      v: 1,
      accountId: A,
      folder: lockedMount,
      bundle: path.join(volumesDir, `${A}-1234.sparsebundle`),
      forced: false,
    }),
  );
  // Put an unreadable/unmounted mountpoint with no readable binding.
  await writeFile(path.join(lockedMount, '.placeholder'), '');
  assert.deepEqual(await findDesktopVolumeRecord(root, A), { folder: lockedMount });
  assert.equal(await findExistingAccountFolder(root, A, 'Northwind'), null);

  await assert.rejects(
    resolveAccountFolder(root, { accountId: A, label: 'Northwind' }),
    (err) => err instanceof DesktopVolumeLockedError && err.folder === lockedMount,
  );
  // Zero plaintext sibling folder was created!
  assert.deepEqual(await readdir(root), ['northwind-a0a0a0a0']);

  // Once Hiveku Desktop mounts the volume (binding becomes readable), both find and resolve reuse it cleanly.
  await mkdir(path.join(lockedMount, '.hiveku'), { recursive: true });
  await writeFile(
    path.join(lockedMount, '.hiveku', 'account.json'),
    JSON.stringify({ version: 1, account_id: A, label: 'Northwind', bound_by: 'hiveku-desktop' }),
  );
  assert.equal(await findExistingAccountFolder(root, A, 'Northwind'), lockedMount);
  assert.deepEqual(await resolveAccountFolder(root, { accountId: A, label: 'Northwind' }), {
    dir: lockedMount,
    created: 'existing',
  });
});

test('H1 & H2: traversal names and symlinked sites/ are rejected', async (t) => {
  assert.equal(slugForAccount('..', ''), 'unnamed');
  assert.equal(slugForAccount('.', ''), 'unnamed');
  assert.equal(siteFolderName({ id: '1', slug: '..' }), 'hiveku-project');
  assert.equal(siteFolderName({ id: '1', slug: '.' }), 'hiveku-project');
  const accountDir = await base(t);
  const [c1, c2] = siteFolderCandidates(accountDir, { id: '../../etc/passwd', slug: '..' });
  assert.equal(path.dirname(c1), path.join(accountDir, 'sites'));
  assert.equal(path.dirname(c2), path.join(accountDir, 'sites'));

  // Symlinked sites/ must refuse instead of writing outside the account folder.
  const elsewhere = await base(t);
  await symlink(elsewhere, path.join(accountDir, 'sites'));
  assert.equal(await usableSiteFolder(accountDir, { id: '9233fa83-f3c9-41f9-9aa0-3df217c49069', name: 'Demo' }), null);
});

test('H1 & C3: corrupt/future-schema volume record fails closed and symlinked folder is refused', async (t) => {
  const home = await base(t);
  const root = managedAccountsRoot(home);
  const volumesDir = path.join(home, '.hiveku', 'volumes');
  await mkdir(root, { recursive: true });
  await mkdir(volumesDir, { recursive: true });

  // Future schema v: 2 must fail CLOSED rather than creating a plaintext sibling folder.
  await writeFile(
    path.join(volumesDir, `${A}.json`),
    JSON.stringify({ v: 2, accountId: A, folder: path.join(root, 'northwind-a0a0a0a0') }),
  );
  const rec = await findDesktopVolumeRecord(root, A);
  assert.equal(rec?.unreadable, true);
  assert.equal(await findExistingAccountFolder(root, A, 'Northwind'), null);
  await assert.rejects(
    resolveAccountFolder(root, { accountId: A, label: 'Northwind' }),
    (err) => err instanceof DesktopVolumeLockedError,
  );
  assert.deepEqual(await readdir(root), []);

  // Symlinked account folder passed to readFolderBinding must return kind: 'link'.
  const outside = await base(t);
  await mkdir(path.join(outside, '.hiveku'), { recursive: true });
  await writeFile(
    path.join(outside, '.hiveku', 'account.json'),
    JSON.stringify({ version: 1, account_id: B, label: 'Acme', bound_by: 'hiveku-desktop' }),
  );
  const symFolder = path.join(root, 'acme-sym');
  await symlink(outside, symFolder);
  assert.deepEqual(await readFolderBinding(symFolder), { kind: 'link' });
});
