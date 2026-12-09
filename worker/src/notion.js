// Notion CRM logging: Contacts, Clients, Deals and Updates.
import { addWorkingDays, companyFor, domainUrl } from './util.js';

const NOTION_VERSION = '2025-09-03';

async function notion(env, path, method, body) {
  const res = await fetch(`https://api.notion.com/v1/${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${env.NOTION_TOKEN}`,
      'Notion-Version': NOTION_VERSION,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Notion ${method} ${path} failed: ${res.status} ${text.slice(0, 300)}`);
  }
  return res.json();
}

const text = (s) => ({ rich_text: s ? [{ type: 'text', text: { content: String(s).slice(0, 2000) } }] : [] });
const title = (s) => ({ title: [{ type: 'text', text: { content: String(s).slice(0, 2000) } }] });
const rel = (...ids) => ({ relation: ids.filter(Boolean).map((id) => ({ id })) });
const plain = (prop) => (prop?.rich_text || prop?.title || []).map((t) => t.plain_text ?? t.text?.content ?? '').join('');

async function queryOne(env, ds, filter) {
  const r = await notion(env, `data_sources/${ds}/query`, 'POST', { filter, page_size: 1 });
  return r.results?.[0] || null;
}

function createPage(env, ds, properties) {
  return notion(env, 'pages', 'POST', { parent: { type: 'data_source_id', data_source_id: ds }, properties });
}

function updatePage(env, id, properties) {
  return notion(env, `pages/${id}`, 'PATCH', { properties });
}

export function findContact(env, email) {
  return queryOne(env, env.NOTION_CONTACTS_DS, { property: 'Email', email: { equals: email } });
}

async function findOrCreateClient(env, name, email) {
  // A "(personal email)" client is one person, found through their contact, never by name:
  // two different people called Sam on Gmail must not share a client.
  if (!name.endsWith(' (personal email)')) {
    const found = await queryOne(env, env.NOTION_CLIENTS_DS, { property: 'Client', title: { equals: name } });
    if (found) return found.id;
  }
  const props = { Client: title(name), Status: { select: { name: 'Prospect' } } };
  const site = domainUrl(email);
  if (site) props.Website = { url: site };
  const page = await createPage(env, env.NOTION_CLIENTS_DS, props);
  return page.id;
}

export async function addUpdate(env, { clientId, contactId, heading, summary, type = 'Note', date, link }) {
  const props = {
    Update: title(heading),
    Type: { select: { name: type } },
    Date: { date: { start: date } },
    Summary: text(summary),
  };
  if (clientId) props.Client = rel(clientId);
  if (contactId) props.People = rel(contactId);
  if (link) props.Link = { url: link };
  return createPage(env, env.NOTION_UPDATES_DS, props);
}

const SOURCES = {
  scorecard: { deal: 'Scorecard', stage: 'Lead', followUp: true, update: 'Scorecard taken again' },
  contact: { deal: 'Email enquiry', stage: 'Lead', followUp: true, update: 'Website enquiry' },
  booking: { deal: 'Call booking', stage: 'Discovery', followUp: false, update: 'Call booked' },
};

// The client's open deal (Lead or Discovery), if it has one.
export function findOpenDeal(env, clientId) {
  return queryOne(env, env.NOTION_DEALS_DS, {
    and: [
      { property: 'Client', relation: { contains: clientId } },
      { or: [
        { property: 'Stage', select: { equals: 'Lead' } },
        { property: 'Stage', select: { equals: 'Discovery' } },
      ] },
    ],
  });
}

function anotherHeading(lead) {
  if (lead.source === 'scorecard') return `Another scorecard from ${lead.email}: ${lead.score}/24, ${lead.band}`;
  if (lead.source === 'booking') return `Another call booked by ${lead.email}`;
  return `Another enquiry from ${lead.email}`;
}

// Log a lead. A new email gets a Contact, a Client (if new) and a Deal.
// A known email gets an Update on its client instead, so nothing is duplicated.
// A new email at a client that already has an open deal (Lead or Discovery) gets a
// Contact and an Update, but no second deal: one open deal per client.
export async function logLead(env, lead, today) {
  const src = SOURCES[lead.source];
  const note = lead.note;
  const existing = await findContact(env, lead.email);

  if (existing) {
    const contactId = existing.id;
    let clientId = existing.properties?.Client?.relation?.[0]?.id || null;
    if (!clientId) {
      clientId = await findOrCreateClient(env, companyFor(lead), lead.email);
      await updatePage(env, contactId, { Client: rel(clientId) });
    }
    const oldNotes = plain(existing.properties?.Notes);
    const props = { Notes: text(oldNotes ? `${oldNotes}\n${note}` : note) };
    if (lead.role && !plain(existing.properties?.Role)) props.Role = text(lead.role);
    await updatePage(env, contactId, props);
    await addUpdate(env, {
      clientId, contactId, date: today,
      heading: src.update,
      type: lead.source === 'booking' ? 'Meeting' : 'Note',
      summary: note,
    });
    return { isNew: false, clientId, contactId, dealId: null };
  }

  const company = companyFor(lead);
  const clientId = await findOrCreateClient(env, company, lead.email);
  const contact = await createPage(env, env.NOTION_CONTACTS_DS, {
    Name: title(lead.name || lead.email),
    Email: { email: lead.email },
    Role: text(lead.role),
    Notes: text(note),
    Client: rel(clientId),
  });
  const openDeal = await findOpenDeal(env, clientId);
  if (openDeal) {
    await addUpdate(env, {
      clientId, contactId: contact.id, date: today,
      heading: anotherHeading(lead),
      type: lead.source === 'booking' ? 'Meeting' : 'Note',
      summary: note,
    });
    return { isNew: true, clientId, contactId: contact.id, dealId: null, openDealId: openDeal.id };
  }
  const dealProps = {
    Deal: title(`${company}: inbound`),
    Stage: { select: { name: src.stage } },
    Offer: { select: { name: 'AI Implementation Diagnostic' } },
    Source: { select: { name: src.deal } },
    Client: rel(clientId),
  };
  if (src.followUp) dealProps['Follow-up due'] = { date: { start: addWorkingDays(today, 2) } };
  const deal = await createPage(env, env.NOTION_DEALS_DS, dealProps);
  return { isNew: true, clientId, contactId: contact.id, dealId: deal.id };
}

// ---- Call bookings (section 11) ----

// Every deal linked to a client, newest first.
async function clientDeals(env, clientId) {
  const r = await notion(env, `data_sources/${env.NOTION_DEALS_DS}/query`, 'POST', {
    filter: { property: 'Client', relation: { contains: clientId } },
    page_size: 100,
  });
  return r.results || [];
}

const stageOf = (deal) => deal?.properties?.Stage?.select?.name || '';
const LATER_STAGES = new Set(['Discovery', 'Proposal sent', 'Negotiation']);

// Log a new booking. Returns the ids the sync keeps, so a later reschedule or
// cancellation can find the same Update and Deal.
//   booking: { email, name, company, role, answers, when, whenText, date }
export async function logBooking(env, booking, today) {
  const email = booking.email.trim().toLowerCase();
  // Belt and braces with the KV record: an Update already carrying this event's link means
  // the booking is logged, so a repeat (or two overlapping runs) adds nothing.
  if (booking.link) {
    const done = await queryOne(env, env.NOTION_UPDATES_DS, { property: 'Link', url: { equals: booking.link } });
    if (done) {
      const clientId = done.properties?.Client?.relation?.[0]?.id || null;
      const deals = clientId ? await clientDeals(env, clientId) : [];
      const open = deals.find((d) => stageOf(d) === 'Discovery') || null;
      return { contactId: done.properties?.People?.relation?.[0]?.id || null, clientId, dealId: open?.id || null, updateId: done.id, dealAction: 'already logged' };
    }
  }
  const lead = { email, name: booking.name || '', company: booking.company || '', role: booking.role || '' };
  const existing = await findContact(env, email);
  let contactId, clientId;
  if (existing) {
    contactId = existing.id;
    clientId = existing.properties?.Client?.relation?.[0]?.id || null;
    if (!clientId) {
      clientId = await findOrCreateClient(env, companyFor(lead), email);
      await updatePage(env, contactId, { Client: rel(clientId) });
    }
    const oldNotes = plain(existing.properties?.Notes);
    const line = `Call booked for ${booking.whenText}, ${today}`;
    await updatePage(env, contactId, { Notes: text(oldNotes ? `${oldNotes}\n${line}` : line) });
  } else {
    clientId = await findOrCreateClient(env, companyFor(lead), email);
    const contact = await createPage(env, env.NOTION_CONTACTS_DS, {
      Name: title(lead.name || email),
      Email: { email },
      Role: text(lead.role),
      Notes: text(`Call booked for ${booking.whenText}, ${today}`),
      Client: rel(clientId),
    });
    contactId = contact.id;
  }

  const deals = await clientDeals(env, clientId);
  const lead_ = deals.find((d) => stageOf(d) === 'Lead');
  const later = deals.find((d) => LATER_STAGES.has(stageOf(d)));
  let dealId, dealAction;
  if (lead_) {
    // Scorecard first, then a booking: same deal, moved on. Source stays as the first touch.
    await updatePage(env, lead_.id, { Stage: { select: { name: 'Discovery' } }, 'Follow-up due': { date: null } });
    dealId = lead_.id; dealAction = 'moved to Discovery';
  } else if (later) {
    dealId = later.id; dealAction = 'none (deal already at Discovery or later)';
  } else {
    const company = companyFor(lead);
    const deal = await createPage(env, env.NOTION_DEALS_DS, {
      Deal: title(`${company}: call booked`),
      Stage: { select: { name: 'Discovery' } },
      Offer: { select: { name: 'AI Implementation Diagnostic' } },
      Source: { select: { name: 'Call booking' } },
      Client: rel(clientId),
    });
    dealId = deal.id; dealAction = 'created';
  }

  const update = await addUpdate(env, {
    clientId, contactId, type: 'Meeting', date: booking.date, link: booking.link,
    heading: `Call booked for ${booking.whenText}`,
    summary: booking.answers || 'No answers given on the booking form.',
  });
  return { contactId, clientId, dealId, updateId: update.id, dealAction };
}

export async function logReschedule(env, state, booking, { afterCancel = false } = {}) {
  const page = await notion(env, `pages/${state.updateId}`, 'GET');
  const old = plain(page.properties?.Summary);
  await updatePage(env, state.updateId, {
    Update: title(`Call booked for ${booking.whenText}`),
    Date: { date: { start: booking.date } },
    Summary: text(`${old}\nRescheduled to ${booking.whenText}`),
  });
  // Rebooked after a cancellation: the call is back on, so no follow-up is due.
  if (afterCancel && state.dealId) await updatePage(env, state.dealId, { 'Follow-up due': { date: null } });
}

export async function logCancellation(env, state, today) {
  await addUpdate(env, {
    clientId: state.clientId, contactId: state.contactId, type: 'Meeting', date: today,
    heading: 'Call cancelled',
    summary: `The call booked for ${state.whenText} was cancelled.`,
  });
  if (state.dealId) {
    // The deal stays at Discovery; the morning drafting task picks it up next working day.
    await updatePage(env, state.dealId, { 'Follow-up due': { date: { start: addWorkingDays(today, 1) } } });
  }
}
