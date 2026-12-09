// Call bookings from the Zoho Calendar booking page into the Notion CRM (brief section 11).
// Runs on the cron trigger every 15 minutes, 07:00-21:00 UK time.
import { londonDate } from './util.js';
import { logBooking, logReschedule, logCancellation } from './notion.js';
import { listBookingEvents, getBookingEvent, sendMail } from './zoho.js';

const BK_PREFIX = 'bks:'; // per-event state: { version, start, whenText, email, contactId, clientId, dealId, updateId }
const BK_ACTIVE = 'bks:active'; // uids of logged bookings whose call is still ahead, for spotting cancellations
const BK_SEEDED = 'bks:seeded';
const BK_FAILS = 'bksfail:';
const BK_EMAIL = 'bksemail:'; // email -> uid of that person's latest logged booking
const REBOOK_WINDOW = 14 * 86400000; // a new booking this soon after a cancellation counts as a reschedule
const BK_TTL = 120 * 86400;

// Is the cron run inside 07:00-21:00 London time? (Cron runs in UTC, so it is scheduled
// 06:00-21:59 UTC and this trims it to UK hours in both GMT and BST.)
export function inBookingHours(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  const h = Number(parts.find((p) => p.type === 'hour').value);
  const m = Number(parts.find((p) => p.type === 'minute').value);
  return (h >= 7 && h < 21) || (h === 21 && m < 15);
}

// Zoho gives times as ICS strings: 20261211T143000Z or 20261211T143000+0000.
export function parseIcsTime(s) {
  const m = String(s || '').match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z|[+-]\d{4})?$/);
  if (!m) return null;
  const [, y, mo, d, h, mi, se, z] = m;
  let ms = Date.UTC(+y, +mo - 1, +d, +h, +mi, +se);
  if (z && z !== 'Z') {
    const sign = z[0] === '-' ? -1 : 1;
    ms -= sign * (Number(z.slice(1, 3)) * 60 + Number(z.slice(3, 5))) * 60000;
  }
  return new Date(ms);
}

export function whenTextFor(date) {
  const f = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London', weekday: 'short', day: 'numeric', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date);
  const g = (t) => f.find((p) => p.type === t)?.value || '';
  return `${g('weekday')} ${g('day')} ${g('month')} ${g('year')}, ${g('hour')}:${g('minute')}`;
}

// Only events made by the booking page count. The marker is set by BOOKING_MARKER
// (see README): "field:etype=SLOT_BOOKING" (the live setting: Zoho marks booking-page events
// with etype SLOT_BOOKING), "field:<name>" needs that field set, "title:<text>" matches the title start.
export function isBookingEvent(ev, env) {
  const marker = String(env.BOOKING_MARKER || '').trim();
  if (!marker) return false; // no marker, no bookings: never log ordinary events
  const i = marker.indexOf(':');
  const kind = marker.slice(0, i).toLowerCase();
  const value = marker.slice(i + 1).trim();
  if (kind === 'title') return String(ev.title || '').trim().toLowerCase().startsWith(value.toLowerCase());
  if (kind === 'field') {
    const [path, want] = value.split('=').map((x) => x && x.trim());
    const v = path.split('.').reduce((o, k) => (o == null ? o : o[k]), ev);
    if (want !== undefined) return String(v ?? '') === want;
    return v !== undefined && v !== null && v !== '' && v !== false;
  }
  return false;
}

// Treat a booking as cancelled if Zoho marks it so, as well as when it disappears.
function isCancelledEvent(ev) {
  const s = String(ev.status || ev.eventstatus || '').toLowerCase();
  return s === 'cancelled' || s === 'canceled' || ev.isdeleted === true;
}

