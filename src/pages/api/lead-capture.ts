// POST /api/lead-capture
//
// Environment variables required:
//   KIT_API_KEY            — Kit (ConvertKit) v4 API key
//   KIT_LEAD_TAG_ID        — Tag ID to apply to all free opt-in leads in Kit
//                            Create in Kit: Grow > Tags > "footwork_lead", copy numeric ID
//   AIRTABLE_API_KEY       — Airtable PAT
//   AIRTABLE_BASE_ID       — Airtable base ID
//   AIRTABLE_LEADS_TABLE   — Airtable table for leads (default: "Leads")
//                            NOTE: "source" field must be Single line text, not Single Select
//                            NOTE: "Background" field must be Single line text, not Single Select
//   SITE_URL               — production domain, e.g. https://theerainers.com
//   TELEGRAM_BOT_TOKEN     — Telegram bot token from @BotFather
//   TELEGRAM_CHAT_ID       — Your personal Telegram chat ID (get via @userinfobot)

export const prerender = false;

import type { APIContext } from 'astro';
import { env as cfEnv } from 'cloudflare:workers';
import { addToKitSequence } from '../../lib/kit';
import { sendTelegramAlert } from '../../lib/telegram';
import { LIVE_WORKSHOP_DATE_LABEL, LIVE_WORKSHOP_DURATION_MINUTES } from '../../data/live-workshop.ts';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const KIT_NURTURE_SEQUENCE_ID = '2814253';
const KIT_WORKSHOP_WAITLIST_TAG_ID = '21454867';
// Free Dec 26 live workshop registrations (switched from $49 to free 2026-12-16).
const KIT_WORKSHOP_FREE_TAG_ID = '27469089';
// Short welcome sequence (6 emails, 10 days) written 2026-12-16 for short-form
// video signups. Its day-0 email delivers the session plan PDF, so first-training
// gets no Resend welcome (it would arrive twice).
const KIT_SHORT_WELCOME_SEQUENCE_ID = '3017829';

function corsHeaders(origin: string): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };
}

function jsonResponse(body: unknown, status: number, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...extra },
  });
}

function redirectResponse(location: string): Response {
  return new Response(null, { status: 302, headers: { Location: location } });
}

// ── Resend welcome email ───────────────────────────────────────────────────

// Funnel map appended to every welcome email — shows what exists, lets them self-select.
const FUNNEL_MAP = `
<div style="border-top:1px solid #eee;margin:32px 0 0;padding:32px 0 0;">
  <p style="font-size:11px;letter-spacing:0.12em;text-transform:uppercase;color:#aaa;margin:0 0 20px;">What else is available</p>
  <table style="width:100%;border-collapse:collapse;">
    <tr>
      <td style="padding:12px 0;border-bottom:1px solid #f0f0f0;vertical-align:top;width:60%;">
        <p style="font-size:13px;font-weight:700;color:#0A0A0A;margin:0 0 2px;">Workshop Replay</p>
        <p style="font-size:12px;color:#888;margin:0;">90 minutes on demand. Defense mechanics from the ground up.</p>
      </td>
      <td style="padding:12px 0 12px 16px;border-bottom:1px solid #f0f0f0;vertical-align:middle;text-align:right;">
        <a href="https://theerainers.com/workshop-replay" style="font-family:monospace;font-size:11px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#E11D2A;text-decoration:none;">$49 →</a>
      </td>
    </tr>
    <tr>
      <td style="padding:12px 0;border-bottom:1px solid #f0f0f0;vertical-align:top;">
        <p style="font-size:13px;font-weight:700;color:#0A0A0A;margin:0 0 2px;">Blueprint Bundle</p>
        <p style="font-size:12px;color:#888;margin:0;">Footwork and shadowboxing. Both systems together.</p>
      </td>
      <td style="padding:12px 0 12px 16px;border-bottom:1px solid #f0f0f0;vertical-align:middle;text-align:right;">
        <a href="https://theerainers.com/shop" style="font-family:monospace;font-size:11px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#E11D2A;text-decoration:none;">$30 →</a>
      </td>
    </tr>
    <tr>
      <td style="padding:12px 0;border-bottom:1px solid #f0f0f0;vertical-align:top;">
        <p style="font-size:13px;font-weight:700;color:#0A0A0A;margin:0 0 2px;">The Weekly Session</p>
        <p style="font-size:12px;color:#888;margin:0;">Live correction every Tuesday. Weekly drills. Movement checked.</p>
      </td>
      <td style="padding:12px 0 12px 16px;border-bottom:1px solid #f0f0f0;vertical-align:middle;text-align:right;">
        <a href="https://theerainers.com/community" style="font-family:monospace;font-size:11px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#7C3AED;text-decoration:none;">$39/mo →</a>
      </td>
    </tr>
    <tr>
      <td style="padding:12px 0;vertical-align:top;">
        <p style="font-size:13px;font-weight:700;color:#0A0A0A;margin:0 0 2px;">1-on-1 Coaching</p>
        <p style="font-size:12px;color:#888;margin:0;">Built around your training. Your fight, your body, your timeline.</p>
      </td>
      <td style="padding:12px 0 12px 16px;vertical-align:middle;text-align:right;">
        <a href="https://theerainers.com/command" style="font-family:monospace;font-size:11px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#7C3AED;text-decoration:none;">Apply →</a>
      </td>
    </tr>
  </table>
</div>`;

