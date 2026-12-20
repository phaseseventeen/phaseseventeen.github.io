// Offline tests for the lead Worker. Notion, Zoho and Turnstile are mocked in memory.
// Run: node test/run-tests.mjs
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { syncBookings, inBookingHours, parseIcsTime, whenTextFor } from '../src/bookings.js';
import { addWorkingDays, bandFor, scoreAnswers, escapeHtml } from '../src/util.js';
import { AREA_ADVICE } from '../src/email.js';
import { readFileSync } from 'node:fs';

const ORIGIN = 'https://phaseseventeen.com';
let db, sent, mailFails, calendarEvents, counter;

function reset() {
  db = { contacts: [], clients: [], deals: [], updates: [] };
  sent = []; mailFails = false; calendarEvents = []; counter = 0;
}

const DS = {
  'c-contacts': 'contacts', 'c-clients': 'clients', 'c-deals': 'deals', 'c-updates': 'updates',
};
const env = {
  ALLOWED_ORIGIN: ORIGIN, FROM_ADDRESS: 'hello@phaseseventeen.com', SENDER_ADDRESS: 'cnasomogiafo@phaseseventeen.com', SITE_URL: 'https://phaseseventeen.com',
  SHORTLIST_URL: 'https://phaseseventeen.com/assets/resources/Phase17-Three-Workflow-Shortlist.pdf',
  BOOKING_URL: 'https://phaseseventeen.com/book',
  NOTION_CONTACTS_DS: 'c-contacts', NOTION_CLIENTS_DS: 'c-clients', NOTION_DEALS_DS: 'c-deals', NOTION_UPDATES_DS: 'c-updates',
  ZOHO_ACCOUNTS_HOST: 'https://accounts.zoho.eu', ZOHO_MAIL_HOST: 'https://mail.zoho.eu', ZOHO_CALENDAR_HOST: 'https://calendar.zoho.eu',
  ZOHO_BOOKING_CALENDAR_UID: 'cal-1', BOOKING_MARKER: 'field:etype=SLOT_BOOKING', OWNER_EMAILS: 'hello@phaseseventeen.com',
  NOTION_TOKEN: 't', ZOHO_CLIENT_ID: 'i', ZOHO_CLIENT_SECRET: 's', ZOHO_REFRESH_TOKEN: 'r', ZOHO_ACCOUNT_ID: '42', TURNSTILE_SECRET: 'x',
};
function makeKV() {
  const m = new Map();
  return { get: async (k) => (m.has(k) ? m.get(k) : null), put: async (k, v) => { m.set(k, v); }, delete: async (k) => { m.delete(k); }, _m: m };
}

const txt = (p) => (p?.rich_text || p?.title || []).map((t) => t.text.content).join('');

globalThis.fetch = async (url, init = {}) => {
  url = String(url);
  const body = init.body && typeof init.body === 'string' ? JSON.parse(init.body) : null;
  const ok = (data) => new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });

  if (url.includes('turnstile/v0/siteverify')) return ok({ success: init.body.get('response').startsWith('good') });
  if (url.endsWith('/oauth/v2/token')) {
    if (init.body.get('grant_type') === 'authorization_code') {
      return init.body.get('code') === 'good-code' ? ok({ access_token: 'zoho-token', refresh_token: 'new-refresh' }) : ok({ error: 'invalid_code' });
    }
    return ok({ access_token: 'zoho-token' });
  }
  if (url === 'https://mail.zoho.eu/api/accounts') {
    return ok({ data: [{ accountId: '7', primaryEmailAddress: 'other@x.com' }, { accountId: '42', primaryEmailAddress: 'hello@phaseseventeen.com' }] });
  }
  if (url === 'https://calendar.zoho.eu/api/v1/calendars') return ok({ calendars: [{ name: 'Other', uid: 'cal-9', isdefault: false }, { name: 'Bookings', uid: 'cal-1', isdefault: true }] });
  if (url.startsWith('https://mail.zoho.eu/api/accounts/42/messages')) {
    if (mailFails) return new Response('{"status":{"code":500}}', { status: 500 });
    sent.push(body); return ok({ status: { code: 200 } });
  }
  let cm = url.match(/^https:\/\/calendar\.zoho\.eu\/api\/v1\/calendars\/cal-1\/events\/([^?]+)$/);
  if (cm) {
    const e = calendarEvents.find((x) => x.uid === decodeURIComponent(cm[1]));
    return e ? ok({ events: [{ ...e, ...(e._details || {}) }] }) : new Response('{}', { status: 404 });
  }
  if (url.startsWith('https://calendar.zoho.eu/api/v1/calendars/cal-1/events')) {
    // Like Zoho, the list leaves out the booker and the description.
    return ok({ events: calendarEvents.map(({ _details, description, ...e }) => ({ ...e, attendees: [{ email: 'hello@phaseseventeen.com' }] })) });
  }

  const m = url.match(/^https:\/\/api\.notion\.com\/v1\/(.*)$/);
  if (m) {
    const path = m[1];
    let q = path.match(/^data_sources\/(.+)\/query$/);
    if (q) {
      const table = db[DS[q[1]]];
      const match = (p, f) => {
        if (f.and) return f.and.every((g) => match(p, g));
        if (f.or) return f.or.some((g) => match(p, g));
        const prop = p.properties[f.property];
        if (f.email) return prop?.email === f.email.equals;
        if (f.title) return txt(prop) === f.title.equals;
        if (f.select) return prop?.select?.name === f.select.equals;
        if (f.url) return prop?.url === f.url.equals;
        if (f.relation) return (prop?.relation || []).some((r) => r.id === f.relation.contains);
        return false;
      };
      const hits = table.filter((p) => match(p, body.filter));
      return ok({ results: hits.slice(0, 1) });
    }
    if (path === 'pages' && init.method === 'POST') {
      const page = { id: `page-${++counter}`, properties: body.properties };
      db[DS[body.parent.data_source_id]].push(page);
      return ok(page);
    }
    q = path.match(/^pages\/(.+)$/);
    if (q && init.method === 'GET') {
      for (const t of Object.values(db)) for (const p of t) if (p.id === q[1]) return ok(p);
    }
    if (q && init.method === 'PATCH') {
      for (const t of Object.values(db)) for (const p of t) if (p.id === q[1]) Object.assign(p.properties, body.properties);
      return ok({ id: q[1] });
    }
  }
  throw new Error('Unmocked fetch: ' + url);
};

