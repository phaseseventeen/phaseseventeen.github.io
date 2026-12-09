// Zoho OAuth (EU data centre), Mail send and Calendar read.

// The refresh token comes from the ZOHO_REFRESH_TOKEN secret if set, otherwise from KV,
// where setupZoho() stores it after a one-off swap of a self-client grant code.
async function refreshToken(env) {
  if (env.ZOHO_REFRESH_TOKEN) return env.ZOHO_REFRESH_TOKEN;
  return env.LEADS_KV ? await env.LEADS_KV.get('zoho:refresh_token') : null;
}

// Swap the refresh token for an access token. The token is cached in KV for 50 minutes,
// which keeps well inside Zoho's limits on how often a refresh token may be used.
export async function zohoAccessToken(env) {
  const cached = env.LEADS_KV ? await env.LEADS_KV.get('zoho:access_token') : null;
  if (cached) return cached;
  const refresh = await refreshToken(env);
  if (!refresh) throw new Error('Zoho is not set up yet: no refresh token.');
  const params = new URLSearchParams({
    refresh_token: refresh,
    client_id: env.ZOHO_CLIENT_ID,
    client_secret: env.ZOHO_CLIENT_SECRET,
    grant_type: 'refresh_token',
  });
  const res = await fetch(`${env.ZOHO_ACCOUNTS_HOST}/oauth/v2/token`, { method: 'POST', body: params });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) throw new Error(`Zoho token refresh failed: ${res.status} ${data.error || ''}`);
  if (env.LEADS_KV) await env.LEADS_KV.put('zoho:access_token', data.access_token, { expirationTtl: 3000 });
  return data.access_token;
}

// The Zoho Mail account id: the ZOHO_ACCOUNT_ID secret if set, otherwise looked up once
// (the account that owns FROM_ADDRESS) and kept in KV.
export async function zohoAccountId(env, token) {
  if (env.ZOHO_ACCOUNT_ID) return env.ZOHO_ACCOUNT_ID;
  const cached = env.LEADS_KV ? await env.LEADS_KV.get('zoho:account_id') : null;
  if (cached) return cached;
  token = token || (await zohoAccessToken(env));
  const res = await fetch(`${env.ZOHO_MAIL_HOST}/api/accounts`, { headers: { Authorization: `Zoho-oauthtoken ${token}`, Accept: 'application/json' } });
  if (!res.ok) throw new Error(`Zoho Mail accounts lookup failed: ${res.status}`);
  const data = await res.json().catch(() => ({}));
  const accounts = Array.isArray(data.data) ? data.data : [];
  const from = String(env.FROM_ADDRESS || '').toLowerCase();
  const owns = (a) => [a.primaryEmailAddress, a.mailboxAddress, a.incomingUserName, ...(a.emailAddress || []).map((e) => e && e.mailId)]
    .some((x) => String(x || '').toLowerCase() === from);
  const acct = accounts.find(owns) || accounts[0];
  if (!acct || !acct.accountId) throw new Error('No Zoho Mail account found.');
  const id = String(acct.accountId);
  if (env.LEADS_KV) await env.LEADS_KV.put('zoho:account_id', id);
  return id;
}

// One-off setup, run by visiting /zoho-setup once ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET and
// ZOHO_GRANT_CODE are saved. Swaps the grant code for a refresh token (kept in KV), finds the
// Mail account id and lists calendar names and ids. Once set up, it reveals nothing further.
export async function setupZoho(env) {
  if (await refreshToken(env)) return { ok: true, alreadySetUp: true };
  if (!env.ZOHO_GRANT_CODE || !env.ZOHO_CLIENT_ID || !env.ZOHO_CLIENT_SECRET) {
    return { ok: false, error: 'Save ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET and ZOHO_GRANT_CODE as secrets first.' };
  }
  const params = new URLSearchParams({
    code: env.ZOHO_GRANT_CODE,
    client_id: env.ZOHO_CLIENT_ID,
    client_secret: env.ZOHO_CLIENT_SECRET,
    grant_type: 'authorization_code',
  });
  const res = await fetch(`${env.ZOHO_ACCOUNTS_HOST}/oauth/v2/token`, { method: 'POST', body: params });
  const data = await res.json().catch(() => ({}));
  if (!data.refresh_token) {
    return { ok: false, error: `Zoho did not return a refresh token (${data.error || res.status}). Grant codes last a few minutes: generate a new one, save it as ZOHO_GRANT_CODE and try again.` };
  }
  await env.LEADS_KV.put('zoho:refresh_token', data.refresh_token);
  if (data.access_token) await env.LEADS_KV.put('zoho:access_token', data.access_token, { expirationTtl: 3000 });
  const out = { ok: true, refreshTokenSaved: true };
  try { out.mailAccountFound = !!(await zohoAccountId(env, data.access_token)); } catch (e) { out.mailAccountError = e.message; }
  try {
    const cr = await fetch(`${env.ZOHO_CALENDAR_HOST}/api/v1/calendars`, { headers: { Authorization: `Zoho-oauthtoken ${data.access_token}` } });
    const cd = await cr.json().catch(() => ({}));
    out.calendars = (cd.calendars || []).map((c) => ({ name: c.name, uid: c.uid }));
  } catch (e) { out.calendarError = e.message; }
  return out;
}