const WELCOME_CONFIG: Record<string, { subject: string; body: string; hideTopLogo?: boolean }> = {
  'footwork-foundation': {
    subject: 'the signal you\'re ignoring',
    body: `<p style="font-size:14px;line-height:1.8;color:#0A0A0A;margin:0 0 20px;">A lot of the damage you take in training is damage you do not have to take. The simpler way starts before the cause has happened. The same applies to boxing.</p>
<p style="font-size:14px;line-height:1.8;color:#0A0A0A;margin:0 0 20px;">You do not have to block a punch you are not in front of. Defense starts with distance. A small step, a couple inches, and the world's hardest punch can't hit you. It takes less effort than defending and dealing with potential damage.</p>
<p style="font-size:14px;line-height:1.8;color:#0A0A0A;margin:0 0 28px;">This is a fundamental principle we train to develop control in boxing. Your hands are the last line of defense.</p>
<p style="margin:0 0 28px;"><a href="https://theerainers.com/pdfs/footwork-foundation.pdf" style="display:inline-block;background:#E11D2A;color:#fff;font-family:monospace;font-size:13px;font-weight:700;letter-spacing:0.1em;text-transform:uppercase;text-decoration:none;padding:14px 28px;">Download Your Protocol →</a></p>
<p style="font-size:14px;line-height:1.8;color:#0A0A0A;margin:0 0 8px;">Reply to this email and tell me: <strong>what would change in your training if you never had to worry about getting hit?</strong></p>
<p style="font-size:13px;color:#888;margin:0 0 4px;">I read these.</p>
<p style="font-size:13px;color:#888;margin:0;">Keep winning,<br/>Rainers</p>
${FUNNEL_MAP}`,
  },
  'qa-registration': {
    subject: 'Monthly Q&A. You are in.',
    body: `<p style="font-size:14px;line-height:1.8;color:#0A0A0A;margin:0 0 20px;">You are registered for the Monthly Q&amp;A.</p>
<p style="font-size:14px;line-height:1.8;color:#555;margin:0 0 24px;">Bring a specific question. The more specific you are about your mechanical problem, the more precise the diagnosis.</p>
<p style="font-size:13px;color:#888;margin:0 0 4px;">The link and time will come closer to the session date.</p>
<p style="font-size:13px;color:#888;margin:0;">Keep winning,<br/>Rainers</p>
${FUNNEL_MAP}`,
  },
  'footwork-blueprint': {
    subject: 'Your Blueprint. Start on page 9.',
    body: `<p style="font-size:14px;line-height:1.8;color:#0A0A0A;margin:0 0 20px;">The PDF arrived with your download confirmation. If you missed it, it is also here: <a href="https://theerainers.com/pdfs/foundation.pdf" style="color:#E11D2A;">The Footwork Blueprint</a></p>
<p style="font-size:14px;line-height:1.8;color:#0A0A0A;margin:0 0 20px;">There are 112 rounds in the blueprint and page 9 is where the base work begins.</p>
<p style="font-size:14px;line-height:1.8;color:#0A0A0A;margin:0 0 20px;">Work through the stance and balance drills before anything else, everything in the drills compounds only when the base is stable.</p>
<p style="font-size:14px;line-height:1.8;color:#0A0A0A;margin:0 0 20px;">One thing to notice as you go through it: most of what the blueprint corrects is not complex. The issues are structural and pattern problems. Humans can change patterns with the right repetitions.</p>
<p style="font-size:14px;line-height:1.8;color:#0A0A0A;margin:0 0 28px;">The full sequence is 30 days.</p>
<p style="margin:0 0 28px;"><a href="https://www.loom.com/share/5dcc29c1138645858c2a100cb2fd1350?sid=875dcfa4-96c0-411d-8548-0655d993cfb4" style="display:inline-block;background:#E11D2A;color:#fff;font-family:monospace;font-size:13px;font-weight:700;letter-spacing:0.1em;text-transform:uppercase;text-decoration:none;padding:14px 28px;">WATCH THE VIDEO BREAKDOWN →</a></p>
<p style="font-size:13px;color:#888;margin:0;">Keep winning,<br/>Rainers</p>
${FUNNEL_MAP}`,
  },
  'workshop-waitlist': {
    subject: 'Your seat for the next workshop is saved.',
    body: `<p style="font-size:14px;line-height:1.8;color:#0A0A0A;margin:0 0 20px;">You are on the list for the next free Live Workshop. When the date is set, you hear first, with the date and your join link.</p>
<p style="font-size:14px;line-height:1.8;color:#0A0A0A;margin:0 0 20px;">90 minutes, live on Google Meet. Footwork, defense, and staying loose under pressure, with live Q&amp;A at the end.</p>
<p style="font-size:14px;line-height:1.8;color:#0A0A0A;margin:0 0 20px;">Reply and tell me the one thing you want fixed in your boxing. I build the session around the answers.</p>
<p style="font-size:14px;line-height:1.8;color:#0A0A0A;margin:0 0 28px;">Want to start now? The <a href="https://theerainers.com/workshop-replay" style="color:#2348C6;">Workshop Replay</a> is recorded and ready.</p>
<p style="font-size:13px;color:#888;margin:0;">Keep winning,<br/>Rainers</p>`,
  },
  'safe-boxing': {
    subject: 'You are on the list.',
    body: `<p style="font-size:14px;line-height:1.8;color:#0A0A0A;margin:0 0 20px;">You are on the list. We will reach out when resources for parents, coaches, and gym owners open.</p>
<p style="font-size:14px;line-height:1.8;color:#0A0A0A;margin:0 0 28px;">If there is a specific situation you are navigating right now, reply to this email. I read these.</p>
<p style="font-size:13px;color:#888;margin:0;">Rainers</p>`,
  },
  'safe-sparring': {
    subject: 'Your First Sparrings Readiness Manual',
    hideTopLogo: true,
    body: `<p style="font-size:14px;line-height:1.8;color:#0A0A0A;margin:0 0 20px;">Here is your copy of the First Sparrings Readiness Manual.</p>
<p style="margin:0 0 28px;"><a href="https://theerainers.com/pdfs/first-sparring-readiness-manual.pdf" style="display:inline-block;background:#E11D2A;color:#fff;font-family:monospace;font-size:13px;font-weight:700;letter-spacing:0.1em;text-transform:uppercase;text-decoration:none;padding:14px 28px;">Download the Manual →</a></p>
<p style="font-size:14px;line-height:1.8;color:#0A0A0A;margin:0 0 20px;">It covers what first sparring really is, what your gym and coach should provide, the sparring action itself, and what to do after.</p>
<p style="font-size:13px;color:#888;margin:0 0 4px;">Keep winning,</p>
<p style="font-size:13px;color:#888;margin:0;">Rainers</p>`,
  },
  'live-workshop-free': {
    subject: `You're in. Free live workshop, ${LIVE_WORKSHOP_DATE_LABEL.replace(/^\w+, /, '')}.`,
    body: `<p style="font-size:14px;line-height:1.8;color:#0A0A0A;margin:0 0 20px;">Your seat is saved.</p>
<p style="font-size:14px;line-height:1.8;color:#0A0A0A;margin:0 0 8px;"><strong>${LIVE_WORKSHOP_DATE_LABEL}</strong></p>
<p style="font-size:14px;line-height:1.8;color:#555;margin:0 0 24px;">${LIVE_WORKSHOP_DURATION_MINUTES} minutes, live on Google Meet. Footwork, defense, and staying loose under pressure, with live Q&amp;A at the end.</p>
<p style="margin:0 0 24px;"><a href="{{MEET_URL}}" style="display:inline-block;background:#E11D2A;color:#fff;font-family:monospace;font-size:13px;font-weight:700;letter-spacing:0.1em;text-transform:uppercase;text-decoration:none;padding:14px 28px;">Join the live session →</a></p>
<p style="font-size:14px;line-height:1.8;color:#0A0A0A;margin:0 0 20px;">Keep this email, the button above is your way in. Use it a few minutes before we start. A camera is welcome for the Q&amp;A but not required.</p>
<p style="font-size:14px;line-height:1.8;color:#0A0A0A;margin:0 0 20px;">Reply and tell me the one thing you want fixed in your boxing. I'll build the Q&amp;A around the answers.</p>
<p style="font-size:13px;color:#888;margin:0 0 4px;">Keep winning,</p>
<p style="font-size:13px;color:#888;margin:0;">Rainers</p>`,
  },
  'first-training': {
    subject: 'Your First Boxing Training Session Plan',
    hideTopLogo: true,
    body: `<p style="font-size:14px;line-height:1.8;color:#0A0A0A;margin:0 0 20px;">Here is your copy of the First Boxing Training Session Plan.</p>
<p style="margin:0 0 28px;"><a href="https://theerainers.com/pdfs/first-session-plan.pdf" style="display:inline-block;background:#E11D2A;color:#fff;font-family:monospace;font-size:13px;font-weight:700;letter-spacing:0.1em;text-transform:uppercase;text-decoration:none;padding:14px 28px;">Download the Plan →</a></p>
<p style="font-size:14px;line-height:1.8;color:#0A0A0A;margin:0 0 20px;">It covers warm-up, stance, four structured rounds, and cooldown, start to finish in about 30 minutes.</p>
<p style="font-size:13px;color:#888;margin:0 0 4px;">Keep winning,</p>
<p style="font-size:13px;color:#888;margin:0;">Rainers</p>`,
  },
};

