/**
 * HK-847: every body this extension sends to core is gzip-compressed, and a
 * refusal from the web edge in front of Hiveku fails only the request it
 * refused, never as a key problem. Covers src/mcpClient.ts and src/tree.ts.
 *
 * Runs against the compiled extension (npm test compiles first).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import './helpers/vscode-stub.mjs';
import { loadOut } from './helpers/load.mjs';
import {
  BLOCK_PAGE,
  EDGE_429_PAGE,
  NOT_HIVEKU,
  OTHER_ACCOUNT_MESSAGE,
  RAY,
  REFUSE_MARKER,
  REVOKED_KEY_MESSAGE,
  coreAuthRefusal,
  coreRateLimit,
  cutOff,
  refuseMarked,
  rejection,
  startStub,
} from './helpers/core-stub.mjs';

const mc = loadOut('mcpClient');
const tree = loadOut('tree');

const RECORD = { label: 'Acme', accountId: '3f2504e0-4f89-11d3-9a0c-0305e82c3301' };

const clientFor = (stub) => new mc.HivekuMcpClient({ baseUrl: stub.base, apiKey: 'hvk_test_placeholder' });

function assertPlainEdgeWords(message, { status, ray }) {
  assert.match(message, /^The web edge in front of Hiveku (refused|turned) this one request/);
  if (ray) {
    const at = message.indexOf(`ray id ${ray}`);
    assert.ok(at > 0 && at < 120, `the ray id comes first: ${message}`);
  }
  assert.ok(message.includes(`(HTTP ${status}${ray ? `, ray id ${ray}` : ''})`), message);
  assert.match(message, /It never reached Hiveku and nothing was saved\./);
  assert.match(message, /Hiveku did not refuse your key, so there is no need to reconnect: the next request is sent as usual\./);
  assert.match(message, /code and file paths are the usual cause/);
  assert.ok(message.endsWith(`tell Hiveku support and give them ${ray ? `ray id ${ray}` : 'the time it happened'}.`), message);
  assert.doesNotMatch(message, /[—–]/, 'no em or en dash');
  assert.doesNotMatch(message, /cloudflare|render\b|\bwaf\b|\bcdn\b|amazon|\baws\b/i, 'no vendor names in words a person reads');
  assert.equal(message.split(/reconnect/i).length - 1, 1, message);
  assert.doesNotMatch(message, /\b(expired|revoked|invalid)\b/i, 'never a key problem');
}

describe('HivekuMcpClient: every body to core goes gzip (HK-847)', () => {
  test('each request is gzip with Content-Encoding, every other header as before, and inflates to exactly the JSON it sent', async () => {
    const stub = await startStub();
    try {
      const client = clientFor(stub);
      const text = `Ünïcode "quotes" \\ back, a path like src/app/page.tsx, and ${REFUSE_MARKER}`;
      await client.callTool('project_vcs_commit', { message: 'Plain', content: text });
      assert.deepEqual(stub.requests.map((r) => r.rpc?.method), ['initialize', 'notifications/initialized', 'tools/call']);
      for (const request of stub.requests) {
        assert.equal(request.headers['content-encoding'], 'gzip');
        assert.equal(request.headers['content-type'], 'application/json');
        assert.equal(request.headers.accept, 'application/json');
        assert.equal(request.headers.authorization, 'Bearer hvk_test_placeholder');
        assert.equal(request.headers['x-hiveku-client'], 'vscode-extension');
        assert.match(request.headers['user-agent'], /^HivekuVSCode\//);
        assert.deepEqual([...request.raw.subarray(0, 2)], [0x1f, 0x8b], 'the bytes on the wire are gzip');
        assert.equal(Number(request.headers['content-length']), request.raw.length);
        const { id, method, params } = request.rpc;
        assert.equal(gunzipSync(request.raw).toString('utf8'), JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      }
      assert.equal(stub.requests[2].headers['mcp-session-id'], 'stub-session');
      assert.deepEqual(stub.toolCalls()[0].rpc.params, { name: 'project_vcs_commit', arguments: { message: 'Plain', content: text } });
      assert.ok(!stub.toolCalls()[0].raw.includes(Buffer.from(REFUSE_MARKER)), 'the text must not be readable on the wire');
    } finally {
      await stub.close();
    }
  });

  test('gzipJsonBody is gzip of the UTF-8 JSON, nothing else', async () => {
    const message = { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'x', arguments: { a: 'é' } } };
    const body = await mc.gzipJsonBody(message);
    assert.equal(gunzipSync(body).toString('utf8'), JSON.stringify(message));
  });

  test('the handshake leaves no request timer armed: the 204 to notifications/initialized clears its own', async () => {
    const stub = await startStub();
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const armed = new Set();
    globalThis.setTimeout = (fn, ms, ...rest) => {
      const handle = realSetTimeout(fn, ms, ...rest);
      if (ms >= 60_000) armed.add(handle);
      return handle;
    };
    globalThis.clearTimeout = (handle) => {
      armed.delete(handle);
      return realClearTimeout(handle);
    };
    let leftArmed;
    try {
      await clientFor(stub).initialize();
    } finally {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
      leftArmed = armed.size;
      for (const handle of armed) realClearTimeout(handle);
      await stub.close();
    }
    assert.deepEqual(stub.requests.map((r) => r.rpc?.method), ['initialize', 'notifications/initialized']);
    assert.equal(stub.requests.length, 2);
    assert.equal(leftArmed, 0, 'every request timer is cleared once its answer is in, the 204 included');
  });
});

describe('HivekuMcpClient: a refusal from the web edge fails that one request', () => {
  test('an HTML 403 "Blocked" page is McpEdgeRefusalError with the ray id, and the next call is sent and answered', async () => {
    const stub = await startStub(refuseMarked(BLOCK_PAGE));
    try {
      const client = clientFor(stub);
      const err = await rejection(client.callTool('project_vcs_commit', { message: `Fix ${REFUSE_MARKER}` }));
      assert.ok(err instanceof mc.McpEdgeRefusalError, String(err));
      assert.equal(err.kind, 'edge_blocked');
      assert.equal(err.httpStatus, 403);
      assert.equal(err.rayId, RAY);
      assert.equal(err.message, mc.coreEdgeRefusalMessage(403, RAY));
      assert.equal(mc.isCoreEdgeRefusal(err), true);
      assertPlainEdgeWords(err.message, { status: 403, ray: RAY });

      const before = stub.toolCalls().length;
      const answer = await client.callToolJson('sites_list', {});
      assert.deepEqual(answer, { data: [] });
      await client.callToolJson('project_vcs_branches', {});
      assert.equal(stub.toolCalls().length, before + 2, 'each later call is sent, nothing kept from the refusal');
    } finally {
      await stub.close();
    }
  });

  const EDGE_SHAPES = [
    { what: 'a plain-text 403 with a ray id header', reply: { status: 403, headers: { 'content-type': 'text/plain', 'cf-ray': RAY }, body: 'Forbidden' }, ray: RAY },
    { what: 'an empty 403 with no ray id', reply: { status: 403, headers: {}, body: '' }, ray: null },
    {
      what: 'a JSON 403 that is not a JSON-RPC error, ray id in the body',
      reply: { status: 403, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'Forbidden', status: 403, ray_id: '8f1c2d3e4f5a6b7d' }) },
      ray: '8f1c2d3e4f5a6b7d',
    },
    {
      what: 'a block page that names its ray id in the HTML',
      reply: { status: 403, headers: { 'content-type': 'text/html' }, body: '<html><title>Attention Required!</title><p>Ray ID: <strong class="x">8f1c2d3e4f5a6b7e</strong></p></html>' },
      ray: '8f1c2d3e4f5a6b7e',
    },
    { what: 'an HTML 401', reply: { status: 401, headers: { 'content-type': 'text/html', 'cf-ray': RAY }, body: '<html><title>Unauthorized</title></html>' }, ray: RAY },
    { what: 'an HTML 429 that asks for a wait', reply: EDGE_429_PAGE, ray: RAY },
  ];

  for (const shape of EDGE_SHAPES) {
    test(`${shape.what} is the edge refusing this one request: not re-sent, no key problem, the next call goes out`, async () => {
      const stub = await startStub(refuseMarked(shape.reply));
      try {
        const client = clientFor(stub);
        const err = await rejection(client.callTool('project_vcs_commit', { message: REFUSE_MARKER }));
        assert.ok(err instanceof mc.McpEdgeRefusalError, String(err));
        assert.equal(err.kind, 'edge_blocked');
        assert.equal(err.httpStatus, shape.reply.status);
        assert.equal(err.rayId, shape.ray);
        assertPlainEdgeWords(err.message, { status: shape.reply.status, ray: shape.ray });
        assert.equal(stub.toolCalls().length, 1, 'refused once, never slept on and sent again');
        const node = tree.loadFailureNode('Could not load projects', err, RECORD);
        assert.equal(node.command, undefined, JSON.stringify(node));
        assert.equal(node.label, `Could not load projects: ${err.message}`);
        await client.callToolJson('sites_list', {});
        assert.equal(stub.toolCalls().length, 2);
      } finally {
        await stub.close();
      }
    });
  }
});

describe("HivekuMcpClient: Hiveku's own refusals keep the path they had", () => {
  test('its JSON 401 (a revoked key) still throws MCP HTTP 401 with its body, and the tree still offers reconnect', async () => {
    let sent = null;
    const stub = await startStub((rpc) => {
      if (rpc?.method !== 'initialize') return undefined;
      sent = coreAuthRefusal(401, rpc.id, REVOKED_KEY_MESSAGE);
      return sent;
    });
    try {
      const err = await rejection(clientFor(stub).callTool('get_account_info', {}));
      assert.ok(!(err instanceof mc.McpEdgeRefusalError));
      assert.equal(err.message, `MCP HTTP 401: ${sent.body.slice(0, 500)}`);
      assert.equal(mc.isCoreEdgeRefusal(err), false);
      assert.equal(mc.isHivekuKeyRefusal(err), true, 'the one refusal reconnecting fixes');
      const node = tree.loadFailureNode('Projects', err, RECORD);
      assert.equal(node.label, 'Key expired for Acme - click to reconnect');
      assert.deepEqual(node.command, { command: 'hiveku.connect', title: 'Reconnect Hiveku', arguments: [RECORD] });
    } finally {
      await stub.close();
    }
  });

  test('its JSON 403 (a key for another account) still throws MCP HTTP 403 with its body', async () => {
    let sent = null;
    const stub = await startStub(refuseMarked((rpc) => (sent = coreAuthRefusal(403, rpc.id, OTHER_ACCOUNT_MESSAGE))));
    try {
      const err = await rejection(clientFor(stub).callTool('project_vcs_commit', { message: REFUSE_MARKER }));
      assert.ok(!(err instanceof mc.McpEdgeRefusalError));
      assert.equal(err.message, `MCP HTTP 403: ${sent.body.slice(0, 500)}`);
      assert.equal(mc.isCoreEdgeRefusal(err), false);
      assert.equal(mc.isHivekuKeyRefusal(err), false, 'a 403 is not the key being refused');
    } finally {
      await stub.close();
    }
  });

  test('its JSON 429 still waits the Retry-After it sent and is sent once more', async () => {
    let refused = 0;
    const stub = await startStub((rpc) => {
      if (rpc?.method !== 'tools/call') return undefined;
      if (refused++ === 0) return coreRateLimit(rpc.id);
      return undefined;
    });
    try {
      const started = Date.now();
      const answer = await clientFor(stub).callToolJson('sites_list', {});
      assert.deepEqual(answer, { data: [] });
      assert.equal(stub.toolCalls().length, 2, 'one wait, one more send');
      assert.ok(Date.now() - started >= 900, 'it waited the second the server asked for');
    } finally {
      await stub.close();
    }
  });

  const ANY_503 = [
    { what: "carrying Hiveku's own JSON", type: 'application/json', body: JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'stub says try later' } }) },
    { what: 'with an HTML page', type: 'text/html', body: '<html><title>Service unavailable</title></html>' },
  ];
  for (const shape of ANY_503) {
    test(`a 503 ${shape.what} keeps the generic MCP HTTP 503 path`, async () => {
      const stub = await startStub(refuseMarked({ status: 503, headers: { 'content-type': shape.type, 'cf-ray': RAY }, body: shape.body }));
      try {
        const err = await rejection(clientFor(stub).callTool('project_vcs_commit', { message: REFUSE_MARKER }));
        assert.ok(!(err instanceof mc.McpEdgeRefusalError));
        assert.equal(err.message, `MCP HTTP 503: ${shape.body.slice(0, 500)}`);
      } finally {
        await stub.close();
      }
    });
  }
});

test('a 401 whose body is cut off before it can be read is no key problem, and the next call goes out', async () => {
  const stub = await startStub(refuseMarked(() => cutOff(401)));
  try {
    const client = clientFor(stub);
    const err = await rejection(client.callTool('project_vcs_commit', { message: REFUSE_MARKER }));
    assert.ok(err instanceof mc.McpEdgeRefusalError, String(err));
    assert.equal(err.kind, 'unreadable');
    assert.equal(err.httpStatus, 401);
    assert.equal(err.rayId, null);
    assert.equal(err.message, mc.coreRefusalUnreadMessage(401));
    assert.match(err.message, /could not be read, so it is not known whether Hiveku or the web edge in front of Hiveku refused it/);
    assert.doesNotMatch(err.message, /[—–]/);
    assert.equal(tree.loadFailureNode('Projects', err, RECORD).command, undefined, 'never "click to reconnect"');
    assert.equal(mc.coreEdgeRefusalKind(err), 'unreadable');
    assert.equal(mc.coreEdgeRefusalKind(err.message), 'unreadable', 'the words alone say which kind');
    assert.equal(mc.isHivekuKeyRefusal(err), false);
    await client.callToolJson('sites_list', {});
  } finally {
    await stub.close();
  }
});

describe('isCoreEdgeRefusal and the classifiers', () => {
  test("Hiveku's own refusals and ordinary failures are not edge refusals, and only Hiveku's own 401 is a key refusal", () => {
    const hivekuKey = `MCP HTTP 401: ${coreAuthRefusal(401, 1, REVOKED_KEY_MESSAGE).body}`;
    for (const notEdge of [
      hivekuKey,
      'MCP HTTP 403: {"jsonrpc":"2.0","id":1,"error":{"code":-32001,"message":"API key does not belong to the specified account"}}',
      'MCP request timed out after 135s (tools/call)',
      new Error('fetch failed'),
      undefined,
      null,
    ]) {
      assert.equal(mc.isCoreEdgeRefusal(notEdge), false, String(notEdge));
      assert.equal(mc.coreEdgeRefusalKind(notEdge), null, String(notEdge));
      assert.equal(mc.isHivekuKeyRefusal(notEdge), notEdge === hivekuKey, String(notEdge));
    }
    assert.equal(mc.isHivekuKeyRefusal(new Error(hivekuKey)), true);
    const rethrown = new Error(`Could not load: ${mc.coreEdgeRefusalMessage(401, null)}`);
    assert.equal(mc.isCoreEdgeRefusal(rethrown), true, 'rethrown with the message inside');
    assert.equal(mc.coreEdgeRefusalKind(rethrown), 'edge_blocked');
    for (const status of [401, 403, 429]) {
      assert.equal(mc.coreEdgeRefusalKind(new mc.McpEdgeRefusalError('edge_blocked', status, RAY)), 'edge_blocked');
      assert.equal(mc.coreEdgeRefusalKind(new mc.McpEdgeRefusalError('unreadable', status)), 'unreadable');
      assert.equal(mc.coreEdgeRefusalKind(mc.coreEdgeRefusalMessage(status, RAY)), 'edge_blocked');
      assert.equal(mc.coreEdgeRefusalKind(mc.coreRefusalUnreadMessage(status)), 'unreadable');
      assert.equal(mc.isHivekuKeyRefusal(`MCP HTTP 401: ${mc.coreEdgeRefusalMessage(status, RAY)}`), false);
    }
  });

  test('every refusal is said plainly: what happened, that nothing was saved, and what to try', () => {
    for (const status of [401, 403, 429]) {
      for (const ray of [RAY, null]) assertPlainEdgeWords(mc.coreEdgeRefusalMessage(status, ray), { status, ray });
    }
    const blocked = mc.coreEdgeRefusalMessage(403, RAY);
    assert.match(blocked, /refused this one request \(HTTP 403, ray id 8f1c2d3e4f5a6b7c-SJC\), most often because of something in its text\./);
    assert.match(blocked, /If every request is refused this way, even a plain one, the block is on where the requests come from/);
    const busy = mc.coreEdgeRefusalMessage(429, RAY);
    assert.match(busy, /turned this one request away \(HTTP 429, ray id 8f1c2d3e4f5a6b7c-SJC\)\. It does that when it is busy/);
    assert.match(busy, /Wait a minute and try it once more/);
    assert.doesNotMatch(busy, /If every request is refused/, 'the every-request advice is for a 401 or 403');
    assert.doesNotMatch(busy, /rate limit/i, "never read back as Hiveku's rate limit");
  });

  test("isHivekuErrorAnswer accepts only Hiveku's JSON-RPC error, and edgeRayId only an id", () => {
    assert.equal(mc.isHivekuErrorAnswer(coreAuthRefusal(401, 1, REVOKED_KEY_MESSAGE).body), true);
    assert.equal(mc.isHivekuErrorAnswer(coreAuthRefusal(403, null, OTHER_ACCOUNT_MESSAGE).body), true);
    assert.equal(mc.isHivekuErrorAnswer(coreRateLimit(7).body), true);
    for (const notHiveku of NOT_HIVEKU) assert.equal(mc.isHivekuErrorAnswer(notHiveku), false, notHiveku);

    const headers = (ray) => new Headers(ray === undefined ? {} : { 'cf-ray': ray });
    assert.equal(mc.edgeRayId(headers(RAY), ''), RAY);
    assert.equal(mc.edgeRayId(headers('8f1c2d3e4f5a6b7c'), ''), '8f1c2d3e4f5a6b7c');
    assert.equal(mc.edgeRayId(headers('<b>not an id</b>'), 'Ray ID: <strong>8f1c2d3e4f5a6b7f</strong>'), '8f1c2d3e4f5a6b7f');
    assert.equal(mc.edgeRayId(headers(undefined), '<html>no id here 8f1c2d3e4f5a6b7c</html>'), null, 'a hex run not named as a ray id is not one');
    assert.equal(mc.edgeRayId(headers(undefined), ''), null);
  });
});
