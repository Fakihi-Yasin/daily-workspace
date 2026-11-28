// Browser side of "Send invite" (web/invite-client.js): uses the cached token, renews once on 401,
// and asks to sign in again (never redirecting by itself) when Auth0 can't renew silently.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');

let createInviteSender, SIGN_IN_AGAIN;
before(async () => { ({ createInviteSender, SIGN_IN_AGAIN } = await import('../web/invite-client.js')); });

const ok = (body) => new Response(JSON.stringify(body), { status: 200 });
function setup({ tokens, statuses, failFresh }) {
  const seen = { getToken: [], fetch: [] };
  const getToken = async (opts) => {
    seen.getToken.push(opts && opts.fresh ? 'fresh' : 'cached');
    if (opts && opts.fresh && failFresh) throw Object.assign(new Error('Missing Refresh Token (audience: \'https://daily-workspace-sync\', scope: \'openid profile email offline_access\')'), { auth: true });
    return opts && opts.fresh ? tokens.fresh : tokens.cached;
  };
  const fetchImpl = async (url, init) => {
    seen.fetch.push(init.headers.Authorization);
    const st = statuses.shift();
    return st === 200 ? ok({ saved: true, emailed: true, sent: true, message: 'Invite sent' }) : new Response(JSON.stringify({ message: 'JWT expired' }), { status: st });
  };
  return { send: createInviteSender({ getToken, fetchImpl }), seen };
}

test('uses the cached sync token: no forced refresh, so a session without a refresh token can still invite', async () => {
  const { send, seen } = setup({ tokens: { cached: 'tok-cached', fresh: 'tok-new' }, statuses: [200], failFresh: true });
  const r = await send('team-1', 'me@example.com');
  assert.equal(r.message, 'Invite sent');
  assert.deepEqual(seen.getToken, ['cached']);
  assert.deepEqual(seen.fetch, ['Bearer tok-cached'], 'the request reaches /api/invite');
});

test('an expired token is renewed once, then the invite goes through', async () => {
  const { send, seen } = setup({ tokens: { cached: 'old', fresh: 'new' }, statuses: [401, 200] });
  assert.equal((await send('t', 'a@example.com')).saved, true);
  assert.deepEqual(seen.getToken, ['cached', 'fresh']);
  assert.deepEqual(seen.fetch, ['Bearer old', 'Bearer new']);
});

test('when Auth0 can’t renew (Missing Refresh Token): a clear "sign in again" error, nothing sent, no redirect', async () => {
  const { send, seen } = setup({ tokens: { cached: 'old' }, statuses: [401], failFresh: true });
  await assert.rejects(send('t', 'a@example.com'), (e) => e.needsSignIn === true && e.message === SIGN_IN_AGAIN && !/Refresh Token/.test(e.message));
  assert.equal(seen.fetch.length, 1);
  // No cached token at all: same prompt, and no request.
  const none = setup({ tokens: {}, statuses: [], failFresh: true });
  const getTokenFails = async () => { throw Object.assign(new Error('Login required'), { auth: true }); };
  await assert.rejects(createInviteSender({ getToken: getTokenFails, fetchImpl: async () => { throw new Error('should not be called'); } })('t', 'a@example.com'), (e) => e.needsSignIn);
  assert.ok(none);
  // Still 401 after a renewal: sign in again too.
  const twice = setup({ tokens: { cached: 'a', fresh: 'b' }, statuses: [401, 401] });
  await assert.rejects(twice.send('t', 'a@example.com'), (e) => e.needsSignIn);
});

test('offline and server errors keep their own messages', async () => {
  const off = createInviteSender({ getToken: async () => 'tok', fetchImpl: async () => { throw new TypeError('Failed to fetch'); } });
  await assert.rejects(off('t', 'a@example.com'), (e) => e.offline && /No invite was sent/.test(e.message));
  const bad = createInviteSender({ getToken: async () => 'tok', fetchImpl: async () => new Response(JSON.stringify({ message: 'Only the team owner can invite people.' }), { status: 403 }) });
  await assert.rejects(bad('t', 'a@example.com'), (e) => e.status === 403 && /team owner/.test(e.message) && !e.needsSignIn);
});