function owners(env) {
  return new Set(String(env.OWNER_EMAILS || '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean));
}

// The booker and their answers, from the event details. The booker is the attendee who
// is not Charles. Zoho's description reads "Booked by\n[name]\n[email]", followed by any
// answers to booking-form questions, one "Question: answer" per line.
export function bookingFromEvent(ev, env) {
  const own = owners(env);
  const person = (ev.attendees || [])
    .map((a) => ({ email: String(a.email || '').trim().toLowerCase(), name: String(a.dName || a.name || a.displayName || '').trim() }))
    .find((a) => a.email && !own.has(a.email));
  if (!person) return null;
  const start = parseIcsTime(ev.dateandtime?.start || ev.start);
  if (!start) return null;
  const desc = String(ev.description || '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').trim();
  const lines = desc.split('\n').map((l) => l.trim()).filter(Boolean);
  const by = lines.findIndex((l) => /^booked by$/i.test(l));
  const descName = by >= 0 && lines[by + 1] && !lines[by + 1].includes('@') ? lines[by + 1] : '';
  const titleName = String(ev.title || '').split(/\s+-\s+/)[0].trim();
  const field = (re) => {
    const line = lines.find((l) => l.includes(':') && re.test(l.slice(0, l.indexOf(':'))));
    return line ? line.slice(line.indexOf(':') + 1).trim() : '';
  };
  const answers = lines.filter((l, i) => !(by >= 0 && i >= by && i <= by + 2)).join('\n');
  return {
    uid: ev.uid,
    version: String(ev.etag || ev.lastmodifiedtime || ''),
    link: /^https:\/\//.test(String(ev.viewEventURL || '')) ? ev.viewEventURL : null,
    email: person.email,
    name: person.name || descName || field(/^\s*name\s*$/i) || (titleName.includes('@') ? '' : titleName),
    company: field(/company|organi[sz]ation|business/i),
    role: field(/role|job title|position/i),
    answers: (answers || 'Booked through the booking page. The form asks only for name and email.').slice(0, 1900),
    start: start.getTime(),
    date: start.toISOString(),
    whenText: whenTextFor(start),
  };
}

async function readJson(kv, key) {
  const v = await kv.get(key);
  if (!v) return null;
  try { return JSON.parse(v); } catch { return null; }
}

// One failure: count it; at the third run in a row, tell Charles once.
async function noteFailure(env, uid, email, err) {
  console.error('booking sync', uid, err.message);
  const n = Number((await env.LEADS_KV.get(BK_FAILS + uid)) || 0) + 1;
  await env.LEADS_KV.put(BK_FAILS + uid, String(n), { expirationTtl: 7 * 86400 });
  if (n === 3) {
    await sendMail(env, {
      from: env.FROM_ADDRESS,
      to: env.FROM_ADDRESS,
      subject: `Booking sync failed for ${email || uid}`,
      html: `<p>Booking sync failed for ${email || uid} three runs in a row. It will keep retrying.</p><p>Last error: ${String(err.message).replace(/[<>&]/g, '')}</p>`,
    }).catch((e) => console.error('alert email', e.message));
  }
}

export async function syncBookings(env, now = new Date(), { force = false } = {}) {
  if (!env.ZOHO_BOOKING_CALENDAR_UID) return { skipped: 'no calendar' };
  if (!force && !inBookingHours(now)) return { skipped: 'outside hours' };
  const kv = env.LEADS_KV;
  const events = await listBookingEvents(env, now);
  const today = londonDate(now);
  const firstRun = !(await kv.get(BK_SEEDED));
  const active = (await readJson(kv, BK_ACTIVE)) || {};
  const seen = new Set();
  const out = { firstRun, created: 0, rescheduled: 0, cancelled: 0, skipped: 0, failed: 0, ignored: 0 };

  for (const ev of events) {
    if (!ev || !ev.uid) continue;
    if (!isBookingEvent(ev, env)) { out.ignored++; continue; }
    seen.add(ev.uid);
    const key = BK_PREFIX + ev.uid;
    const state = await readJson(kv, key);
    const version = String(ev.etag || ev.lastmodifiedtime || '');
    if (state && state.version === version) { out.skipped++; continue; }
    let b;
    try {
      b = bookingFromEvent(await getBookingEvent(env, ev), env);
    } catch (err) {
      out.failed++;
      await noteFailure(env, ev.uid, state?.email, err);
      continue;
    }
    if (!b) { out.ignored++; continue; }

    // First run: remember what is already booked, without logging it.
    if (firstRun) {
      if (!state) await kv.put(key, JSON.stringify({ version: b.version, start: b.start, whenText: b.whenText, email: b.email, seeded: true }), { expirationTtl: BK_TTL });
      continue;
    }

    try {
      if (!state) {
        if (isCancelledEvent(ev)) { out.ignored++; continue; }
        // Bookers can't move a booking in Zoho: they cancel and book again, or just book again.
        // So a new booking from someone whose last booking is still ahead, or was cancelled
        // in the last two weeks, is a reschedule of that booking, not a new one.
        const prevUid = await kv.get(BK_EMAIL + b.email);
        const prev = prevUid && prevUid !== b.uid ? await readJson(kv, BK_PREFIX + prevUid) : null;
        const isRebook = prev && !prev.seeded && !prev.superseded && prev.updateId &&
          ((!prev.cancelled && prev.start > now.getTime()) || (prev.cancelled && now.getTime() - (prev.cancelledAt || 0) < REBOOK_WINDOW));
        if (isRebook) {
          await logReschedule(env, prev, b, { afterCancel: !!prev.cancelled });
          const { contactId, clientId, dealId, updateId } = prev;
          await kv.put(key, JSON.stringify({ version: b.version, start: b.start, whenText: b.whenText, email: b.email, contactId, clientId, dealId, updateId, rescheduledFrom: prevUid }), { expirationTtl: BK_TTL });
          await kv.put(BK_PREFIX + prevUid, JSON.stringify({ ...prev, superseded: true }), { expirationTtl: BK_TTL });
          delete active[prevUid];
          out.rescheduled++;
        } else {
          const ids = await logBooking(env, b, today);
          await kv.put(key, JSON.stringify({ version: b.version, start: b.start, whenText: b.whenText, email: b.email, ...ids }), { expirationTtl: BK_TTL });
          out.created++;
        }
        await kv.put(BK_EMAIL + b.email, b.uid, { expirationTtl: BK_TTL });
        if (b.start > now.getTime()) active[b.uid] = b.start;
      } else if (state.seeded) {
        await kv.put(key, JSON.stringify({ ...state, version: b.version }), { expirationTtl: BK_TTL });
        out.skipped++;
      } else if (isCancelledEvent(ev)) {
        if (!state.cancelled) await logCancellation(env, state, today);
        await kv.put(key, JSON.stringify({ ...state, version: b.version, cancelled: true, cancelledAt: now.getTime() }), { expirationTtl: BK_TTL });
        delete active[b.uid];
        out.cancelled++;
      } else if (b.start !== state.start) {
        await logReschedule(env, state, b);
        await kv.put(key, JSON.stringify({ ...state, version: b.version, start: b.start, whenText: b.whenText }), { expirationTtl: BK_TTL });
        if (b.start > now.getTime()) active[b.uid] = b.start; else delete active[b.uid];
        out.rescheduled++;
      } else {
        // Changed, but not the time (a note or the title): nothing to log.
        await kv.put(key, JSON.stringify({ ...state, version: b.version }), { expirationTtl: BK_TTL });
        out.skipped++;
      }
      await kv.delete(BK_FAILS + b.uid);
    } catch (err) {
      out.failed++;
      await noteFailure(env, b.uid, b.email, err);
    }
  }

  // A logged booking still ahead of us that has vanished from the calendar was cancelled.
  if (!firstRun) {
    for (const [uid, start] of Object.entries(active)) {
      if (seen.has(uid)) continue;
      if (start <= now.getTime()) { delete active[uid]; continue; }
      const state = await readJson(kv, BK_PREFIX + uid);
      if (!state || state.cancelled || state.superseded) { delete active[uid]; continue; }
      try {
        await logCancellation(env, state, today);
        await kv.put(BK_PREFIX + uid, JSON.stringify({ ...state, cancelled: true, cancelledAt: now.getTime() }), { expirationTtl: BK_TTL });
        delete active[uid];
        out.cancelled++;
        await kv.delete(BK_FAILS + uid);
      } catch (err) {
        out.failed++;
        await noteFailure(env, uid, state.email, err);
      }
    }
  }
  await kv.put(BK_ACTIVE, JSON.stringify(active));
  if (firstRun) await kv.put(BK_SEEDED, new Date().toISOString());
  return out;
}
