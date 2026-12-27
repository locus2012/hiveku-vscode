// "Sign in with a key": the account gets its own id and name. Hiveku answers get_account_info with a list,
// { data: [account], total: 1 }. The list was read as one object, so the account was kept as "key-" and a number,
// and its sites went into a folder of that name.
// The store runs on an in-memory stand-in for VS Code; the MCP server is a stub on 127.0.0.1. Every key and id is made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { loadOut } from './helpers/load.mjs';
import { startStub } from './helpers/core-stub.mjs';

const { AccountStore, accountInAnswer } = loadOut('accounts');
const { slugForAccount } = loadOut('accountBinding');

const A = 'a0a0a0a0-0b0b-4c0c-8d0d-0e0e0e0e0e0e';
const B = 'b1b1b1b1-1c1c-4d1d-8e1e-1f1f1f1f1f1f';
const madeUpKey = () => `hvk_${randomBytes(32).toString('hex')}`;

/** The fields Hiveku's answer has for an account. */
const account = (over = {}) => ({
  id: A,
  name: 'Northwind Coffee',
  company_name: 'Northwind Ltd',
  website: null,
  industry: null,
  logo_url: null,
  created_at: '2026-01-01T00:00:00Z',
  counts: {},
  ...over,
});

function fakeContext() {
  const state = new Map();
  const secrets = new Map();
  return {
    globalState: {
      get: (k, d) => (state.has(k) ? structuredClone(state.get(k)) : d),
      update: async (k, v) => { if (v === undefined) state.delete(k); else state.set(k, structuredClone(v)); },
    },
    secrets: {
      get: async (k) => secrets.get(k),
      store: async (k, v) => { secrets.set(k, v); },
      delete: async (k) => { secrets.delete(k); },
    },
  };
}

async function storeAnswering(t, answer) {
  const stub = await startStub((rpc) => {
    if (rpc?.method !== 'tools/call') return undefined;
    const result = { content: [{ type: 'text', text: JSON.stringify(answer) }] };
    return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }) };
  });
  t.after(() => stub.close());
  return { store: new AccountStore(fakeContext()), base: stub.base };
}

test('a pasted key brings the account in under its own id and name', async (t) => {
  const { store, base } = await storeAnswering(t, { data: [account()], total: 1 });
  const key = madeUpKey();
  const record = await store.signIn(key, base);
  assert.deepEqual(record, { accountId: A, label: 'Northwind Coffee' });
  assert.deepEqual(store.list(), [record]);
  assert.equal(await store.getKey(A), key);
  assert.match(slugForAccount(record.label, record.accountId), /^northwind-coffee/);
});

test('a key pasted for an account that is already connected replaces its key and adds no second account', async (t) => {
  const { store, base } = await storeAnswering(t, { data: [account()], total: 1 });
  await store.addAccount(A, 'Northwind Coffee', madeUpKey());
  await store.setFolder(A, '/made/up/northwind');
  const key = madeUpKey();
  await store.signIn(key, base);
  assert.deepEqual(store.list().map((r) => r.accountId), [A]);
  assert.equal(await store.getKey(A), key);
  assert.equal(store.getFolder(A), '/made/up/northwind');
});

test('an account an earlier version kept as "key-…" stays, with its key and its folder', async (t) => {
  const { store, base } = await storeAnswering(t, { data: [account()], total: 1 });
  const key = madeUpKey();
  await store.addAccount('key-1a2b3c', 'key-1a2b3c', key);
  await store.setFolder('key-1a2b3c', '/made/up/key-1a2b3c');
  await store.signIn(key, base);
  assert.deepEqual(store.list().map((r) => r.accountId), ['key-1a2b3c', A]);
  assert.equal(await store.getKey('key-1a2b3c'), key);
  assert.equal(store.getFolder('key-1a2b3c'), '/made/up/key-1a2b3c');
});

test('two entries with one key: each names the other, also from the archive, and an entry with its own key names nobody', async (t) => {
  const { store, base } = await storeAnswering(t, { data: [account()], total: 1 });
  const key = madeUpKey();
  await store.addAccount('key-1a2b3c', 'key-1a2b3c', key);
  await store.addAccount(B, 'Contoso', madeUpKey());
  assert.equal(await store.otherHolderOfKey('key-1a2b3c'), undefined);
  await store.signIn(key, base);
  assert.equal((await store.otherHolderOfKey('key-1a2b3c')).accountId, A);
  assert.equal((await store.otherHolderOfKey(A)).accountId, 'key-1a2b3c');
  assert.equal(await store.otherHolderOfKey(B), undefined);
  await store.archive('key-1a2b3c');
  assert.equal((await store.otherHolderOfKey(A)).accountId, 'key-1a2b3c');
  await store.signOut('key-1a2b3c');
  await store.forgetRemovedAccount('key-1a2b3c');
  assert.equal(await store.otherHolderOfKey(A), undefined);
  assert.equal(await store.getKey(A), key);
});

test('two accounts whose keys are both gone share nothing', async (t) => {
  const { store } = await storeAnswering(t, { data: [], total: 0 });
  for (const id of [A, B]) {
    await store.addAccount(id, id, madeUpKey());
    await store.ctx.secrets.delete(`hiveku.key.${id}`);
  }
  assert.equal(await store.getKey(A), undefined);
  assert.equal(await store.otherHolderOfKey(A), undefined);
});

test('an archived account comes back into the list when its key is pasted, with its folder', async (t) => {
  const { store, base } = await storeAnswering(t, { data: [account()], total: 1 });
  await store.addAccount(A, 'Northwind Coffee', madeUpKey());
  await store.setFolder(A, '/made/up/northwind');
  await store.archive(A);
  await store.signIn(madeUpKey(), base);
  assert.deepEqual(store.allRecords().map((r) => r.accountId), [A]);
  assert.deepEqual(store.listArchived(), []);
  assert.equal(store.getFolder(A), '/made/up/northwind');
});

test('an answer that names no account still keeps the key, under a name made from it', async (t) => {
  const { store, base } = await storeAnswering(t, { data: [], total: 0 });
  const key = madeUpKey();
  const record = await store.signIn(key, base);
  assert.match(record.accountId, /^key-[0-9a-f]+$/);
  assert.equal(record.label, record.accountId);
  assert.equal(await store.getKey(record.accountId), key);
});

test('which account an answer names', () => {
  const northwind = { accountId: A, name: 'Northwind Coffee' };
  assert.deepEqual(accountInAnswer({ data: [account()], total: 1 }), northwind);
  assert.deepEqual(accountInAnswer({ data: account() }), northwind);
  assert.deepEqual(accountInAnswer(account()), northwind);
  assert.deepEqual(accountInAnswer({ data: { account_id: A, account_name: 'Northwind Coffee' } }), northwind);
  assert.equal(accountInAnswer({ data: [account({ name: ' ' })] }).name, 'Northwind Ltd');
  assert.deepEqual(accountInAnswer({ data: [account({ name: null, company_name: null })] }), { accountId: A, name: undefined });
  for (const nobody of [{ data: [account(), account({ id: B })], total: 2 }, { data: [] }, { data: ['x'] }, { data: [[account()]] }, {}, null, 'x', []]) {
    const { accountId, name } = accountInAnswer(nobody);
    assert.deepEqual([accountId, name], [undefined, undefined], JSON.stringify(nobody));
  }
});
