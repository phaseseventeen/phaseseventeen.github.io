// Small helpers shared by the lead Worker.

export const BANDS = ['Tools without a plan', 'Pockets of value', 'Implementation is working'];
export const AREAS = ['Ownership', 'Workflows', 'Adoption', 'Value', 'None'];
export const MAX_LEN = 500;

const EMAIL_RE = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[A-Za-z]{2,}$/;

// Public email providers: the domain says nothing about the company.
const FREE_MAIL = new Set([
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'hotmail.co.uk', 'live.com', 'live.co.uk',
  'msn.com', 'yahoo.com', 'yahoo.co.uk', 'icloud.com', 'me.com', 'mac.com', 'aol.com', 'proton.me',
  'protonmail.com', 'btinternet.com', 'sky.com', 'virginmedia.com', 'gmx.com', 'gmx.co.uk', 'zoho.com', 'zohomail.eu'
]);

export function bandFor(score) {
  return score <= 8 ? BANDS[0] : score <= 16 ? BANDS[1] : BANDS[2];
}

export function clean(v) {
  return typeof v === 'string' ? v.replace(/[\u0000-\u001F\u007F]/g, ' ').trim() : '';
}

// Validate a POST /lead body. Returns {ok:true, lead} or {ok:false, error}.
export function validateLead(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'Invalid request.' };
  for (const [k, v] of Object.entries(body)) {
    // Turnstile tokens run to about 2,000 characters; they are checked by Cloudflare, not here.
    if (k === 'turnstileToken') continue;
    if (typeof v === 'string' && v.length > MAX_LEN) return { ok: false, error: `Field ${k} is too long.` };
  }
  const source = body.source === 'contact' ? 'contact' : body.source === 'scorecard' ? 'scorecard' : null;
  if (!source) return { ok: false, error: 'Unknown source.' };

  const email = clean(body.email).toLowerCase();
  if (!EMAIL_RE.test(email)) return { ok: false, error: 'Please enter a valid email address.' };

  const lead = {
    source,
    email,
    name: clean(body.name),
    company: clean(body.company),
    role: clean(body.role),
  };

  if (source === 'scorecard') {
    const score = Number(body.score);
    if (!Number.isInteger(score) || score < 0 || score > 24) return { ok: false, error: 'Invalid score.' };
    const band = clean(body.band);
    if (!BANDS.includes(band) || band !== bandFor(score)) return { ok: false, error: 'Invalid band.' };
    const area = clean(body.area);
    if (!AREAS.includes(area)) return { ok: false, error: 'Invalid area.' };
    Object.assign(lead, { score, band, area });
  } else {
    lead.message = clean(body.message);
  }
  return { ok: true, lead };
}

export function firstName(name, email) {
  const n = clean(name).split(/\s+/)[0];
  if (n) return n.charAt(0).toUpperCase() + n.slice(1);
  return '';
}

export function companyFor(lead) {
  if (lead.company) return lead.company;
  const domain = lead.email.split('@')[1];
  if (domain && !FREE_MAIL.has(domain)) return domain;
  return lead.name || lead.email;
}

export function domainUrl(email) {
  const domain = email.split('@')[1];
  return domain && !FREE_MAIL.has(domain) ? `https://${domain}` : null;
}

// England and Wales bank holidays, used for "2 working days".
const BANK_HOLIDAYS = new Set([
  '2026-01-01', '2026-04-03', '2026-04-06', '2026-05-04', '2026-05-25', '2026-08-31', '2026-12-25', '2026-12-28',
  '2027-01-01', '2027-03-26', '2027-03-29', '2027-05-03', '2027-05-31', '2027-08-30', '2027-12-27', '2027-12-28',
]);

// Today's date in London as YYYY-MM-DD.
export function londonDate(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

export function addWorkingDays(isoDate, days) {
  const d = new Date(isoDate + 'T12:00:00Z');
  let left = days;
  while (left > 0) {
    d.setUTCDate(d.getUTCDate() + 1);
    const iso = d.toISOString().slice(0, 10);
    const dow = d.getUTCDay();
    if (dow !== 0 && dow !== 6 && !BANK_HOLIDAYS.has(iso)) left--;
  }
  return d.toISOString().slice(0, 10);
}

export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