// Most tests describe a submission by score, band and weakest area. Turn that into twelve
// answers that produce it, as the page now sends answers and the Worker scores them.
function answersFor(score, band, area) {
  if (!Number.isInteger(score) || bandFor(score) !== band) return undefined;
  const per = (t) => [Math.min(2, t), Math.min(2, Math.max(0, t - 2)), Math.max(0, t - 4)];
  for (let i = 0; i < 7 ** 4; i++) {
    const subs = [i % 7, Math.floor(i / 7) % 7, Math.floor(i / 49) % 7, Math.floor(i / 343)];
    const a = subs.flatMap(per);
    const r = scoreAnswers(a);
    if (r.score === score && r.area === area) return a;
  }
  return undefined;
}

function post(data, { origin = ORIGIN, ip = '1.1.1.1' } = {}) {
  if (data.source === 'scorecard' && !('answers' in data)) {
    const a = answersFor(data.score, data.band, data.area);
    if (a) data = { ...data, answers: a };
  }
  return worker.fetch(new Request('https://phase17-lead.example.workers.dev/lead', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, 'CF-Connecting-IP': ip },
    body: JSON.stringify(data),
  }), env);
}

const base = { source: 'scorecard', turnstileToken: 'good', website: '' };
let passed = 0;
async function test(name, fn) {
  reset(); env.LEADS_KV = makeKV();
  await fn(); passed++; console.log('ok -', name);
}

await test('scoring twelve answers gives the new band and weakest area', async () => {
  // Your time 6, Winning work 4, Repeat work 2, Know-how 5 = 17
  let r = scoreAnswers([2, 2, 2, 2, 1, 1, 1, 1, 0, 2, 2, 1]);
  assert.deepEqual([r.score, r.band, r.area], [17, 'Ready to grow', 'Repeat work']);
  r = scoreAnswers([0, 1, 0, 1, 1, 1, 1, 1, 1, 1, 0, 1]);
  assert.deepEqual([r.score, r.band, r.area], [9, 'It waits on you in places', 'Your time']);
  r = scoreAnswers([1, 0, 1, 0, 0, 0, 1, 1, 0, 1, 1, 0]);
  assert.deepEqual([r.score, r.band, r.area], [6, 'Everything runs through you', 'Winning work']);
  r = scoreAnswers([2, 2, 1, 2, 2, 1, 2, 2, 1, 2, 2, 1]);
  assert.deepEqual([r.score, r.band, r.area], [20, 'Ready to grow', 'None']);
});

await test('working days skip weekends and bank holidays', async () => {
  assert.equal(addWorkingDays('2026-12-08', 2), '2026-12-10');
  assert.equal(addWorkingDays('2026-12-11', 2), '2026-12-15');
  assert.equal(addWorkingDays('2026-12-24', 2), '2026-12-30');
});

for (const [score, band, phrase] of [
  [5, 'Everything runs through you', 'grows only as fast as your diary allows'],
  [12, 'It waits on you in places', 'Parts of the business run without you'],
  [20, 'Ready to grow', 'ahead of most owner-led businesses'],
]) {
  await test(`new lead, band "${band}": contact, client, deal and the right reply`, async () => {
    const res = await post({ ...base, email: 'Jo.Smith@Acme.co.uk', name: 'jo smith', company: 'Acme Ltd', role: 'COO', score, band, area: 'Winning work' });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Access-Control-Allow-Origin'), ORIGIN);
    assert.equal(db.contacts.length, 1);
    const c = db.contacts[0].properties;
    assert.equal(c.Email.email, 'jo.smith@acme.co.uk');
    assert.equal(txt(c.Name), 'jo smith');
    assert.equal(txt(c.Role), 'COO');
    assert.match(txt(c.Notes), new RegExp(`^Scorecard ${score}/24, ${band}, weakest: Winning work, \\d{4}-\\d{2}-\\d{2}$`));
    assert.equal(db.clients.length, 1);
    assert.equal(txt(db.clients[0].properties.Client), 'Acme Ltd');
    assert.equal(c.Client.relation[0].id, db.clients[0].id);
    assert.equal(db.deals.length, 1);
    const d = db.deals[0].properties;
    assert.equal(txt(d.Deal), 'Acme Ltd: inbound');
    assert.equal(d.Stage.select.name, 'Lead');
    assert.equal(d.Offer.select.name, 'AI Implementation Diagnostic');
    assert.equal(d.Source.select.name, 'Scorecard');
    assert.match(d['Follow-up due'].date.start, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(d.Client.relation[0].id, db.clients[0].id);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].fromAddress, 'cnasomogiafo@phaseseventeen.com');
    assert.equal(sent[0].replyTo, undefined);
    assert.ok(sent[0].content.includes('mailto:cnasomogiafo@phaseseventeen.com'));
    assert.ok(!sent[0].content.includes('hello@'));
    assert.equal(sent[0].toAddress, 'jo.smith@acme.co.uk');
    assert.equal(sent[0].subject, `Your Owner Bottleneck score: ${score}/24`);
    assert.ok(sent[0].content.includes('Hi Jo,'));
    assert.ok(sent[0].content.includes(phrase));
    assert.ok(sent[0].content.includes('<b>Winning work</b>'));
    assert.ok(sent[0].content.includes(env.SHORTLIST_URL));
    assert.ok(sent[0].content.includes(env.BOOKING_URL));
  });
}

await test('known email: no duplicate contact or deal, an Update on the client instead', async () => {
  await post({ ...base, email: 'jo@acme.co.uk', company: 'Acme', score: 5, band: 'Everything runs through you', area: 'Know-how' });
  const res = await post({ ...base, email: 'JO@acme.co.uk', company: 'Acme', score: 14, band: 'It waits on you in places', area: 'Repeat work' });
  assert.equal(res.status, 200);
  assert.equal(db.contacts.length, 1);
  assert.equal(db.clients.length, 1);
  assert.equal(db.deals.length, 1);
  assert.equal(db.updates.length, 1);
  assert.equal(txt(db.updates[0].properties.Update), 'Scorecard taken again');
  assert.equal(db.updates[0].properties.Client.relation[0].id, db.clients[0].id);
  assert.match(txt(db.contacts[0].properties.Notes), /Scorecard 5\/24.*\nScorecard 14\/24/);
  assert.equal(sent.length, 2);
});

