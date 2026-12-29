export interface Env {
  DB: D1Database;
  /** base64, 32 random bytes. Encrypts credentials stored in D1. Set with `wrangler secret put MASTER_KEY`. */
  MASTER_KEY: string;
  /** One-time token that allows creating the first (owner) account. */
  SETUP_TOKEN?: string;
  /** Shared secret for the HTTP job endpoint (cron triggers do not need it). */
  JOB_SECRET?: string;
  /** Separate revocable read-only capability for the AI Office qualified source feed. Staging only. */
  OFFICE_BUYER_FEED_KEY?: string;
  PILOT_MAX_INITIAL_PER_DAY?: string;
  TAVILY_DAILY_HARD_CAP?: string;
  /** Test only: allow http/localhost provider URLs so mock servers can be used. Never set in production. */
  ALLOW_INSECURE_PROVIDER_URLS?: string;
  /** Test only: override the Tavily endpoint. */
  TAVILY_BASE_URL_OVERRIDE?: string;
  /** Test only: rewrite business-site fetches to a local mock server (requires ALLOW_INSECURE_PROVIDER_URLS=1). */
  TEST_SITE_BASE?: string;
  /** Test only (needs ALLOW_INSECURE_PROVIDER_URLS=1): skip the recipient business-hours check so tests run at any time. */
  TEST_IGNORE_SEND_WINDOW?: string;
  ENV_NAME?: string;
  STAGING_TEST_SENDER?: string;
  STAGING_TEST_RECIPIENT?: string;
}

export type Json = Record<string, any>;

export class HttpError extends Error {
  constructor(public status: number, message: string, public extra?: Json) {
    super(message);
  }
}
