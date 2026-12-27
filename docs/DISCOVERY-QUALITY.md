# Fresh buyer discovery: staged improvement

The live retest returned 32 unique sources across two rounds but no verified active buyer. Two promising listings were already closed upon direct inspection.

## Changes
- Direct buyer and agency searches allocate the first credit to a seven-day, source-restricted search on original LinkedIn, Reddit, Indie Hackers and Hacker News posts. These use buyer language rather than stacking extra professional terms. Additional budget allows broader procurement/direct company sources. Search preview shows the date window and included domains. The provider's documented publication-date fields are requested; the focused lane filters out results missing a date. Dates are estimates, not proof the request is still open.
- Reject social profile/index URLs, freelancer self-promotions and articles. Recognize first-person asks. A direct commercial request surfaced by a partnership search can enter research without pretending its buyer is an agency.
- Up to three original source pages checked per run using safe public HTTPS GETs, robots policy, bounded redirects and size/timeout limits. Closed or removed source rejects; login, blocked, inaccessible, and unknown availability remain unverified. Rechecking the original request precedes any paid contact research, preventing spend on closed or unreadable requests.
- The explicit Tavily-discovered initial outreach gate requires a freshly verified open source, supplier eligibility, published contact and research queue clearance. Verification expires after seven days. No existing manually added/recovery/inferred records are changed by this gate. A readable page alone is never proof of active buying intent.
- No new schema, credentials, quotas, provider integrations, real sends or production deployment. The last free credit remains separately bounded by the existing stage daily and monthly limits.

## Verification
- Mock tests include an exact buyer request whose original post requires login, a stale indexed snippet whose source now says Opportunity Closed, and a social profile mirror. None enter qualified/outreach-ready counts. A blocked research request consumes zero additional credits. Direct positive open-request and stale approval guards are unit-tested.
- Tavily documents the **time_range**, **include_published_date**, **filter_by_published_date**, and **include_domains_mode** fields: https://docs.tavily.com/documentation/api-reference/endpoint/search
- Live yield depends on actual recent requests and public accessibility. The change does not guarantee buyers. No bypass of login or robots; manual evidence review is necessary when source fetch is unavailable.

Staging-only branch; do not merge staging configuration into production.
