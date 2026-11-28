// Team invites (used by api/invite.mjs on Vercel, and by scripts/preview.js in local tests).
//
// It holds no database power of its own: every database call is made with the signed-in user's own
// access token and the public (publishable) key, so the database decides who may invite (the team
// owner) exactly as for any other call. The only secret here is the email provider's API key.
//
//   1. team_invite_create (owner only) saves an invitation addressed to the EMAIL. It never looks up
//      accounts, so the answer is the same whether the address is registered or not. Any account whose
//      verified email is that address sees it under Team Work → Invitations and can Accept it.
//   2. If an email provider is set up, the link is also emailed; only when the provider accepted it is
//      the answer "Invite sent". Without a provider (or if sending fails) the answer says clearly that
//      no email was sent; the invitation still works in the app.

// Sender and public address of the app. Not secrets: they can be overridden with INVITE_FROM_EMAIL
// and APP_URL. The only secret is RESEND_API_KEY (Vercel → Settings → Environment Variables), which is
// read here on the server only: never sent to the browser, never logged, never in the repository.
export const DEFAULT_FROM = 'Daily Workspace <notifications@notify.freshhomerecipes.com>';
export const DEFAULT_APP_URL = 'https://daily-workspace-nu.vercel.app';

const IN_APP = 'If this address belongs to an account with a confirmed email, they’ll find the invitation under Team Work → Invitations (or after they sign up with it).';
export const MISSING_EMAIL_MESSAGE = 'Invitation saved, but no email was sent: no email provider is set up for this app. ' + IN_APP;

