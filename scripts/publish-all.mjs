#!/usr/bin/env node
/**
 * Package the Hiveku extension once into a temporary .vsix and publish that
 * exact artifact to Microsoft VS Code Marketplace, Open VSX (Cursor, Windsurf,
 * VSCodium), or both.
 *
 * Usage:
 *   node scripts/publish-all.mjs --target=vscode
 *   OVSX_PAT=... node scripts/publish-all.mjs --target=openvsx
 *   OVSX_PAT=... node scripts/publish-all.mjs --target=all
 *   node scripts/publish-all.mjs --dry-run
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VALID_TARGETS = new Set(['all', 'vscode', 'openvsx']);

let target = null;
let dryRun = false;

for (const arg of process.argv.slice(2)) {
  if (arg === '--dry-run') {
    dryRun = true;
  } else if (arg.startsWith('--target=')) {
    if (target !== null) {
      console.error(`Duplicate --target flag: ${arg}`);
      process.exit(2);
    }
    const value = arg.slice('--target='.length);
    if (!VALID_TARGETS.has(value)) {
      console.error(`Unknown --target=${value}. Expected one of: all, vscode, openvsx`);
      process.exit(2);
    }
    target = value;
  } else {
    console.error(
      `Unknown argument: ${arg}\n` +
        'Usage: node scripts/publish-all.mjs [--target=all|vscode|openvsx] [--dry-run]',
    );
    process.exit(2);
  }
}

target ??= 'all';

const wantVscode = target === 'all' || target === 'vscode';
const wantOpenVsx = target === 'all' || target === 'openvsx';
const ovsxPat = (process.env.OVSX_PAT ?? '').trim();

if (wantOpenVsx && !dryRun && !ovsxPat) {
  console.error(
    'OVSX_PAT is not set. To publish to Open VSX (Cursor, Windsurf, VSCodium):\n' +
      '  1. Sign in at https://open-vsx.org and claim the "hiveku" namespace (if not yet claimed).\n' +
      '  2. Generate an access token at https://open-vsx.org/user-settings/tokens.\n' +
      '  3. Run: OVSX_PAT=<token> npm run publish:openvsx',
  );
  process.exit(1);
}

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hiveku-vsix-'));
const vsixPath = path.join(tmpDir, `${pkg.name}-${pkg.version}.vsix`);

function run(cmd, cmdArgs, { omitEnv = [], extraEnv = {} } = {}) {
  const env = { ...process.env, ...extraEnv };
  for (const key of omitEnv) delete env[key];
  execFileSync(cmd, cmdArgs, {
    cwd: ROOT,
    stdio: 'inherit',
    env,
  });
}

try {
  console.log(`\n==> Packaging ${pkg.publisher}.${pkg.name}@${pkg.version} -> ${vsixPath}`);
  run('npx', ['--yes', '@vscode/vsce', 'package', '-o', vsixPath], {
    omitEnv: ['OVSX_PAT', 'VSCE_PAT'],
  });

  if (dryRun) {
    console.log(`\n==> Dry run complete. VSIX packaged cleanly (${fs.statSync(vsixPath).size} bytes).`);
  } else {
    if (wantVscode) {
      console.log('\n==> Publishing to Microsoft VS Code Marketplace...');
      run('npx', ['--yes', '@vscode/vsce', 'publish', '--packagePath', vsixPath], {
        omitEnv: ['OVSX_PAT'],
      });
    }

    if (wantOpenVsx) {
      console.log('\n==> Publishing to Open VSX Registry (Cursor / Windsurf / VSCodium)...');
      // ovsx reads OVSX_PAT from the environment directly — never pass tokens on argv.
      run('npx', ['--yes', 'ovsx', 'publish', vsixPath], {
        omitEnv: ['VSCE_PAT'],
        extraEnv: { OVSX_PAT: ovsxPat },
      });
    }

    console.log(`\n==> Done publishing ${pkg.publisher}.${pkg.name}@${pkg.version} (target=${target}).`);
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
