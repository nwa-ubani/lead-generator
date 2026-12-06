# Setup guide

## 1. Deploy (about 5 minutes)

Requirements: Node 20+, a free Cloudflare account.

```bash
git clone <this repository> && cd lead-generator
npm install
npx wrangler login
./scripts/deploy.sh
```

The script creates a D1 database named `gmnc`, applies the migrations, deploys the Worker and stores three secrets:
`MASTER_KEY` (encrypts your integration credentials), `SETUP_TOKEN` (lets you create the owner account once) and
`JOB_SECRET` (for the optional HTTP job endpoint). They are written to `.deploy-secrets.txt` (git-ignored). Move
that file to a password manager and delete it.

Cloudflare may ask you to choose a `workers.dev` subdomain the first time. That is free.

Open the URL, click **First time? Create owner account**, enter your email, a password of 12+ characters and the setup token.
Setup is refused once an owner exists.

The scheduler runs every 10 minutes (cron trigger in `wrangler.jsonc`). It syncs the mailbox, processes due messages
and, if you turn it on, runs discovery once a day.

## 2. Zoho Mail

1. Open https://api-console.zoho.com (use the console for your data centre, for example `.eu` or `.in`).
2. You already created a **Self Client**. Copy its Client ID and Client Secret.
3. In **Integrations > Zoho Mail** enter them, the **accounts URL** and **Mail API URL** for your region
   (default `https://accounts.zoho.com` and `https://mail.zoho.com`), the sender `hello@grownownow.com`
   and, optionally, a personal BCC address. Save.
4. In the Self Client, choose **Generate Code**. Scopes: `ZohoMail.messages.ALL,ZohoMail.accounts.READ,ZohoMail.folders.READ`.
   Time duration: 10 minutes. Paste the code into **Temporary authorization code** and click **Exchange code** immediately.
5. Click **Test connection**. Every step should show a tick: token refresh, mailbox account id, sender address,
   Inbox and Sent folders, read access.

If a step fails the message says what to change (expired code, wrong region, missing scope, sender not on the mailbox).
The sender address must belong to the authorised mailbox; sending is blocked otherwise.

## 3. Tavily

Enter your API key in **Integrations > Tavily** and click **Test connection**. The test costs one credit and counts
toward today's limit. Searches are always `basic` depth (1 credit). The daily cap is 20 and cannot be raised from the
page. In your Tavily dashboard, keep pay-as-you-go overage turned off: the app stops at 20 a day and also stops if Tavily
reports a plan limit, but only Tavily can enforce your account-level billing setting.

## 4. AI provider (optional)

Choose OpenAI compatible (set base URL and model name) or Anthropic, enter the key and click **Test connection**.
Without a provider the app uses clearly labelled rule-based templates.

## 5. First campaign (live sending is off until you say so)

1. **Autopilot > Overview > Run discovery**. Review ranked prospects, open "Verified facts, assumptions and score".
2. **Research contact** reads the business's own public contact pages. Nothing is guessed.
3. **Draft outreach** puts a draft in **Approval queue**. Edit it, approve it. It is scheduled in the recipient's business hours.
4. Nothing leaves your mailbox yet. When you are happy, type `APPROVE FIRST CAMPAIGN` on the Overview tab.
5. Keep **manual** mode for the pilot. **Batch** lets you approve several at once. **Autopilot** only auto-approves
   strong, rule-based, non-sensitive first emails within the daily limit, and can only be enabled after step 4.
6. **PAUSE ALL SENDING** stops sending immediately. Mailbox sync continues so replies are still recorded.

## 6. Optional scheduler endpoint

The cron trigger needs no secret. To trigger the same job from another scheduler:

```bash
curl -X POST https://YOUR-WORKER.workers.dev/api/jobs/run -H "X-Job-Secret: $JOB_SECRET"
```

## Maintenance

* Change password: Integrations > Account (signs out all sessions).
* Rotating `MASTER_KEY` makes stored credentials unreadable; re-enter them afterwards.
* Backups: `npx wrangler d1 export gmnc --remote --output backup.sql`.
