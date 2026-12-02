// submit_check: gate_check plus the application page, for hooks that cannot open the database (cloud sessions).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDb } from '../../plugin/servers/tracker/src/db.ts';
import type { RpcResponse } from '../../plugin/servers/tracker/src/mcp.ts';
import { makeHandler } from '../../plugin/servers/tracker/src/mcp.ts';
import { Tracker } from '../../plugin/servers/tracker/src/tracker.ts';

function verifiedRole(t: Tracker, url = 'https://jobs.ashbyhq.com/beta/1') {
  const { role } = t.upsertRole({ company: 'Beta', title: 'Founding Engineer', url, source: 'ashby' });
  t.transition({ role_id: role.id, to: 'verified', reason: 'checked', evidence: `${url} "Remote (EU)"`, location_line: 'Remote (EU)', location_type: 'remote' });
  return role;
}

test('submit_check passes for a verified role on its own application page', () => {
  const t = new Tracker(openDb(':memory:'));
  const role = verifiedRole(t);
  const r = t.submitCheck({ role_id: role.id, page_url: 'https://jobs.ashbyhq.com/beta/1/application?utm_source=x' });
  assert.equal(r.ok, true);
  assert.deepEqual(r.problems, []);
  assert.equal(r.role_id, role.id);
  assert.equal(r.url, 'https://jobs.ashbyhq.com/beta/1');
  assert.equal(r.page_url, 'https://jobs.ashbyhq.com/beta/1/application?utm_source=x');
  assert.match(String(r.checked_at), /^\d{4}-\d\d-\d\dT/);
});

test('submit_check fails on another page and carries every gate_check problem', () => {
  const t = new Tracker(openDb(':memory:'));
  const role = verifiedRole(t);
  const other = t.submitCheck({ role_id: role.id, page_url: 'https://jobs.ashbyhq.com/beta/10/application' });
  assert.equal(other.ok, false);
  assert.match(other.problems.join(' '), /page_url .* is not this role's application page/);
  const unverified = t.upsertRole({ company: 'Acme', title: 'Engineer', url: 'https://jobs.lever.co/acme/2', source: 'lever' }).role;
  const gate = t.submitCheck({ role_id: unverified.id, page_url: 'https://jobs.lever.co/acme/2/apply' });
  assert.equal(gate.ok, false);
  assert.match(gate.problems.join(' '), /Role not verified/);
  assert.match(t.submitCheck({ role_id: 999, page_url: 'https://jobs.lever.co/acme/2' }).problems.join(' '), /No role 999/);
});

test('submit_check is served over MCP and returns the answer as JSON text', async () => {
  const t = new Tracker(openDb(':memory:'));
  const role = verifiedRole(t);
  const handle = makeHandler(t);
  const res = (await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'submit_check', arguments: { role_id: role.id, page_url: 'https://jobs.ashbyhq.com/beta/1' } } })) as RpcResponse;
  const result = res.result as { content: { text: string }[]; isError: boolean };
  assert.equal(result.isError, false);
  assert.equal(JSON.parse(result.content[0]!.text).ok, true); // One text block per tool result.
});

// A role ready for automatic submission: verified, scored, queued with no question.
function readyRole(t: Tracker) {
  const role = verifiedRole(t);
  t.transition({ role_id: role.id, to: 'scored', reason: 'fits', score: 8 });
  t.transition({ role_id: role.id, to: 'queued', reason: 'ready' });
  return role;
}

test('submit_check says whether the saved preference and the role allow automatic submission on the page', () => {
  const t = new Tracker(openDb(':memory:'));
  const role = readyRole(t);
  const page_url = 'https://jobs.ashbyhq.com/beta/1/application';
  const off = t.submitCheck({ role_id: role.id, page_url });
  assert.equal(off.ok, true, 'the gate itself passes');
  assert.equal(off.auto_apply, false);
  assert.match(off.auto_apply_problems.join(' '), /Auto-apply is not enabled/);
  t.saveConfig({ section: 'autonomy', data: { auto_apply: true } });
  const on = t.submitCheck({ role_id: role.id, page_url });
  assert.equal(on.auto_apply, true);
  assert.deepEqual(on.auto_apply_problems, []);
  t.record({ role_id: role.id, status: 'queued', actor: 'pipeline', reason: 'clarify', question: 'Can you work onsite?' });
  const asked = t.submitCheck({ role_id: role.id, page_url });
  assert.equal(asked.auto_apply, false);
  assert.match(asked.auto_apply_problems.join(' '), /queued question/);
  t.record({ role_id: role.id, status: 'queued', actor: 'pipeline', reason: 'user answered' });
  const elsewhere = t.submitCheck({ role_id: role.id, page_url: 'https://jobs.ashbyhq.com/beta/10' });
  assert.equal(elsewhere.auto_apply, false, 'never on a page that is not the role\'s');
  const unscored = verifiedRole(t, 'https://jobs.lever.co/gamma/3');
  const notQueued = t.submitCheck({ role_id: unscored.id, page_url: 'https://jobs.lever.co/gamma/3' });
  assert.equal(notQueued.auto_apply, false);
  assert.match(notQueued.auto_apply_problems.join(' '), /scored, queued role/);
});
