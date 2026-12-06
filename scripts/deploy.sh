#!/usr/bin/env bash
# One-time Cloudflare deployment (free plan). Run on YOUR computer after `npx wrangler login`.
# Creates a D1 database, applies migrations, generates and stores secrets, deploys the Worker.
set -euo pipefail
cd "$(dirname "$0")/.."

echo "Checking login..."
npx wrangler whoami >/dev/null 2>&1 || { echo "Run: npx wrangler login"; exit 1; }

if grep -q '00000000-0000-0000-0000-000000000000' wrangler.jsonc; then
  echo "Creating D1 database 'gmnc' (free plan)..."
  OUT=$(npx wrangler d1 create gmnc 2>&1) || { echo "$OUT"; exit 1; }
  ID=$(echo "$OUT" | grep -Eo '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' | head -1)
  [ -n "$ID" ] || { echo "Could not read database id from:"; echo "$OUT"; exit 1; }
  sed -i.bak "s/00000000-0000-0000-0000-000000000000/$ID/" wrangler.jsonc && rm -f wrangler.jsonc.bak
  echo "Database id $ID written to wrangler.jsonc"
fi

echo "Applying migrations..."
npx wrangler d1 migrations apply gmnc --remote

# Deploy first so the Worker exists, then add secrets.
npx wrangler deploy

SECRETS_FILE=.deploy-secrets.txt
if ! npx wrangler secret list 2>/dev/null | grep -q MASTER_KEY; then
  MASTER_KEY=$(openssl rand -base64 32); SETUP_TOKEN=$(openssl rand -hex 24); JOB_SECRET=$(openssl rand -hex 24)
  umask 077
  printf 'MASTER_KEY=%s\nSETUP_TOKEN=%s\nJOB_SECRET=%s\n' "$MASTER_KEY" "$SETUP_TOKEN" "$JOB_SECRET" > "$SECRETS_FILE"
  printf '%s' "$MASTER_KEY"  | npx wrangler secret put MASTER_KEY  >/dev/null
  printf '%s' "$SETUP_TOKEN" | npx wrangler secret put SETUP_TOKEN >/dev/null
  printf '%s' "$JOB_SECRET"  | npx wrangler secret put JOB_SECRET  >/dev/null
  echo
  echo "Secrets stored in Cloudflare and saved to $SECRETS_FILE (git-ignored)."
  echo "Move that file into your password manager, then delete it. Losing MASTER_KEY means saved integration credentials must be re-entered."
fi
echo
echo "Done. Open the workers.dev URL printed above, choose 'First time? Create owner account' and use SETUP_TOKEN from $SECRETS_FILE."