// Which Kit sequence each source is enrolled in. Sources not listed get none.
const SEQUENCE_FOR_SOURCE: Record<string, string> = {
  'footwork-foundation': KIT_NURTURE_SEQUENCE_ID,
  'popup-footwork-blueprint': KIT_NURTURE_SEQUENCE_ID,
  'footwork-blueprint': KIT_NURTURE_SEQUENCE_ID,
  'first-training': KIT_SHORT_WELCOME_SEQUENCE_ID,
};

// Maps alias sources to their WELCOME_CONFIG key.
function resolveEmailSource(source: string): string {
  if (source === 'popup-footwork-blueprint') return 'footwork-foundation';
  if (source === 'footwork-foundation') return 'footwork-blueprint';
  return source;
}


function wrapEmail(body: string, email = '', siteUrl = 'https://theerainers.com', hideTopLogo = false): string {
  const unsubUrl = `${siteUrl}/api/unsubscribe?email=${encodeURIComponent(email)}`;
  const unsubFooter = email
    ? `<div style="border-top:1px solid #eee;margin:32px 0 0;padding:16px 0 0;text-align:center;"><p style="font-size:11px;color:#ccc;margin:0;">You received this because you opted in at theerainers.com. <a href="${unsubUrl}" style="color:#ccc;text-decoration:underline;">Unsubscribe</a></p></div>`
    : '';
  const topLogo = hideTopLogo ? '' : `<div style="text-align:center;margin:0 0 32px;"><img src="${siteUrl}/images/trb-logo-nobg.png" alt="Thee Rainers" width="80" style="height:auto;display:inline-block;" /></div>`;
  const bottomLogo = `<div style="text-align:center;margin:32px 0 0;"><img src="${siteUrl}/images/trb-logo-nobg.png" alt="Thee Rainers" width="120" style="height:auto;display:inline-block;" /></div>`;
  const socialLinks = `<div style="text-align:center;margin:16px 0 0;font-size:11px;color:#ccc;"><a href="https://www.instagram.com/theerainers" style="color:#ccc;text-decoration:none;margin:0 8px;">Instagram</a>&nbsp;·&nbsp;<a href="https://www.tiktok.com/@theerainers" style="color:#ccc;text-decoration:none;margin:0 8px;">TikTok</a>&nbsp;·&nbsp;<a href="https://www.youtube.com/@Rainers" style="color:#ccc;text-decoration:none;margin:0 8px;">YouTube</a></div>`;
  return `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;max-width:560px;margin:0 auto;padding:40px 24px;color:#0A0A0A;background:#ffffff;">${topLogo}${body}${bottomLogo}${socialLinks}${unsubFooter}</div>`;
}

