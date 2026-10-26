import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start, stop, newUser, newOperator, Client, pool } from './helpers.js';

before(start);
after(stop);

test('legal pages: public read needs no login; only an operator can edit; edits are audited', async () => {
  const anon = new Client();
  for (const slug of ['privacy', 'terms']) {
    const r = await anon.get(`/public/legal/${slug}`);
    assert.equal(r.status, 200);
    assert.equal(r.data.slug, slug);
    assert.ok(r.data.title && r.data.body.includes('## '));
  }
  assert.equal((await anon.get('/public/legal/other')).status, 400);

  // customers and anonymous callers cannot edit
  const customer = await newUser('legal');
  assert.equal((await customer.put('/platform-admin/legal/privacy', { title: 'x', body: 'y' })).status, 401);
  assert.equal((await anon.put('/platform-admin/legal/privacy', { title: 'x', body: 'y' })).status, 401);

  const op = await newOperator();
  const before = (await op.get('/platform-admin/legal')).data;
  assert.deepEqual(before.map((p) => p.slug), ['privacy', 'terms']);

  assert.equal((await op.put('/platform-admin/legal/privacy', { title: '', body: 'y' })).status, 400);
  assert.equal((await op.put('/platform-admin/legal/privacy', { title: 'T', body: 'z'.repeat(50001) })).status, 400);
  assert.equal((await op.put('/platform-admin/legal/nope', { title: 'T', body: 'y' })).status, 400);

  const original = before.find((p) => p.slug === 'privacy');
  const body = '## Our promise\nWe keep your data safe.\n\n<script>alert(1)</script>';
  const saved = await op.put('/platform-admin/legal/privacy', { title: 'Privacy Policy (2026)', body });
  assert.equal(saved.status, 200);
  const pub = await anon.get('/public/legal/privacy');
  assert.equal(pub.data.title, 'Privacy Policy (2026)');
  assert.equal(pub.data.body, body, 'stored verbatim; the site renders it as text, never as HTML');

  const { rows } = await pool.query(`SELECT actor_operator_id FROM audit_logs WHERE action = 'platform.legal_updated' ORDER BY id DESC LIMIT 1`);
  assert.equal(rows[0].actor_operator_id, op.id);

  // restore so the other tests and the dev database keep the default text
  await op.put('/platform-admin/legal/privacy', { title: original.title, body: original.body });
});
