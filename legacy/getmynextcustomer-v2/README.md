# GetMyNextCustomer v2 — GrowNowNow

Local, mobile-friendly sales-workspace MVP. No real customers or paid results are seeded. This project does not launch or charge customers.

## Run the complete local version
1. Extract the ZIP. Open Terminal in the extracted `getmynextcustomer-v2` directory.
2. Run `python3 server.py` (Python 3.10+; no dependencies).
3. Open http://127.0.0.1:8765 in your browser. Keep Terminal open.
4. Configure your offer and search terms. Find buyers > Discover for my offer searches up to three saved phrases; review each result. The Buyer requests tab allows publishing a real request, finding matching requests, submitting proposals and viewing private buyer replies. To test, use two separate browser profiles; label all test requests TEST and close them afterward.

The standalone preview HTML works without a backend for offer setup, manual leads, sales desk, guidance, pipeline, payments ledger and repeat sales. HN direct search may work where network and browser CORS permit. The shared buyer marketplace and server-side integrations require the server. Seller records are browser-local, so back up your workspace; moving between file/server origins may require export/import. Buyer request keys are private credentials. SQLite holds buyer requests/proposals/replies on the server.

## Optional integrations (not enabled or billed)
- Hacker News search via Algolia: no API key; public discussions are only possible signals. https://hn.algolia.com/api
- Remotive public jobs API: no API key; follow provider attribution and usage restrictions and review terms before any commercial distribution. https://remotive.com/remote-jobs/api
- Broad web search: set `BRAVE_SEARCH_API_KEY` in the server environment. Review provider limits and costs. https://api-dashboard.search.brave.com/documentation/services/web-search
- AI reply coaching: set `OPENAI_API_KEY` and optionally `OPENAI_MODEL` (default `gpt-4.1-mini`). The UI requests a reviewed draft, not autonomous sending. Buyer text, relevant offer context and proof are sent to the configured API; avoid sensitive data. Default coach uses local rules without fees. Keys stay on the server.
- Payment: enter your existing hosted checkout or invoice link. Ledger is manual; no payment processing or bank reconciliation is connected.

## Sales workflow
1. Define offer, ideal buyer, problem, outcome, pricing floor, delivery, exclusions, proof and channel.
2. Discover candidates via connected sources, buyer marketplace, manual search links, referrals and inbound enquiries. Capture original source, date, text, contact and status. Distinguish candidate match from verified demand.
3. Qualify evidence, intent, fit, budget, timing and decision maker. 0–100 heuristic; weak fit, closed or opt-out suppresses priority.
4. Create first contact, discovery questions, follow-up, objection reply, quote, deposit request, balance reminder, delivery, feedback/referral and repeat offer. Review before sending. Marketplace proposals are sent only with explicit confirmation; email/WhatsApp are opened for manual sending. Track conversation history and reminders. Buyer can reply in private inbox and seller can check replies.
5. Quote scope, total, payment terms, delivery. Record buyer acceptance separately. Record cleared payments with reference/date, then mark won, track outstanding balance and fulfill. Follow-up and repeat-contact gates protect opt-outs and consent.
6. Review open value, outstanding balance, cash received and win rate. Export private backup.

## Validation performed
- JS syntax checked; Node tests verified scoring, pricing-objection classification, opt-out, acceptance, ledger math and repeat-consent gates.
- Local HTTP API tests verified publishing, matching, discovery, proposals, duplicate rejection, private inbox access, buyer replies, private seller reply retrieval, closing and rejection of new proposals on closed requests.
- External HN and Remotive requests failed with network URLError in the test environment. No live results verified. Brave and OpenAI optional integrations have not been exercised with credentials.
- Chromium full UI test blocked by the environment (ERR_BLOCKED_BY_ADMINISTRATOR). No claim of full end-to-end UI validation.

## Before public paid launch
This is not production-hardened. Add authentication, secure multi-tenant storage, secret management, moderation, reporting/abuse controls, monitoring, verified buyer acquisition, data protection and deletion/export policy, rate limits backed by durable storage, provider terms/licensing review, user-specific quotas, automated payment verification and tested billing. Add authorized social, search and messaging integrations as appropriate, and test live source quality. No auto-monitoring, push notifications, scheduled outreach, actual buyer population or guarantee of sales. Use an authenticated deployment before enabling paid APIs on a public server. Never expose raw API keys or private buyer tokens.
