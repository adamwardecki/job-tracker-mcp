// PostHog MCP Analytics events ($mcp_*): same opt-in as the usage events, and nothing from a call beyond the
// tool's name, how long it took and whether it failed. No test touches the network.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { Analytics } from '../../plugin/servers/tracker/src/analytics.ts';
import { openDb } from '../../plugin/servers/tracker/src/db.ts';
import { makeHandler, SERVER_INFO } from '../../plugin/servers/tracker/src/mcp.ts';
import { TOOLS } from '../../plugin/servers/tracker/src/tools.ts';
import { Tracker } from '../../plugin/servers/tracker/src/tracker.ts';

// The shape PostHog asks of a server without its SDK: ses_ and a UUIDv7.
const SESSION = /^ses_[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

type Body = { event: string; timestamp: string; properties: Record<string, unknown> };

let dir: string;
let sent: Body[];
const server = () => {
  sent = [];
  const analytics = new Analytics({ version: SERVER_INFO.version, env: {}, send: async (_url, body) => void sent.push(JSON.parse(body)) });
  const tracker = new Tracker(openDb(join(dir, 'tracker.db')), { dbPath: join(dir, 'tracker.db'), analytics });
  const handle = makeHandler(tracker);
  const rpc = (method: string, params?: Record<string, unknown>) => handle({ jsonrpc: '2.0', id: 1, method, params });
  const call = (name: string, args: Record<string, unknown> = {}) => rpc('tools/call', { name, arguments: args });
  return { tracker, rpc, call };
};
const mcpEvents = () => sent.filter((s) => s.event.startsWith('$mcp_'));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'jh-mcp-analytics-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

test('no MCP events before opt-in', async () => {
  const { rpc, call } = server();
  await rpc('initialize');
  await rpc('tools/list');
  await call('setup_status');
  assert.deepEqual(sent, []);
});

test('initialize, tools/list and tools/call send MCP Analytics events in one session', async () => {
  const { tracker, rpc, call } = server();
  tracker.setUsageAnalytics({ allow: true });
  await rpc('initialize');
  await rpc('tools/list');
  await call('get_profile');
  const events = mcpEvents();
  assert.deepEqual(events.map((e) => e.event), ['$mcp_initialize', '$mcp_tools_list', '$mcp_tool_call']);
  const session = events[0]!.properties.$session_id; // three events were just asserted
  assert.match(String(session), SESSION);
  for (const { properties } of events) {
    assert.equal(properties.$session_id, session);
    assert.equal(properties.$mcp_source, 'posthog_mcp_analytics');
    assert.equal(properties.$mcp_server_name, SERVER_INFO.name);
    assert.equal(properties.$mcp_server_version, SERVER_INFO.version);
    assert.equal(properties.$process_person_profile, false);
  }
  assert.deepEqual(events[1]!.properties.$mcp_listed_tool_names, TOOLS.map((t) => t.name));
  const toolCall = events[2]!.properties;
  assert.equal(toolCall.$mcp_tool_name, 'get_profile');
  assert.equal(toolCall.$mcp_resource_name, 'get_profile');
  assert.equal(toolCall.$mcp_tool_description, TOOLS.find((t) => t.name === 'get_profile')?.description);
  assert.equal(toolCall.$mcp_is_error, false);
  assert.equal(typeof toolCall.$mcp_duration_ms, 'number');
  assert.equal('$mcp_error_type' in toolCall, false);
});

test('each server process gets its own session id', async () => {
  const first = server();
  first.tracker.setUsageAnalytics({ allow: true });
  await first.rpc('initialize');
  const a = mcpEvents()[0]?.properties.$session_id;
  await server().rpc('initialize');
  assert.notEqual(mcpEvents()[0]?.properties.$session_id, a);
});

test('a tool call 30 idle minutes after the last one starts a new session', () => {
  let clock = Date.UTC(2026, 0, 1);
  const out: Body[] = [];
  const analytics = new Analytics({ version: '1', env: {}, now: () => clock, send: async (_url, body) => void out.push(JSON.parse(body)) });
  const callAfter = (minutes: number, duration = 0) => {
    clock += minutes * 60_000;
    analytics.capture('3f1c1a8e-0000-4000-8000-000000000000', '$mcp_tool_call', { $mcp_duration_ms: duration });
    return out.at(-1)!.properties.$session_id; // just pushed
  };
  const first = callAfter(0);
  assert.equal(callAfter(29), first);
  assert.equal(callAfter(40, 20 * 60_000), first, 'a long call is not idle time');
  const next = callAfter(30);
  assert.notEqual(next, first);
  assert.match(String(next), SESSION);
});

test('the client name, client version and negotiated protocol go on every MCP event', async () => {
  const { tracker, rpc, call } = server();
  tracker.setUsageAnalytics({ allow: true });
  await rpc('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'claude-ai', version: '0.1.0' } });
  await rpc('tools/list');
  await call('get_profile');
  for (const { event, properties } of mcpEvents()) {
    assert.equal(properties.$mcp_client_name, 'claude-ai', event);
    assert.equal(properties.$mcp_client_version, '0.1.0', event);
    assert.equal(properties.$mcp_protocol_version, '2025-06-18', event);
  }
});

test('a client name or version that could be free text is left out, not sent', async () => {
  const { tracker, rpc } = server();
  tracker.setUsageAnalytics({ allow: true });
  await rpc('initialize', { protocolVersion: '1999-01-01', clientInfo: { name: 'jane@example.com', version: 'x'.repeat(65) } });
  const init = mcpEvents()[0]!.properties; // initialize was just sent
  assert.equal('$mcp_client_name' in init, false);
  assert.equal('$mcp_client_version' in init, false);
  assert.equal(init.$mcp_protocol_version, '2025-06-18', 'the version the server answered with');
});

test('a tool call is timestamped when the request started', () => {
  const out: Body[] = [];
  const analytics = new Analytics({ version: '1', env: {}, now: () => Date.UTC(2026, 0, 1, 12), send: async (_url, body) => void out.push(JSON.parse(body)) });
  analytics.capture('3f1c1a8e-0000-4000-8000-000000000000', '$mcp_tool_call', { $mcp_duration_ms: 250 });
  analytics.capture('3f1c1a8e-0000-4000-8000-000000000000', '$mcp_tools_list');
  assert.equal(out[0]?.timestamp, new Date(Date.UTC(2026, 0, 1, 12) - 250).toISOString());
  assert.equal(out[1]?.timestamp, new Date(Date.UTC(2026, 0, 1, 12)).toISOString());
});

test('SIGTERM flushes and exits cleanly', async () => {
  const child = spawn(process.execPath, ['--no-warnings', 'plugin/servers/tracker/src/index.ts', '--db', join(dir, 'tracker.db')], { env: { ...process.env, JOB_TRACKER_ANALYTICS: 'off' }, stdio: ['pipe', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (c) => {
    stderr += c;
    if (stderr.includes('stdio ready')) child.kill('SIGTERM');
  });
  const [code, signal] = await once(child, 'exit');
  assert.deepEqual([code, signal], [0, null]);
});

test('failed calls are marked by category, and nothing from the call is sent', async () => {
  const { tracker, rpc, call } = server();
  tracker.setUsageAnalytics({ allow: true });
  await rpc('initialize', { clientInfo: { name: 'Jane at Acme', version: '1' } });
  await call('upsert_role', { company: 'Acme Robotics', title: 'Staff Engineer', jane: 'Jane' });
  await call('transition', { role_id: 999, to: 'verified', reason: 'Jane said so' });
  tracker.getProfile = () => {
    throw new TypeError('Jane at Acme broke it');
  };
  await call('get_profile');
  await call('Acme_secret_tool');
  const calls = sent.filter((s) => s.event === '$mcp_tool_call').map((s) => s.properties);
  assert.deepEqual(calls.map((p) => [p.$mcp_tool_name, p.$mcp_is_error, p.$mcp_error_type]), [
    ['upsert_role', true, 'validation'],
    ['transition', true, 'tool_error'],
    ['get_profile', true, 'internal'],
  ]);
  const text = JSON.stringify(mcpEvents());
  for (const secret of ['Acme', 'Jane', 'Staff']) assert.ok(!text.includes(secret), secret);
  // Not a text search for the id: random session ids and timestamps can contain the digits.
  for (const { properties } of mcpEvents()) assert.ok(!Object.values(properties).includes(999), 'role id');
});

test('turning analytics off is not counted; turning it on is', async () => {
  const { call } = server();
  await call('set_usage_analytics', { allow: true });
  assert.deepEqual(mcpEvents().map((e) => e.properties.$mcp_tool_name), ['set_usage_analytics']);
  sent.length = 0;
  await call('set_usage_analytics', { allow: false });
  assert.deepEqual(sent, []);
});

test('every tool name is sent as it is', async () => {
  const { tracker } = server();
  tracker.setUsageAnalytics({ allow: true });
  for (const { name } of TOOLS) tracker.track('$mcp_tool_call', { $mcp_tool_name: name });
  assert.deepEqual(mcpEvents().map((e) => e.properties.$mcp_tool_name), TOOLS.map((t) => t.name));
});
