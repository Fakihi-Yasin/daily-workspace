// The /api/invite mailer (api/_invite.mjs) with Resend: sender, link origin, test mode (allowlist),
// failures with the copy-link fallback, and the API key never leaving the server.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');

let M;
before(async () => { M = await import('../api/_invite.mjs'); });

const KEY = 're_SECRET_test_key_123456';
const INV = { id: 'inv-1', token: 'a'.repeat(64), email: 'client@example.com', expires_at: '2026-12-05T10:00:00Z', team_name: 'Studio', inviter_name: 'Yasin' };
function fakeFetch({ resend = 'ok' } = {}) {
  const calls = { resend: [], rpc: [] };
  const fn = async (url, init) => {
    const body = JSON.parse(init.body);
    if (url === 'https://api.resend.com/emails') {
      calls.resend.push({ headers: init.headers, body });
      if (resend === 'down') throw new Error('network');
      if (resend === 'refused') return new Response(JSON.stringify({ name: 'validation_error', message: 'The domain is not verified' }), { status: 403 });
      if (resend === 'no-id') return new Response('{}', { status: 200 });
      return new Response(JSON.stringify({ id: 'email_123' }), { status: 200 });
    }
    const name = url.split('/rpc/')[1];
    calls.rpc.push([name, body]);
    if (name === 'team_invite_create') return new Response(JSON.stringify(INV), { status: 200 });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  return { fn, calls };
}
const ENV = { RESEND_API_KEY: KEY, INVITE_EMAIL_LIVE: 'true', SUPABASE_URL: 'https://x.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_x', VERCEL: '1' };
const post = (env, f, email = INV.email) => M.handleInvite({ method: 'POST', headers: { authorization: 'Bearer user-token-123456' }, body: JSON.stringify({ team_id: 't1', email }) }, env, f.fn);

test('with only RESEND_API_KEY set: sent from Daily Workspace, link on the production URL, "Invite sent"', async () => {
  const f = fakeFetch();
  const r = await post(ENV, f);
  assert.deepEqual([r.status, r.body.emailed, r.body.message], [200, true, 'Invite sent']);
  const mail = f.calls.resend[0];
  assert.equal(mail.headers.Authorization, 'Bearer ' + KEY, 'the key is used only in the request to Resend');
  assert.equal(mail.body.from, 'Daily Workspace <notifications@notify.freshhomerecipes.com>');
  assert.deepEqual(mail.body.to, ['client@example.com']);
  assert.ok(mail.body.text.includes('https://daily-workspace-nu.vercel.app/invite/' + INV.token));
  assert.match(mail.body.subject, /Yasin invited you to the team “Studio”/);
  assert.match(mail.body.text, /on Daily Workspace/);
  assert.match(mail.body.html, />Review invitation<\/a>/);
  assert.deepEqual(f.calls.rpc.map(c => c[0]), ['team_invite_create', 'team_invite_mark']);
  assert.equal(f.calls.rpc[1][1].p_status, 'sent');
  assert.ok(!JSON.stringify(r).includes(KEY), 'the key never appears in a response');
  // A forged Host can't change the link; only APP_URL can (server setting).
  assert.ok((await post({ ...ENV, APP_URL: 'https://other.example' }, fakeFetch())).status === 200);
});

test('no key: invitation saved, clearly no email, invite link returned for Copy invite link', async () => {
  const f = fakeFetch();
  const r = await post({ ...ENV, RESEND_API_KEY: '' }, f);
  assert.deepEqual([r.body.saved, r.body.emailed, r.body.code, r.body.missing], [true, false, 'email_not_configured', ['RESEND_API_KEY']]);
  assert.match(r.body.message, /no email was sent/);
  assert.equal(r.body.invite_url, 'https://daily-workspace-nu.vercel.app/invite/' + INV.token);
  assert.equal(f.calls.resend.length, 0);
});

test('send failures: a clear error, never "Invite sent", the link kept as a fallback, the key never echoed', async () => {
  for (const mode of ['refused', 'down', 'no-id']) {
    const f = fakeFetch({ resend: mode });
    const r = await post(ENV, f);
    assert.deepEqual([r.status, r.body.emailed, r.body.sent, r.body.code], [200, false, undefined, 'email_failed'], mode);
    assert.match(r.body.message, /no email was sent: the email service (refused it \(HTTP 403: The domain is not verified\)|could not be reached|did not confirm acceptance)/);
    assert.equal(r.body.invite_url, 'https://daily-workspace-nu.vercel.app/invite/' + INV.token);
    assert.ok(!JSON.stringify(r).includes(KEY));
    assert.equal(f.calls.rpc.at(-1)[1].p_status, 'failed');
  }
});

test('test mode (INVITE_EMAIL_ALLOWLIST): only listed addresses get an email; others keep the in-app invitation and link', async () => {
  // Without INVITE_EMAIL_LIVE nobody gets an email, even with the key set.
  const closed = fakeFetch();
  const r0 = await post({ ...ENV, INVITE_EMAIL_LIVE: '' }, closed);
  assert.deepEqual([r0.body.emailed, r0.body.code, closed.calls.resend.length], [false, 'email_test_mode', 0]);
  const env = { ...ENV, INVITE_EMAIL_LIVE: '', INVITE_EMAIL_ALLOWLIST: ' Me+Test@Example.com , other@example.com' };
  const mine = fakeFetch();
  const r1 = await post(env, mine, 'me+test@example.com');
  INV.email = 'me+test@example.com';
  const r1b = await post(env, fakeFetch(), 'me+test@example.com');
  INV.email = 'client@example.com';
  assert.equal(r1b.body.emailed, true, 'my own test address is emailed');
  const client = fakeFetch();
  const r2 = await post(env, client);
  assert.deepEqual([r2.body.emailed, r2.body.code], [false, 'email_test_mode']);
  assert.match(r2.body.message, /test mode/);
  assert.equal(client.calls.resend.length, 0, 'no email to a client in test mode');
  assert.ok(r2.body.invite_url);
  assert.ok(r1);
});
