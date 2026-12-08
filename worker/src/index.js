// Phase17 lead Worker.
//   POST /lead  - scorecard result emails (and a future contact form): log to Notion, then reply by email.
//   cron hourly - pick up new Zoho Calendar appointment bookings and log them to Notion.
import { validateLead, londonDate } from './util.js';
import { logLead, addUpdate } from './notion.js';
import { sendMail, listBookingEvents, setupZoho } from './zoho.js';
import { scorecardEmail } from './email.js';

const RATE_LIMIT = 5; // submissions per IP per hour
const MAX_BODY = 8192;

function cors(env, origin) {
  return origin && origin === env.ALLOWED_ORIGIN
    ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400', Vary: 'Origin' }
    : {};
}

function json(env, origin, status, body) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...cors(env, origin) } });
}

async function verifyTurnstile(env, token, ip) {
  if (!token || typeof token !== 'string' || token.length > 2048) return false;
  const form = new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: token });
  if (ip) form.set('remoteip', ip);
  const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: form });
  const data = await res.json().catch(() => ({}));
  return data.success === true;
}

// Fixed one-hour window per IP, counted in KV.
async function overRateLimit(env, ip) {
  if (!env.LEADS_KV || !ip) return false;
  const key = `rl:${ip}:${Math.floor(Date.now() / 3600000)}`;
  const n = parseInt((await env.LEADS_KV.get(key)) || '0', 10);
  if (n >= RATE_LIMIT) return true;
  await env.LEADS_KV.put(key, String(n + 1), { expirationTtl: 3700 });
  return false;
}

export async function handleLeadRequest(request, env) {
  const origin = request.headers.get('Origin');
  const url = new URL(request.url);
  if (url.pathname !== '/lead') return new Response('Not found', { status: 404 });
  if (origin !== env.ALLOWED_ORIGIN) return new Response('Forbidden', { status: 403 });
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(env, origin) });
  if (request.method !== 'POST') return json(env, origin, 405, { ok: false, error: 'Method not allowed.' });
  if (!(request.headers.get('Content-Type') || '').toLowerCase().startsWith('application/json')) {
    return json(env, origin, 415, { ok: false, error: 'Send JSON.' });
  }

  const raw = await request.text();
  if (raw.length > MAX_BODY) return json(env, origin, 413, { ok: false, error: 'Request too large.' });
  let body;
  try { body = JSON.parse(raw); } catch { return json(env, origin, 400, { ok: false, error: 'Invalid JSON.' }); }

  // Honeypot: people never fill it in. Answer as if it worked and create nothing.
  if (body && typeof body.website === 'string' && body.website.trim() !== '') return json(env, origin, 200, { ok: true });

  const ip = request.headers.get('CF-Connecting-IP') || '';
  if (await overRateLimit(env, ip)) return json(env, origin, 429, { ok: false, error: 'Too many submissions. Please try again later.' });
  if (!(await verifyTurnstile(env, body && body.turnstileToken, ip))) {
    return json(env, origin, 400, { ok: false, error: 'The spam check failed. Please try again.' });
  }

  const v = validateLead(body);
  if (!v.ok) return json(env, origin, 400, { ok: false, error: v.error });
  const lead = v.lead;
  const today = londonDate();
  lead.note = lead.source === 'scorecard'
    ? `Scorecard ${lead.score}/24, ${lead.band}, weakest: ${lead.area}, ${today}`
    : `Website enquiry, ${today}${lead.message ? `: ${lead.message}` : ''}`;

  // 1. Notion first. If this fails, tell the visitor, so nothing is lost silently.
  let logged;
  try {
    logged = await logLead(env, lead, today);
  } catch (err) {
    console.error('notion', err.message);
    return json(env, origin, 502, { ok: false, error: "Sorry, that didn't go through. Please email hello@phaseseventeen.com." });
  }

  // 2. Then the instant reply. A failure is logged in Notion and the visitor still sees success.
  if (lead.source === 'scorecard') {
    try {
      await sendMail(env, { to: lead.email, ...scorecardEmail(env, lead) });
    } catch (err) {
      console.error('zoho mail', err.message);
      try {
        await addUpdate(env, {
          clientId: logged.clientId, contactId: logged.contactId, date: today,
          heading: 'Auto-reply failed, send manually',
          summary: `The scorecard result email to ${lead.email} did not send. ${lead.note}`,
        });
      } catch (e) { console.error('notion update', e.message); }
    }
  }
  return json(env, origin, 200, { ok: true });
}

// Hourly: log new appointment bookings. Event IDs already handled are kept in KV for 120 days.
export async function syncBookings(env, now = new Date()) {
  if (!env.ZOHO_BOOKING_CALENDAR_UID) return { skipped: true };
  const events = await listBookingEvents(env, now);
  const match = (env.BOOKING_TITLE_MATCH || '').toLowerCase();
  const owners = new Set((env.OWNER_EMAILS || '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean));
  const firstRun = !(await env.LEADS_KV.get('bk:seeded'));
  let created = 0;

  for (const ev of events) {
    if (!ev || !ev.uid) continue;
    if (match && !(ev.title || '').toLowerCase().includes(match)) continue;
    const key = `bk:${ev.uid}`;
    if (await env.LEADS_KV.get(key)) continue;
    // First run: mark what is already in the calendar as seen, so old bookings are not logged twice.
    if (!firstRun) {
      const people = (ev.attendees || []).map((a) => ({ email: String(a.email || '').toLowerCase(), name: a.name || a.displayName || '' }))
        .filter((a) => a.email && !owners.has(a.email));
      const when = (ev.dateandtime && ev.dateandtime.start) || ev.start || '';
      for (const p of people) {
        const lead = { source: 'booking', email: p.email, name: p.name, company: '', role: '' };
        lead.note = `Call booked: ${ev.title || 'appointment'}, ${when}`;
        await logLead(env, lead, londonDate(now));
        created++;
      }
    }
    await env.LEADS_KV.put(key, '1', { expirationTtl: 120 * 86400 });
  }
  if (firstRun) await env.LEADS_KV.put('bk:seeded', new Date().toISOString());
  return { created, firstRun };
}

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname === '/zoho-setup' && request.method === 'GET') {
      const out = await setupZoho(env).catch((err) => ({ ok: false, error: err.message }));
      return new Response(JSON.stringify(out, null, 2), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
    }
    return handleLeadRequest(request, env);
  },
  scheduled(event, env, ctx) {
    ctx.waitUntil(syncBookings(env).catch((err) => console.error('booking sync', err.message)));
  },
};
