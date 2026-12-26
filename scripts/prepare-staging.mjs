// Generate config only. No Cloudflare calls or deploys. Use a verified new empty D1 database.
import { writeFileSync, existsSync } from 'node:fs';
const [name,id] = process.argv.slice(2);
const productionId = 'ae73c7bc-beba-4292-a1b5-5f647638d22f';
if (name !== 'gmnc-phase1-staging' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id ?? '') || id.toLowerCase() === productionId || /^0{8}-0{4}-0{4}-0{4}-0{12}$/.test(id)) {
  throw Error('Provide the UUID of the verified new gmnc-phase1-staging database. Production is forbidden.');
}
const file='wrangler.staging.local.json';
if (existsSync(file)) throw Error('Staging config already exists. Verify its binding rather than overwriting it.');
writeFileSync(file, JSON.stringify({name:'getmynextcustomer-phase1-staging', main:'src/index.ts', compatibility_date:'2025-09-01', compatibility_flags:['nodejs_compat'], workers_dev:true, preview_urls:false, triggers:{crons:[]}, d1_databases:[{binding:'DB',database_name:name,database_id:id,migrations_dir:'migrations'}], vars:{ENV_NAME:'staging',PILOT_MAX_INITIAL_PER_DAY:'1',TAVILY_DAILY_HARD_CAP:'3'}, observability:{enabled:true}},null,2)+'\n',{flag:'wx'});
console.log('Generated staging-only config; no deployment performed. Email blocked until separate test addresses configured.');
