// Pure scheduling helpers: recipient-local send windows. Testable without a database.
import { localDate, localParts } from './util.ts';

export interface Window { startHour: number; endHour: number }

/** True if `at` falls inside Mon-Fri business hours in the recipient's time zone. */
export function inWindow(tz: string, at: Date, w: Window): boolean {
  const p = localParts(tz, at);
  return p.weekday >= 1 && p.weekday <= 5 && p.hour >= w.startHour && p.hour < w.endHour;
}

/** Earliest time at or after `from` that is inside the recipient's window. Searches in 15 minute steps for up to 10 days. */
export function nextSlot(tz: string, from: Date, w: Window): Date {
  const step = 15 * 60 * 1000;
  let t = Math.ceil(from.getTime() / step) * step;
  for (let i = 0; i < 10 * 96; i++, t += step) if (inWindow(tz, new Date(t), w)) return new Date(t);
  return new Date(from.getTime() + 86400000);
}

export const dayKey = (tz: string, at: Date) => localDate(tz, at);
