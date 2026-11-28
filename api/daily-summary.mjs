import { createHash, timingSafeEqual } from 'node:crypto';
import { appUrl, emailConfig, sendEmail } from './_invite.mjs';

const LABELS = {
  assigned: 'Task assigned', reassigned: 'Task reassigned', deadline: 'Deadline changed',
  urgent: 'Urgent remark', mention: 'Mention', reply: 'Reply', checked: 'Marked Checked', overdue: 'Overdue',
};
const esc = (value) => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function summaryMessage(summary, origin) {
  const rows = summary.items.map(item => {
    const name = `${LABELS[item.kind]} · ${item.team_name} · ${item.title}`;
    const path = item.thread_id ? 'remarks&thread=' + item.thread_id : 'board&task=' + item.task_id;
    return { name, url: `${origin}/#/teams/${item.team_id}?tab=${path}` };
  });
  const settings = `${origin}/#/settings?tab=notifications`;
  return {
    to: summary.email,
    idempotencyKey: 'daily-summary/' + createHash('sha256').update(summary.day + '/' + summary.user_id).digest('hex'),
    subject: 'Daily Workspace · Daily email summary',
    text: rows.map(r => r.name + '\n' + r.url).join('\n\n') + '\n\nNotification settings: ' + settings,
    html: `<h1>Daily Workspace summary</h1><ul>${rows.map(r => `<li><a href="${esc(r.url)}">${esc(r.name)}</a></li>`).join('')}</ul><p><a href="${esc(settings)}">Notification settings</a></p>`,
  };
}

function authorized(header, secret) {
  if (!secret || typeof header !== 'string') return false;
  const received = Buffer.from(header);
  const expected = Buffer.from('Bearer ' + secret);
  return received.length === expected.length && timingSafeEqual(received, expected);
}

export const maxDuration = 60;

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') return res.status(405).json({ error: 'Use GET.' });
  if (!authorized(req.headers.authorization, process.env.CRON_SECRET)) return res.status(401).json({ error: 'Unauthorized.' });
  const env = process.env;
  const cfg = emailConfig(env);
  const origin = appUrl(env);
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!cfg.ok || !origin || !env.SUPABASE_URL || !key) return res.status(503).json({ error: 'Daily summary is not configured.' });
  if (env.DAILY_EMAIL_SUMMARY_LIVE !== 'true') return res.status(503).json({ error: 'Daily summary sending is disabled.' });

  let sent = 0;
  let failed = 0;
  const stop = Date.now() + 40000;
  try {
    while (Date.now() < stop) {
      const response = await fetch(env.SUPABASE_URL.replace(/\/+$/, '') + '/rest/v1/rpc/team_summary_claim', {
        method: 'POST', signal: AbortSignal.timeout(5000),
        headers: { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
        body: '{}',
      });
      if (!response.ok) throw new Error('Could not claim a daily summary.');
      const summary = await response.json();
      if (!summary) break;
      const result = await sendEmail(cfg, summaryMessage(summary, origin), fetch);
      if (result.ok) sent += 1;
      else failed += 1;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  } catch {
    return res.status(502).json({ sent, failed, error: 'Daily summary processing stopped.' });
  }
  return res.status(failed ? 502 : 200).json({ sent, failed });
}
