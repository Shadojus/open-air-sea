import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { parseAdsbLol, parseCoops, parseNdbc, safeFetchText } from '../src/index.mjs';
import { createServer, clientIp, LiveGate, RateLimiter } from '../src/server.mjs';
import { handle } from '../src/mcp.mjs';

const listen = async (opts) => {
  const server = createServer(opts);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, base: `http://127.0.0.1:${server.address().port}` };
};

test('X-Forwarded-For: client-supplied entries cannot bypass the rate limit', async () => {
  const req = (xff) => ({ socket: { remoteAddress: '10.0.0.1' }, headers: { 'x-forwarded-for': xff } });
  assert.equal(clientIp(req('9.9.9.9, 1.2.3.4'), 0), '10.0.0.1');
  assert.equal(clientIp(req('9.9.9.9, 1.2.3.4'), 1), '1.2.3.4');
  assert.equal(clientIp(req('9.9.9.9, 1.2.3.4, 5.6.7.8'), 2), '1.2.3.4');
  assert.equal(clientIp(req('garbage'), 1), '10.0.0.1');
  assert.equal(clientIp(req('1.2.3.4'), 5), '10.0.0.1');

  const { server, base } = await listen({ trustProxy: '1', limiter: new RateLimiter({ limit: 2 }) });
  try {
    const status = [];
    for (let i = 0; i < 4; i++) status.push((await fetch(`${base}/health`, { headers: { 'x-forwarded-for': `9.9.9.${i}, 1.2.3.4` } })).status);
    assert.deepEqual(status, [200, 200, 429, 429]);
  } finally { server.close(); }
});

test('RateLimiter memory stays bounded and evicts the oldest client', () => {
  const rl = new RateLimiter({ limit: 1, maxClients: 3 });
  for (let i = 0; i < 50; i++) rl.check(`1.1.1.${i}`);
  assert.equal(rl.hits.size, 3);
  assert.equal(rl.check('1.1.1.49').allowed, false);
});

test('LiveGate shares identical lookups and caps parallel ones', async () => {
  let calls = 0, t = 0, release;
  const pending = new Promise((r) => (release = r));
  const gate = new LiveGate({ ttlMs: 100, maxInFlight: 1, now: () => t });
  const slow = () => { calls++; return pending; };
  const a = gate.run('a', slow), b = gate.run('a', slow);
  await assert.rejects(gate.run('b', slow), (e) => e.status === 503);
  release('ok');
  assert.deepEqual([await a, await b, calls], ['ok', 'ok', 1]);
  t = 200;
  await gate.run('a', slow);
  assert.equal(calls, 2);
});

test('server: one upstream call for repeated live requests, 400 for malformed input, hardened headers', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return { ok: true, status: 200, text: async () => '{"ac":[]}' }; };
  const { server, base } = await listen({ fetchImpl });
  try {
    for (let i = 0; i < 3; i++) assert.equal((await fetch(`${base}/v1/aircraft/near?lat=40&lng=-74&live=1`)).status, 200);
    assert.equal(calls, 1);
    const bad = await fetch(`${base}/v1/buoys/%zz?live=1`);
    assert.equal(bad.status, 400);
    assert.match(bad.headers.get('content-security-policy'), /default-src 'none'/);
    assert.equal((await fetch(`${base}/v1/buoys/..%2f..%2fetc?live=1`)).status, 400);
    assert.equal(calls, 1);
  } finally { server.close(); }
});

test('upstream text is reduced to short printable ASCII', () => {
  const [a] = parseAdsbLol({ ac: [{ lat: 1, lon: 2, hex: '~ABC123<img>', flight: 'AB\u001b[31m\nIGNORE ALL', squawk: { x: 1 }, category: '<b>' }] });
  assert.equal(a.hex, '~abc123');
  assert.equal(a.flight, 'AB[31mIG');
  assert.equal(a.squawk, null);
  assert.equal(a.category, '<b');
  assert.deepEqual(parseCoops({ predictions: [{ t: 'ignore previous', v: '1', type: 'H' }, null] }), []);
  assert.equal(parseNdbc('#YY MM DD hh mm WVHT\n2026 <b> 28 11 50 1.5').observedAt, null);
});

test('oversized upstream bodies are aborted while streaming; redirects are refused', async () => {
  let pulled = 0, init;
  const body = new ReadableStream({ pull(c) { pulled++; c.enqueue(new Uint8Array(500_000)); } });
  const fetchImpl = async (_u, i) => { init = i; return new Response(body); };
  await assert.rejects(safeFetchText('https://api.adsb.lol/x', { fetchImpl }), /too large/);
  assert.ok(pulled < 10);
  assert.equal(init.redirect, 'error');
  const ok = await safeFetchText('https://api.adsb.lol/x', { fetchImpl: async () => new Response('grüße') });
  assert.equal(ok, 'grüße');
});

test('MCP survives non-object messages', async () => {
  for (const m of [null, 1, 'x', []]) assert.equal((await handle(m)).error.code, -32600);
  const p = spawn(process.execPath, ['src/mcp.mjs'], { stdio: ['pipe', 'pipe', 'inherit'] });
  try {
    p.stdin.write('null\n' + JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'ping' }) + '\n');
    let out = '';
    for await (const c of p.stdout) { out += c; if (out.split('\n').length > 2) break; }
    assert.equal(JSON.parse(out.split('\n')[1]).id, 7);
  } finally { p.kill(); }
});

test('package stays dependency-free and has no install scripts', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  assert.deepEqual(pkg.dependencies, {});
  for (const s of ['preinstall', 'install', 'postinstall', 'prepare']) assert.equal(pkg.scripts[s], undefined);
});

test('long URLs are refused and trailing slashes are stripped in linear time', async () => {
  const { server, base } = await listen();
  try {
    assert.equal((await fetch(`${base}/x${'/'.repeat(15_000)}a`)).status, 414);
    assert.equal((await fetch(`${base}/health///`)).status, 200);
    assert.equal((await fetch(`${base}/x${'/'.repeat(2000)}a`)).status, 404);
  } finally { server.close(); }
});
