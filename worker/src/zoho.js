// Zoho OAuth (EU data centre), Mail send and Calendar read.

// Swap the refresh token for an access token. The token is cached in KV for 50 minutes,
// which keeps well inside Zoho's limits on how often a refresh token may be used.
export async function zohoAccessToken(env) {
  const cached = env.LEADS_KV ? await env.LEADS_KV.get('zoho:access_token') : null;
  if (cached) return cached;
  const params = new URLSearchParams({
    refresh_token: env.ZOHO_REFRESH_TOKEN,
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

export async function sendMail(env, { to, subject, html }) {
  const token = await zohoAccessToken(env);
  const res = await fetch(`${env.ZOHO_MAIL_HOST}/api/accounts/${env.ZOHO_ACCOUNT_ID}/messages`, {
    method: 'POST',
    headers: { Authorization: `Zoho-oauthtoken ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ fromAddress: env.FROM_ADDRESS, toAddress: to, subject, content: html, mailFormat: 'html', askReceipt: 'no' }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Zoho Mail send failed: ${res.status} ${body.slice(0, 300)}`);
  }
}

const ymd = (d) => d.toISOString().slice(0, 10).replace(/-/g, '');

// Events in the booking calendar from yesterday to 30 days ahead (Zoho allows 31 at most).
export async function listBookingEvents(env, now = new Date()) {
  const token = await zohoAccessToken(env);
  const start = new Date(now.getTime() - 86400000);
  const end = new Date(now.getTime() + 30 * 86400000);
  const range = encodeURIComponent(JSON.stringify({ start: ymd(start), end: ymd(end) }));
  const url = `${env.ZOHO_CALENDAR_HOST}/api/v1/calendars/${encodeURIComponent(env.ZOHO_BOOKING_CALENDAR_UID)}/events?range=${range}`;
  const res = await fetch(url, { headers: { Authorization: `Zoho-oauthtoken ${token}` } });
  if (!res.ok) throw new Error(`Zoho Calendar list failed: ${res.status} ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  return Array.isArray(data.events) ? data.events : [];
}
