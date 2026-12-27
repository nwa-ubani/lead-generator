# Direct-source radar (staging pilot)
The initial Tavily test returned 40 distinct URLs and no qualified buyers. Do not buy additional discovery credits to compensate for poor signal.

## Workflow
1. Start from permitted public original procurement pages and buyer-authored notices or approved agency contract feeds. Read the actual notice, full scope, closing date and response requirements; never infer location eligibility or contact permission.
2. In Autopilot > Source radar, enter a reviewed record or import an array (1–30 records). Capture buyer, original HTTPS URL, tender reference, review date, explicit current availability, exact deadline, supporting evidence, matched offer, fit/eligibility notes, published response channel and budget. Distinct lots share a buyer but have separate references. Query tracking parameters are discarded. Re-importing updates the same record.
3. The radar computes open/reachable/review-ready/blocked/rejected separately. The check expires after seven days; expiry-day deadlines need a fresh time-zone-aware check. A published submission inbox is a public response route, not a validated deliverable mailbox or consent to generic cold outreach. Records already associated with current prospect/suppression/known sent/queued email stay blocked.
4. Review-ready requires original or buyer-authorized source, future deadline, fresh review, explicit commercial request, confirmed scope and eligibility evidence, and a public response route. Manual eligibility is not independent verification. Partial/unknown/paid-access requirements stay out of review-ready. A rejected but open tender is still counted in open-source yield.
5. No automated prospect creation or enrichment, no contact uploads to third-party APIs, no live sends, no paid credits, no scheduled worker jobs. This is a separate staging-only owner-authenticated evidence ledger; it uses existing key/value storage and requires no migration. Normal discovery funnel is unchanged.
6. The next step is measuring repeatable source yield and proving 5–10 eligible, serviceable, reachable buyers, not promoting the manual ledger into the sending queue. Source pages are manually reviewed or obtained through permitted APIs; no logged-in scraping, circumventing marketplace restrictions, or bypassing source terms.

## Mail identity safety
Apply the original journey test finding to the current staging code: a provider conversation thread cannot establish who sent the message. A reply requires an exact sender and consistent prospect association; unknown participants remain unmatched. Bounce matching remains based on exact failed recipient. No real mailbox or external provider calls in testing.

## Verification
Unit tests validate URL/date/evidence, expiry, source, scope, eligibility, paid routes, suppression and classification. Actual Worker/SQLite tests cover staging-only/auth gates, imports, reference dedupe, existing suppressions, absence of prospect/messages/search usage and an unknown sender inside a known provider thread. Source files containing manually reviewed real public notices remain separate from the source repository.
