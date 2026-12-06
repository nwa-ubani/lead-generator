# GetMyNextCustomer V3.1: sales automation platform

A single-owner, server-backed sales platform for GrowNowNow. It replaces the V3 local pilot with a hosted
Cloudflare Worker, a persistent D1 database, encrypted integration settings and a protected scheduler.
All V2 features (offer setup, lead qualification, sales desk, pipeline, buyer marketplace, quotes, payments
ledger, repeat sales) are preserved in the same interface. New tabs, in order after Offer & settings: **Offers** (business profile and multiple offers), **Integrations** (Zoho Mail, Tavily, AI provider, outreach automation, logs), **Outreach** (approval queue, scheduled, sent, needs attention, follow-ups, calendar), **Conversations** (threads, replies, reply approval) and **Autopilot** (discovery, prospects, assistant, sales, do-not-contact).

## What it does

| Area | Behaviour |
| --- | --- |
| Zoho Mail | Self Client authorization code exchange, encrypted refresh token, automatic account id lookup, send through the Zoho Mail API from `hello@grownownow.com`, Inbox and Sent sync, optional BCC, threaded follow-ups (Zoho reply action), connection test with actionable errors. |
| Discovery | Server-side Tavily **basic** searches built from the offer profile, 20 credits per day hard cap, source URL, dates with their basis, buying signals, availability checks, research of the business site (robots.txt respected), ranking by relevance, intent, budget, timing, authority and contact route. Verified facts and assumptions are stored separately. |
| Offers | Any number of independent products or services, each with its own search phrases, buying signals, pricing floor, decision-makers and proof. Discovery, matching, scoring, drafting and recommendations all use them. See [docs/OFFERS.md](docs/OFFERS.md). |
| AI assistant | Provider independent (any OpenAI compatible API, or Anthropic). Web and email text is wrapped as untrusted data. Rule-based fallback is labelled when no AI is configured. Never auto-sends. |
| Outreach | Manual, batch and bounded autopilot modes (starts in manual). Approval queue, sending calendar in recipient time zones, 5 initial emails per day, duplicate prevention, suppression, retry protection, global pause. |
| Safety | Follow-ups stop on reply, decline, bounce or unsubscribe. Every follow-up needs a fresh successful mailbox sync (fails closed). Pricing, discounts, terms, payment and sensitive replies always need human approval. Live sending is OFF until you approve the first campaign. |
| Security | Owner login (PBKDF2), HttpOnly SameSite=Strict sessions, CSRF header and origin checks, AES-256-GCM encrypted credentials, masked settings, protected job endpoint, security headers. |

## Hosting decision

I inspected the app first: a static UI with browser-local data, a Python server with SQLite, and a local Python
autopilot with a Gmail token file. Hosting choice: **Cloudflare Workers + D1 on the free plan**.

* Your Vercel team does not expose its plan through the API available to me, so Pro could not be confirmed. Nothing was assumed.
* Workers include a persistent SQL database (D1), cron triggers and static assets inside the free allowances, with no paid add-on.
* No hosting was bought and no billing was activated.

## Quick start

See [docs/SETUP.md](docs/SETUP.md) (about 15 minutes). Short version:

```bash
npm install
npx wrangler login
./scripts/deploy.sh
```

Then open the printed URL, create the owner account with the setup token, and fill in **Integrations**.

## Run locally

```bash
cp .dev.vars.example .dev.vars   # edit the three values
npm run db:migrate:local
npm run dev                      # http://localhost:8787
```

## Tests

```bash
npm test          # typecheck + 18 unit tests + 71 integration tests (including an authenticated browser run) (local Worker, local D1, mock providers)
```

Read [docs/TESTING.md](docs/TESTING.md) and [docs/LIMITATIONS.md](docs/LIMITATIONS.md) before relying on this.
The integration tests use **mock** Zoho, Tavily and AI servers. They prove the application logic. They do not prove that
the live providers accept these calls; that is checked with the Test Connection buttons using your credentials.

## Layout

```
src/            Worker (API, auth, Zoho, Tavily, discovery, AI, outreach, sync, marketplace)
public/         V2 interface (preserved) + platform.js (Autopilot, Integrations) + login
migrations/     D1 schema
test/           unit, integration (mocks) and browser smoke tests
legacy/         original V3 zip contents, unchanged, for reference
scripts/        deploy.sh
```
