import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, addUser } from './helpers.js';

import { execFileSync } from 'node:child_process';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';

import { mkdtempSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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

test('leadsToday count is shared across API instances and resets on a new IST day', async () => {
  const db = openDb(':memory:');
  migrate(db);
  let now = new Date('2026-05-10T10:00:00.000Z'); // 2026-05-10 15:30 IST
  const clock = () => now;
  const mailer = createMailer(db, { delayMs: 5 });

  // Simulate two separate AWS Lambda instances sharing the same database.
  const server1 = await new Promise((resolve) => {
    const s = createApp({ db, mailer, clock }).listen(0, () => resolve(s));
  });
  const server2 = await new Promise((resolve) => {
    const s = createApp({ db, mailer, clock }).listen(0, () => resolve(s));
  });

  try {
    const url1 = `http://127.0.0.1:${server1.address().port}`;
    const url2 = `http://127.0.0.1:${server2.address().port}`;

    // Submit a lead to instance 1.
    const post = await fetch(`${url1}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'A', email: 'a@mail.example', message: 'Hi' }),
    });
    assert.equal(post.status, 201);

    // Ask instance 2 for today's count.
    const stats = await (await fetch(`${url2}/api/stats`)).json();
    assert.equal(stats.leadsToday, 1);

    // Advance past midnight IST (2026-05-11 00:00:00 IST) without submitting a new lead.
    now = new Date('2026-05-10T18:30:00.000Z');
    const nextDayStats = await (await fetch(`${url2}/api/stats`)).json();
    assert.equal(nextDayStats.leadsToday, 0);
  } finally {
    await new Promise((r) => server1.close(r));
    await new Promise((r) => server2.close(r));
  }
});

test('GET /api/leads avoids N+1 queries and returns accurate owner names and note counts', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  addUser(t.db, { id: 2, role: 'member', team: 'sales' });

  const insertLead = t.db.prepare(
    'INSERT INTO leads (name, email, message, team, owner_id) VALUES (?, ?, ?, ?, ?)',
  );
  const insertNote = t.db.prepare(
    'INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)',
  );

  // Create 20 leads: alternating assigned/unassigned, with 0, 1, or 2 notes.
  for (let i = 0; i < 20; i++) {
    const ownerId = i % 2 === 0 ? 2 : null;
    const { lastInsertRowid } = insertLead.run(`Lead ${i}`, `l${i}@mail.example`, 'Hi', 'sales', ownerId);
    for (let n = 0; n < i % 3; n++) {
      insertNote.run(lastInsertRowid, 2, `Note ${n}`, `Note ${n}`);
    }
  }

  // Count how many SQL statements run during GET /api/leads.
  let queryCount = 0;
  const origPrepare = t.db.prepare.bind(t.db);
  t.db.prepare = (sql) => {
    queryCount += 1;
    return origPrepare(sql);
  };

  const res = await t.request('/api/leads', { userId: 1 });
  t.db.prepare = origPrepare;

  assert.equal(res.status, 200);
  assert.equal(res.body.length, 20);
  // 1 query for requireUser + 1 query for the leads list = 2 total (NOT 30+).
  assert.equal(queryCount, 2);

  const lead0 = res.body.find((l) => l.name === 'Lead 0');
  assert.equal(lead0.owner_name, 'User 2');
  assert.equal(lead0.notes_count, 0);

  const lead2 = res.body.find((l) => l.name === 'Lead 2');
  assert.equal(lead2.owner_name, 'User 2');
  assert.equal(lead2.notes_count, 2);

  const lead1 = res.body.find((l) => l.name === 'Lead 1');
  assert.equal(lead1.owner_name, null);
  assert.equal(lead1.notes_count, 1);

  await t.close();
});

test('managers can only view and annotate leads belonging to their own team', async () => {
  const t = await startTestServer();
  try {
    addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
    addUser(t.db, { id: 2, role: 'manager', team: 'sales' });

    const salesRes = await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'Sales Lead', email: 's@mail.example', message: 'Hi', team: 'sales' },
    });
    const accountsRes = await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'Accounts Lead', email: 'a@mail.example', message: 'Billing', team: 'accounts' },
    });

    // Sales manager list only includes sales leads.
    const list = await t.request('/api/leads', { userId: 2 });
    assert.equal(list.status, 200);
    assert.deepEqual(list.body.map((l) => l.id), [salesRes.body.id]);

    // Sales manager cannot read or add notes to an accounts lead directly.
    const detail = await t.request(`/api/leads/${accountsRes.body.id}`, { userId: 2 });
    assert.equal(detail.status, 404);

    const addNote = await t.request(`/api/leads/${accountsRes.body.id}/notes`, {
      method: 'POST',
      userId: 2,
      body: { text: 'Should not work' },
    });
    assert.equal(addNote.status, 404);

    // Admin can still see both teams' leads.
    const adminList = await t.request('/api/leads', { userId: 1 });
    assert.equal(adminList.body.length, 2);
  } finally {
    await t.close();
  }
});

test('migration backfills notes.content from notes.body for existing notes', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'lead-desk-mig-'));
  const db = openDb(':memory:');
  let server;
  try {
    // Simulate production after migrations 001–003 have already run.
    for (const file of ['001_init.sql', '002_notes.sql', '003_notes_content.sql']) {
      copyFileSync(join('server', 'migrations', file), join(tmpDir, file));
    }
    migrate(db, tmpDir);

    addUser(db, { id: 1, role: 'admin', team: 'sales' });
    const { lastInsertRowid: leadId } = db
      .prepare('INSERT INTO leads (name, email, message, team) VALUES (?, ?, ?, ?)')
      .run('A', 'a@mail.example', 'Hi', 'sales');
    // Insert a legacy note with only `body` populated (`content` is NULL).
    db.prepare('INSERT INTO notes (lead_id, author_id, body) VALUES (?, ?, ?)').run(leadId, 1, 'Old note');

    // Run pending migrations (should apply 004 and backfill `content`).
    migrate(db);

    server = await new Promise((resolve) => {
      const s = createApp({ db }).listen(0, () => resolve(s));
    });
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/leads/${leadId}`, {
      headers: { 'x-user-id': '1' },
    });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.notes[0].text, 'Old note');
  } finally {
    if (server) await new Promise((r) => server.close(r));
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('duplicate concurrent submissions with the same submission_id create one lead and send one email', async () => {
  const t = await startTestServer();
  try {
    const payload = {
      name: 'Double Tap',
      email: 'double@mail.example',
      message: 'Please call me',
      submission_id: 'sub-12345',
    };

    // Simulate two rapid taps hitting the server at the same time.
    const [r1, r2] = await Promise.all([
      t.request('/api/leads', { method: 'POST', body: payload }),
      t.request('/api/leads', { method: 'POST', body: payload }),
    ]);

    const statuses = [r1.status, r2.status].sort();
    assert.deepEqual(statuses, [200, 201]);
    assert.equal(r1.body.id, r2.body.id);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);

    // Requests without submission_id (NULL) should still create separate leads.
    const noId1 = await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'A', email: 'a@mail.example', message: 'One' },
    });
    const noId2 = await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'B', email: 'b@mail.example', message: 'Two' },
    });
    assert.equal(noId1.status, 201);
    assert.equal(noId2.status, 201);
    assert.notEqual(noId1.body.id, noId2.body.id);
  } finally {
    await t.close();
  }
});