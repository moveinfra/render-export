// MCP server over stdio against the fake API: every tool answers, no secret in any answer.
import { start, FAKE_SECRETS } from './fake-api.mjs';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
const srv = await start();
const p = spawn('node', ['mcp.mjs'], { env: { ...process.env, RENDER_API_URL: `http://127.0.0.1:${srv.address().port}/v1`, RENDER_API_KEY: 'rnd_test' } });
let buf = ''; const got = {};
p.stdout.on('data', (d) => { buf += d; for (const l of buf.split('\n').slice(0, -1)) { const j = JSON.parse(l); got[j.id] = j; } buf = buf.split('\n').pop(); });
const send = (o) => p.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n');
send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
send({ method: 'notifications/initialized' });
send({ id: 2, method: 'tools/list' });
send({ id: 3, method: 'tools/call', params: { name: 'render_projects', arguments: {} } });
send({ id: 4, method: 'tools/call', params: { name: 'render_inventory', arguments: { projectId: 'prj-shop01' } } });
send({ id: 5, method: 'tools/call', params: { name: 'render_compose', arguments: { projectId: 'Shop' } } });
send({ id: 6, method: 'tools/call', params: { name: 'render_terraform', arguments: { projectId: 'prj-shop01' } } });
const deadline = Date.now() + 15000;
while (![2, 3, 4, 5, 6].every((i) => got[i]) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
try {
  const tools = got[2].result.tools.map((t) => t.name);
  console.log('tools:', tools.join(', '));
  assert.deepEqual(tools.sort(), ['render_compose', 'render_inventory', 'render_projects', 'render_terraform']);
  for (const id of [3, 4, 5, 6]) {
    const r = got[id].result;
    const t = r.content[0].text;
    const leaked = FAKE_SECRETS.filter((s) => t.includes(s));
    console.log(id, r.isError ? 'ERROR ' + t : `ok ${t.length} chars, leaked secrets: ${leaked.length}`);
    assert.ok(!r.isError, t);
    assert.equal(leaked.length, 0, `leaked ${leaked.join(', ')}`);
  }
  assert.match(got[3].result.content[0].text, /prj-shop01/);
  assert.match(got[6].result.content[0].text, /render_web_service/);
  console.log('mcp smoke: ok');
} finally {
  p.kill(); srv.close();
}
