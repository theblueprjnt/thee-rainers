export const prerender = false;

// GET /api/daily-pulse
// Called every morning by GitHub Actions (.github/workflows/daily-pulse.yml).
// Requires Authorization: Bearer CRON_SECRET.
//
// Sends to the owner's Telegram (TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID):
//   - Mondays: the weekly scoreboard (last 7 days, Stripe + Kit).
//   - Dated reminders from REMINDERS below (dates are New York dates).
// Any other day it sends nothing. Add ?force=scoreboard to send the
// scoreboard on demand (used to test it).
//
// Env: CRON_SECRET, STRIPE_SECRET_KEY, KIT_API_KEY, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID

import type { APIContext } from 'astro';
import Stripe from 'stripe';
import { env as cfEnv } from 'cloudflare:workers';
import { sendTelegramAlert } from '../../lib/telegram';

const KIT_WORKSHOP_LIST_TAG_ID = '21454867'; // workshop-waitlist: "save my seat for the next date"

// One-off reminders, keyed by New York date (YYYY-MM-DD). Delete when past.
const REMINDERS: Record<string, string> = {
  '2026-12-27':
    '💸 Masterclass is $39 from today until end of Mon Jan 4. Launch email "new year, new fundamentals" goes 10:00 AM ET. ' +
    'Check: open theerainers.com/masterclass, the page should show $39 and checkout should show "New Year Masterclass −$18".',
  '2027-01-04':
    '⏳ Last day at $39. "last day at $39" email goes 8:00 AM ET. Price returns to $57 automatically at midnight ET.',
  '2027-01-05':
    '📬 Today: add the older subscribers to the sequence "Welcome – older subscribers" (app.kit.com/sequences/3018031). ' +
    'In Kit → Subscribers, filter: subscribed Jun 16 – Dec 16 2026, NOT tagged cold_nonopener_dec2026 / Buyers / Footwork / Masterclass / ' +
    'Workshop / Workshop Live / Workshop Replay / workshop_nov29_* / Full Bundle / The Shadowboxing Blueprint / KIT_GREATNESS_TAG_ID / Coaching_Applicant / TEST. ' +
    'Expect ~239. Untick rainers+test-… and bobbybanister@yahoo.com, then Bulk actions → Add to sequence.',
};

function nyParts(d: Date): { date: string; weekday: string } {
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'long' }).format(d);
  return { date, weekday };
}

function money(cents: number): string {
  return `$${(cents / 100).toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
}

async function kitGet(apiKey: string, path: string): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch(`https://api.kit.com/v4${path}`, {
      headers: { 'X-Kit-Api-Key': apiKey },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      console.warn('[daily-pulse] Kit GET failed', path, res.status);
      return null;
    }
    return (await res.json()) as Record<string, unknown>;
  } catch (err) {
    console.warn('[daily-pulse] Kit GET error', path, String(err));
    return null;
  }
}

function totalCount(data: Record<string, unknown> | null): number | null {
  const p = data?.pagination as Record<string, unknown> | undefined;
  return typeof p?.total_count === 'number' ? p.total_count : null;
}

async function workshopRegistered(kitKey: string): Promise<string> {
  if (!kitKey) return '?';
  const n = totalCount(await kitGet(kitKey, `/tags/${KIT_WORKSHOP_LIST_TAG_ID}/subscribers?per_page=1&include_total_count=true`));
  return n === null ? '?' : String(n);
}

