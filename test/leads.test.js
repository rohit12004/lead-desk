import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, addUser } from './helpers.js';
import { execFileSync } from 'node:child_process';

test('health check responds', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/health');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true });
  await t.close();
});

test('enquiry form creates a lead and sends a thank-you email', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'Test Person', email: 'test@mail.example', message: 'Hello' },
  });
  assert.equal(res.status, 201);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  await t.close();
});

test('enquiry form rejects a missing email', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/leads', { method: 'POST', body: { name: 'A', message: 'Hi' } });
  assert.equal(res.status, 400);
  await t.close();
});

test('admin can list leads', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  await t.request('/api/leads', { method: 'POST', body: { name: 'A', email: 'a@mail.example', message: 'Hi' } });
  const res = await t.request('/api/leads', { userId: 1 });
  assert.equal(res.status, 200);
  assert.equal(res.body.length, 1);
  await t.close();
});

test('digest includes late-night IST leads even when server timezone is UTC', () => {
  const script = `
    import { digestWindow } from './server/lib/digest.js';
    const w = digestWindow(new Date('2026-05-11T03:30:00.000Z')); // 2026-05-11 09:00 AM IST
    console.log(JSON.stringify({ ymd: w.ymd, start: w.start.toISOString(), end: w.end.toISOString() }));
  `;

  // Run in a child Node process set to UTC (just like AWS Lambda).
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, TZ: 'UTC' },
    encoding: 'utf8',
  });
  const w = JSON.parse(out.trim());

  assert.equal(w.ymd, '2026-05-10');
  assert.equal(w.start, '2026-05-09T18:30:00.000Z'); // 2026-05-10 00:00:00.000 IST
  assert.equal(w.end, '2026-05-10T18:29:59.999Z');   // 2026-05-10 23:59:59.999 IST
});