await test('second scorecard from the same company: new contact and an Update, no second deal', async () => {
  await post({ ...base, email: 'a@acme.co.uk', company: 'Acme', score: 5, band: 'Everything runs through you', area: 'Know-how' });
  await post({ ...base, email: 'b@acme.co.uk', company: 'Acme', score: 14, band: 'It waits on you in places', area: 'Know-how' }, { ip: '2.2.2.2' });
  assert.equal(db.clients.length, 1);
  assert.equal(db.contacts.length, 2);
  assert.equal(db.contacts[1].properties.Client.relation[0].id, db.clients[0].id);
  assert.equal(db.deals.length, 1);
  assert.equal(db.updates.length, 1);
  assert.equal(txt(db.updates[0].properties.Update), 'Another scorecard from b@acme.co.uk: 14/24, It waits on you in places');
  assert.equal(db.updates[0].properties.Client.relation[0].id, db.clients[0].id);
  assert.equal(sent.length, 2);
});

await test('a closed deal does not block a new one', async () => {
  await post({ ...base, email: 'a@acme.co.uk', company: 'Acme', score: 5, band: 'Everything runs through you', area: 'Know-how' });
  db.deals[0].properties.Stage = { select: { name: 'Lost' } };
  await post({ ...base, email: 'b@acme.co.uk', company: 'Acme', score: 5, band: 'Everything runs through you', area: 'Know-how' }, { ip: '2.2.2.2' });
  assert.equal(db.deals.length, 2);
  assert.equal(db.updates.length, 0);
});

await test('an open Discovery deal also counts as open', async () => {
  await post({ ...base, email: 'a@acme.co.uk', company: 'Acme', score: 5, band: 'Everything runs through you', area: 'Know-how' });
  db.deals[0].properties.Stage = { select: { name: 'Discovery' } };
  await post({ ...base, email: 'b@acme.co.uk', company: 'Acme', score: 5, band: 'Everything runs through you', area: 'Know-how' }, { ip: '2.2.2.2' });
  assert.equal(db.deals.length, 1);
  assert.equal(db.updates.length, 1);
});

await test('personal email with no company: client is "[first name] (personal email)", with no website', async () => {
  await post({ ...base, email: 'sam.jones@gmail.com', name: 'sam jones', score: 5, band: 'Everything runs through you', area: 'Know-how' });
  assert.equal(txt(db.clients[0].properties.Client), 'Sam (personal email)');
  assert.equal(db.clients[0].properties.Website, undefined);
  assert.equal(txt(db.deals[0].properties.Deal), 'Sam (personal email): inbound');
  for (const [email, name, want] of [
    ['x@hotmail.co.uk', '', 'x@hotmail.co.uk (personal email)'],
    ['y@proton.me', 'Yan', 'Yan (personal email)'],
    ['z@yahoo.fr', '', 'z@yahoo.fr (personal email)'],
    ['w@btinternet.com', 'Wil', 'Wil (personal email)'],
  ]) {
    await post({ ...base, email, name, score: 5, band: 'Everything runs through you', area: 'Know-how' }, { ip: email });
    assert.ok(db.clients.some((c) => txt(c.properties.Client) === want), want);
  }
  await post({ ...base, email: 'v@gmail.com', company: 'Vale Ltd', score: 5, band: 'Everything runs through you', area: 'Know-how' }, { ip: '9.9.9.1' });
  assert.ok(db.clients.some((c) => txt(c.properties.Client) === 'Vale Ltd'));
  await post({ ...base, email: 'u@umber.co.uk', score: 5, band: 'Everything runs through you', area: 'Know-how' }, { ip: '9.9.9.2' });
  assert.ok(db.clients.some((c) => txt(c.properties.Client) === 'umber.co.uk'));
});

await test('email: link text, and the weakest-area advice matches the scorecard page word for word', async () => {
  const page = readFileSync(new URL('../../scorecard/index.html', import.meta.url), 'utf8');
  for (const [area, advice] of Object.entries(AREA_ADVICE)) assert.ok(page.includes(`"${advice}"`), `page advice for ${area}`);
  await post({ ...base, email: 'a@acme.co.uk', company: 'Acme', score: 12, band: 'It waits on you in places', area: 'Repeat work' });
  const html = sent[0].content;
  assert.ok(html.includes(`>score your own workflows online</a>`));
  assert.ok(html.includes(`>download the PDF (blank worksheet with a worked example at the back)</a>`));
  assert.ok(!html.includes(`>${env.SHORTLIST_URL}<`));
  assert.ok(!html.includes(`>${env.SITE_URL}/resources`));
  assert.ok(html.includes(escapeHtml(AREA_ADVICE['Repeat work'])));
  await post({ ...base, email: 'b@best.co.uk', answers: new Array(12).fill(2) }, { ip: '2.2.2.2' });
  assert.ok(sent[1].content.includes(escapeHtml(AREA_ADVICE.None)));
});

await test('another origin is rejected and creates nothing', async () => {
  const res = await post({ ...base, email: 'x@evil.com', score: 5, band: 'Everything runs through you', area: 'Know-how' }, { origin: 'https://evil.example' });
  assert.equal(res.status, 403);
  assert.equal(db.contacts.length + db.deals.length + sent.length, 0);
});

await test('filled honeypot creates nothing', async () => {
  const res = await post({ ...base, website: 'http://spam', email: 'bot@spam.com', score: 5, band: 'Everything runs through you', area: 'Know-how' });
  assert.equal(res.status, 200);
  assert.equal(db.contacts.length + db.deals.length + sent.length, 0);
});

await test('failed Turnstile creates nothing', async () => {
  const res = await post({ ...base, turnstileToken: 'bad', email: 'a@b.com', score: 5, band: 'Everything runs through you', area: 'Know-how' });
  assert.equal(res.status, 400);
  assert.equal(db.contacts.length, 0);
});

