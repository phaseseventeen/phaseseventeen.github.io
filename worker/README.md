# Phase17 lead Worker

One small Cloudflare Worker (free plan). It runs everything the static site can't do itself:

- **`POST /lead`**: the scorecard's optional "Email me my result" form posts here. The Worker checks the request, logs the lead in the Notion CRM, then sends the instant reply from hello@phaseseventeen.com through the Zoho Mail API.
- **Hourly cron**: reads new appointment bookings from Zoho Calendar and logs each one in Notion as a Discovery deal. Bookings get no auto-reply.

Nothing here costs money. The Workers free plan allows 100,000 requests a day. Turnstile and KV are also free.

## What it does with a submission

1. **Checks.** The Origin must be `https://phaseseventeen.com`, the body must be JSON under 8 KB, the hidden `website` honeypot field must be empty, there can be no more than 5 submissions per IP per hour, and the Turnstile token must verify. A filled honeypot gets a normal-looking success response and creates nothing.
2. **Validation.** The email format must be valid, every string must be under 500 characters, the score must be a whole number from 0 to 24, the band must be one of the three band names and must match the score, and the weakest area must be Ownership, Workflows, Adoption, Value or None.
3. **Notion first.**
   - **New email:** creates a Contact (Name, Email, Role, and Notes reading `Scorecard 12/24, Pockets of value, weakest: Ownership, 2026-12-08`). It finds the Client by company name or creates one with Status set to Prospect, then links them. It also creates a Deal named `[Company]: inbound` with Stage Lead, Offer AI Implementation Diagnostic, Source Scorecard, Client linked, and Follow-up due set to 2 working days later. Working days skip weekends and England bank holidays for 2026–27, which are listed in `src/util.js`.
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
   If that calendar also has other events, put text that only booking titles contain into `BOOKING_TITLE_MATCH`, for example `20-minute`.

`ZOHO_REFRESH_TOKEN` and `ZOHO_ACCOUNT_ID` secrets still work and take priority if set, so the manual curl route remains an option.
To redo the setup, delete the `zoho:refresh_token` key from the KV namespace.

The auto-reply is sent from Charles's own address, `SENDER_ADDRESS` (cnasomogiafo@phaseseventeen.com), an alias on the hello@ mailbox, so the same OAuth token and account id work. `FROM_ADDRESS` (hello@) is only used to find the Zoho account. Reply-To is left unset, so replies go to cnasomogiafo@. Keep the subject "Your AI Value Gap score: [score]/24": a Zoho Mail filter labels scorecard replies by it. The Zoho Mail API's `fromAddress` takes an email address only, not a display name, so the name recipients see ("Charles Nas-Omogiafo, Phase17") is the display name set for that address in Zoho Mail: Settings → Mail → Send Mail As → edit cnasomogiafo@ → Display name. If Zoho rejects the send, check the alias is enabled there. Before going live, send one test and check that the message headers show **SPF pass** and **DKIM pass**.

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

### Bookings: first run

On its first hourly run, the booking sync only notes the bookings already in the calendar and logs none of them, so past calls aren't imported. From then on, each new booking creates or updates the Contact and creates a Deal at Stage Discovery with Source Call booking, once only. A booking from an email already in Notion adds an Update ("Call booked") on that client instead.

## Testing

**Offline (no accounts needed):**

```sh
npm test
```

This runs 22 tests against mocked Notion, Zoho and Turnstile. They cover all three bands, duplicates, one open deal per client, personal email addresses, the email's links and advice, another origin, the honeypot, a failed Turnstile check, validation, the rate limit, a failed email, incomplete scorecards, scoring from the answers, booking sync, and the one-off Zoho setup.

**Live, before switching the form on for everyone:**

1. Take the scorecard three times with your own email, aiming for 0–8, 9–16 and 17–24. Each time, check that the right reply arrives and that a Contact, Client and Deal (with Source and Follow-up due set) appear in Notion. The second and third tries should add Updates instead of new records.
2. **Spam test:** this request should return 403 and create nothing:
   ```sh
   curl -i -X POST https://phase17-lead.<sub>.workers.dev/lead -H "Origin: https://example.com" -H "Content-Type: application/json" -d '{}'
   ```
3. **Failed-email test:** set a wrong `ZOHO_ACCOUNT_ID` secret (it overrides the looked-up one), submit once, check that the "Auto-reply failed, send manually" Update appears, then delete that secret.
4. **Booking test:** book a slot on the booking page with a test email. Within the hour, a Discovery deal should appear once, and only once.

Watch the logs while testing with `npx wrangler tail`.

## Keeping it tidy

- **Retention:** the privacy notice promises scorecard emails are kept for 12 months. Once a month, delete Contacts whose Notes start with "Scorecard" and are more than 12 months old, if no deal progressed. The Worker does not delete anything.
- **Secrets** (`NOTION_TOKEN`, `ZOHO_CLIENT_ID`, `ZOHO_CLIENT_SECRET`, `ZOHO_GRANT_CODE`, `TURNSTILE_SECRET`, optionally `ZOHO_REFRESH_TOKEN` and `ZOHO_ACCOUNT_ID`) are only ever stored as Worker secrets; the refresh token from setup lives only in the Worker's private KV. They are never stored in this repo.
- **Bank holidays:** add 2028 to `BANK_HOLIDAYS` in `src/util.js` at the end of 2027.