async function sendResendWelcome(resendKey: string, email: string, source: string, siteUrl = 'https://theerainers.com', meetUrl = ''): Promise<void> {
  // first-training: the Kit short welcome sequence's day-0 email delivers the PDF.
  if (SEQUENCE_FOR_SOURCE[source] === KIT_SHORT_WELCOME_SEQUENCE_ID) return;
  const cfg = WELCOME_CONFIG[resolveEmailSource(source)];
  if (!resendKey || !cfg) return;
  if (cfg.body.includes('{{MEET_URL}}') && !meetUrl) {
    console.error('[lead-capture] MEET_WORKSHOP_URL not set, workshop confirmation NOT sent', { source });
    return;
  }
  const body = cfg.body.replaceAll('{{MEET_URL}}', meetUrl);

  // Immediate welcome email
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${resendKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: 'Rainers <rainers@theerainers.com>', to: [email], subject: cfg.subject, html: wrapEmail(body, email, siteUrl, cfg.hideTopLogo), headers: { 'List-Unsubscribe': `<mailto:rainers@theerainers.com?subject=unsubscribe>, <${siteUrl}/api/unsubscribe?email=${encodeURIComponent(email)}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } }),
    });
    if (!res.ok) console.error('[lead-capture] Resend welcome failed', res.status, await res.text());
    else console.log('[lead-capture] Resend welcome sent', { source });
  } catch (err) {
    console.error('[lead-capture] Resend welcome fetch error:', String(err));
  }

}

// ── Kit v4 helpers ─────────────────────────────────────────────────────────

async function kitFindOrCreate(apiKey: string, email: string, firstName: string): Promise<string | null> {
  const createRes = await fetch('https://api.kit.com/v4/subscribers', {
    method: 'POST',
    headers: { 'X-Kit-Api-Key': apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email_address: email, first_name: firstName || undefined }),
  });
  if (!createRes.ok) {
    console.warn('[lead-capture] Kit create subscriber failed', { status: createRes.status, body: await createRes.text().catch(() => '') });
  } else {
    const data = await createRes.json().catch(() => ({})) as Record<string, unknown>;
    const sub = data?.subscriber as Record<string, unknown> | undefined;
    if (sub?.id) return String(sub.id);
  }

  const lookupRes = await fetch(`https://api.kit.com/v4/subscribers?email_address=${encodeURIComponent(email)}`, {
    headers: { 'X-Kit-Api-Key': apiKey },
  });
  if (!lookupRes.ok) {
    console.warn('[lead-capture] Kit lookup subscriber failed', { status: lookupRes.status, body: await lookupRes.text().catch(() => '') });
    return null;
  }
  const lookupData = await lookupRes.json().catch(() => ({})) as Record<string, unknown>;
  const subs = lookupData?.subscribers as Array<Record<string, unknown>> | undefined;
  return subs?.[0]?.id ? String(subs[0].id) : null;
}