await test('validation: bad email, out-of-range score, band that does not match the score, long strings', async () => {
  const bad = [
    { email: 'not-an-email', score: 5, band: 'Everything runs through you', area: 'Know-how' },
    { email: 'a@b.com', score: 25, band: 'Ready to grow', area: 'Know-how' },
    { email: 'a@b.com', score: 5, band: 'It waits on you in places', area: 'Know-how' },
    { email: 'a@b.com', score: 5, band: 'Everything runs through you', area: 'Culture' },
    { email: 'a@b.com', score: 5, band: 'Everything runs through you', area: 'Know-how', company: 'x'.repeat(501) },
  ];
  for (const [i, b] of bad.entries()) {
    const res = await post({ ...base, ...b }, { ip: `9.9.9.${i}` });
    assert.equal(res.status, 400, JSON.stringify(b));
  }
  assert.equal(db.contacts.length, 0);
});

await test('rate limit: the sixth submission from one IP in an hour is refused', async () => {
  for (let i = 0; i < 5; i++) {
    const r = await post({ ...base, email: `p${i}@acme.co.uk`, score: 5, band: 'Everything runs through you', area: 'Know-how' });
    assert.equal(r.status, 200);
  }
  const r = await post({ ...base, email: 'p6@acme.co.uk', score: 5, band: 'Everything runs through you', area: 'Know-how' });
  assert.equal(r.status, 429);
  assert.equal(db.contacts.length, 5);
});

await test('email failure still returns success and logs "Auto-reply failed" in Notion', async () => {
  mailFails = true;
  const res = await post({ ...base, email: 'jo@acme.co.uk', company: 'Acme', score: 5, band: 'Everything runs through you', area: 'Know-how' });
  assert.equal(res.status, 200);
  assert.equal(db.deals.length, 1);
  assert.equal(db.updates.length, 1);
  assert.equal(txt(db.updates[0].properties.Update), 'Auto-reply failed, send manually');
  assert.equal(db.updates[0].properties.Client.relation[0].id, db.clients[0].id);
});

// ---- Call bookings (section 11) ----
const NOW = new Date('2026-12-09T11:00:00Z'); // a Wednesday, 11:00 in London
const ev = (uid, email, start, extra = {}) => ({
  uid, etag: extra.etag || '1', title: extra.title || 'Sam Booker - Phase17 Diagnosis Call',
  etype: 'etype' in extra ? extra.etype : 'SLOT_BOOKING',
  viewEventURL: `https://calendar.zoho.eu/zc/viewevent/x_EID${uid}`,
  dateandtime: { start, timezone: 'Europe/London' },
  description: `Booked by\nSam Booker\n${String(email).trim()}${'description' in extra ? (extra.description ? '\n' + extra.description : '') : '\nCompany: Widgets Ltd\nWhat would you fix first?: Invoicing'}`,
  attendees: [{ dName: '', email }, { dName: 'Phase Seventeen', email: 'hello@phaseseventeen.com' }],
});
async function seeded() { calendarEvents = []; await syncBookings(env, NOW, { force: true }); }
// Updates about the booking itself, leaving out the confirmation-email Updates (tested on their own).
const bookingUpdates = () => db.updates.filter((u) => !txt(u.properties.Update).startsWith('Booking confirmation'));
const upd = (t) => db.updates.filter((u) => txt(u.properties.Update).startsWith(t));

await test('bookings: times are shown in UK time, and the schedule keeps to 07:00-21:00 UK', async () => {
  assert.equal(whenTextFor(parseIcsTime('20261211T143000Z')), 'Fri 11 Dec 2026, 14:30');
  assert.equal(whenTextFor(parseIcsTime('20260710T133000Z')), 'Fri 10 Jul 2026, 14:30');
  assert.equal(whenTextFor(parseIcsTime('20261211T153000+0100')), 'Fri 11 Dec 2026, 14:30');
  assert.equal(inBookingHours(new Date('2026-12-09T06:45:00Z')), false);
  assert.equal(inBookingHours(new Date('2026-12-09T07:00:00Z')), true);
  assert.equal(inBookingHours(new Date('2026-12-09T21:00:00Z')), true);
  assert.equal(inBookingHours(new Date('2026-12-09T21:15:00Z')), false);
  assert.equal(inBookingHours(new Date('2026-07-09T06:00:00Z')), true); // 07:00 BST
  assert.equal(inBookingHours(new Date('2026-07-09T20:30:00Z')), false); // 21:30 BST
  const r = await syncBookings(env, new Date('2026-12-09T05:00:00Z'));
  assert.equal(r.skipped, 'outside hours');
});

await test('bookings test 1: a new person books: one Contact, one Client, one Deal at Discovery from Call booking, no follow-up, one confirmation', async () => {
  calendarEvents = [ev('old', 'old@acme.co.uk', '20261210T100000Z')];
  let r = await syncBookings(env, NOW, { force: true });
  assert.equal(r.firstRun, true);
  assert.equal(db.contacts.length + db.deals.length, 0);
  calendarEvents.push(ev('b1', ' Sam@Widgets.io ', '20261211T143000Z'));
  r = await syncBookings(env, NOW, { force: true });
  assert.equal(r.created, 1);
  assert.equal(db.contacts.length, 1);
  assert.equal(db.contacts[0].properties.Email.email, 'sam@widgets.io');
  assert.equal(txt(db.contacts[0].properties.Name), 'Sam Booker');
  assert.equal(db.clients.length, 1);
  assert.equal(txt(db.clients[0].properties.Client), 'Widgets Ltd');
  assert.equal(db.deals.length, 1);
  const d = db.deals[0].properties;
  assert.equal(txt(d.Deal), 'Widgets Ltd: call booked');
  assert.equal(d.Stage.select.name, 'Discovery');
  assert.equal(d.Source.select.name, 'Call booking');
  assert.equal(d.Offer.select.name, 'AI Implementation Diagnostic');
  assert.equal(d['Follow-up due'], undefined);
  const u = upd('Call booked for');
  assert.equal(u.length, 1);
  assert.equal(txt(u[0].properties.Update), 'Call booked for Fri 11 Dec 2026, 14:30');
  assert.equal(u[0].properties.Type.select.name, 'Meeting');
  assert.equal(u[0].properties.Date.date.start, '2026-12-11T14:30:00.000Z');
  assert.match(txt(u[0].properties.Summary), /Invoicing/);
  assert.doesNotMatch(txt(u[0].properties.Summary), /Booked by/);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].toAddress, 'sam@widgets.io');
});