// Sending to everyone needs INVITE_EMAIL_LIVE=true. Until then the app is in test mode: only the
// addresses in INVITE_EMAIL_ALLOWLIST (comma-separated, e.g. your own inbox) get emails; everyone else's
// invitation is saved in the app and the owner gets the link to copy.
export function emailConfig(env) {
  const live = String(env.INVITE_EMAIL_LIVE || '').trim().toLowerCase() === 'true';
  const list = String(env.INVITE_EMAIL_ALLOWLIST || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
  const allow = live ? [] : (list.length ? list : ['\u0000none']); // test mode with no list: nobody
  const from = String(env.INVITE_FROM_EMAIL || '').trim() || DEFAULT_FROM;
  // Local test builds only: write emails to a file instead of sending them. Refused on Vercel.
  if (env.INVITE_TEST_OUTBOX && !env.VERCEL) return { ok: true, outbox: env.INVITE_TEST_OUTBOX, from, allow };
  const key = String(env.RESEND_API_KEY || '').trim();
  return key ? { ok: true, key, from, allow } : { ok: false, missing: ['RESEND_API_KEY'] };
}

// The link's origin never comes from the request (a forged Host header can't redirect invitees).
export function appUrl(env) {
  const u = String(env.APP_URL || DEFAULT_APP_URL).trim().replace(/\/+$/, '');
  return /^https?:\/\/[a-z0-9.:-]+$/i.test(u) ? u : '';
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// Plain one-line text for subject lines and the text part (no control characters).
const plain = (s) => String(s ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();

export function inviteEmail({ inviter, team, link, email, expiresAt }) {
  const until = new Date(expiresAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
  const subject = `${plain(inviter)} invited you to the team “${plain(team)}”`;
  const text = `${plain(inviter)} invited you to join the team “${plain(team)}” on Daily Workspace.\n\n`
    + `Review invitation:\n${link}\n\n`
    + `Sign in, or create an account, with this email address: ${email}. Verify your email if prompted, then accept or decline the invitation. It expires on ${until}.\n`
    + `If you didn't expect this, ignore this email.`;
  const html = `<div style="background:#eef6f1;padding:20px 12px;font-family:system-ui,Arial,sans-serif;color:#173127;line-height:1.5">
<div style="max-width:520px;margin:auto;background:#fff;border-radius:12px;overflow:hidden">
<div style="background:#145638;color:#fff;padding:14px 24px;font-weight:700">Daily Workspace</div>
<div style="padding:24px">
<h1 style="font-size:25px;margin:0 0 12px">Join ${esc(plain(team))}</h1>
<p><strong>${esc(plain(inviter))}</strong> invited you to this team.</p>
<p><strong>Expires ${esc(until)} (UTC)</strong></p>
<p style="margin:24px 0"><a href="${esc(link)}" style="display:inline-block;background:#17643f;color:#fff;padding:13px 20px;border-radius:8px;text-decoration:none;font-weight:700">Review invitation</a></p>
<p>Use <strong style="overflow-wrap:anywhere">${esc(email)}</strong> to sign in or create an account. Verify your email if prompted, then accept or decline the invitation.</p>
<p style="font-size:13px;overflow-wrap:anywhere;word-break:break-word">If the button doesn’t work, open <a href="${esc(link)}" style="color:#145638">${esc(link)}</a>.</p>
<p style="font-size:13px">If you didn’t expect this invitation, you can ignore this email.</p>
</div></div></div>`;
  return { subject, text, html };
}

export async function sendEmail(cfg, msg, fetchImpl) {
  if (cfg.outbox) {
    const fs = await import('node:fs');
    fs.appendFileSync(cfg.outbox, JSON.stringify({ at: new Date().toISOString(), ...msg }) + '\n');
    return { ok: true };
  }
  let res;
  try {
    res = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      signal: AbortSignal.timeout(7000),
      headers: { Authorization: `Bearer ${cfg.key}`, 'Content-Type': 'application/json', ...(msg.idempotencyKey ? { 'Idempotency-Key': msg.idempotencyKey } : {}) },
      body: JSON.stringify({ from: cfg.from, to: [msg.to], subject: msg.subject, html: msg.html, text: msg.text }),
    });
  } catch {
    return { ok: false, reason: 'the email service could not be reached' };
  }
  let body = null;
  try { body = await res.json(); } catch { /* provider response was unreadable */ }
  if (res.ok) {
    return typeof body?.id === 'string' && body.id.trim()
      ? { ok: true }
      : { ok: false, reason: 'the email service did not confirm acceptance' };
  }
  const detail = body && (body.message || body.name) ? String(body.message || body.name).slice(0, 200) : '';
  return { ok: false, reason: `the email service refused it (HTTP ${res.status}${detail ? ': ' + detail : ''})` };
}

function rpcClient(env, token, fetchImpl) {
  const base = String(env.SUPABASE_URL || '').replace(/\/+$/, '') + '/rest/v1/rpc/';
  return async (name, args) => {
    const res = await fetchImpl(base + name, {
      method: 'POST',
      headers: { apikey: env.SUPABASE_PUBLISHABLE_KEY, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
    });
    const text = await res.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = null; }
    if (!res.ok) throw Object.assign(new Error((body && body.message) || `HTTP ${res.status}`), { status: res.status, code: body && body.code });
    return body;
  };
}

// → { status, body } for the HTTP response.
export async function handleInvite({ method, headers, body }, env, fetchImpl = globalThis.fetch.bind(globalThis)) {
  if (method !== 'POST') return { status: 405, body: { message: 'Use POST.' } };
  const auth = String(headers.authorization || '');
  const m = /^Bearer ([A-Za-z0-9._~+/=-]{10,4096})$/.exec(auth);
  if (!m) return { status: 401, body: { message: 'Sign in again to send invites.' } };
  let input = body;
  if (typeof input === 'string') { try { input = JSON.parse(input); } catch { input = null; } }
  if (!input || typeof input !== 'object' || typeof input.team_id !== 'string' || typeof input.email !== 'string' || input.email.length > 320) {
    return { status: 400, body: { message: 'Enter the full email address.' } };
  }
  const cfg = emailConfig(env);
  const origin = appUrl(env);
  if (!env.SUPABASE_URL || !env.SUPABASE_PUBLISHABLE_KEY) {
    return { status: 503, body: { code: 'server_not_configured', message: 'The invite service isn’t set up (SUPABASE_URL / SUPABASE_PUBLISHABLE_KEY). No invitation was saved and no email was sent.' } };
  }
  const rpc = rpcClient(env, m[1], fetchImpl);

  let inv;
  try {
    inv = await rpc('team_invite_create', { p_team_id: input.team_id, p_email: input.email });
  } catch (e) {
    const status = e.status === 401 ? 401 : e.status === 403 ? 403 : e.status === 404 ? 404 : 400;
    const msg = /workspace_access_denied/.test(e.message) ? 'This account is blocked.' : e.message;
    return { status, body: { message: msg } };
  }

  const saved = { saved: true, expires_at: inv.expires_at };
  const link = origin ? `${origin}/invite/${inv.token}` : null;
  if (!cfg.ok || !origin) {
    return { status: 200, body: { ...saved, emailed: false, code: 'email_not_configured', missing: cfg.ok ? ['APP_URL'] : cfg.missing, invite_url: link, message: MISSING_EMAIL_MESSAGE } };
  }
  if (cfg.allow.length && !cfg.allow.includes(String(inv.email).toLowerCase())) {
    return { status: 200, body: { ...saved, emailed: false, code: 'email_test_mode', invite_url: link,
      message: 'Invitation saved, but no email was sent: email is in test mode (only test addresses get emails until sending to everyone is switched on). ' + IN_APP } };
  }
  const sent = await sendEmail(cfg, { to: inv.email, ...inviteEmail({ inviter: inv.inviter_name, team: inv.team_name, link, email: inv.email, expiresAt: inv.expires_at }) }, fetchImpl);
  if (!sent.ok) {
    await rpc('team_invite_mark', { p_invite_id: inv.id, p_status: 'failed' }).catch(() => {});
    return { status: 200, body: { ...saved, emailed: false, code: 'email_failed', invite_url: link, message: `Invitation saved, but no email was sent: ${sent.reason}. ${IN_APP}` } };
  }
  await rpc('team_invite_mark', { p_invite_id: inv.id, p_status: 'sent' }).catch(() => {});
  return { status: 200, body: { ...saved, emailed: true, sent: true, message: 'Invite sent' } };
}
