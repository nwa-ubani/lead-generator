# Discovery modes

Discovery has six modes. Pick any combination in **Autopilot > Overview**. Web modes use basic Tavily searches
(1 credit each) inside the daily cap. **Opportunity recovery uses no credits.** Discovery never contacts anyone.

| Mode | Finds | Track | Credits |
| --- | --- | --- | --- |
| Explicit buying intent | Active requests for products, services, freelancers, agencies and quotations (including RFPs and quote requests) | Explicit | Yes |
| Problem-based intent | Public discussions where someone describes a problem your offers solve, without naming the service | Inferred | Yes |
| Business opportunity | Businesses with a gap you can see on their own public website | Inferred | Yes (candidates), none for the site check |
| Partnerships | Agencies and providers looking for contractors, subcontractors or extra delivery capacity | Explicit | Yes |
| Business triggers | Funding, launches, expansion and seasonal campaigns from dated news | Inferred | Yes |
| Opportunity recovery | Revivable conversations in your own Zoho history | Recovery | No |

## Explicit intent and inferred need are kept apart
* **Explicit** prospects have an actual request. They carry an *explicit intent* score.
* **Inferred** prospects (problem, opportunity, trigger) have NOT asked to buy. They carry a separate *inferred need* score,
  capped at 75, built from the strength of the evidence, offer fit, freshness, industry and contact. They are listed after all explicit prospects.
* Every inferred conclusion is stored as an **inference** with its basis and the words "they have NOT asked to buy", apart from the **verified facts** it came from.
* Inferred prospects get one considered first message and no automatic follow-ups. Their drafts never say or imply they asked for anything,
  always need your explicit approval, and are never auto-approved by autopilot.
* **Recovered** prospects are scored on their own (conversation state), not as buying intent.

## What each mode does
* **Searches.** Each active offer is searched in each chosen mode. Explicit searches use your professional search phrases (plus agency and quotation forms).
  Problem searches use the plain-language problem phrases you write on each offer (for example "our email open rates are low") against public discussion
  sites. Trigger searches use news. Partnership searches look for agencies seeking contractors. Opportunity searches look for company sites in your target industries and markets.
  Credits are split across modes by the goal you pick, then across offers (prioritised offers get more). Searches already run in the last 14 days are not repeated.
* **Problem-based.** A post is kept only if it describes a business problem (not a personal one) that matches one of your offers. No usernames or personal details are stored.
  There is no private contact: the channel is the public thread, and the suggested action is to answer helpfully in public.
* **Business opportunity.** Candidates are company sites (news sites and directories are excluded). **Research** reads the public homepage and blog (robots.txt respected) and records
  only gaps it actually sees: no blog, a blog not updated for 180+ days, no email sign-up, thin homepage copy, no meta description. A candidate with no observed gap is rejected. Nothing is invented.
* **Partnership.** Kept only when the text shows an agency-type organisation asking for outside delivery capacity. Drafts are contractor introductions.
* **Trigger.** The company and event are read from the headline; dated news is required for freshness. Research finds the company website (1 credit) and a public contact.
* **Recovery.** Reads older Inbox and Sent mail a limited number of pages per scan and continues where the last scan stopped. It finds unanswered enquiries,
  unfinished negotiations, interested prospects who went quiet, and sent emails with no reply (after at most two). People who declined, unsubscribed or bounced are suppressed automatically;
  automated senders, receipts and your own addresses are ignored. Follow-ups are saved as threaded replies with no placeholders and wait for your approval.

## The dossier
Every prospect has a **Dossier** button with: source URL and date, evidence, business and product, target customer, likely decision-maker (from your offer profile, marked unverified unless you entered a name),
verified contact channel, recommended offer with pricing guidance and proof, budget evidence, freshness and availability, why it is relevant, recommended outreach approach, suggested next action,
previous outreach status, and the verified facts shown separately from the inferred opportunities.

## When Run discovery is disabled or fails
The Overview shows the exact reason and what to do, for example: no Tavily key saved, today's credits used up (with the reset time), credits-per-run set to 0, every offer paused,
no mode selected, offers required for the inferred modes, or Zoho not connected for recovery. A failed search mid-run keeps what it found and reports the failure.
