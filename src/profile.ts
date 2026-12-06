import type { Env } from './types.ts';
import { getSetting } from './settings.ts';
import { DEFAULT_PROFILE, type Profile, parseProfile } from './discovery-core.ts';

export async function getProfile(env: Env): Promise<Profile> {
  const raw = await getSetting(env, 'business_profile');
  return raw ? parseProfile(raw) : DEFAULT_PROFILE;
}
