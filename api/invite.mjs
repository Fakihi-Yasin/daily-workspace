// Vercel Function: POST /api/invite  { team_id, email }  with the user's Auth0 access token.
// See api/_invite.mjs. Env: RESEND_API_KEY (secret), SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY; optional:
// INVITE_FROM_EMAIL, APP_URL (defaults in _invite.mjs), INVITE_EMAIL_ALLOWLIST (test addresses),
// INVITE_EMAIL_LIVE=true (send to everyone; without it only the test addresses get emails).
import { handleInvite } from './_invite.mjs';

export default async function handler(req, res) {
  const r = await handleInvite({ method: req.method, headers: req.headers, body: req.body }, process.env);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.status(r.status).send(JSON.stringify(r.body));
}
