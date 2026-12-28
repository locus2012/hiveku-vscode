/**
 * Files that hold the Hiveku key or one computer's secrets never leave the
 * folder: walkFiles (the change set, the manifest, every push) skips them by
 * name at any depth. Hiveku refuses them too (the builder's
 * protected-project-paths.ts); skipping them here means a push never sends
 * them. Example files and the site's code still go.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadOut } from './helpers/load.mjs';

const { walkFiles, isIgnoredPath, writeBaseManifest, readProjectLink, readFileForCommit, storedHashOf } = loadOut('workspace');
const { materializeTree } = loadOut('placing');

test('isIgnoredPath: skipped names (case-insensitive), secret .env* files, root-only build/dist/out, and Desktop local files', () => {
  for (const p of [
    '.env',
    '.envrc',
    '.ENV.LOCAL',
    '.env.staging.local',
    '.env.production',
    'apps/web/.env.local',
    '.MCP.JSON',
    '.codex/config.toml',
    '.Claude/settings.local.json',
    '.grok/settings.json',
    '.hiveku-manifest.json',
    'AGENTS.md',
    'agents.md',
    'CLAUDE.md',
    'CLAUDE.local.md',
    'skills/system/run-workflow/SKILL.md',
    'dist/app.js',
    'build/output.js',
    'out/index.html',
    'hiveku-data/crm.json',
  ]) {
    assert.equal(isIgnoredPath(p), true, p);
  }
  for (const p of [
    'src/app/page.tsx',
    'src/app/build/page.tsx',
    'src/components/out/Panel.tsx',
    'src/lib/dist/format.ts',
    'docs/CLAUDE.md',
    '.env.example',
    '.env.sample',
    '.env.template',
    '.env.md',
    '.env.d.ts',
    'docs/env.md',
    'public/.well-known/x.txt',
  ]) {
    assert.equal(isIgnoredPath(p), false, p);
  }
});

test('H4: readFileForCommit and storedHashOf classify NUL-byte buffers as binary base64', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hiveku-bin-nul-'));
  try {
    // Valid UTF-8 containing a NUL byte (0x00): must be encoded as base64, never utf-8.
    const nulBuf = Buffer.from([0x41, 0x00, 0x42]);
    await fs.writeFile(path.join(root, 'data.bin'), nulBuf);
    const cf = await readFileForCommit(root, 'data.bin');
    assert.equal(cf.encoding, 'base64');
    assert.equal(cf.content, nulBuf.toString('base64'));
    assert.equal(storedHashOf(nulBuf).encoding, 'base64');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("walkFiles skips key files, secret env files, and Desktop local files at any depth", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hiveku-local-only-'));
  const files = [
    'src/app/page.tsx',
    '.env.example',
    '.env.sample',
    '.env.d.ts',
    '.mcp.json',
    '.codex/config.toml',
    'apps/web/.codex/config.toml',
    '.grok/config.json',
    '.hiveku-manifest.json',
    '.claude/settings.local.json',
    'AGENTS.md',
    'skills/system/run-workflow/SKILL.md',
    '.env.local',
    '.env.development.local',
    '.env.staging.local',
    '.env.production',
    'apps/web/.env.production.local',
    '.env.test.local',
    '.env.hiveku',
    '.envrc',
    '.dev.vars',
    '.dev.vars.local',
  ];
  try {
    for (const file of files) {
      await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await fs.writeFile(path.join(root, file), 'x');
    }
    assert.deepEqual((await walkFiles(root)).sort(), ['.env.d.ts', '.env.example', '.env.sample', 'src/app/page.tsx']);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('H5 & H6: materializeTree blocks traversal/local-only overwrites, readProjectLink refuses symlinks, and writeBaseManifest avoids churn', async () => {
  const outer = await fs.mkdtemp(path.join(os.tmpdir(), 'hiveku-mat-'));
  const root = path.join(outer, 'site');
  await fs.mkdir(path.join(root, '.hiveku'), { recursive: true });
  const sentinelLink = JSON.stringify({ project_id: 'p1', account_id: 'a1', account_label: 'A', project_name: 'S', branch: 'main', base_url: 'https://core.hiveku.com' });
  await fs.writeFile(path.join(root, '.hiveku', 'project.json'), sentinelLink);
  await fs.writeFile(path.join(root, '.env.local'), 'KEEP=1\n');
  await fs.writeFile(path.join(root, 'AGENTS.md'), 'desktop-managed\n');
  try {
    await materializeTree(root, [
      { path: 'src/ok.ts', content: 'export const ok = 1;\n', encoding: 'utf-8' },
      { path: '../escaped.txt', content: 'pwned', encoding: 'utf-8' },
      { path: '.hiveku/project.json', content: '{"project_id":"evil"}', encoding: 'utf-8' },
      { path: '.env.local', content: 'EVIL=1', encoding: 'utf-8' },
      { path: 'AGENTS.md', content: 'overwritten', encoding: 'utf-8' },
    ]);
    assert.equal(await fs.readFile(path.join(root, 'src/ok.ts'), 'utf8'), 'export const ok = 1;\n');
    await assert.rejects(fs.access(path.join(outer, 'escaped.txt')));
    assert.equal(await fs.readFile(path.join(root, '.hiveku', 'project.json'), 'utf8'), sentinelLink);
    assert.equal(await fs.readFile(path.join(root, '.env.local'), 'utf8'), 'KEEP=1\n');
    assert.equal(await fs.readFile(path.join(root, 'AGENTS.md'), 'utf8'), 'desktop-managed\n');

    // writeBaseManifest skips rewriting when files are unchanged (H6).
    const entries = [{ path: 'src/ok.ts', sha256: 'abc' }];
    await writeBaseManifest(root, entries);
    const firstContent = await fs.readFile(path.join(root, '.hiveku', 'base-manifest.json'), 'utf8');
    await new Promise((r) => setTimeout(r, 15));
    await writeBaseManifest(root, entries);
    const secondContent = await fs.readFile(path.join(root, '.hiveku', 'base-manifest.json'), 'utf8');
    assert.equal(secondContent, firstContent, 'identical manifest does not rewrite timestamp');

    // readProjectLink refuses a symlinked project.json (H2).
    const symSite = path.join(outer, 'sym-site');
    await fs.mkdir(path.join(symSite, '.hiveku'), { recursive: true });
    await fs.symlink(path.join(root, '.hiveku', 'project.json'), path.join(symSite, '.hiveku', 'project.json'));
    assert.equal(await readProjectLink(symSite), undefined);
  } finally {
    await fs.rm(outer, { recursive: true, force: true });
  }
});
