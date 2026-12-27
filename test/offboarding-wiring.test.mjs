// How extension.ts wires offboarding O8a, read from its source: activate() needs
// all of VS Code, so these pin the few lines that decide what a removal may
// touch. The behaviour behind each line is tested in key-standing,
// offboarding-removal, offboarding-store and account-binding.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'extension.ts'), 'utf8');
const BINDING_SRC = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'accountBinding.ts'), 'utf8');

/** The body of a top-level function in `source`, up to the next top-level declaration. */
function body(name, source = SRC) {
  const start = source.search(new RegExp(`^(export )?(async )?function ${name}\\(`, 'm'));
  assert.ok(start >= 0, `${name} not found`);
  const rest = source.slice(start + 1);
  const end = rest.search(/^(export |async |function |const |let |\/\*\*|\/\/ ──)/m);
  return source.slice(start, end < 0 ? undefined : start + 1 + end);
}

test('the extension resolves account folders strictly under ~/.hiveku/accounts and marks only folders it made via makeAccountFolder', () => {
  assert.match(body('accountsRoot'), /managedAccountsRoot\(os\.homedir\(\)\)/);
  assert.match(body('ensureAccountFolder'), /await resolveAccountFolder\(accountsRoot\(\), account\)/);
  assert.match(body('resolveAccountFolder', BINDING_SRC), /await makeAccountFolder\(candidate, account\)/);
  assert.doesNotMatch(SRC, /markFolderAsExtensions|folderIsNewOrEmpty|rootFolder|Hiveku-Accounts/);
  assert.doesNotMatch(body('ensureAccountFolder'), /fs\.mkdir/);
});

test('the extension never writes AI/MCP scaffolding files into site or account folders', () => {
  for (const forbidden of [/writeProjectScaffold/, /writeScaffold/, /\.mcp\.json/, /CLAUDE\.md/, /AGENTS\.md/, /settings\.local\.json/]) {
    assert.doesNotMatch(SRC, forbidden, `unexpected scaffold reference: ${forbidden}`);
  }
});

test('hiveku.baseUrl and hiveku.appUrl are machine-scoped in package.json (C1) and context-only commands stay hidden in commandPalette (M2)', () => {
  const pkg = JSON.parse(readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8'));
  const props = pkg.contributes.configuration.properties;
  assert.equal(props['hiveku.baseUrl']?.scope, 'machine');
  assert.equal(props['hiveku.appUrl']?.scope, 'machine');
  const hidden = new Map((pkg.contributes.menus.commandPalette ?? []).map((e) => [e.command, e.when]));
  for (const cmd of ['hiveku.cloneProjectItem', 'hiveku.openProjectItem', 'hiveku.discardFile', 'hiveku.openFileVersionDiff', 'hiveku.restoreFileVersion']) {
    assert.equal(hidden.get(cmd), 'false', `${cmd} must be hidden from commandPalette`);
  }
  // signOut verifies removability via offboarding.checkRemovable before deleting any local folder (H3).
  assert.match(body('signOut'), /await checkRemovable\(existingFolder, removableCtx\)/);
});

test('Remove Account asks right before the revoke whether another account uses the key, and then leaves the key alone', () => {
  const signOut = body('signOut');
  assert.match(
    signOut,
    /const keyStaysFor = await accounts\.otherHolderOfKey\(record\.accountId\);\s*const revoked = keyStaysFor \? false : await revokeAccountKey\(record\);\s*await accounts\.signOut\(record\.accountId\);/,
  );
  // The one place that revokes a key.
  assert.equal(SRC.match(/revokeAccountKey\(/g)?.length, 2);
});

test("the store's refusals go to the watcher, and the watcher asks the website at the machine-scoped app address", () => {
  assert.match(SRC, /accounts\.setKeyRefusedListener\(\(accountId, key\) => keyWatcher\?\.onRefused\(accountId, key\)\)/);
  assert.match(SRC, /ask: \(opts\) => askKeyStanding\(\{ \.\.\.opts, userAgent: hivekuUserAgent\(\) \}\)/);
  assert.match(SRC, /keyWatcher = new KeyRefusalWatcher\(\{\s*appUrl,/);
  assert.match(SRC, /remove: \(accountId, reason\) => removeAccountForLostAccess\(accountId, reason\)/);
});

test('the watcher asks the store whether a key came from Connect Hiveku, and only Connect says so (O8a review)', () => {
  // The one check that keeps a pasted key (maybe a teammate's) from removing anything.
  assert.match(SRC, /fromConnect: \(accountId, key\) => accounts\.keyCameFromConnect\(accountId, key\),/);
  assert.equal(SRC.match(/fromConnect:/g)?.length, 1);
  assert.match(SRC, /keyStopped: \(accountId\) => void tellKeyStopped\(accountId\)\.catch\(\(\) => undefined\),/);
  assert.match(body('tellKeyStopped'), /keyStoppedNotice\(/);
  for (const forbidden of [/runAccountRemoval/, /forgetRemovedAccount/, /signOut/, /\bfs\./]) assert.doesNotMatch(body('tellKeyStopped'), forbidden);
  // Connect's exchange makes every key for the person signed in to the browser: its keys say so, and nothing else does.
  const CONNECT = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'connect.ts'), 'utf8');
  assert.match(CONNECT, /key: a\.api_key,\s*via: 'connect' as const,/);
  assert.doesNotMatch(SRC, /via: 'connect'|'connect' as const/);
});

test('a removal forgets the key through the store, deletes only through runAccountRemoval, and runs nothing', () => {
  const remove = body('removeAccountForLostAccess');
  assert.match(remove, /await runAccountRemoval\(ctx, \{/);
  assert.match(remove, /forgetAccount: \(id\) => accounts\.forgetRemovedAccount\(id\)/);
  assert.match(remove, /tombstoneDir: removalStorageDir\(\)/);
  assert.match(remove, /home: os\.homedir\(\)/);
  assert.match(remove, /otherAccountFolders: otherAccountFolders\(accountId\)/);
  for (const forbidden of [/teardownAccountAutomations/, /moveToTrash/, /\bcp\./, /\bfs\.(rm|unlink|rename)/]) {
    assert.doesNotMatch(remove, forbidden);
    assert.doesNotMatch(body('finishPendingAccountRemovals'), forbidden);
  }
  // Every other account the extension holds, active and archived, counts as another account's folder.
  assert.match(body('otherAccountFolders'), /accounts\.allRecords\(\)/);
  assert.match(body('finishPendingAccountRemovals'), /accountIsBack: \(accountId\) => accounts\.allRecords\(\)\.some/);
});