async function kitApplyTag(apiKey: string, email: string, firstName: string, tagId: string): Promise<string | null> {
  if (!apiKey || !tagId) return null;
  const id = await kitFindOrCreate(apiKey, email, firstName);
  if (!id) return null;
  const res = await fetch(`https://api.kit.com/v4/tags/${tagId}/subscribers/${id}`, {
    method: 'POST',
    headers: { 'X-Kit-Api-Key': apiKey, 'Content-Type': 'application/json' },
    body: '{}',
  });
  if (!res.ok) {
    console.warn('[lead-capture] Kit apply tag failed', { status: res.status, tagId, body: await res.text().catch(() => '') });
  }
  return id;
}

// ── Airtable helper ────────────────────────────────────────────────────────

async function upsertAirtableLead(
  token: string,
  baseId: string,
  table: string,
  fields: Record<string, string>,
): Promise<void> {
  if (!token || !baseId || !fields.Email) return;
  const res = await fetch(`https://api.airtable.com/v0/${baseId}/${encodeURIComponent(table)}`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      performUpsert: { fieldsToMergeOn: ['Email'] },
      typecast: true,
      records: [{ fields }],
    }),
  });
  if (!res.ok) {
    console.warn('[lead-capture] Airtable upsert failed', { status: res.status, body: await res.text().catch(() => '') });
  }
}