export async function sendMail(env, { to, subject, html, from }) {
  const token = await zohoAccessToken(env);
  const accountId = await zohoAccountId(env, token);
  const res = await fetch(`${env.ZOHO_MAIL_HOST}/api/accounts/${accountId}/messages`, {
    method: 'POST',
    headers: { Authorization: `Zoho-oauthtoken ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ fromAddress: from || env.SENDER_ADDRESS || env.FROM_ADDRESS, toAddress: to, subject, content: html, mailFormat: 'html', askReceipt: 'no' }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Zoho Mail send failed: ${res.status} ${body.slice(0, 300)}`);
  }
}

const ymd = (d) => d.toISOString().slice(0, 10).replace(/-/g, '');

// ZOHO_BOOKING_CALENDAR_UID may be a calendar uid, or "default" to use the account's
// default calendar (looked up once and kept in KV).
export async function bookingCalendarUid(env, token) {
  const v = env.ZOHO_BOOKING_CALENDAR_UID;
  if (v !== 'default') return v;
  const cached = env.LEADS_KV ? await env.LEADS_KV.get('zoho:calendar_uid') : null;
  if (cached) return cached;
  const res = await fetch(`${env.ZOHO_CALENDAR_HOST}/api/v1/calendars`, { headers: { Authorization: `Zoho-oauthtoken ${token}` } });
  if (!res.ok) throw new Error(`Zoho Calendar list failed: ${res.status}`);
  const cals = ((await res.json().catch(() => ({}))).calendars) || [];
  const cal = cals.find((c) => c.isdefault === true || c.isdefault === 'true') || (cals.length === 1 ? cals[0] : null);
  if (!cal || !cal.uid) throw new Error('No default Zoho calendar found; set ZOHO_BOOKING_CALENDAR_UID to a calendar uid.');
  if (env.LEADS_KV) await env.LEADS_KV.put('zoho:calendar_uid', cal.uid);
  return cal.uid;
}

// Events in the booking calendar from yesterday to 30 days ahead (Zoho allows 31 at most).
export async function listBookingEvents(env, now = new Date()) {
  const token = await zohoAccessToken(env);
  const start = new Date(now.getTime() - 86400000);
  const end = new Date(now.getTime() + 30 * 86400000);
  const range = encodeURIComponent(JSON.stringify({ start: ymd(start), end: ymd(end) }));
  const uid = await bookingCalendarUid(env, token);
  const url = `${env.ZOHO_CALENDAR_HOST}/api/v1/calendars/${encodeURIComponent(uid)}/events?range=${range}`;
  const res = await fetch(url, { headers: { Authorization: `Zoho-oauthtoken ${token}` } });
  if (!res.ok) throw new Error(`Zoho Calendar list failed: ${res.status} ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  return Array.isArray(data.events) ? data.events : [];
}

// One event in full. The list leaves out the booker: only the details carry the
// booker as an attendee and the "Booked by" description.
export async function getBookingEvent(env, ev) {
  const token = await zohoAccessToken(env);
  const cal = ev.caluid || (await bookingCalendarUid(env, token));
  const url = `${env.ZOHO_CALENDAR_HOST}/api/v1/calendars/${encodeURIComponent(cal)}/events/${encodeURIComponent(ev.uid)}`;
  const res = await fetch(url, { headers: { Authorization: `Zoho-oauthtoken ${token}` } });
  if (!res.ok) throw new Error(`Zoho Calendar event failed: ${res.status} ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  return (Array.isArray(data.events) && data.events[0]) || ev;
}