await test('bookings: a personal address with no company gets "[First name] (personal email)"', async () => {
  await seeded();
  calendarEvents.push(ev('b1', 'charles.nasomogiafo+book1@gmail.com', '20261215T100000+0000', { description: '' }));
  await syncBookings(env, NOW, { force: true });
  assert.equal(txt(db.contacts[0].properties.Name), 'Sam Booker');
  assert.equal(txt(db.clients[0].properties.Client), 'Sam (personal email)');
  assert.match(txt(db.updates[0].properties.Summary), /form asks only for name and email/);
  assert.equal(txt(db.deals[0].properties.Deal), 'Sam (personal email): call booked');
});

await test('bookings: two different people with the same first name on Gmail get separate clients and deals', async () => {
  await seeded();
  calendarEvents.push(ev('b1', 'test.one@gmail.com', '20261211T143000Z', { description: '' }));
  calendarEvents.push(ev('b2', 'test.two@gmail.com', '20261212T143000Z', { description: '' }));
  await syncBookings(env, NOW, { force: true });
  assert.equal(db.clients.length, 2);
  assert.equal(db.deals.length, 2);
  assert.ok(db.clients.every((c) => txt(c.properties.Client) === 'Sam (personal email)'));
});

await test('bookings test 2: a scorecard lead at Lead books: same deal moves to Discovery, keeps Source Scorecard, loses Follow-up due', async () => {
  await seeded();
  await post({ ...base, email: 'jo@acme.co.uk', company: 'Acme', score: 12, band: 'It waits on you in places', area: 'Know-how' });
  assert.ok(db.deals[0].properties['Follow-up due'].date.start);
  calendarEvents.push(ev('b2', 'JO@acme.co.uk', '20261211T143000Z', { description: 'Company: Something Else' }));
  await syncBookings(env, NOW, { force: true });
  assert.equal(db.deals.length, 1);
  assert.equal(db.contacts.length, 1);
  const d = db.deals[0].properties;
  assert.equal(d.Stage.select.name, 'Discovery');
  assert.equal(d.Source.select.name, 'Scorecard');
  assert.equal(d['Follow-up due'].date, null);
  assert.equal(upd('Call booked for').length, 1);
  assert.equal(upd('Call booked for')[0].properties.Client.relation[0].id, db.clients[0].id);
});

await test('bookings: a client already at Discovery or later gets an Update only; one with only Won or Lost deals gets a new deal', async () => {
  await seeded();
  calendarEvents.push(ev('b1', 'a@acme.co.uk', '20261211T143000Z', { description: 'Company: Acme' }));
  await syncBookings(env, NOW, { force: true });
  db.deals[0].properties.Stage = { select: { name: 'Proposal sent' } };
  calendarEvents.push(ev('b2', 'b@acme.co.uk', '20261212T100000Z', { description: 'Company: Acme' }));
  await syncBookings(env, NOW, { force: true });
  assert.equal(db.deals.length, 1);
  assert.equal(upd('Call booked for').length, 2);
  db.deals[0].properties.Stage = { select: { name: 'Lost' } };
  calendarEvents.push(ev('b3', 'c@acme.co.uk', '20261214T100000Z', { description: 'Company: Acme' }));
  await syncBookings(env, NOW, { force: true });
  assert.equal(db.deals.length, 2);
  assert.equal(db.deals[1].properties.Stage.select.name, 'Discovery');
});

await test('bookings test 3: the same booking seen on the next run creates nothing new', async () => {
  await seeded();
  calendarEvents.push(ev('b1', 'sam@widgets.io', '20261211T143000Z'));
  await syncBookings(env, NOW, { force: true });
  const counts = () => [db.contacts.length, db.clients.length, db.deals.length, bookingUpdates().length].join();
  const before = counts();
  const r = await syncBookings(env, new Date(NOW.getTime() + 900000), { force: true });
  assert.equal(r.created, 0);
  assert.equal(r.skipped, 1);
  assert.equal(counts(), before);
});

await test('bookings: if the KV record is lost, the event link on the Update still stops a second entry', async () => {
  await seeded();
  calendarEvents.push(ev('b1', 'sam@widgets.io', '20261211T143000Z'));
  await syncBookings(env, NOW, { force: true });
  await env.LEADS_KV.delete('bks:b1');
  await syncBookings(env, NOW, { force: true });
  assert.equal(db.deals.length, 1);
  assert.equal(bookingUpdates().length, 1);
  assert.equal(db.updates[0].properties.Link.url, 'https://calendar.zoho.eu/zc/viewevent/x_EIDb1');
  calendarEvents = [];
  const r = await syncBookings(env, NOW, { force: true });
  assert.equal(r.cancelled, 1);
  assert.equal(db.deals[0].properties['Follow-up due'].date.start, '2026-12-10');
});

await test('bookings test 4: a rescheduled booking updates the date only', async () => {
  await seeded();
  calendarEvents.push(ev('b1', 'sam@widgets.io', '20261211T143000Z'));
  await syncBookings(env, NOW, { force: true });
  calendarEvents[0] = ev('b1', 'sam@widgets.io', '20261215T100000Z', { etag: '2' });
  const r = await syncBookings(env, NOW, { force: true });
  assert.equal(r.rescheduled, 1);
  assert.equal(db.deals.length, 1);
  assert.equal(bookingUpdates().length, 1);
  const u = db.updates[0].properties;
  assert.equal(u.Date.date.start, '2026-12-15T10:00:00.000Z');
  assert.equal(txt(u.Update), 'Call booked for Tue 15 Dec 2026, 10:00');
  assert.match(txt(u.Summary), /\nRescheduled to Tue 15 Dec 2026, 10:00$/);
  assert.equal(db.deals[0].properties['Follow-up due'], undefined);
});

await test('bookings test 4, Zoho style: cancel and book again in the same run is one reschedule, with no cancellation logged', async () => {
  await seeded();
  calendarEvents.push(ev('b1', 'sam@widgets.io', '20261211T143000Z'));
  await syncBookings(env, NOW, { force: true });
  calendarEvents = [ev('b2', 'sam@widgets.io', '20261214T093000Z')];
  const r = await syncBookings(env, NOW, { force: true });
  assert.equal(r.rescheduled, 1);
  assert.equal(r.cancelled, 0);
  assert.equal(r.created, 0);
  assert.equal(db.deals.length, 1);
  assert.equal(bookingUpdates().length, 1);
  assert.equal(txt(db.updates[0].properties.Update), 'Call booked for Mon 14 Dec 2026, 09:30');
  assert.match(txt(db.updates[0].properties.Summary), /Rescheduled to Mon 14 Dec 2026, 09:30$/);
  // The new booking is now the one tracked: cancelling it logs a cancellation.
  calendarEvents = [];
  assert.equal((await syncBookings(env, NOW, { force: true })).cancelled, 1);
});