export async function OPTIONS(_ctx: APIContext): Promise<Response> {
  const origin = (cfEnv as unknown as Record<string, string>)['SITE_URL'] || 'https://theerainers.com';
  return new Response(null, { status: 204, headers: corsHeaders(origin) });
}

export async function POST({ request, locals }: APIContext): Promise<Response> {
  const cfCtx = (locals as { cfContext?: { waitUntil(p: Promise<unknown>): void } }).cfContext;
  const waitUntil = cfCtx
    ? (p: Promise<unknown>) => cfCtx.waitUntil(p)
    : (p: Promise<unknown>) => { p.catch(() => {}); };
  const e = cfEnv as unknown as Record<string, string>;
  const origin = e['SITE_URL'] || 'https://theerainers.com';
  const headers = corsHeaders(origin);
  const contentType = request.headers.get('content-type') ?? '';
  const isJson = contentType.includes('application/json');

  // ── parse ─────────────────────────────────────────────────────────────
  let full_name = '';
  let email = '';
  let phone = '';
  let background = '';
  let source = 'footwork-free';

  let honeypot = '';
  try {
    if (isJson) {
      const body = (await request.json()) as Record<string, string>;
      full_name  = (body.full_name  ?? '').trim();
      email      = (body.email      ?? '').trim();
      phone      = (body.phone      ?? '').trim();
      background = (body.background ?? '').trim();
      source     = (body.source     ?? source).trim();
      honeypot   = (body.website    ?? '').trim();
    } else {
      const data = await request.formData();
      full_name  = ((data.get('full_name')  as string) ?? '').trim();
      email      = ((data.get('email')      as string) ?? '').trim();
      phone      = ((data.get('phone')      as string) ?? '').trim();
      background = ((data.get('background') as string) ?? '').trim();
      source     = ((data.get('source')     as string) ?? source).trim();
      honeypot   = ((data.get('website')    as string) ?? '').trim();
    }
  } catch {
    return isJson
      ? jsonResponse({ success: false, error: 'Malformed request body.' }, 400, headers)
      : redirectResponse('/foundation?error=bad_request');
  }

  // ── validate ──────────────────────────────────────────────────────────
  // Honeypot — bots fill hidden fields, humans don't. Silent 200 to avoid fingerprinting.
  if (honeypot) return jsonResponse({ success: true }, 200, headers);
  if (!email || !EMAIL_RE.test(email)) {
    return isJson
      ? jsonResponse({ success: false, error: 'A valid email address is required.' }, 400, headers)
      : redirectResponse('/foundation?error=invalid_email');
  }

  const emailLog = email.replace(/(.).*(@.*)/, '$1***$2');

  // Smoke-test submissions (tests/smoke, J3) use smoke+<timestamp>@theerainers.com.
  // That inbox doesn't exist, so every real send bounced and hurt Resend sender
  // reputation, and each run left a junk Kit subscriber + Airtable lead. Validate
  // and log as normal, then stop before any third-party side effect.
  if (/^smoke\+\d+@theerainers\.com$/i.test(email)) {
    console.log('[lead-capture] smoke submission, side effects skipped', { source, emailLog });
    return isJson
      ? jsonResponse({ success: true, smoke: true }, 200, headers)
      : redirectResponse('/thank-you/footwork-blueprint');
  }

  console.log('[lead-capture] submission', { source, emailLog });

  // ── Resend welcome email ─────────────────────────────────────────────
  const resendKey = e['RESEND_API_KEY'] ?? '';

  // ── Kit — subscribe + tag ────────────────────────────────────────────
  const kitKey   = e['KIT_API_KEY'] ?? '';
  const kitTagId = e['KIT_LEAD_TAG_ID'] ?? '';
  if (!kitKey) {
    console.warn('[lead-capture] KIT_API_KEY not set — subscriber will NOT be added to Kit', { source, emailLog });
  }

  // ── Airtable — upsert lead record ────────────────────────────────────
  const airtableToken = e['AIRTABLE_API_KEY'] ?? '';
  const airtableBase  = e['AIRTABLE_BASE_ID'] ?? '';
  const airtableTable = e['AIRTABLE_LEADS_TABLE'] ?? 'Leads';
  if (!airtableToken) {
    console.warn('[lead-capture] AIRTABLE_API_KEY not set — lead will NOT be saved to Airtable', { source, emailLog });
  } else if (!airtableBase) {
    console.warn('[lead-capture] AIRTABLE_BASE_ID not set — lead will NOT be saved to Airtable', { source, emailLog });
  }

  const sequenceId = SEQUENCE_FOR_SOURCE[source] ?? '';

  // All background I/O registered with waitUntil so Cloudflare keeps the
  // Worker alive until every promise settles — not killed on response return.
  waitUntil(Promise.all([
    sendResendWelcome(resendKey, email, source, e['SITE_URL'] ?? 'https://theerainers.com', e['MEET_WORKSHOP_URL'] ?? '').catch(() => {}),
    kitKey
      ? (async () => {
          // workshop-waitlist uses its own dedicated tag, not the general lead tag
          const resolvedTagId = source === 'workshop-waitlist'
            ? KIT_WORKSHOP_WAITLIST_TAG_ID
            : source === 'live-workshop-free'
              ? KIT_WORKSHOP_FREE_TAG_ID
              : kitTagId;
          const subId = resolvedTagId
            ? await kitApplyTag(kitKey, email, full_name, resolvedTagId).catch((err) => {
                console.warn('[lead-capture] Kit tag failed', { emailLog, err: String(err) });
                return null;
              })
            : await kitFindOrCreate(kitKey, email, full_name).catch((err) => {
                console.warn('[lead-capture] Kit create failed', { emailLog, err: String(err) });
                return null;
              });
          // No sequence enrollment for workshop-waitlist
          if (subId && sequenceId) {
            await addToKitSequence(kitKey, email, sequenceId).catch((err) =>
              console.warn('[lead-capture] Kit enroll failed', { emailLog, err: String(err) }),
            );
          }
        })()
      : Promise.resolve(),
    airtableToken && airtableBase
      ? upsertAirtableLead(airtableToken, airtableBase, airtableTable, {
          Email:            email,
          Name:             full_name,
          Source:           source,
          Phone:            phone,
          Background:       background,
          'Date Submitted': new Date().toISOString(),
        }).catch((err) =>
            console.warn('[lead-capture] Airtable upsert failed', { emailLog, err: String(err) }),
          )
      : Promise.resolve(),
    sendTelegramAlert(
      e['TELEGRAM_BOT_TOKEN'] ?? '',
      e['TELEGRAM_CHAT_ID'] ?? '',
      `New lead: ${source}, ${full_name || '(no name)'}, ${email}`,
    ),
  ]));

  return isJson
    ? jsonResponse({ success: true }, 200, headers)
    : redirectResponse('/thank-you/footwork-blueprint');
}
