// Only callable from the staging-only branch, no production fallback.
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const conf=JSON.parse(readFileSync('wrangler.jsonc','utf8'));
const db=conf.d1_databases?.[0];
if(conf.name!=='getmynextcustomer-phase1-staging'||conf.vars?.ENV_NAME!=='staging'||conf.vars?.PILOT_MAX_INITIAL_PER_DAY!=='1'||conf.vars?.TAVILY_DAILY_HARD_CAP!=='3'||conf.d1_databases?.length!==1||db?.database_id!=='ddcc7516-a1af-4ad2-bcdb-9ba03a39de7b'||db?.database_name!=='gmnc-phase1-staging'||db?.binding!=='DB'||conf.triggers?.crons?.length!==0||conf.routes?.length||conf.preview_urls!==false) throw Error('Refusing to deploy: isolated staging config mismatch');
const r=spawnSync('npx',['wrangler','deploy','--config','wrangler.jsonc','--name','getmynextcustomer-phase1-staging','--keep-vars'],{stdio:'inherit'});
if(r.error) throw r.error;
process.exit(r.status ?? 1);