await test('bookings test 4, booking again without cancelling: one reschedule, and the old slot vanishing later logs nothing', async () => {
  await seeded();
  calendarEvents.push(ev('b1', 'sam@widgets.io', '20261216T100000Z'));
  await syncBookings(env, NOW, { force: true });
  calendarEvents.push(ev('b2', 'sam@widgets.io', '20261210T114000Z'));
  assert.equal((await syncBookings(env, NOW, { force: true })).rescheduled, 1);
  calendarEvents = calendarEvents.filter((e) => e.uid !== 'b1');
  const r = await syncBookings(env, NOW, { force: true });
  assert.equal(r.cancelled, 0);
  assert.equal(db.deals.length, 1);
  assert.equal(bookingUpdates().length, 1);
});

await test('bookings test 4, cancel in one run and book again in a later one: reschedule, and Follow-up due is cleared again', async () => {
  await seeded();
  calendarEvents.push(ev('b1', 'sam@widgets.io', '20261211T143000Z'));
  await syncBookings(env, NOW, { force: true });
  calendarEvents = [];
  await syncBookings(env, NOW, { force: true });
  assert.equal(db.deals[0].properties['Follow-up due'].date.start, '2026-12-10');
  calendarEvents = [ev('b2', 'sam@widgets.io', '20261214T093000Z')];
  const r = await syncBookings(env, new Date(NOW.getTime() + 3600000), { force: true });
  assert.equal(r.rescheduled, 1);
  assert.equal(db.deals.length, 1);
  assert.equal(db.deals[0].properties['Follow-up due'].date, null);
  assert.equal(upd('Call cancelled').length, 1);
});

await test('bookings test 5: a cancelled booking (gone from the calendar) logs an Update and sets Follow-up due to the next working day', async () => {
  await seeded();
  calendarEvents.push(ev('b1', 'sam@widgets.io', '20261211T143000Z'));
  await syncBookings(env, NOW, { force: true });
  calendarEvents = [];
  let r = await syncBookings(env, NOW, { force: true });
  assert.equal(r.cancelled, 1);
  assert.equal(upd('Call cancelled').length, 1);
  assert.equal(db.deals[0].properties.Stage.select.name, 'Discovery');
  assert.equal(db.deals[0].properties['Follow-up due'].date.start, '2026-12-10');
  r = await syncBookings(env, NOW, { force: true });
  assert.equal(r.cancelled, 0);
  assert.equal(upd('Call cancelled').length, 1);
});

await test('bookings: a cancelled booking still listed with a cancelled status is handled the same way', async () => {
  await seeded();
  calendarEvents.push(ev('b1', 'sam@widgets.io', '20261211T143000Z'));
  await syncBookings(env, NOW, { force: true });
  calendarEvents[0] = { ...ev('b1', 'sam@widgets.io', '20261211T143000Z', { etag: '2' }), status: 'cancelled' };
  const r = await syncBookings(env, NOW, { force: true });
  assert.equal(r.cancelled, 1);
  assert.equal(upd('Call cancelled').length, 1);
});

await test('bookings test 6: an ordinary calendar event never reaches Notion', async () => {
  await seeded();
  calendarEvents.push(ev('x1', 'friend@example.com', '20261211T143000Z', { title: 'School run', etype: '' }));
  calendarEvents.push(ev('x2', 'client@acme.co.uk', '20261211T160000Z', { title: 'Catch-up with Acme - Phase17 Diagnosis Call', etype: 'EVENT' }));
  const r = await syncBookings(env, NOW, { force: true });
  assert.equal(r.ignored, 2);
  assert.equal(db.contacts.length + db.clients.length + db.deals.length + bookingUpdates().length, 0);
  const none = await syncBookings({ ...env, BOOKING_MARKER: '' }, NOW, { force: true });
  assert.equal(none.created, 0);
});

await test('bookings: a Notion failure is retried next run, and the third failure in a row emails hello@ once', async () => {
  await seeded();
  calendarEvents.push(ev('b1', 'sam@widgets.io', '20261211T143000Z'));
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => (String(url).includes('api.notion.com') ? new Response('{"message":"down"}', { status: 502 }) : realFetch(url, init));
  for (let i = 0; i < 4; i++) assert.equal((await syncBookings(env, NOW, { force: true })).failed, 1);
  globalThis.fetch = realFetch;
  assert.equal(sent.length, 1);
  assert.equal(sent[0].toAddress, 'hello@phaseseventeen.com');
  assert.equal(sent[0].fromAddress, 'hello@phaseseventeen.com');
  assert.equal(sent[0].subject, 'Booking sync failed for sam@widgets.io');
  const r = await syncBookings(env, NOW, { force: true });
  assert.equal(r.created, 1);
  assert.equal(db.deals.length, 1);
});

// ---- Booking confirmation email (brief, Dec 2026) ----
const confirmUpd = (t) => db.updates.filter((u) => txt(u.properties.Update) === t);

await test('booking confirmation: a new booking sends one email, with the brief\'s copy, UK time and the signature', async () => {
  await seeded();
  // 10:20 UK on Wed 13 Jan 2027 (GMT), well ahead of NOW.
  calendarEvents.push(ev('b1', 'Sam@Widgets.io', '20270113T102000Z'));
  const r = await syncBookings(env, NOW, { force: true });
  assert.equal(r.created, 1);
  assert.equal(r.confirmed, 1);
  assert.equal(sent.length, 1);
  const m = sent[0];
  assert.equal(m.toAddress, 'sam@widgets.io');
  assert.equal(m.fromAddress, 'cnasomogiafo@phaseseventeen.com');
  assert.equal(m.replyTo, undefined);
  assert.equal(m.subject, 'Your call with Charles on Wednesday 13 January, 10:20');
  const c = m.content;
  assert.ok(c.includes('Hi Sam,'));
  assert.ok(c.includes("Thanks for booking a call for Wednesday 13 January at 10:20 (UK time). It's 20 minutes, and there's no pitch."));
  assert.ok(c.includes("To get the most from it, bring one job in your business that still waits on you, or takes your team longer than it should. We'll work out whether it's worth fixing and what the next step would be."));
  assert.ok(c.includes('If the time stops working, cancel from your invite confirmation and pick a new time. No problem at all.'));
  assert.ok(c.includes('>Charles</p>'));
  assert.ok(c.includes('Charles Nas-Omogiafo') && c.includes('Company no. 17488592') && c.includes('mailto:cnasomogiafo@phaseseventeen.com'));
  assert.ok(!c.includes('You can join here'), 'no meeting link, no join line');
  assert.ok(!/£|price|scorecard/i.test(c.replace(/<[^>]+>/g, '')), 'no price and no scorecard promotion');
  // Notion first, then the email, then the "sent" Update on the client.
  const u = confirmUpd('Booking confirmation sent');
  assert.equal(u.length, 1);
  assert.equal(u[0].properties.Client.relation[0].id, db.clients[0].id);
  assert.equal(u[0].properties.People.relation[0].id, db.contacts[0].id);
  assert.ok(db.updates.indexOf(upd('Call booked for')[0]) < db.updates.indexOf(u[0]));
  assert.ok(env.LEADS_KV._m.has('confirm:b1'));
});

