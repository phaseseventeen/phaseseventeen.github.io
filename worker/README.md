# Phase17 lead Worker

One small Cloudflare Worker (free plan). It runs everything the static site can't do itself:

- **`POST /lead`**: the scorecard's optional "Email me my result" form posts here. The Worker checks the request, logs the lead in the Notion CRM, then sends the instant reply from cnasomogiafo@phaseseventeen.com through the Zoho Mail API.
- **Cron, every 15 minutes, 07:00–21:00 UK time**: reads Zoho Calendar booking-page events and logs new bookings, reschedules and cancellations in Notion (`src/bookings.js`), then sends each new booking a short confirmation email (`bookingEmail` in `src/email.js`). This is the Worker's second automatic email, after the scorecard reply. Zoho's own booking confirmation can't be edited, so this one carries the call's framing.

Nothing here costs money. The Workers free plan allows 100,000 requests a day. Turnstile and KV are also free.

## What it does with a submission

1. **Checks.** The Origin must be `https://phaseseventeen.com`, the body must be JSON under 8 KB, the hidden `website` honeypot field must be empty, there can be no more than 5 submissions per IP per hour, and the Turnstile token must verify. A filled honeypot gets a normal-looking success response and creates nothing.
2. **Validation.** The email format must be valid, every string must be under 500 characters, the score must be a whole number from 0 to 24, the band must be one of the three band names and must match the score, and the weakest area must be Your time, Winning work, Repeat work, Know-how or None. The three bands are Everything runs through you (0–8), It waits on you in places (9–16) and Ready to grow (17–24).
3. **Notion first.**
   - **New email:** creates a Contact (Name, Email, Role, and Notes reading `Scorecard 12/24, It waits on you in places, weakest: Your time, 2026-12-08`). It finds the Client by company name or creates one with Status set to Prospect, then links them. It also creates a Deal named `[Company]: inbound` with Stage Lead, Offer AI Implementation Diagnostic, Source Scorecard, Client linked, and Follow-up due set to 2 working days later. Working days skip weekends and England bank holidays for 2026–27, which are listed in `src/util.js`.
   - **Known email:** nothing is duplicated. The new line is added to the contact's Notes, and an Update ("Scorecard taken again") goes on the existing client.
   - **New email at a client that already has a deal at Lead or Discovery:** one open deal per client. The Contact is created and linked, and an Update reading `Another scorecard from [email]: [score]/24, [band]` goes on the client. No second deal is created.
   - If there is no company, the Client is named after the email domain. For Gmail, Outlook, Hotmail, Live, iCloud, me.com, Yahoo, AOL, Proton, BT Internet and similar personal addresses, it is named `[First name or email] (personal email)`.
   - If Notion fails, the visitor is told it didn't go through and is given hello@ instead.
4. **Then the email.** The copy is from the brief and varies by band. The Shortlist PDF is linked, not attached. The call link is phaseseventeen.com/book, and the email ends with Charles's standard signature. If sending fails, the visitor still sees success, and an Update reading "Auto-reply failed, send manually" goes on the client in Notion.

## One-off setup (about 45 minutes)

You need Node 18 or later. Run every command from this `worker/` folder.

```sh
npm install
npx wrangler login               # opens Cloudflare in the browser
npx wrangler kv namespace create LEADS_KV
```

Paste the KV `id` it prints into `wrangler.toml`, in place of `REPLACE_WITH_KV_NAMESPACE_ID`.

### 1. Notion integration

1. Go to notion.so/profile/integrations, create a new **internal** integration in the Phase17 workspace, and copy its secret.
2. Open each of **Clients, Contacts, Deals and Updates**, then go to ••• → Connections and add the integration.
3. `npx wrangler secret put NOTION_TOKEN` and paste the secret.

The data source IDs are already in `wrangler.toml`.

### 2. Zoho self-client (EU data centre)

1. Go to **api-console.zoho.eu** → Add Client → **Self Client**. Copy the Client ID and Client Secret.
2. Save them as Worker secrets `ZOHO_CLIENT_ID` and `ZOHO_CLIENT_SECRET` (dashboard: Settings → Variables and secrets → Add, Type Secret; or `npx wrangler secret put`).
3. In the Generate Code tab, enter this scope, set the duration to 10 minutes, and generate:
   `ZohoMail.messages.CREATE,ZohoMail.accounts.READ,ZohoCalendar.calendar.READ,ZohoCalendar.event.READ`
4. Straight away, save the code as the secret `ZOHO_GRANT_CODE`, then open `https://phase17-lead.charles-nasomogiafo.workers.dev/zoho-setup`.
   The Worker swaps the code for a refresh token (kept in KV, never shown), finds the Mail account for hello@, and lists your calendars.
   After the first success the page only says `alreadySetUp`. You can then delete `ZOHO_GRANT_CODE`.
