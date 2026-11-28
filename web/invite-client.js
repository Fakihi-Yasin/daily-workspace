// Browser side of "Send invite": POST /api/invite (Vercel Function, api/_invite.mjs) with the signed-in
// user's Auth0 access token for the sync API.
//
// The token is the same cached one every database call uses. Only if the server says it's no longer
// valid (HTTP 401) is a new one requested; if Auth0 can't renew it silently (no refresh token, session
// ended), the error is marked `needsSignIn` so the page can offer "Sign in again" — the app never
// redirects on its own in the middle of a form.
export const SIGN_IN_AGAIN = 'Your sign-in needs to be renewed before you can send invites. Sign in again, then send the invite once more. Nothing was sent.';

const needsSignIn = (e) => Object.assign(new Error(SIGN_IN_AGAIN), { needsSignIn: true, cause: e });

export function createInviteSender({ getToken, fetchImpl = globalThis.fetch.bind(globalThis), url = '/api/invite' }) {
  async function token(fresh) {
    try { return await getToken(fresh ? { fresh: true } : undefined); }
    catch (e) {
      if (e && e.offline) throw Object.assign(new Error('You’re offline. No invite was sent.'), { offline: true });
      throw needsSignIn(e);
    }
  }
  async function post(tok, teamId, email) {
    try {
      return await fetchImpl(url, { method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ team_id: teamId, email }) });
    } catch { throw Object.assign(new Error('No connection to the server. No invite was sent.'), { offline: true }); }
  }
  return async function sendInvite(teamId, email) {
    let res = await post(await token(false), teamId, email);
    if (res.status === 401) res = await post(await token(true), teamId, email); // expired: one renewal
    if (res.status === 401) throw needsSignIn(new Error('HTTP 401'));
    let body = null;
    try { body = await res.json(); } catch { body = null; }
    // 200 = the invitation is saved; body.emailed says whether an email actually went out.
    if (!res.ok || !body || body.saved !== true) {
      throw Object.assign(new Error((body && body.message) || `The invite wasn’t sent (HTTP ${res.status}).`), { status: res.status, code: body && body.code });
    }
    return body;
  };
}