await test('booking confirmation: UK time is right in summer, and a meeting link adds the join line', async () => {
  await seeded();
  const NOW_SUMMER = new Date('2026-07-01T10:00:00Z');
  const e = ev('b1', 'pat@acme.co.uk', '20260714T091500Z', { description: 'Join: https://meeting.zoho.eu/meeting/join?key=123' });
  calendarEvents.push(e);
  await syncBookings(env, NOW_SUMMER, { force: true });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].subject, 'Your call with Charles on Tuesday 14 July, 10:15');
  assert.ok(sent[0].content.includes('Thanks for booking a call for Tuesday 14 July at 10:15 (UK time).'));
  assert.ok(sent[0].content.includes('You can join here: <a href="https://meeting.zoho.eu/meeting/join?key=123"'));
  // A conference field on the event is used too, and a non-https or unknown-host link is not.
  const { meetingLinkFrom } = await import('../src/bookings.js');
  assert.equal(meetingLinkFrom({ conference_data: { meetingInfo: { meetingLink: 'https://meet.zoho.eu/abc' } } }), 'https://meet.zoho.eu/abc');
  assert.equal(meetingLinkFrom({ description: 'See http://zoom.us/j/1 or https://evil.example/x' }), null);
  assert.equal(meetingLinkFrom({ description: 'https://calendar.zoho.eu/zc/viewevent/x' }), null);
});

await test('booking confirmation: the same event processed twice sends one email, even if its KV record is lost', async () => {
  await seeded();
  calendarEvents.push(ev('b1', 'sam@widgets.io', '20261211T143000Z'));
  await syncBookings(env, NOW, { force: true });
  await syncBookings(env, new Date(NOW.getTime() + 900000), { force: true });
  calendarEvents[0] = ev('b1', 'sam@widgets.io', '20261211T143000Z', { etag: '2' }); // a note changed, not the time
  await syncBookings(env, new Date(NOW.getTime() + 1800000), { force: true });
  await env.LEADS_KV.delete('bks:b1');
  await syncBookings(env, new Date(NOW.getTime() + 2700000), { force: true });
  assert.equal(sent.length, 1);
  assert.equal(confirmUpd('Booking confirmation sent').length, 1);
});

await test('booking confirmation: reschedules, cancellations, past events, seeded bookings and other events send none', async () => {
  calendarEvents = [ev('old', 'old@acme.co.uk', '20261210T100000Z')];
  await syncBookings(env, NOW, { force: true }); // first run: seeded, no email
  calendarEvents[0] = ev('old', 'old@acme.co.uk', '20261211T100000Z', { etag: '2' });
  await syncBookings(env, NOW, { force: true });
  assert.equal(sent.length, 0);

  calendarEvents.push(ev('b1', 'sam@widgets.io', '20261211T143000Z'));
  await syncBookings(env, NOW, { force: true });
  assert.equal(sent.length, 1);
  // Charles moves it: no second email.
  calendarEvents[1] = ev('b1', 'sam@widgets.io', '20261215T100000Z', { etag: '2' });
  assert.equal((await syncBookings(env, NOW, { force: true })).rescheduled, 1);
  // Zoho-style: cancel and book again. A reschedule, so no email.
  calendarEvents[1] = ev('b2', 'sam@widgets.io', '20261216T100000Z');
  assert.equal((await syncBookings(env, NOW, { force: true })).rescheduled, 1);
  // Cancelled outright: no email.
  calendarEvents = calendarEvents.filter((e) => e.uid !== 'b2');
  assert.equal((await syncBookings(env, NOW, { force: true })).cancelled, 1);
  // A booking that is already cancelled when first seen, one whose call has already started,
  // and an ordinary event: no email.
  calendarEvents.push({ ...ev('b3', 'kim@acme.co.uk', '20261212T100000Z'), status: 'cancelled' });
  calendarEvents.push(ev('b4', 'lee@acme.co.uk', '20261209T103000Z'));
  calendarEvents.push(ev('x1', 'friend@example.com', '20261212T100000Z', { title: 'School run', etype: '' }));
  await syncBookings(env, NOW, { force: true });
  assert.equal(sent.length, 1);
  assert.equal(confirmUpd('Booking confirmation sent').length, 1);
});

await test('booking confirmation: a send failure retries next run, and after three failed runs logs "send manually" and stops', async () => {
  await seeded();
  calendarEvents.push(ev('b1', 'sam@widgets.io', '20261211T143000Z'));
  mailFails = true;
  let r = await syncBookings(env, NOW, { force: true });
  assert.equal(r.created, 1);
  assert.equal(r.confirmFailed, 1);
  assert.equal(db.deals.length, 1, 'Notion is written even though the email failed');
  assert.equal(confirmUpd('Booking confirmation failed, send manually').length, 0);
  await syncBookings(env, NOW, { force: true });
  assert.equal(confirmUpd('Booking confirmation failed, send manually').length, 0);
  await syncBookings(env, NOW, { force: true });
  const manual = confirmUpd('Booking confirmation failed, send manually');
  assert.equal(manual.length, 1);
  assert.equal(manual[0].properties.Client.relation[0].id, db.clients[0].id);
  assert.match(txt(manual[0].properties.Summary), /sam@widgets\.io/);
  // Mail works again, but Charles has been told to send it by hand: nothing more goes out.
  mailFails = false;
  await syncBookings(env, NOW, { force: true });
  await syncBookings(env, NOW, { force: true });
  assert.equal(sent.length, 0);
  assert.equal(confirmUpd('Booking confirmation failed, send manually').length, 1);
  assert.equal(confirmUpd('Booking confirmation sent').length, 0);
  assert.equal(bookingUpdates().filter((u) => !txt(u.properties.Update).startsWith('Call booked')).length, 0);
});

