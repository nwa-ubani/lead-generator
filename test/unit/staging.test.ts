import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertStagingRecipient, assertStagingSender } from '../../src/staging.ts';
import { type Env } from '../../src/types.ts';
const env = { ENV_NAME:'staging',STAGING_TEST_SENDER:'staging@example.com',STAGING_TEST_RECIPIENT:'recipient@example.com' } as Env;
test('staging locks Zoho provider when dedicated sender and recipient are absent',()=>{
  assert.throws(()=>assertStagingSender({ENV_NAME:'staging'} as Env,'owner@example.com'),/locked/);
  assert.throws(()=>assertStagingRecipient({ENV_NAME:'staging'} as Env,'owner@example.com'),/locked/);
});
test('staging requires exact sender and single recipient, rejects externals and recipient lists',()=>{
  assert.doesNotThrow(()=>assertStagingSender(env,'STAGING@example.com'));
  assert.doesNotThrow(()=>assertStagingRecipient(env,'recipient@example.com'));
  assert.throws(()=>assertStagingSender(env,'hello@grownownow.com'),/locked/);
  for(const to of ['thirdparty@example.com','recipient@example.com,thirdparty@example.com','recipient@example.com\nthirdparty@example.com']) assert.throws(()=>assertStagingRecipient(env,to),/locked/);
});
test('production behavior remains unchanged by staging guard',()=>{
  assert.doesNotThrow(()=>assertStagingSender({ENV_NAME:'production'} as Env,'hello@grownownow.com'));
  assert.doesNotThrow(()=>assertStagingRecipient({ENV_NAME:'production'} as Env,'someone@example.com'));
});
