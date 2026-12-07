# Outstanding limitations

Read this before the first live campaign.

## Not yet verified live
1. **No deployment URL yet.** I had no Cloudflare credentials in my environment, so I could not deploy. The Worker builds
   (`wrangler deploy --dry-run` passes) and runs locally. You deploy with `./scripts/deploy.sh`.
2. **Zoho, Tavily and AI were tested only against mocks.** Points most likely to need a small fix once you test live:
   * Zoho list responses: field names (`fromAddress`, `summary`, `receivedTime`, `threadId`) are parsed tolerantly but
     were not observed from a real mailbox.
   * Zoho reply action (`action: "reply"` on the message id) is used for threaded follow-ups. If Zoho rejects it for your
     account, the follow-up is recorded as failed (not retried). Tell me and I will switch to a new message with `Re:`.
   * The Zoho message `summary` is short. Reply and bounce classification reads that summary, not the full body.
   * Tavily `published_date` appears only for news-type results. General results often have no date; those show
     "date unverified" and score lower on timing.
3. **Message ids**: duplicate prevention relies on Zoho's Sent list. Only the latest 50 messages in each folder are read per sync.

## Behaviour you should know
* **Discovery quality depends on Tavily snippets.** Listings on job boards give no company contact; the app spends one
  credit to find the business website, then reads its public pages. Many businesses publish no email: those stay
  "needs contact" and are never guessed.
* **Rule-based decision-maker detection is weak.** Contacts are usually role mailboxes (hello@, partnerships@). Authority scores reflect that.
* **Availability is an estimate** unless a deadline or closed notice is in the text. The app says which.
* **Reply classification is keyword based.** Ambiguous replies are treated as a reply (sequence stops), which is the safe direction. Out-of-office replies delay follow-ups by a week.
* **Sending window defaults to 09:00 to 16:00, Monday to Friday, in the recipient's zone.** Zones are inferred from country; if unknown the owner's zone (Africa/Lagos) is used. Public holidays are not considered.
* **Autopilot is deliberately narrow:** first emails and follow-ups drafted from the rule-based templates, score 60 or more, no pricing or sensitive wording, within the daily limits. AI drafts and every reply to a customer always wait for you.
* **Compliance is yours.** B2B cold email is regulated differently in Nigeria (NDPA), the UK (PECR/GDPR), the EU and the US (CAN-SPAM, which requires a postal address). The signature field is where you add it. The app only contacts addresses published by the business itself, includes an opt-out line and honours opt-outs, but it does not give legal advice.
* **Free plan limits:** Workers allow about 50 outbound requests and 50 database queries per invocation. The app keeps each job small (discovery, research and sync run separately; research handles 3 to 4 prospects per run). Heavy use may need the paid Workers plan, which I did not enable.
* **Password hashing** uses PBKDF2 with 100,000 iterations, the maximum Workers allows. Use a long passphrase.
* **Single owner.** There is one login, no teams or roles.
* **Payments are manual.** Quotes and cleared payments are recorded by you; nothing is inferred from email and no payment provider is connected.
* **V2 workspace sync** stores your offer and opportunities as one JSON document with version checking. Two browsers editing at once will get a "reload" prompt rather than a silent overwrite.
* **Marketplace** keeps the V2 model (public requests, private keys) with IP rate limits. It has no moderation tools.
* Vercel Pro was **not confirmed**, so Vercel support was not built.

## Offers
* **Matching is keyword based**, not semantic. An offer's search phrases, buying signals and industries decide what matches; thin phrases mean weak matches. Use the discovery plan preview and the match scores to tune them.
* **Negative keywords filter results after search.** Tavily is not given exclusion operators, so a negative keyword saves no credits; it only keeps bad results out.
* **Budget comparison never converts currencies.** A budget in another currency than the offer is shown but not judged.
* **Capacity is informational.** Weekly capacity is shown in recommendations; the app does not track how much work you have already sold.
* **The goal (cash or long-term) shifts search effort and ordering.** It does not change qualification scores or guarantee cash.
* **The starter GrowNowNow offers are drafts.** Prices, proof and delivery terms are intentionally empty until you add them.

## Discovery modes
* **Inferred modes are heuristics.** Problem, opportunity and trigger prospects come from rules over search snippets and public pages. Expect false positives: that is why they are scored separately, capped at 75, and always need your approval.
* **Problem-based discovery depends on Tavily returning discussion posts** from the sites in its list (Reddit, Hacker News, Indie Hackers, Quora and a few forums). Many posts are anonymous, so there is usually no contact; the action is a public reply.
* **Opportunity checks read the homepage and one blog page only.** A gap such as "no email sign-up" means none was found on those pages, not that none exists anywhere. Sites that block automated access (robots.txt) or render content with JavaScript cannot be assessed and are not guessed.
* **Trigger company names come from headlines.** Headlines that do not follow a "Company raises/launches/expands" pattern are skipped. Seasonal triggers are matched to the current month's terms.
* **Opportunity candidates cost nothing to analyse but the research step is limited** to a few prospects per click on the free Workers plan (subrequest limit). Analyse in batches.
* **Recovery reads Zoho message summaries, not full email bodies.** Classification (enquiry, price, decline) is keyword based on that summary and the subject. It scans up to 200 messages per folder per click and remembers where it stopped. Threads are grouped by the other person's address, not by Zoho thread id.
* **Recovery follow-ups to your own last message** are sent as a new message, not a threaded reply, because only incoming messages are used as the reply target.
* **Recovered conversations are never auto-sent.** Every follow-up needs your approval and live sending enabled.
* **Tavily credit use is exact for searches, not for research.** Each web search and each "find official website" step costs one basic credit and is counted; the app stops at your daily limit. Your Tavily plan's own monthly allowance and overage setting are only visible in your Tavily dashboard.

## Qualification rules are heuristics

Classification, location and employment detection read the text a search returns, which is often a short snippet. Some real opportunities will be sent to the research queue or rejected wrongly, and some weak ones will pass. Every rejection is logged with its reason and can be restored. The rules were checked against the first live GrowNowNow results (a US-only listing, one job on two aggregators, advice articles, and two genuine leads) but not against a wide sample.
