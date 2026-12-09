// Offline tests for the lead Worker. Notion, Zoho and Turnstile are mocked in memory.
// Run: node test/run-tests.mjs
import assert from 'node:assert/strict';
import worker, { syncBookings } from '../src/index.js';
import { addWorkingDays, bandFor, scoreAnswers } from '../src/util.js';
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
  ZOHO_BOOKING_CALENDAR_UID: 'cal-1', BOOKING_TITLE_MATCH: '', OWNER_EMAILS: 'hello@phaseseventeen.com',
  NOTION_TOKEN: 't', ZOHO_CLIENT_ID: 'i', ZOHO_CLIENT_SECRET: 's', ZOHO_REFRESH_TOKEN: 'r', ZOHO_ACCOUNT_ID: '42', TURNSTILE_SECRET: 'x',
};
function makeKV() {
  const m = new Map();
  return { get: async (k) => (m.has(k) ? m.get(k) : null), put: async (k, v) => { m.set(k, v); }, _m: m };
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
  if (url.startsWith('https://calendar.zoho.eu/api/v1/calendars/cal-1/events')) return ok({ events: calendarEvents });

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

await test('working days skip weekends and bank holidays', async () => {
  assert.equal(addWorkingDays('2026-12-08', 2), '2026-12-10');
  assert.equal(addWorkingDays('2026-12-11', 2), '2026-12-15');
  assert.equal(addWorkingDays('2026-12-24', 2), '2026-12-30');
});

for (const [score, band, phrase] of [
  [5, 'Tools without a plan', 'paying for AI faster than anyone owns the result'],
  [12, 'Pockets of value', 'Some people are getting real results'],
  [20, 'Implementation is working', 'ahead of most UK firms'],
]) {
  await test(`new lead, band "${band}": contact, client, deal and the right reply`, async () => {
    const res = await post({ ...base, email: 'Jo.Smith@Acme.co.uk', name: 'jo smith', company: 'Acme Ltd', role: 'COO', score, band, area: 'Workflows' });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Access-Control-Allow-Origin'), ORIGIN);
    assert.equal(db.contacts.length, 1);
    const c = db.contacts[0].properties;
    assert.equal(c.Email.email, 'jo.smith@acme.co.uk');
    assert.equal(txt(c.Name), 'jo smith');
    assert.equal(txt(c.Role), 'COO');
    assert.match(txt(c.Notes), new RegExp(`^Scorecard ${score}/24, ${band}, weakest: Workflows, \\d{4}-\\d{2}-\\d{2}$`));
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
    assert.equal(sent[0].subject, `Your AI Value Gap score: ${score}/24`);
    assert.ok(sent[0].content.includes('Hi Jo,'));
    assert.ok(sent[0].content.includes(phrase));
    assert.ok(sent[0].content.includes('<b>Workflows</b>'));
    assert.ok(sent[0].content.includes(env.SHORTLIST_URL));
    assert.ok(sent[0].content.includes(env.BOOKING_URL));
  });
}

await test('known email: no duplicate contact or deal, an Update on the client instead', async () => {
  await post({ ...base, email: 'jo@acme.co.uk', company: 'Acme', score: 5, band: 'Tools without a plan', area: 'Value' });
  const res = await post({ ...base, email: 'JO@acme.co.uk', company: 'Acme', score: 14, band: 'Pockets of value', area: 'Adoption' });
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
  await post({ ...base, email: 'a@acme.co.uk', company: 'Acme', score: 5, band: 'Tools without a plan', area: 'Value' });
  await post({ ...base, email: 'b@acme.co.uk', company: 'Acme', score: 14, band: 'Pockets of value', area: 'Value' }, { ip: '2.2.2.2' });
  assert.equal(db.clients.length, 1);
  assert.equal(db.contacts.length, 2);
  assert.equal(db.contacts[1].properties.Client.relation[0].id, db.clients[0].id);
  assert.equal(db.deals.length, 1);
  assert.equal(db.updates.length, 1);
  assert.equal(txt(db.updates[0].properties.Update), 'Another scorecard from b@acme.co.uk: 14/24, Pockets of value');
  assert.equal(db.updates[0].properties.Client.relation[0].id, db.clients[0].id);
  assert.equal(sent.length, 2);
});

await test('a closed deal does not block a new one', async () => {
  await post({ ...base, email: 'a@acme.co.uk', company: 'Acme', score: 5, band: 'Tools without a plan', area: 'Value' });
  db.deals[0].properties.Stage = { select: { name: 'Lost' } };
  await post({ ...base, email: 'b@acme.co.uk', company: 'Acme', score: 5, band: 'Tools without a plan', area: 'Value' }, { ip: '2.2.2.2' });
  assert.equal(db.deals.length, 2);
  assert.equal(db.updates.length, 0);
});

await test('an open Discovery deal also counts as open', async () => {
  await post({ ...base, email: 'a@acme.co.uk', company: 'Acme', score: 5, band: 'Tools without a plan', area: 'Value' });
  db.deals[0].properties.Stage = { select: { name: 'Discovery' } };
  await post({ ...base, email: 'b@acme.co.uk', company: 'Acme', score: 5, band: 'Tools without a plan', area: 'Value' }, { ip: '2.2.2.2' });
  assert.equal(db.deals.length, 1);
  assert.equal(db.updates.length, 1);
});

await test('personal email with no company: client is "[first name] (personal email)", with no website', async () => {
  await post({ ...base, email: 'sam.jones@gmail.com', name: 'sam jones', score: 5, band: 'Tools without a plan', area: 'Value' });
  assert.equal(txt(db.clients[0].properties.Client), 'Sam (personal email)');
  assert.equal(db.clients[0].properties.Website, undefined);
  assert.equal(txt(db.deals[0].properties.Deal), 'Sam (personal email): inbound');
  for (const [email, name, want] of [
    ['x@hotmail.co.uk', '', 'x@hotmail.co.uk (personal email)'],
    ['y@proton.me', 'Yan', 'Yan (personal email)'],
    ['z@yahoo.fr', '', 'z@yahoo.fr (personal email)'],
    ['w@btinternet.com', 'Wil', 'Wil (personal email)'],
  ]) {
    await post({ ...base, email, name, score: 5, band: 'Tools without a plan', area: 'Value' }, { ip: email });
    assert.ok(db.clients.some((c) => txt(c.properties.Client) === want), want);
  }
  await post({ ...base, email: 'v@gmail.com', company: 'Vale Ltd', score: 5, band: 'Tools without a plan', area: 'Value' }, { ip: '9.9.9.1' });
  assert.ok(db.clients.some((c) => txt(c.properties.Client) === 'Vale Ltd'));
  await post({ ...base, email: 'u@umber.co.uk', score: 5, band: 'Tools without a plan', area: 'Value' }, { ip: '9.9.9.2' });
  assert.ok(db.clients.some((c) => txt(c.properties.Client) === 'umber.co.uk'));
});

await test('email: link text, and the weakest-area advice matches the scorecard page word for word', async () => {
  const page = readFileSync(new URL('../../scorecard/index.html', import.meta.url), 'utf8');
  for (const [area, advice] of Object.entries(AREA_ADVICE)) assert.ok(page.includes(`'${advice}'`), `page advice for ${area}`);
  await post({ ...base, email: 'a@acme.co.uk', company: 'Acme', score: 12, band: 'Pockets of value', area: 'Adoption' });
  const html = sent[0].content;
  assert.ok(html.includes(`>score your own workflows online</a>`));
  assert.ok(html.includes(`>download the PDF (blank worksheet with a worked example at the back)</a>`));
  assert.ok(!html.includes(`>${env.SHORTLIST_URL}<`));
  assert.ok(!html.includes(`>${env.SITE_URL}/resources`));
  assert.ok(html.includes(AREA_ADVICE.Adoption));
  await post({ ...base, email: 'b@best.co.uk', answers: new Array(12).fill(2) }, { ip: '2.2.2.2' });
  assert.ok(sent[1].content.includes(AREA_ADVICE.None));
});

await test('another origin is rejected and creates nothing', async () => {
  const res = await post({ ...base, email: 'x@evil.com', score: 5, band: 'Tools without a plan', area: 'Value' }, { origin: 'https://evil.example' });
  assert.equal(res.status, 403);
  assert.equal(db.contacts.length + db.deals.length + sent.length, 0);
});

await test('filled honeypot creates nothing', async () => {
  const res = await post({ ...base, website: 'http://spam', email: 'bot@spam.com', score: 5, band: 'Tools without a plan', area: 'Value' });
  assert.equal(res.status, 200);
  assert.equal(db.contacts.length + db.deals.length + sent.length, 0);
});

await test('failed Turnstile creates nothing', async () => {
  const res = await post({ ...base, turnstileToken: 'bad', email: 'a@b.com', score: 5, band: 'Tools without a plan', area: 'Value' });
  assert.equal(res.status, 400);
  assert.equal(db.contacts.length, 0);
});

await test('validation: bad email, out-of-range score, band that does not match the score, long strings', async () => {
  const bad = [
    { email: 'not-an-email', score: 5, band: 'Tools without a plan', area: 'Value' },
    { email: 'a@b.com', score: 25, band: 'Implementation is working', area: 'Value' },
    { email: 'a@b.com', score: 5, band: 'Pockets of value', area: 'Value' },
    { email: 'a@b.com', score: 5, band: 'Tools without a plan', area: 'Culture' },
    { email: 'a@b.com', score: 5, band: 'Tools without a plan', area: 'Value', company: 'x'.repeat(501) },
  ];
  for (const [i, b] of bad.entries()) {
    const res = await post({ ...base, ...b }, { ip: `9.9.9.${i}` });
    assert.equal(res.status, 400, JSON.stringify(b));
  }
  assert.equal(db.contacts.length, 0);
});

await test('rate limit: the sixth submission from one IP in an hour is refused', async () => {
  for (let i = 0; i < 5; i++) {
    const r = await post({ ...base, email: `p${i}@acme.co.uk`, score: 5, band: 'Tools without a plan', area: 'Value' });
    assert.equal(r.status, 200);
  }
  const r = await post({ ...base, email: 'p6@acme.co.uk', score: 5, band: 'Tools without a plan', area: 'Value' });
  assert.equal(r.status, 429);
  assert.equal(db.contacts.length, 5);
});

await test('email failure still returns success and logs "Auto-reply failed" in Notion', async () => {
  mailFails = true;
  const res = await post({ ...base, email: 'jo@acme.co.uk', company: 'Acme', score: 5, band: 'Tools without a plan', area: 'Value' });
  assert.equal(res.status, 200);
  assert.equal(db.deals.length, 1);
  assert.equal(db.updates.length, 1);
  assert.equal(txt(db.updates[0].properties.Update), 'Auto-reply failed, send manually');
  assert.equal(db.updates[0].properties.Client.relation[0].id, db.clients[0].id);
});

await test('bookings: first run only marks existing events, then each new booking is logged once at Discovery', async () => {
  calendarEvents = [{ uid: 'old-1', title: '20-minute call', attendees: [{ email: 'old@acme.co.uk' }, { email: 'hello@phaseseventeen.com' }] }];
  let r = await syncBookings(env);
  assert.equal(r.firstRun, true);
  assert.equal(db.deals.length, 0);

  calendarEvents.push({ uid: 'new-1', title: '20-minute call', dateandtime: { start: '20261210T100000Z' }, attendees: [{ email: 'Sam@Widgets.io' }, { email: 'hello@phaseseventeen.com' }] });
  r = await syncBookings(env);
  assert.equal(r.created, 1);
  assert.equal(db.deals.length, 1);
  const d = db.deals[0].properties;
  assert.equal(d.Stage.select.name, 'Discovery');
  assert.equal(d.Source.select.name, 'Call booking');
  assert.equal(d['Follow-up due'], undefined);
  assert.equal(db.contacts[0].properties.Email.email, 'sam@widgets.io');
  assert.equal(sent.length, 0);

  r = await syncBookings(env);
  assert.equal(r.created, 0);
  assert.equal(db.deals.length, 1);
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
  const res = await post({ ...base, turnstileToken: 'good' + 'x'.repeat(1200), email: 'long@acme.co.uk', score: 3, band: 'Tools without a plan', area: 'Ownership' }, { ip: '9.9.9.9' });
  assert.equal(res.status, 200);
  assert.equal(db.contacts.length, 1);
});

await test('scorecard: incomplete or missing answers are refused and create nothing', async () => {
  reset();
  for (const [i, answers] of [[undefined], [[2, 2, 2]], [new Array(11).fill(1)], [[...new Array(11).fill(1), 3]], [[...new Array(11).fill(1), null]]].entries()) {
    const body = { ...base, email: 'part@acme.co.uk', score: 0, band: 'Tools without a plan', area: 'Ownership', answers: answers[0] };
    const res = await post(body, { ip: `7.7.7.${i}` });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, 'Answer all twelve questions first.');
  }
  assert.equal(db.contacts.length, 0);
  assert.equal(sent.length, 0);
});

await test('scorecard: score, band and area come from the answers, not from what the browser claims', async () => {
  reset();
  const answers = [2, 2, 2, 2, 2, 1, 1, 0, 0, 2, 2, 2]; // 6, 5, 1, 6 = 18; weakest Adoption
  const res = await post({ ...base, email: 'liar@acme.co.uk', company: 'Acme', score: 0, band: 'Tools without a plan', area: 'Ownership', answers }, { ip: '6.6.6.6' });
  assert.equal(res.status, 200);
  assert.match(txt(db.contacts[0].properties.Notes), /^Scorecard 18\/24, Implementation is working, weakest: Adoption, /);
  assert.equal(sent[0].subject, 'Your AI Value Gap score: 18/24');
  assert.ok(sent[0].content.includes('<b>Adoption</b>'));
  assert.ok(sent[0].content.includes('https://phaseseventeen.com/resources/three-workflow-shortlist/'));
  assert.ok(sent[0].content.includes('blank worksheet with a worked example at the back'));
});

console.log(`\n${passed} tests passed`);
