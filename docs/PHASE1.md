# Phase 1 — trustworthy customer discovery and outreach

This branch changes the existing GetMyNextCustomer Worker rather than rebuilding the product.
It preserves the current D1 schema, offers, settings, authentication, UI, credit limits and
approval controls. It does not publish a new production version or enable outbound sending.

## Improvements

- **Discovery:** all distinct source URLs are recorded per run, including pre-screened exclusions,
  rejected results, duplicates/merges, and accepted prospects. Repeated search hits are not unique buyers.
  When the same URL appears in inferred and explicit modes, the explicit request is preferred.
- **Contact research:** reads actual first-party opportunity and linked contact/career/team pages;
  ignores addresses hidden in scripts, comments and templates; rejects third-party domains as official site
  candidates. Published address, original source, and manual contact/application/profile routes are separate.
  A DNS-only MX lookup distinguishes nonexistent/null-MX domains from mail-configured or unconfirmed domains.
  This checks domain infrastructure only, not the existence or deliverability of an individual mailbox.
- **Mailbox:** pages through Inbox and Sent, with overlapping checkpoints and resumable bounded backfill.
  If the provider is malformed or coverage is incomplete, outreach fails closed.
  Matches replies by exact contact or unambiguous known conversation thread, not same-company-domain alone.
  Bounce matching requires the exact recipient. Unmatched/ambiguous mail stays available for owner review.
  Out-of-office replies delay follow-ups; declines, bounces and unsubscribes remain suppressed.
- **Outreach:** checks fresh mailbox coverage for initial messages as well as replies and follow-ups.
  An address change invalidates drafts for the old recipient. The scheduler is leased to avoid overlap;
  atomic claims prevent duplicate first messages and block suppressed recipients or globally paused sending.
  Gmail and other shared mail domains do not cause unrelated businesses to be treated as duplicates.
  A timed-out or interrupted send is never automatically retried. A unique matching recipient, normalized
  subject, near-attempt timestamp and matching body preview are required to reconcile it from Sent.
- **Visibility:** funnel shows published-email and manual channels separately. Conversations show actual
  incoming sender and manually sent messages in the related conversation; mailbox coverage status is visible.

## Verify

```sh
npm ci
npm run typecheck
npm run test:unit
npm run test:phase1
npm run test:integration
```

The Phase 1 direct integration test executes actual Worker request handlers, all SQL migrations against a
disposable in-memory SQLite database and mocked provider responses. It covers login, discovery/raw-result
logging, linked-contact extraction, contact changes invalidating drafts, deep Sent history preventing duplicate
outreach, distinct customers sharing Gmail, actual approved mock send and repeat run, replies beneath the
latest 50, unrelated employee email, invalid mailbox responses blocking sending, uncertain-send reconciliation,
and incremental history backfill exceeding 500 messages in both folders. No real email or paid search is sent.

In the development environment the full Wrangler/Playwright suite could not start because the runtime
reported `uv_interface_addresses returned Unknown system error 1`. Typecheck, 64 unit tests and the direct
Worker integration scenario passed. The direct harness does not certify Cloudflare runtime or browser behaviour,
and the existing older integration results are not new Phase 1 verification.

## Controlled deployment / release checklist

1. Verify the actual production Worker version and connected account. Back up D1 before any release; do not
   expose credentials or import private mailbox data into a public preview.
2. Keep live outreach disabled. Deploy this branch in an isolated environment first, using a separate database
   and test-only settings (never bind the production database to preview).
3. Run the existing full Wrangler + browser suite in a supported environment. Confirm the control centre,
   research/funnel and Conversations views. Review source-backed prospects; re-research existing no-contact
   candidates using the existing Research button. Verify no bogus email routes and no credit-cap breach.
4. In production only after approval, run read-only Zoho connection and mailbox sync. If history backfill is
   still in progress, repeat sync until coverage is confirmed. Prior suppression decisions are preserved;
   manually review legacy ambiguous matches rather than clearing them automatically.
5. Test a single owner-controlled address: send an approved test email, reply from that address, sync, verify
   reply linkage, stopped follow-up and no duplicate after repeating scheduler. Verify real provider response
   formats and Sent evidence. Keep outreach off until the owner approves actual external campaigns.
6. Run one small Tavily discovery/research cycle within the existing free-plan allowance. Compare distinct
   sources, actionable manual routes, source-evidenced emails, and credits per actionable prospect.
   Do not count test/mock records as customer leads or revenue.

## Remaining limits

- Mail coverage is bounded across runs and based on provider pagination; it cannot stop a reply that arrives
  after the final sync snapshot. Zoho summaries can truncate quoted material and message bodies. Use the
  original mailbox when a result is ambiguous. Multi-recipient messages still store the first To address
  in the legacy event schema; check any group/copy history manually before outreach.
- No deliverability guarantee, no SMTP probes, no paid verifier. Public contact forms are manual routes.
- Contacts from the prior implementation may need another research pass. New DNS checks run at research
  and before sending, but unknown DNS is labelled unknown, never as verified delivery.
- No ads, WhatsApp integration, checkout changes, or production deployment are part of this branch.