5. Set `ZOHO_BOOKING_CALENDAR_UID` (a plain variable) to the `uid` of the calendar that appointment bookings land in, or to `default` to use the account's default calendar.
   Set `BOOKING_MARKER` to what marks a booking-page event (see Bookings below). Every other event is ignored.

`ZOHO_REFRESH_TOKEN` and `ZOHO_ACCOUNT_ID` secrets still work and take priority if set, so the manual curl route remains an option.
To redo the setup, delete the `zoho:refresh_token` key from the KV namespace.

The auto-reply is sent from Charles's own address, `SENDER_ADDRESS` (cnasomogiafo@phaseseventeen.com), an alias on the hello@ mailbox, so the same OAuth token and account id work. `FROM_ADDRESS` (hello@) is only used to find the Zoho account. Reply-To is left unset, so replies go to cnasomogiafo@. Keep the subject "Your Owner Bottleneck score: [score]/24": a Zoho Mail filter labels scorecard replies by it. It matches "Bottleneck score", and keeps the older "AI Value Gap score" rule for replies to emails sent before Dec 2026. The Zoho Mail API's `fromAddress` takes an email address only, not a display name, so the name recipients see ("Charles Nas-Omogiafo, Phase17") is the display name set for that address in Zoho Mail: Settings → Mail → Send Mail As → edit cnasomogiafo@ → Display name. If Zoho rejects the send, check the alias is enabled there. Before going live, send one test and check that the message headers show **SPF pass** and **DKIM pass**.

### 3. Turnstile

1. In the Cloudflare dashboard, go to Turnstile → Add widget. Name it "Phase17 scorecard", add the hostname `phaseseventeen.com`, and choose Managed mode.
2. `npx wrangler secret put TURNSTILE_SECRET` and paste the **secret key**.
3. Put the **site key** into `scorecard/index.html` as `TURNSTILE_SITEKEY`.

### 4. Deploy

```sh
npx wrangler deploy
```

Wrangler prints the Worker's address, for example `https://phase17-lead.<your-subdomain>.workers.dev`. Put that address plus `/lead` into `scorecard/index.html` as `LEAD_ENDPOINT`. The email form on the scorecard stays hidden until both `LEAD_ENDPOINT` and `TURNSTILE_SITEKEY` are set.

The Worker uses its workers.dev address, so no DNS change is needed. Moving it to an address such as `api.phaseseventeen.com` later would be a DNS change.

### Bookings

Only events made by the booking page count. `BOOKING_MARKER` says how to spot them. It is set to `field:etype=SLOT_BOOKING`: Zoho gives booking-page events `etype: "SLOT_BOOKING"`, which was confirmed with a test booking on 9 Dec 2026. `field:<name>=<value>`, `field:<name>` (set at all) and `title:<text>` (start of the title) also work. If it is empty, nothing is logged.

Zoho's event list leaves out the booker, so for each new or changed booking the sync reads the event details. There, the booker is the attendee who isn't Charles, and the description reads "Booked by / [name] / [email]". The booking form asks only for name and email, so no company is collected: the Client is named from the email domain, or "[First name] (personal email)".

On its first run, the sync only notes the bookings already in the calendar and logs none of them. After that:

| Situation | What happens |
| --- | --- |
| New email, no deal at the client | Contact, Client (company from the form, or "[First name] (personal email)"), and Deal "[Company]: call booked" at Discovery, Source Call booking, no Follow-up due |
| The client has a deal at Lead | That deal moves to Discovery, keeps its Source and loses its Follow-up due. No new deal |
| The client has a deal at Discovery, Proposal sent or Negotiation | No new deal |
| The client has only Won or Lost deals | A new deal at Discovery |

Every booking also adds an Update (Type Meeting, "Call booked for [date, time]", the form answers in Summary).

