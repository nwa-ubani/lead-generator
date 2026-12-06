# GetMyNextCustomer V3 — local sales autopilot pilot

This is a single-owner local integration layer alongside the preserved V2 app. It is NOT a public SaaS, and should never be exposed on a public network. No external accounts are connected by default. No money or email is sent by default.

## Try it (Mac / Python 3.10+)
Extract the ZIP, open Terminal in the `gmnc-v3` folder and run `python3 autopilot.py`. Open http://127.0.0.1:8766. Keep Terminal running. Add a test prospect using an example.com address and evidence, draft a message, approve it, and Run queue & sync. It will show `simulated` and never send. The private SQLite DB persists across restarts. The original V2 is in `getmynextcustomer-v2`; run its server separately for the earlier marketplace, qualification and sales coaching features. The two workspaces are not automatically synchronized yet.

## Connect official Gmail (only if hello@grownownow.com is actually a Gmail/Workspace mailbox)
In Google Cloud Console enable Gmail API and create an OAuth Web application client. Set the authorized redirect URI to `http://127.0.0.1:8766/oauth/callback`. Configure the consent screen and add the official mailbox as a test user if necessary. OAuth test-mode refresh tokens may expire. Export environment variables in Terminal (do not paste secrets into chat or commit them):

```
export GOOGLE_CLIENT_ID='YOUR_CLIENT_ID'
export GOOGLE_CLIENT_SECRET='YOUR_CLIENT_SECRET'
export OFFICIAL_EMAIL='hello@grownownow.com'
python3 autopilot.py
```

Click Connect official Gmail and authorize the correct mailbox. The backend checks the authenticated address; aliases or non-Google providers need a different integration. OAuth uses state, PKCE and offline access. Token is stored locally with restricted filesystem permissions, not in the browser. Disconnect locally removes the stored token; revoke access in Google account settings if needed. For a production deployment use encrypted secret storage, HTTPS, account isolation and Google verification where applicable.

## Real sending (explicitly opt in only after testing)
Stop the process. Export `ENABLE_LIVE_SEND=YES` and optionally `DAILY_CAP=5` (hard cap 10), then restart. Approve only actual evidence-backed messages to appropriate business contacts after reviewing applicable law and platform terms. Each approval is for one exact message; it does not enable autonomous bulk cold outreach. Gmail API sends from the authorized official mailbox; verify sent copies and incoming replies in Gmail. Optional CC is available per message. First outreach is blocked if Gmail reports a previous sent or incoming message for the same address. Follow-ups require an actual Gmail thread, reviewed draft, at least 72 hours since last contact, and at most two sent follow-ups. Before follow-up, the tool checks for thread replies, separately threaded replies, and delivery-failure messages (conservatively pauses if a possible bounce is found). Any detected inbound message stops follow-ups pending human review. Manual suppression blocks future drafts from sending. An ambiguous send outcome is marked uncertain and never retried automatically. A background thread processes the queue every 30 seconds while the machine/server runs. Turn off live send or cancel pending items to stop. Sync is periodic, not instantaneous; race conditions around new incoming messages remain possible. Recipient deliverability is not independently verified; use appropriate contacts and check evidence yourself.

## Optional discovery
`BRAVE_SEARCH_API_KEY` enables recent web search. A query is initiated manually; the app returns source links and excerpts. Search results must be reviewed and manually imported with a business email and evidence. No automatic decision-maker enrichment, scheduled lead discovery, email verification, AI draft generation or autonomous reply handling is connected in this layer. Search usage may cost money; do not enable without reviewing your provider terms. No Paystack integration; quotes and cleared payments are recorded manually. No payments are inferred from messages.

## Production requirements
Hosted authenticated server with durable worker, database and encrypted tokens, tenancy isolation, provider verification and applicable data policies, email deliverability/consent safeguards, discovery and research scheduling, AI with human-review gates, integrated V2 features and verified payments. The local app isn't a production deployment. Current implementation has no app-level login and must stay on loopback. The API only accepts localhost Host, mutations require a random CSRF token, OAuth has a state and PKCE challenge. A trusted local machine is required. Never distribute the `private` folder. Gmail API and Brave calls need real credentials and network access; simulated tests do not prove live integration.
