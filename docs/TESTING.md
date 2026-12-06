# Testing

```bash
npm install
npm test                      # typecheck, unit tests, integration tests
node test/ui/smoke.cjs        # browser smoke test (needs the local Worker, see below)
```

## What the tests are

* **Unit tests** (`test/unit`): scheduling in recipient time zones (including daylight saving), query generation,
  signal extraction, scoring, date and availability logic, robots.txt, SSRF guard, contact extraction, reply
  classification, sensitive-content detection, credential encryption, password hashing, Zoho URL allow-list and error text.
* **Integration tests** (`test/integration`): the real Worker running under `wrangler dev --local` with a real local D1
  database, talking to **mock** servers that imitate Zoho (OAuth, accounts, folders, messages, send, reply), Tavily,
  an OpenAI compatible API and public business websites.
* **Browser smoke test**: signs in with Playwright and opens every tab and every Autopilot section looking for errors.

## What is NOT proven

The mocks are written from the providers' documented request and response shapes. They show that our code behaves
correctly when providers behave as documented. **No live Zoho, Tavily or AI call was made in these tests**, because
the credentials belong to you. Live behaviour is verified by you with the **Test connection** buttons, then by one
controlled campaign. See `docs/LIMITATIONS.md` for the specific assumptions most likely to need adjusting.

## Latest results

Recorded in `docs/integration-test-results.json` after each integration run (also summarised in the final report).

## Running the browser test by hand

```bash
rm -rf test/.tmp/state && npx wrangler d1 migrations apply gmnc --local --persist-to test/.tmp/state
npx wrangler dev --local --port 8799 --persist-to test/.tmp/state \
  --var MASTER_KEY:$(node -e "console.log(Buffer.alloc(32,7).toString('base64'))") --var SETUP_TOKEN:setup-token-for-integration &
curl -X POST localhost:8799/api/auth/setup -H 'X-GMNC: 1' -H 'content-type: application/json' \
  -d '{"email":"owner@grownownow.com","password":"correct horse battery staple 42","setup_token":"setup-token-for-integration"}'
node test/ui/smoke.cjs
```
