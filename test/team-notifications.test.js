const { test } = require('node:test');
const assert = require('node:assert/strict');

test('team notifications share remark receipts and digests honor opt-in, access and daily deduplication', async () => {
  const { createDb, claimsFor } = await import('./support/supabase-pg.mjs');
  const db = await createDb();
  const owner = claimsFor('auth0|owner', { email: 'owner@example.test' });
  const worker = claimsFor('auth0|worker', { email: 'worker@example.test' });
  const call = (claims, name, args) => db.rpc(claims, name, args);
  try {
    await call(owner, 'register_me');
    await call(worker, 'register_me');
    const { id: team } = await call(owner, 'team_create', { p_name: 'Notification test' });
    const invite = await call(owner, 'team_invite_create', { p_team_id: team, p_email: 'worker@example.test' });
    await call(worker, 'team_invite_accept', { p_token: invite.token });
    assert.equal(await call(worker, 'team_summary_preference'), false);
    await call(worker, 'team_summary_preference', { p_enabled: true });
    await call(owner, 'team_summary_preference', { p_enabled: true });
    const claim = async () => (await db.admin('select public.team_summary_claim() as summary')).rows[0].summary;
    assert.equal(await claim(), null);
    await assert.rejects(call(worker, 'team_summary_claim'), /permission denied/);

    const { id: task } = await call(owner, 'team_task_create', {
      p_team_id: team, p_title: 'Review draft', p_assignee_id: worker.sub, p_due_date: '2020-01-01',
    });
    assert.equal((await call(worker, 'team_unread')).total, 0);
    let updates = await call(worker, 'team_task_notifications');
    assert.deepEqual(updates.map(n => [n.id, n.kind, n.unread]), [[task, 'assigned', 1]]);
    assert.deepEqual(await call(owner, 'team_task_notifications'), []);
    await call(worker, 'team_notification_read', { p_team_id: team, p_ids: updates[0].notification_ids, p_checked_ids: [] });
    assert.deepEqual(await call(worker, 'team_task_notifications'), []);

    await call(owner, 'team_task_update', { p_task_id: task, p_patch: { due_date: '2020-02-01' } });
    updates = await call(worker, 'team_task_notifications');
    assert.equal(updates[0].kind, 'deadline');
    await call(owner, 'team_task_update', { p_task_id: task, p_patch: { assignee_id: owner.sub, due_date: '2020-03-01' } });
    updates = await call(worker, 'team_task_notifications');
    assert.equal(updates[0].kind, 'reassigned');
    assert.equal(updates[0].unread, 2);
    await call(owner, 'team_task_update', { p_task_id: task, p_patch: { assignee_id: worker.sub } });

    const { id: root } = await call(worker, 'team_remark_post', { p_team_id: team, p_body: 'Please look', p_urgent: true });
    assert.equal((await call(owner, 'team_remark_notifications'))[0].kind, 'urgent');
    assert.deepEqual(await call(worker, 'team_remark_notifications'), []);
    const { id: reply } = await call(owner, 'team_remark_post', {
      p_team_id: team, p_body: 'Yes, @worker@example.test.', p_root_id: root,
    });
    let remarks = await call(worker, 'team_remark_notifications');
    assert.deepEqual(remarks.map(n => [n.id, n.unread, n.kind]), [[root, 1, 'mention']]);
    await call(worker, 'team_remark_read', { p_team_id: team, p_ids: [reply] });
    assert.deepEqual(await call(worker, 'team_remark_notifications'), []);
    await call(owner, 'team_remark_post', { p_team_id: team, p_body: 'Ready', p_root_id: root });
    assert.equal((await call(worker, 'team_remark_notifications'))[0].kind, 'reply');
    await call(owner, 'team_remark_resolve', { p_team_id: team, p_root_id: root });
    assert.equal((await call(worker, 'team_remark_inbox', { p_team_id: team }))[0].unread, 2);
    await call(worker, 'team_notification_read', { p_team_id: team, p_ids: [], p_checked_ids: [root] });
    assert.equal((await call(worker, 'team_remark_inbox', { p_team_id: team }))[0].unread, 1);

    await call(owner, 'team_summary_preference', { p_enabled: false });
    const summary = await claim();
    assert.equal(summary.email, 'worker@example.test');
    for (const kind of ['assigned', 'reassigned', 'deadline', 'mention', 'reply', 'checked', 'overdue']) {
      assert.ok(summary.items.some(item => item.kind === kind), kind);
    }
    const { summaryMessage } = await import('../api/daily-summary.mjs');
    const message = summaryMessage(summary, 'https://app.example.test');
    assert.match(message.text, new RegExp('thread=' + root));
    assert.match(message.text, new RegExp('task=' + task));
    assert.equal(await claim(), null);
    await db.admin('delete from public.team_summary_claims');
    await call(owner, 'team_remove_member', { p_team_id: team, p_user_id: worker.sub });
    assert.equal(await claim(), null);
    assert.deepEqual(await call(worker, 'team_task_notifications'), []);
    assert.deepEqual(await call(worker, 'team_remark_notifications'), []);
  } finally { await db.close(); }
});

test('scheduled mail requires the cron secret and live flag, and uses a recipient-day idempotency key', async context => {
  const { default: handler } = await import('../api/daily-summary.mjs');
  const settings = {
    CRON_SECRET: 'fixture-cron-secret', SUPABASE_URL: 'https://fixture.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'fixture-db-key', RESEND_API_KEY: 'fixture-resend-key', DAILY_EMAIL_SUMMARY_LIVE: 'false',
    APP_URL: 'https://app.example.test', VERCEL: '1',
  };
  const saved = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
  context.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.assign(process.env, settings);
  const calls = [];
  let claims = 0;
  context.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith('/team_summary_claim')) {
      return Response.json(claims++ ? null : {
        user_id: 'worker', email: 'worker@example.test', day: '2026-11-28',
        items: [{ team_name: 'Studio', team_id: 'team', task_id: 'task', title: 'Write draft', kind: 'assigned' }],
      });
    }
    return Response.json({ id: 'provider-mail' });
  });
  const invoke = async authorization => {
    const res = {
      setHeader() {},
      status(code) { this.code = code; return this; },
      json(body) { return { status: this.code, body }; },
    };
    return handler({ method: 'GET', headers: { authorization } }, res);
  };
  assert.equal((await invoke('Bearer incorrect')).status, 401);
  assert.equal((await invoke('Bearer fixture-cron-secret')).status, 503);
  assert.equal(calls.length, 0);
  process.env.DAILY_EMAIL_SUMMARY_LIVE = 'true';
  assert.deepEqual(await invoke('Bearer fixture-cron-secret'), { status: 200, body: { sent: 1, failed: 0 } });
  assert.deepEqual(await invoke('Bearer fixture-cron-secret'), { status: 200, body: { sent: 0, failed: 0 } });
  const mail = calls.filter(call => call.url === 'https://api.resend.com/emails');
  assert.equal(mail.length, 1);
  assert.match(mail[0].init.headers['Idempotency-Key'], /^daily-summary\/[a-f0-9]{64}$/);
  assert.deepEqual(JSON.parse(mail[0].init.body).to, ['worker@example.test']);
});
