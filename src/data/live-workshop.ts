// Single source of truth for the Dec 26, 2026 Live Workshop date. Kept
// separate from defense-workshop.ts (the Nov 29, 2026 event, now past and
// permanently switched to replay-promotion) so each dated page's own
// before/after logic stays independent.
//
// Dec 26, 2026 is after DST ends in the US (first Sunday in November), so
// ET here is EST, UTC-5. 12:00 PM EST = 17:00 UTC.

// false = no date set yet. /live-workshop then shows "next date coming soon"
// and the form puts people on the workshop list (source workshop-waitlist,
// Kit tag 21454867). To announce a date: set the ISO + label below, set this
// to true, and set MEET_WORKSHOP_URL in Cloudflare. Dec 26, 2026 was
// cancelled by the owner on Dec 17 (no one but a test address had registered).
export const LIVE_WORKSHOP_SCHEDULED = false;

export const LIVE_WORKSHOP_START_ISO = '2026-12-26T17:00:00Z';
export const LIVE_WORKSHOP_DURATION_MINUTES = 90;

export const LIVE_WORKSHOP_START_MS = new Date(LIVE_WORKSHOP_START_ISO).getTime();
export const LIVE_WORKSHOP_END_MS = LIVE_WORKSHOP_START_MS + LIVE_WORKSHOP_DURATION_MINUTES * 60 * 1000;

export const LIVE_WORKSHOP_DATE_LABEL = 'Saturday, Dec 26, 12:00 PM ET';
