/**
 * The visual editor's four reads are pre-approved by their exact names (2026-11-30, MCP #747).
 *
 * site_editor_status, site_editor_mint_ids, site_editor_explain and site_editor_map_validate are GETs with
 * readOnlyHint. None of them ends in a suffix a read glob in HIVEKU_ALLOW covers, and there is deliberately no
 * '*_status' glob (it would also approve helpdesk_ticket_set_status), so HIVEKU_ALLOW names each one. This test pins
 * both halves: each name is approved, and only by its own exact rule, so a future glob that starts matching one of
 * them is noticed here.
 *
 * Runs against the compiled extension (npm test compiles first).
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import './helpers/vscode-stub.mjs';
import { loadOut } from './helpers/load.mjs';

const knowledge = loadOut('knowledge');

const dirs = [];
after(async () => {
  for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true });
});

/** Claude Code permission globs: '*' is the only wildcard. */
const globMatches = (glob, name) =>
  new RegExp('^' + glob.split('*').map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$').test(name);

const SITE_EDITOR_READS = [
  'mcp__hiveku__site_editor_status',
  'mcp__hiveku__site_editor_mint_ids',
  'mcp__hiveku__site_editor_explain',
  'mcp__hiveku__site_editor_map_validate',
];

test('a fresh folder pre-approves the four visual editor reads, each by its exact name and by no glob', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hk-site-editor-allow-'));
  dirs.push(dir);
  await knowledge.writeScaffold({
    baseDir: dir,
    accountLabel: 'Acme',
    apiKey: 'olp_test_key_123',
    baseUrl: 'https://core.hiveku.com',
    accountId: '0b6f1c2e-1111-4a4a-9c9c-222233334444',
  });
  const { permissions } = JSON.parse(await fs.readFile(path.join(dir, '.claude', 'settings.json'), 'utf8'));
  for (const name of SITE_EDITOR_READS) {
    assert.deepEqual(
      permissions.allow.filter((rule) => globMatches(rule, name)),
      [name],
      `${name} is a read: approved by its exact name, and no glob reaches it`,
    );
    assert.ok(!(permissions.ask ?? []).includes(name), `${name} is a read: it is not on the ask list`);
    assert.ok(!(permissions.deny ?? []).some((rule) => globMatches(rule, name)), `${name} is not denied`);
  }
});