async function buildScoreboard(e: Record<string, string>): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const since = now - 7 * 24 * 3600;
  const lines: string[] = ['📊 Weekly scoreboard (last 7 days)'];

  // ── Stripe: checkouts started vs paid ─────────────────────────────────
  const stripeKey = e['STRIPE_SECRET_KEY'] ?? '';
  if (stripeKey) {
    const stripe = new Stripe(stripeKey, { apiVersion: '2025-04-30.basil', httpClient: Stripe.createFetchHttpClient() });
    let started = 0;
    let paid = 0;
    let revenue = 0;
    let withEmail = 0;
    const byKey: Record<string, { started: number; paid: number }> = {};
    try {
      for await (const s of stripe.checkout.sessions.list({ created: { gte: since }, limit: 100 })) {
        // Smoke tests (tests/smoke J8) create real sessions with smoke+<n>@theerainers.com.
        const sessionEmail = s.customer_email || s.customer_details?.email || '';
        if (/^smoke\+\d+@theerainers\.com$/i.test(sessionEmail)) continue;
        const key = s.metadata?.lookup_key || 'other';
        byKey[key] ??= { started: 0, paid: 0 };
        started++;
        byKey[key].started++;
        if (s.customer_email || s.customer_details?.email) withEmail++;
        if (s.status === 'complete' && s.payment_status === 'paid') {
          paid++;
          byKey[key].paid++;
          revenue += s.amount_total ?? 0;
        }
      }
      lines.push('', `💳 Sales: ${paid} paid, ${money(revenue)}`);
      lines.push(`Checkouts started: ${started} (${withEmail} left an email)`);
      for (const [k, v] of Object.entries(byKey).sort((a, b) => b[1].started - a[1].started)) {
        lines.push(`  · ${k}: ${v.paid}/${v.started} paid`);
      }
    } catch (err) {
      lines.push('', `💳 Stripe: could not read (${String(err).slice(0, 80)})`);
    }
  }

  // ── Kit: list growth, workshop, broadcasts sent this week ─────────────
  const kitKey = e['KIT_API_KEY'] ?? '';
  if (kitKey) {
    const sinceIso = new Date(since * 1000).toISOString();
    const newSubs = totalCount(await kitGet(kitKey, `/subscribers?created_after=${encodeURIComponent(sinceIso)}&per_page=1&include_total_count=true`));
    lines.push('', `📥 New subscribers: ${newSubs ?? '?'}`);
    lines.push(`🥊 Workshop list (total): ${await workshopRegistered(kitKey)}`);

    const bc = await kitGet(kitKey, '/broadcasts?per_page=20');
    const sent = ((bc?.broadcasts as Array<Record<string, unknown>> | undefined) ?? []).filter((b) => {
      const at = typeof b.published_at === 'string' ? Date.parse(b.published_at) / 1000 : 0;
      return at >= since;
    });
    if (sent.length) {
      lines.push('', '✉️ Emails sent this week:');
      for (const b of sent) {
        const st = await kitGet(kitKey, `/broadcasts/${b.id}/stats`);
        const s = (st?.broadcast as Record<string, unknown> | undefined)?.stats as Record<string, number> | undefined;
        lines.push(s
          ? `  · "${b.subject}": ${s.open_rate ?? '?'}% open, ${s.click_rate ?? '?'}% click, ${s.unsubscribes ?? 0} unsub`
          : `  · "${b.subject}": stats unavailable`);
      }
    } else {
      lines.push('', '✉️ No broadcasts sent this week.');
    }
  }

  lines.push('', 'Opens are inflated by Apple Mail. Judge by clicks, replies and sales.');
  return lines.join('\n');
}

export async function GET({ request, url }: APIContext): Promise<Response> {
  const e = cfEnv as unknown as Record<string, string>;
  const cronSecret = e['CRON_SECRET'] ?? '';
  if (!cronSecret || request.headers.get('Authorization') !== `Bearer ${cronSecret}`) {
    return new Response('Unauthorized', { status: 401 });
  }

  const token = e['TELEGRAM_BOT_TOKEN'] ?? '';
  const chatId = e['TELEGRAM_CHAT_ID'] ?? '';
  const { date, weekday } = nyParts(new Date());
  const sentKinds: string[] = [];

  const reminder = REMINDERS[date];
  if (reminder) {
    const text = reminder.includes('{WORKSHOP_REGISTERED}')
      ? reminder.replace('{WORKSHOP_REGISTERED}', await workshopRegistered(e['KIT_API_KEY'] ?? ''))
      : reminder;
    await sendTelegramAlert(token, chatId, text);
    sentKinds.push('reminder');
  }

  if (weekday === 'Monday' || url.searchParams.get('force') === 'scoreboard') {
    await sendTelegramAlert(token, chatId, await buildScoreboard(e));
    sentKinds.push('scoreboard');
  }

  return new Response(JSON.stringify({ ok: true, date, weekday, sent: sentKinds }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}