await test('booking confirmation: one failed run, then a send on the next, and only one email', async () => {
  await seeded();
  calendarEvents.push(ev('b1', 'sam@widgets.io', '20261211T143000Z'));
  mailFails = true;
  await syncBookings(env, NOW, { force: true });
  mailFails = false;
  const r = await syncBookings(env, NOW, { force: true });
  assert.equal(r.confirmed, 1);
  await syncBookings(env, NOW, { force: true });
  assert.equal(sent.length, 1);
  assert.equal(confirmUpd('Booking confirmation sent').length, 1);
  assert.equal(confirmUpd('Booking confirmation failed, send manually').length, 0);
  assert.equal(env.LEADS_KV._m.has('confirmfail:b1'), false);
});

await test('booking confirmation: a retry still owed when the call is moved is dropped, not sent', async () => {
  await seeded();
  calendarEvents.push(ev('b1', 'sam@widgets.io', '20261211T143000Z'));
  mailFails = true;
  await syncBookings(env, NOW, { force: true });
  mailFails = false;
  calendarEvents[0] = ev('b1', 'sam@widgets.io', '20261215T100000Z', { etag: '2' });
  await syncBookings(env, NOW, { force: true });
  await syncBookings(env, NOW, { force: true });
  assert.equal(sent.length, 0);
});

await test('booking confirmation: a booker with no name gets "Hi,"', async () => {
  await seeded();
  const e = ev('b1', 'anon@widgets.io', '20261211T143000Z', { title: 'anon@widgets.io - Phase17 Diagnosis Call', description: '' });
  e.description = 'Booked by\nanon@widgets.io';
  calendarEvents.push(e);
  await syncBookings(env, NOW, { force: true });
  assert.equal(sent.length, 1);
  assert.ok(sent[0].content.includes('>Hi,</p>'));
  assert.ok(!/Hi [A-Za-z]/.test(sent[0].content));
});

await test('Zoho setup: grant code becomes a stored refresh token, account id is found, then nothing more is revealed', async () => {
  const kv = makeKV();
  const e = { ...env, LEADS_KV: kv, ZOHO_REFRESH_TOKEN: undefined, ZOHO_ACCOUNT_ID: undefined, ZOHO_GRANT_CODE: 'bad-code' };
  const call = async () => (await worker.fetch(new Request('https://w.example/zoho-setup'), e)).json();
  let r = await call();
  assert.equal(r.ok, false);
  assert.equal(kv._m.has('zoho:refresh_token'), false);
  e.ZOHO_GRANT_CODE = 'good-code';
  r = await call();
  assert.equal(r.ok, true);
  assert.equal(r.mailAccountFound, true);
  assert.deepEqual(r.calendars, [{ name: 'Other', uid: 'cal-9' }, { name: 'Bookings', uid: 'cal-1' }]);
  assert.equal(kv._m.get('zoho:refresh_token'), 'new-refresh');
  assert.equal(kv._m.get('zoho:account_id'), '42');
  r = await call();
  assert.deepEqual(r, { ok: true, alreadySetUp: true });
  // Sending now works with the stored token and looked-up account id.
  kv._m.delete('zoho:access_token');
  const { sendMail } = await import('../src/zoho.js');
  await sendMail(e, { to: 'a@b.co', subject: 's', html: 'h' });
  assert.equal(sent.length, 1);
});

await test('booking calendar "default" resolves to the default calendar and is cached', async () => {
  const kv = makeKV();
  const e = { ...env, LEADS_KV: kv, ZOHO_BOOKING_CALENDAR_UID: 'default' };
  calendarEvents = [];
  const r = await syncBookings(e);
  assert.equal(r.firstRun, true);
  assert.equal(kv._m.get('zoho:calendar_uid'), 'cal-1');
});

await test('a real-length Turnstile token (over 500 characters) is accepted', async () => {
  reset();
  const res = await post({ ...base, turnstileToken: 'good' + 'x'.repeat(1200), email: 'long@acme.co.uk', score: 3, band: 'Everything runs through you', area: 'Your time' }, { ip: '9.9.9.9' });
  assert.equal(res.status, 200);
  assert.equal(db.contacts.length, 1);
});

await test('scorecard: incomplete or missing answers are refused and create nothing', async () => {
  reset();
  for (const [i, answers] of [[undefined], [[2, 2, 2]], [new Array(11).fill(1)], [[...new Array(11).fill(1), 3]], [[...new Array(11).fill(1), null]]].entries()) {
    const body = { ...base, email: 'part@acme.co.uk', score: 0, band: 'Everything runs through you', area: 'Your time', answers: answers[0] };
    const res = await post(body, { ip: `7.7.7.${i}` });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, 'Answer all twelve questions first.');
  }
  assert.equal(db.contacts.length, 0);
  assert.equal(sent.length, 0);
});

await test('scorecard: score, band and area come from the answers, not from what the browser claims', async () => {
  reset();
  const answers = [2, 2, 2, 2, 2, 1, 1, 0, 0, 2, 2, 2]; // 6, 5, 1, 6 = 18; weakest Repeat work
  const res = await post({ ...base, email: 'liar@acme.co.uk', company: 'Acme', score: 0, band: 'Everything runs through you', area: 'Your time', answers }, { ip: '6.6.6.6' });
  assert.equal(res.status, 200);
  assert.match(txt(db.contacts[0].properties.Notes), /^Scorecard 18\/24, Ready to grow, weakest: Repeat work, /);
  assert.equal(sent[0].subject, 'Your Owner Bottleneck score: 18/24');
  assert.ok(sent[0].content.includes('<b>Repeat work</b>'));
  assert.ok(sent[0].content.includes('https://phaseseventeen.com/resources/three-workflow-shortlist/'));
  assert.ok(sent[0].content.includes('blank worksheet with a worked example at the back'));
});

console.log(`\n${passed} tests passed`);