- **Rescheduled:** bookers can't move a booking in Zoho, so they cancel and book again, or simply book again. A new booking from someone whose last booking is still ahead, or was cancelled in the last 14 days, counts as a reschedule. So does Charles moving the event himself. Either way the same Update gets the new date and title, "Rescheduled to [date, time]" is added to its Summary, and no deal or Update is created. If the earlier slot vanishes later, nothing is logged. A cancellation followed by a rebooking also clears the Follow-up due that the cancellation set.
- **Cancelled** (the event disappears or is marked cancelled): an Update "Call cancelled", the deal stays at Discovery, and Follow-up due is set to the next working day.
- **No duplicates:** each event's uid and version (etag) are kept in KV under `bks:`. An event already seen at the same version is skipped. Emails are matched in lower case with spaces trimmed.
- **Confirmation email:** after the Notion write for a **new** booking (a new Contact or Deal, a Lead moved to Discovery, or an Update on an existing deal), the booker gets one email from cnasomogiafo@ (`SENDER_ADDRESS`, no Reply-To, so replies reach Charles). Subject "Your call with Charles on [Tuesday 13 January], [10:20]"; the body gives the date and time in UK time, "(UK time)", asks them to bring one job that still waits on them, adds "You can join here: [link]" only if the event has a meeting link, and ends with Charles's signature (no price, no scorecard promotion). A booker with no name gets "Hi,". An Update "Booking confirmation sent" goes on the client.
  - **Nothing is sent** for reschedules (including Zoho-style cancel-and-rebook), cancellations, a booking already cancelled when first seen, a call that has already started, bookings noted on the first run, or any event that isn't from the booking page.
  - **Once only:** `confirm:<eventId>` is stored in KV straight after a successful send and checked before every send, so a rerun, a changed note on the event, or a lost `bks:` record never sends a second email. The booking's `bks:` record also keeps `confirm` (`pending`, `sent`, `manual`, `expired`, `dropped` or `none`).
  - **Failures:** a failed send leaves `confirm: pending` and is retried on the next run (failures counted in `confirmfail:<eventId>`). After three failed runs, an Update "Booking confirmation failed, send manually" goes on the client and the Worker stops trying. A retry still owed when the call is moved, or once the call has started, is dropped.
  - **Meeting link:** Zoho's API docs don't name a conferencing field, so `meetingLinkFrom` looks in likely fields, then for an https link to Zoho, Zoom, Google Meet or Teams in the location or description. Check the first live confirmation: if a link should be there and isn't, read the event's details from the API and add the field.
- **Failures:** an event is only marked processed after Notion confirms the write, so it's retried on the next run. After three failed runs in a row, hello@ gets one email: "Booking sync failed for [email]".

## Testing

**Offline (no accounts needed):**

```sh
npm test
```

This runs 46 tests against mocked Notion, Zoho and Turnstile. They cover all three bands, duplicates, one open deal per client, personal email addresses, the email's links and advice, another origin, the honeypot, a failed Turnstile check, validation, the rate limit, a failed email, incomplete scorecards, scoring from the answers, the new bands and weakest areas, the booking rules (new booking, scorecard lead booking, repeat runs, reschedules, cancellations, ordinary events, retries and the alert email), the booking confirmation email (one per new booking, never two, none for reschedules or cancellations, retries then "send manually", "Hi," with no name, UK time in winter and summer, the meeting link), and the one-off Zoho setup.

**Live, before switching the form on for everyone:**

1. Take the scorecard three times with your own email, aiming for 0–8, 9–16 and 17–24. Each time, check that the right reply arrives and that a Contact, Client and Deal (with Source and Follow-up due set) appear in Notion. The second and third tries should add Updates instead of new records.
2. **Spam test:** this request should return 403 and create nothing:
   ```sh
   curl -i -X POST https://phase17-lead.<sub>.workers.dev/lead -H "Origin: https://example.com" -H "Content-Type: application/json" -d '{}'
   ```
3. **Failed-email test:** set a wrong `ZOHO_ACCOUNT_ID` secret (it overrides the looked-up one), submit once, check that the "Auto-reply failed, send manually" Update appears, then delete that secret.
4. **Booking tests:** the seven tests in section 11 of the brief: a new booking, a scorecard lead booking, a repeat run, a reschedule, a cancellation and an ordinary event, then mark the test deals Lost with the reason "Test submission".
5. **Booking confirmation:** book a test call through the booking page with a personal email. Within 15 minutes, check that one confirmation arrives from cnasomogiafo@ with the right date, time and signature, and that Notion shows "Booking confirmation sent". Cancel the test booking, check that no second email arrives, then mark the test deal Lost with the reason "Test submission".

Watch the logs while testing with `npx wrangler tail`.

## Keeping it tidy

- **Retention:** the privacy notice promises scorecard emails are kept for 12 months. Once a month, delete Contacts whose Notes start with "Scorecard" and are more than 12 months old, if no deal progressed. The Worker does not delete anything.
- **Secrets** (`NOTION_TOKEN`, `ZOHO_CLIENT_ID`, `ZOHO_CLIENT_SECRET`, `ZOHO_GRANT_CODE`, `TURNSTILE_SECRET`, optionally `ZOHO_REFRESH_TOKEN` and `ZOHO_ACCOUNT_ID`) are only ever stored as Worker secrets; the refresh token from setup lives only in the Worker's private KV. They are never stored in this repo.
- **Bank holidays:** add 2028 to `BANK_HOLIDAYS` in `src/util.js` at the end of 2027.
