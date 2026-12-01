/**
 * The edge firewall's two refusals, read by every client this extension ships
 * (src/hivekuUserAgent.ts and src/download.ts).
 *
 * Runs against the compiled extension (npm test compiles first).
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import './helpers/vscode-stub.mjs';
import { loadOut } from './helpers/load.mjs';

const ua = loadOut('hivekuUserAgent');
const { downloadAndExtract } = loadOut('download');

const BLOCKED_BODY =
  "This site's firewall does not serve automated clients it cannot identify. If you run a legitimate service, " +
  'ask the site owner to allow it in the Firewall section of their hosting settings.';
const NETWORK_BODY = "This site's firewall does not serve requests from this network.";

const headers = (o = {}) => ({ get: (k) => o[k.toLowerCase()] ?? null });
const res = (status, h) => ({ status, headers: headers(h) });

describe('hivekuUserAgent: the 403 block beside the 202 challenge', () => {
  test('a 403 is the firewall block only with x-hiveku-firewall: blocked or blocked-network, any case', () => {
    assert.equal(ua.edgeBlockKind(res(403, { 'x-hiveku-firewall': 'blocked' })), 'blocked');
    assert.equal(ua.edgeBlockKind(res(403, { 'x-hiveku-firewall': 'blocked-network' })), 'blocked-network');
    assert.equal(ua.edgeBlockKind(res(403, { 'x-hiveku-firewall': 'BLOCKED' })), 'blocked');
    assert.equal(ua.edgeBlockKind(res(403, { 'x-hiveku-firewall': ' Blocked-Network ' })), 'blocked-network');
    assert.equal(ua.isEdgeBlock(res(403, { 'x-hiveku-firewall': 'blocked' })), true);
    assert.equal(ua.isEdgeRefusal(res(403, { 'x-hiveku-firewall': 'blocked-network' })), true);
  });

  test("a 403 without the header, or with another value, is the site's own", () => {
    for (const h of [{}, { 'x-hiveku-firewall': 'allowed' }, { 'x-hiveku-firewall': 'blocked-foo' }, { 'x-hiveku-firewall': '' }]) {
      assert.equal(ua.edgeBlockKind(res(403, h)), null, JSON.stringify(h));
      assert.equal(ua.isEdgeBlock(res(403, h)), false, JSON.stringify(h));
      assert.equal(ua.isEdgeRefusal(res(403, h), 20000), false, JSON.stringify(h));
      assert.equal(ua.edgeRefusalMessage(res(403, h)), null, JSON.stringify(h));
    }
  });

  test('the header on any status but 403 is not a block', () => {
    for (const status of [200, 202, 404, 429, 500]) {
      assert.equal(ua.isEdgeBlock(res(status, { 'x-hiveku-firewall': 'blocked' })), false, String(status));
    }
  });

  test('challenge detection is unchanged, and a refusal is either one', () => {
    assert.equal(ua.isEdgeChallenge(res(202, { 'x-amzn-waf-action': 'challenge' }), 0), true);
    assert.equal(ua.isEdgeChallenge(res(202, {})), true);
    assert.equal(ua.isEdgeChallenge(res(202, {}), 5000), false);
    assert.equal(ua.isEdgeChallenge(res(403, { 'x-hiveku-firewall': 'blocked' })), false);
    assert.equal(ua.isEdgeRefusal(res(202, { 'x-amzn-waf-action': 'challenge' })), true);
    assert.equal(ua.isEdgeRefusal(res(200, {}), 50000), false);
    assert.equal(ua.isEdgeRefusal(res(429, {}), 40), false);
  });

  test('edgeRefusalMessage names which refusal it was', () => {
    assert.equal(ua.edgeRefusalMessage(res(202, { 'x-amzn-waf-action': 'challenge' })), ua.EDGE_CHALLENGE_MESSAGE);
    assert.equal(ua.edgeRefusalMessage(res(403, { 'x-hiveku-firewall': 'blocked' })), ua.EDGE_BLOCK_MESSAGE);
    assert.equal(ua.edgeRefusalMessage(res(403, { 'x-hiveku-firewall': 'blocked-network' })), ua.EDGE_NETWORK_BLOCK_MESSAGE);
    assert.equal(ua.edgeRefusalMessage(res(200, {}), 50000), null);
  });

  test('the block messages are plain, name the header, and never blame the site or the deploy', () => {
    assert.match(ua.EDGE_BLOCK_MESSAGE, /edge firewall blocked this client as an automated client it cannot identify/);
    assert.match(ua.EDGE_BLOCK_MESSAGE, /HTTP 403 with x-hiveku-firewall: blocked\)/);
    assert.match(ua.EDGE_BLOCK_MESSAGE, /containing Hiveku/);
    assert.match(ua.EDGE_BLOCK_MESSAGE, /HEAD/);
    assert.match(ua.EDGE_BLOCK_MESSAGE, /Firewall section/);
    assert.match(ua.EDGE_BLOCK_MESSAGE, /not an empty site and not a failed deploy/);
    assert.match(ua.EDGE_NETWORK_BLOCK_MESSAGE, /known bulk-scraper network/);
    assert.match(ua.EDGE_NETWORK_BLOCK_MESSAGE, /x-hiveku-firewall: blocked-network/);
    assert.match(ua.EDGE_NETWORK_BLOCK_MESSAGE, /do not lift/);
    assert.match(ua.EDGE_NETWORK_BLOCK_MESSAGE, /not an empty site and not a failed deploy/);
    assert.doesNotMatch(ua.EDGE_NETWORK_BLOCK_MESSAGE, /containing Hiveku, or use a HEAD/);
  });
});

function refusalServer() {
  return createServer((req, out) => {
    const { pathname } = new URL(req.url, 'http://x');
    switch (pathname) {
      case '/challenge':
        out.writeHead(202, { 'x-amzn-waf-action': 'challenge' });
        return out.end();
      case '/block':
        out.writeHead(403, { 'x-hiveku-firewall': 'blocked', 'content-type': 'text/plain' });
        return out.end(BLOCKED_BODY);
      case '/block-upper':
        out.writeHead(403, { 'X-Hiveku-Firewall': 'BLOCKED', 'content-type': 'text/plain' });
        return out.end(BLOCKED_BODY);
      case '/block-network':
        out.writeHead(403, { 'x-hiveku-firewall': 'blocked-network', 'content-type': 'text/plain' });
        return out.end(NETWORK_BODY);
      case '/site-403-lookalike':
        out.writeHead(403, { 'content-type': 'text/plain' });
        return out.end(BLOCKED_BODY);
      case '/site-403-json':
        out.writeHead(403, { 'content-type': 'application/json' });
        return out.end(JSON.stringify({ error: 'Download link expired' }));
      case '/site-403-other-value':
        out.writeHead(403, { 'x-hiveku-firewall': 'allowed', 'content-type': 'text/plain' });
        return out.end('Forbidden');
      default:
        out.writeHead(404, { 'content-type': 'text/plain' });
        return out.end('no such route');
    }
  });
}

let server;
let base;
let dir;
before(async () => {
  server = refusalServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hk-firewall-refusal-'));
});
after(async () => {
  server?.close();
  if (dir) await fs.rm(dir, { recursive: true, force: true });
});

async function downloadError(route) {
  try {
    await downloadAndExtract(base + route, path.join(dir, 'dest'));
  } catch (err) {
    return err.message;
  }
  assert.fail(`downloadAndExtract('${route}') resolved instead of throwing`);
}

describe('project download reads the firewall block', () => {
  test('a 403 with x-hiveku-firewall: blocked is named as the firewall block', async () => {
    assert.equal(await downloadError('/block'), `Download failed: ${ua.EDGE_BLOCK_MESSAGE}`);
    assert.equal(await downloadError('/block-upper'), `Download failed: ${ua.EDGE_BLOCK_MESSAGE}`);
  });

  test('a 403 with x-hiveku-firewall: blocked-network is named as the network block', async () => {
    assert.equal(await downloadError('/block-network'), `Download failed: ${ua.EDGE_NETWORK_BLOCK_MESSAGE}`);
  });

  test('the 202 challenge still reads as the challenge', async () => {
    assert.equal(await downloadError('/challenge'), `Download failed: ${ua.EDGE_CHALLENGE_MESSAGE}`);
  });

  test("a 403 without the header is the server's own answer, with its body", async () => {
    assert.equal(await downloadError('/site-403-json'), 'Download failed: HTTP 403 — Download link expired');
    const lookalike = await downloadError('/site-403-lookalike');
    assert.ok(lookalike.startsWith('Download failed: HTTP 403 — '), lookalike);
    assert.doesNotMatch(lookalike, /edge firewall/);
    const other = await downloadError('/site-403-other-value');
    assert.equal(other, 'Download failed: HTTP 403 — Forbidden');
  });
});
