export const TZ = 'America/Montevideo';

/** Minutes the zone is ahead of UTC at that instant (Montevideo: -180) */
export function tzOffsetMinutes(at: Date, tz = TZ) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
      .formatToParts(at)
      .map((p) => [p.type, p.value]),
  );
  const asUtc = Date.UTC(+parts.year!, +parts.month! - 1, +parts.day!, +parts.hour!, +parts.minute!, +parts.second!);
  return Math.round((asUtc - Math.floor(at.getTime() / 1000) * 1000) / 60_000);
}

/** ISO 8601 in the zone's local time with its offset, e.g. 2026-11-01T22:37:24-03:00 */
export function localIso(at: Date, tz = TZ) {
  const offset = tzOffsetMinutes(at, tz);
  const local = new Date(at.getTime() + offset * 60_000).toISOString().slice(0, 19);
  const sign = offset < 0 ? '-' : '+';
  const abs = Math.abs(offset);
  return `${local}${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
}

/**
 * A since/until bound from the agent: a bare date (YYYY-MM-DD) is the start of that day in the zone, or the start
 * of the next day when it's an inclusive end; anything else must parse as a date-time.
 */
export function parseBound(value: string, end: boolean, tz = TZ): Date {
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (day) {
    const utcMidnight = Date.UTC(+day[1]!, +day[2]! - 1, +day[3]! + (end ? 1 : 0));
    // The zone's midnight is utcMidnight minus its offset; take the offset at that moment
    const guess = new Date(utcMidnight);
    return new Date(utcMidnight - tzOffsetMinutes(new Date(utcMidnight - tzOffsetMinutes(guess, tz) * 60_000), tz) * 60_000);
  }
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) throw new Error(`"${value}" isn't a date (YYYY-MM-DD) or an ISO date-time`);
  return at;
}
