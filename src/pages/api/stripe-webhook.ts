export const prerender = false;

import type { APIContext } from 'astro';
import Stripe from 'stripe';
import { env as cfEnv } from 'cloudflare:workers';
import { sendTelegramAlert } from '../../lib/telegram';
import { kitSubscriberId, addToKitSequence } from '../../lib/kit';
import { getKitAccessToken } from '../../lib/kit-oauth';
import { PRODUCTS } from '../../data/products.ts';
import { LIVE_WORKSHOP_DATE_LABEL, LIVE_WORKSHOP_START_ISO } from '../../data/live-workshop.ts';
// e.g. "Dec 26", for the confirmation subject line.
const LIVE_WORKSHOP_SHORT_DATE = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'America/New_York' }).format(new Date(LIVE_WORKSHOP_START_ISO));

// ── D1 idempotency store ─────────────────────────────────────────────────────
// Minimal shape for the WEBHOOK_EVENTS binding — avoids pulling in
// @cloudflare/workers-types as a direct dependency for one binding.
interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  run(): Promise<unknown>;
}
interface D1Database {
  prepare(query: string): D1PreparedStatement;
}

// ── product map ────────────────────────────────────────────────────────────
// Canonical IDs come from create-checkout.ts — these are the product IDs that
// Stripe checkout sessions actually reference. The old prod_UZre... IDs were
// payment-link era products and no longer match any active checkout flow.
const PRODUCT_MAP: Record<string, string> = {
  'prod_UZ9lTK2PhsS4xs': 'footwork',
  'prod_UZ9vV79TAun9yB': 'shadowboxing',
  'prod_UZ9xqJt3glrCOO': 'bundle',
  'prod_UZ9z2iC6xZMJVo': 'workshop-replay',
  'prod_Uaz6EzELZP6j0V': 'greatness',
};

// Fallback: checkout session metadata.lookup_key -> slug
// Used when the product ID is unknown or a placeholder. Source of truth is
// the lookup_key set in create-checkout.ts at session creation time.
const LOOKUP_KEY_MAP: Record<string, string> = {
  'greatness_monthly':        'greatness',
  'greatness_annual':         'greatness',
  'workshop_replay':          'workshop-replay',
  'footwork':                 'footwork',
  'shadowboxing':             'shadowboxing',
  'bundle':                   'bundle',
  // defense_workshop_early removed 2026-11-19 -- $39 price no longer exists
  // in create-checkout.ts, that early-bird window closed 2026-08-08.
  'defense_workshop_standard':'defense-workshop',
  'defense_workshop_review':  'defense-workshop-review',
  'defense_workshop_call':    'defense-workshop-call',
  'grade1':                   'grade1',
  'grade2':                   'grade2',
  'grade3':                   'grade3',
  'grade2_plan':               'grade2-plan',
  'grade3_plan':               'grade3-plan',
  'program_12w':              'program-12w',
  'program_12w_plan':         'program-12w-plan',
  'program_12m':              'program-12m',
  'program_12m_plan':         'program-12m-plan',
  'masterclass':              'masterclass',
};

// Coaching purchases (one-time and plans) share the confirmation email,
// Kit tag and plan bookkeeping. Grade slugs kept so any legacy plan still
// winds down correctly; Grades were retired from sale 2026-12-27.
const COACHING_SLUGS = new Set([
  'grade1', 'grade2', 'grade3', 'grade2-plan', 'grade3-plan',
  'program-12w', 'program-12w-plan', 'program-12m', 'program-12m-plan',
]);
// Payment plans: how many monthly charges before the subscription is
// cancelled. Fulfillment happens once, on payment 1.
const PLAN_TOTAL_PAYMENTS: Record<string, number> = {
  'grade2-plan': 3,
  'grade3-plan': 3,
  'program-12w-plan': 3,
  'program-12m-plan': 12,
};

// ── asset map ──────────────────────────────────────────────────────────────
const ASSET_MAP: Record<string, string[]> = {
  'footwork':          [
    'thefootworkblueprint/The-Footwork-Blueprint-Thee-Rainers.pdf',
    'thefootworkblueprint/links_theFOOTWORKBlueprint.pdf',
    'thefootworkblueprint/masterboxingbasein30days_playbook.pdf',
  ],
  'shadowboxing':      ['the shadowboxing blueprint/the shadowboxing blueprint.pdf'],
  'bundle':            [
    'thefootworkblueprint/The-Footwork-Blueprint-Thee-Rainers.pdf',
    'bundle/thefootworkblueprint/links_theFOOTWORKBlueprint.pdf',
    'bundle/thefootworkblueprint/masterboxingbasein30days_playbook.pdf',
    'bundle/the shadowboxing blueprint/the shadowboxing blueprint.pdf',
  ],
  // defense-workshop delivers the replay via watch URL (not R2 PDF)
};

// ── Kit tag IDs ────────────────────────────────────────────────────────────
// TODO: Create tags in Kit (Grow > Tags) and paste the numeric IDs below.
// Tag URL looks like: app.kit.com/tags/1234567 — the number is the ID.
const KIT_PRODUCT_TAGS: Record<string, string> = {
  'shadowboxing':      '19807641',
  'bundle':            '19807644',
  'defense-workshop':  '19807641', // uses same tag as shadowboxing until a dedicated tag is created
  // Both upsell tiers also get the shared 'defense-workshop' tag below (see
  // checkout.session.completed), so "email all tiers the Nov 29 recording"
  // can target one tag. These two map to the same shared tag for that
  // reason -- their own distinct per-tier tags are applied separately via
  // KIT_WORKSHOP_REVIEW_TAG_ID / KIT_WORKSHOP_CALL_TAG_ID below.
  'defense-workshop-review': '19807641',
  'defense-workshop-call':   '19807641',
  'greatness':         '19830354',
  // footwork, masterclass, and workshop-replay deliberately NOT here -- see
  // resolveProductTagId() below. footwork's old hardcoded ID (19807643) was
  // confirmed not to exist in Kit (tagKit() never checks the fetch response,
  // so every footwork sale has been silently failing to tag, with zero log
  // output, since whenever that ID was first set). masterclass and
  // workshop-replay were never tagged at all -- masterclass isn't in this
  // map so it skips tagKit(KIT_MEMBER_TAG) too, and workshop-replay only
  // ever got its sequence enrollment (KIT_REPLAY_SEQ_ID), never a tag.
};

// footwork/masterclass/workshop-replay read their tag IDs from env (same
// pattern as KIT_COACHING_TAG_ID / KIT_WORKSHOP_*_TAG_ID below) rather than
// a hardcoded const, so Rainers can create the tag in Kit and set the
// Cloudflare secret without a code deploy. Until set, tagging is skipped
// and logged -- Stripe events still process either way.
function resolveProductTagId(slug: string, e: Record<string, string | undefined>): string {
  if (slug === 'footwork') return e['KIT_FOOTWORK_TAG_ID'] ?? '';
  if (slug === 'masterclass') return e['KIT_MASTERCLASS_TAG_ID'] ?? '';
  if (slug === 'workshop-replay') return e['KIT_WORKSHOP_REPLAY_TAG_ID'] ?? '';
  return KIT_PRODUCT_TAGS[slug] ?? '';
}

// Per-tier Defense Workshop tags (task 1) -- TODO Rainers: create these three
// tags in Kit (Grow > Tags) and set them as Cloudflare secrets, same pattern
// as KIT_COACHING_TAG_ID. Until set, tagging is skipped and logged, exactly
// like the existing KIT_TRIAL_TAG_ID / KIT_COACHING_TAG_ID pattern in this
// file -- Stripe events still process either way.


// Grade buyer tag — one shared tag for all three grades (KIT_COACHING_TAG_ID,
// set as a Cloudflare secret, confirmed live 2026-08-17). Per-grade tags
// (grade-1/2/3-buyer) were requested but never created — Kit v4 tag creation
// via API failed 2026-08-16 (account plan-gated for MCP write access). Read
// from env at call time rather than hardcoded, same pattern as every other
// secret in this file.
const KIT_MEMBER_TAG = '19807647';
// 14-day Community trial tag — applied to Blueprint buyers so Kit can fire the
// Day 0 / Day 7 / Day 12 / Day 14 trial-conversion sequence.
// TODO: Rainers — create the tag in Kit (Grow > Tags → "community_trial_14d"),
// copy the numeric ID from the URL (app.kit.com/tags/XXXXX), paste below.
const KIT_TRIAL_TAG_ID = '20130499';
const BLUEPRINT_TRIAL_SLUGS = new Set(['footwork', 'shadowboxing', 'bundle']);

// Post-purchase Kit sequences (created 2026-07-02 via Kit MCP).
const KIT_REPLAY_SEQ_ID     = '2813703'; // Workshop Replay Buyer — 3 emails, D+2/7/14
const KIT_COMMUNITY_SEQ_ID  = '2813705'; // Greatness Community Welcome — 3 emails, D+1/3/7
const KIT_BUNDLE_SEQ_ID     = '2813702'; // Blueprint Buyer Nurture (Footwork, Shadowboxing, Bundle) — 5 emails, D+1/3/6/10/15. Copy refreshed + reactivated 2026-12-22.
const KIT_MASTERCLASS_SEQ_ID = '3025810'; // Masterclass Buyer (Dec 2026) — 4 emails, D+1/3/5/8, ends on coaching.
const BLUEPRINT_SEQ_SLUGS = new Set(['footwork', 'shadowboxing', 'bundle']);
const KIT_WINBACK_SEQ_ID    = '2822141'; // Greatness Win-back — 2 emails, D+3/10

const SEVEN_DAYS_SECONDS  = 7 * 24 * 60 * 60;
const THIRTY_DAYS_SECONDS = 30 * 24 * 60 * 60;
const SITE_URL = 'https://theerainers.com';

// ── GA4 product catalog ────────────────────────────────────────────────────
// Slug → GA4 ecommerce item shape. Keep in sync with PRODUCT_MAP and the
// client-side TR_PRODUCTS map in Base.astro. Source of truth for server-side
// purchase events fired via the GA4 Measurement Protocol.
//
// Prices below come from src/data/products.ts (single source of truth) --
// this used to hardcode defense-workshop at 39 while the live price was
// already 49 (early-bird window closed 2026-08-08), so every GA4 purchase
// event for it understated revenue by $10 unless actualValue overrode it.
// GA4 item `name`/`category` stay as local literals here on purpose: they're
// analytics categorization, not the same thing as the site's product
// display name, and changing them isn't what was asked -- only the price
// mismatch was flagged. Grade 1/2/3 stay hardcoded too, untouched --
// navigation and the Grade pages are a separate decision.
const GA4_CATALOG: Record<string, { name: string; price: number; category: string }> = {
  'footwork':          { name: 'Footwork Blueprint',         price: PRODUCTS.footwork.priceCents / 100,             category: 'one_time' },
  'shadowboxing':      { name: 'Shadowboxing Blueprint',     price: PRODUCTS.shadowboxing.priceCents / 100,         category: 'one_time' },
  'bundle':            { name: 'Complete Bundle',            price: PRODUCTS.bundle.priceCents / 100,               category: 'one_time' },
  'workshop-replay':   { name: 'Workshop Replay',            price: PRODUCTS['workshop-replay'].priceCents / 100,   category: 'on_demand' },
  'defense-workshop':  { name: 'Defense Workshop',           price: PRODUCTS['defense-workshop'].priceCents / 100,  category: 'one_time' },
  'defense-workshop-review': { name: 'Defense Workshop + Footage Review', price: 99,  category: 'one_time' },
  'defense-workshop-call':   { name: 'Defense Workshop + 1:1 Call',       price: 199, category: 'one_time' },
  'masterclass':       { name: 'Masterclass',                price: PRODUCTS.masterclass.priceCents / 100,          category: 'one_time' },
  'greatness':         { name: 'Greatness Community',        price: PRODUCTS.greatness.priceCents / 100,            category: 'subscription' },
  'grade1':            { name: 'Grade 1 Foundation',         price: 347, category: 'one_time' },
  'grade2':            { name: 'Grade 2 Development',        price: 997, category: 'one_time' },
  'grade3':            { name: 'Grade 3',                    price: 12000, category: 'one_time' },
  'grade2-plan':       { name: 'Grade 2 Development (payment plan)', price: 365,  category: 'payment_plan' },
  'grade3-plan':       { name: 'Grade 3 (payment plan)',             price: 4400, category: 'payment_plan' },
  'program-12w':       { name: '12-Week Program',                    price: 1997, category: 'one_time' },
  'program-12w-plan':  { name: '12-Week Program (payment plan)',     price: 697,  category: 'payment_plan' },
  'program-12m':       { name: '12-Month Program',                   price: 5997, category: 'one_time' },
  'program-12m-plan':  { name: '12-Month Program (payment plan)',    price: 597,  category: 'payment_plan' },
};

// ── GA4 Measurement Protocol — server-side purchase event ──────────────────
// Fires from Stripe webhook so every confirmed payment becomes a GA4 purchase
// event regardless of browser ad blockers, Safari ITP, or pixel failures. This
// is the trust signal — Stripe says "they paid", GA4 records it as conversion.
// Gracefully skips if env vars are absent (logged so dev can fix).
async function sendGA4Purchase(
  e: Record<string, string>,
  args: {
    slug: string;
    transactionId: string;
    customerEmail?: string;
    customerStripeId?: string;
    actualValue?: number;
  },
): Promise<void> {
  const measurementId = e['GA4_MEASUREMENT_ID'] ?? '';
  const apiSecret     = e['GA4_API_SECRET'] ?? '';

  if (!measurementId || !apiSecret) {
    console.warn('[ga4] purchase skipped — GA4_MEASUREMENT_ID and/or GA4_API_SECRET not set', {
      slug: args.slug,
      transactionId: args.transactionId,
    });
    return;
  }

  const product = GA4_CATALOG[args.slug];
  if (!product) {
    console.warn('[ga4] purchase skipped — unknown product slug', { slug: args.slug });
    return;
  }
  const value = args.actualValue ?? product.price;

  // GA4 needs a stable client_id per buyer for deduping with browser events.
  // Use Stripe customer id when present, fallback to email hash, fallback to txn.
  const clientId =
    args.customerStripeId
      ? `stripe.${args.customerStripeId}`
      : args.customerEmail
        ? `email.${args.customerEmail.toLowerCase()}`
        : `txn.${args.transactionId}`;

  const payload = {
    client_id: clientId,
    events: [{
      name: 'purchase',
      params: {
        transaction_id: args.transactionId,
        currency: 'USD',
        value,
        items: [{
          item_id: args.slug,
          item_name: product.name,
          item_category: product.category,
          price: value,
          quantity: 1,
        }],
      },
    }],
  };

  const url = `https://www.google-analytics.com/mp/collect?measurement_id=${encodeURIComponent(measurementId)}&api_secret=${encodeURIComponent(apiSecret)}`;

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      console.error('[ga4] purchase rejected', { status: res.status, slug: args.slug, txn: args.transactionId });
    } else {
      console.log('[ga4] purchase recorded', { slug: args.slug, value, txn: args.transactionId });
    }
  } catch (err) {
    console.error('[ga4] purchase fetch failed', String(err));
  }
}

// ── Kit purchases (OAuth2-only endpoint) ────────────────────────────────────
// Schema confirmed live against developers.kit.com/api-reference/purchases/
// create-a-purchase 2026-08-18, not from memory. Requires a Bearer access
// token from getKitAccessToken() -- the X-Kit-Api-Key header used
// everywhere else in this file does not work for this endpoint.
//
// Guarded like every other side effect in this handler: a Kit outage or a
// missing/expired connection logs and returns, it never throws, and this
// call sits inside the same outer try/catch that guarantees the webhook
// always responds 200 to Stripe regardless.
async function sendKitPurchase(
  kv: { get(key: string): Promise<string | null>; put(key: string, value: string): Promise<void> } | undefined,
  clientId: string,
  args: { slug: string; email: string; transactionId: string; amountCents: number; currency: string },
): Promise<void> {
  if (!kv || !clientId) return;
  const accessToken = await getKitAccessToken(kv, clientId);
  if (!accessToken) return; // already logged inside getKitAccessToken

  const product = GA4_CATALOG[args.slug];
  const totalDollars = args.amountCents / 100;

  const payload = {
    purchase: {
      email_address: args.email,
      transaction_id: args.transactionId, // Stripe checkout session id -- idempotent, Kit matches purchases on this field
      status: 'paid',
      subtotal: totalDollars, // Stripe Checkout doesn't expose a separate pre-tax breakdown here, so subtotal = total
      tax: 0,
      shipping: 0,
      discount: 0,
      total: totalDollars,
      currency: args.currency.toUpperCase(),
      transaction_time: new Date().toISOString(),
      products: [{
        name: product?.name ?? args.slug,
        pid: args.slug,
        lid: '1',
        quantity: 1,
        unit_price: totalDollars,
        sku: args.slug,
      }],
    },
  };

  try {
    const res = await fetch('https://api.kit.com/v4/purchases', {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const body = await res.text().catch(() => '');
    if (!res.ok) {
      console.error('[kit] purchase POST failed', { slug: args.slug, status: res.status, body });
    } else {
      console.log('[kit] purchase POST response', { slug: args.slug, status: res.status, body });
    }
  } catch (err) {
    console.error('[kit] purchase POST fetch error:', String(err));
  }
}

// ── Kit v4 helpers ─────────────────────────────────────────────────────────
// kitSubscriberId + addToKitSequence live in ../../lib/kit.ts (shared with
// lead-capture.ts). tagKit/untagKit stay here — only this file uses them.

async function tagKit(apiKey: string, email: string, tagId: string): Promise<void> {
  if (!apiKey || tagId.startsWith('KIT_TAG_')) return; // placeholder — skip silently
  const id = await kitSubscriberId(apiKey, email);
  if (!id) return;
  await fetch(`https://api.kit.com/v4/tags/${tagId}/subscribers/${id}`, {
    method: 'POST',
    headers: { 'X-Kit-Api-Key': apiKey, 'Content-Type': 'application/json' },
    body: '{}',
  });
}

async function untagKit(apiKey: string, email: string, tagId: string): Promise<void> {
  if (!apiKey || tagId.startsWith('KIT_TAG_')) return;
  const id = await kitSubscriberId(apiKey, email);
  if (!id) return;
  await fetch(`https://api.kit.com/v4/tags/${tagId}/subscribers/${id}`, {
    method: 'DELETE',
    headers: { 'X-Kit-Api-Key': apiKey },
  });
}

// ── Airtable helpers ───────────────────────────────────────────────────────

async function upsertAirtable(
  token: string,
  baseId: string,
  table: string,
  fields: Record<string, string>,
): Promise<void> {
  if (!token || !baseId || !fields.Email) return;
  try {
    const res = await fetch(`https://api.airtable.com/v0/${baseId}/${encodeURIComponent(table)}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        performUpsert: { fieldsToMergeOn: ['Email'] },
        records: [{ fields }],
      }),
    });
    if (!res.ok) {
      console.error('[stripe-webhook] Airtable upsert failed', res.status, await res.text().catch(() => ''), { table, email: fields.Email });
    }
  } catch (err) {
    console.error('[stripe-webhook] Airtable upsert fetch error:', String(err), { table, email: fields.Email });
  }
}

// ── token ──────────────────────────────────────────────────────────────────

function generateToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
}

// ── AWS SigV4 helpers ──────────────────────────────────────────────────────

async function sha256hex(message: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(message));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function hmacBuf(key: ArrayBuffer | Uint8Array, msg: string): Promise<ArrayBuffer> {
  const k = await crypto.subtle.importKey(
    'raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  return crypto.subtle.sign('HMAC', k, new TextEncoder().encode(msg));
}

async function hmacHex(key: ArrayBuffer, msg: string): Promise<string> {
  const buf = await hmacBuf(key, msg);
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function r2SigningKey(secret: string, dateOnly: string): Promise<ArrayBuffer> {
  const k1 = await hmacBuf(new TextEncoder().encode('AWS4' + secret), dateOnly);
  const k2 = await hmacBuf(k1, 'auto');
  const k3 = await hmacBuf(k2, 's3');
  return hmacBuf(k3, 'aws4_request');
}

function buildCanonicalQS(params: [string, string][]): string {
  return [...params]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
}

async function generateR2PresignedUrl(
  accountId: string, accessKey: string, secretKey: string, bucket: string, objectKey: string,
): Promise<string> {
  const now      = new Date();
  const dateStr  = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const dateOnly = dateStr.slice(0, 8);
  const host       = `${bucket}.${accountId}.r2.cloudflarestorage.com`;
  const credential = `${accessKey}/${dateOnly}/auto/s3/aws4_request`;
  const queryParams: [string, string][] = [
    ['X-Amz-Algorithm',     'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential',    credential],
    ['X-Amz-Date',          dateStr],
    ['X-Amz-Expires',       String(SEVEN_DAYS_SECONDS)],
    ['X-Amz-SignedHeaders', 'host'],
  ];
  const encodedKey       = objectKey.split('/').map(encodeURIComponent).join('/');
  const canonicalQS      = buildCanonicalQS(queryParams);
  const canonicalRequest = `GET\n/${encodedKey}\n${canonicalQS}\nhost:${host}\n\nhost\nUNSIGNED-PAYLOAD`;
  const scope            = `${dateOnly}/auto/s3/aws4_request`;
  const stringToSign     = `AWS4-HMAC-SHA256\n${dateStr}\n${scope}\n${await sha256hex(canonicalRequest)}`;
  const sigKey           = await r2SigningKey(secretKey, dateOnly);
  const signature        = await hmacHex(sigKey, stringToSign);
  return `https://${host}/${encodedKey}?${canonicalQS}&X-Amz-Signature=${signature}`;
}

// No expiry -- it's just an unlisted YouTube video, there's nothing to
// meaningfully cut off access to. The signature still stops the URL from
// being guessable/enumerable, it just never times out.
async function generateWatchUrl(secret: string, product: string): Promise<string> {
  const sigBuf = await hmacBuf(new TextEncoder().encode(secret), product);
  const sig    = Array.from(new Uint8Array(sigBuf)).map(b => b.toString(16).padStart(2, '0')).join('');
  return `${SITE_URL}/watch/${product}?sig=${sig}`;
}

async function generateCommunityMagicLink(secret: string): Promise<string> {
  const exp    = Math.floor(Date.now() / 1000) + THIRTY_DAYS_SECONDS;
  const sigBuf = await hmacBuf(new TextEncoder().encode(secret), `community-access:${exp}`);
  const sig    = Array.from(new Uint8Array(sigBuf)).map(b => b.toString(16).padStart(2, '0')).join('');
  return `${SITE_URL}/community?sig=${sig}&exp=${exp}#recordings`;
}

// ── delivery email via Resend ──────────────────────────────────────────────

const DELIVERY_SUBJECTS: Record<string, string> = {
  'footwork':          'Your Footwork Blueprint',
  'shadowboxing':      'Your Shadowboxing Blueprint',
  'bundle':            'Your Blueprints',
  'workshop-replay':   'Your Defense Workshop Replay',
  'defense-workshop':  'Your Defense Workshop Replay',
  'greatness':         'You are in.',
  'masterclass':       'Your Masterclass Access',
};

// Button labels per R2 file, in ASSET_MAP order. buildDeliveryHtml gets one
// slot per ASSET_MAP entry (undefined = that file's link failed), so a
// partial delivery still shows the right button for each file that worked.
const DELIVERY_FILE_LABELS: Record<string, string[]> = {
  'footwork':     ['Download Footwork Blueprint', 'Download Resource Links', 'Download Master Boxing Base in 30 Days'],
  'shadowboxing': ['Download Shadowboxing Blueprint'],
  'bundle':       ['Download Footwork Blueprint', 'Download Footwork Resource Links', 'Download Master Boxing Base in 30 Days', 'Download Shadowboxing Blueprint'],
};

// "Download all three files now. The links stop working after 7 days."
// Count and link/links follow how many files actually made it.
function downloadLine(n: number): string {
  if (n === 1) return 'Download the file now. The link stops working after 7 days.';
  const count = n === 2 ? 'both files' : `all ${['', '', 'two', 'three', 'four', 'five'][n] ?? n} files`;
  return `Download ${count} now. The links stop working after 7 days.`;
}

function buildDeliveryHtml(slug: string, slots: Array<string | undefined>, email: string, env?: Record<string, string>): string {
  const unsubUrl = `${SITE_URL}/api/unsubscribe?email=${encodeURIComponent(email)}`;
  const header = `<p style="font-size:11px;letter-spacing:0.12em;text-transform:uppercase;color:#888;margin:0 0 24px;">Thee Rainers</p>`;
  const unsub = `<p style="font-size:11px;text-align:center;margin:0;"><a href="${unsubUrl}" style="color:#ccc;text-decoration:underline;">Unsubscribe</a></p>`;
  const open = `<div style="font-family:monospace;max-width:540px;margin:0 auto;padding:32px 24px;color:#0A0A0A;">`;

  const btn = (href: string, label: string) =>
    `<p style="margin:0 0 24px;"><a href="${href}" style="display:inline-block;background:#E11D2A;color:#fff;font-family:monospace;font-size:13px;font-weight:700;letter-spacing:0.1em;text-transform:uppercase;text-decoration:none;padding:14px 28px;">${label}</a></p>`;
  const label = (text: string) =>
    `<p style="font-size:12px;letter-spacing:0.1em;text-transform:uppercase;color:#888;margin:0 0 10px;">${text}</p>`;
  const line = (text: string) =>
    `<p style="font-size:15px;line-height:1.6;color:#0A0A0A;margin:0 0 20px;">${text}</p>`;
  const closing =
    line('Let me know how your rounds go. I read every reply.') +
    `<p style="font-size:13px;color:#888;margin:0 0 32px;">Keep winning,<br/>Rainers</p>`;
  const wrap = (inner: string) => open + header + inner + closing + unsub + `</div>`;

  const labels = DELIVERY_FILE_LABELS[slug] ?? [];
  // Buttons for files [from, to) that have a link; '' if none of them do.
  const buttons = (from: number, to: number) =>
    slots.slice(from, to).map((u, i) => (u ? btn(u, labels[from + i] ?? 'Download') : '')).join('');
  const delivered = slots.filter(Boolean).length;
  const watchUrl = slots[0] ?? '';

  if (slug === 'bundle') {
    const footwork = buttons(0, 3);
    const shadow = buttons(3, 4);
    return wrap(
      line('Both blueprints are ready.') +
      line(downloadLine(delivered)) +
      (footwork ? label('Footwork Blueprint') + footwork : '') +
      (shadow ? label('Shadowboxing Blueprint') + shadow : '') +
      line("Start with the Footwork Blueprint - that's where the base work begins. Shadowboxing builds on top of it."),
    );
  }
  if (slug === 'footwork') {
    const extras = buttons(1, 3);
    return wrap(
      line('Your Footwork Blueprint is ready.') +
      line(downloadLine(delivered)) +
      buttons(0, 1) +
      (extras ? label('Also included') + extras : ''),
    );
  }
  if (slug === 'shadowboxing') {
    return wrap(
      line('Your Shadowboxing Blueprint is ready.') +
      line(downloadLine(delivered)) +
      buttons(0, 1) +
      line('Start with the introduction and common mistakes.'),
    );
  }
  if (slug === 'masterclass') {
    return wrap(
      line('The Masterclass is ready.') +
      btn(watchUrl, 'Access the Masterclass') +
      line('This link does not expire. Keep this email.') +
      line('Ten lessons in order, plus the 6-week structure video and the Footwork Blueprint PDF. Start with Lesson 01, Intro &amp; Safety Precautions.'),
    );
  }
  // workshop-replay, defense-workshop, and the $29 replay order bump
  // (delivered as slug 'workshop-replay').
  if (slug === 'workshop-replay' || slug === 'defense-workshop') {
    return wrap(
      line('Your Defense Workshop replay is ready.') +
      btn(watchUrl, 'Watch the Replay') +
      line('This link does not expire. Keep this email.') +
      line('90 minutes. Footwork, stance, punch mechanics, defensive structure, live Q&amp;A.'),
    );
  }
  if (slug === 'greatness') {
    // Retired product, kept as it was (not part of the Dec 2026 copy pass).
    return (
      open + header +
      `<p style="font-size:15px;line-height:1.6;margin:0 0 8px;">You are in.</p>` +
      `<p style="font-size:13px;color:#888;line-height:1.6;margin:0 0 24px;">Your Weekly Session membership is active.</p>` +
      btn(watchUrl, 'Access Member Area') +
      `<p style="font-size:12px;letter-spacing:0.1em;text-transform:uppercase;color:#888;margin:0 0 10px;">What happens next</p>` +
      `<table style="width:100%;border-collapse:collapse;margin:0 0 16px;">` +
      `<tr><td style="padding:10px 0;border-bottom:1px solid #f0f0f0;font-size:13px;color:#0A0A0A;width:60%;">Tuesday Checkpoint</td><td style="padding:10px 0;border-bottom:1px solid #f0f0f0;font-size:12px;color:#888;text-align:right;">Live on Google Meet, 3pm ET every Tuesday</td></tr>` +
      `<tr><td style="padding:10px 0;border-bottom:1px solid #f0f0f0;font-size:13px;color:#0A0A0A;">Weekly drill</td><td style="padding:10px 0;border-bottom:1px solid #f0f0f0;font-size:12px;color:#888;text-align:right;">Sent by email each week</td></tr>` +
      `<tr><td style="padding:10px 0;border-bottom:1px solid #f0f0f0;font-size:13px;color:#0A0A0A;">Session recordings</td><td style="padding:10px 0;border-bottom:1px solid #f0f0f0;font-size:12px;color:#888;text-align:right;">In the member area after each session</td></tr>` +
      `<tr><td style="padding:10px 0;font-size:13px;color:#0A0A0A;">Manage / cancel</td><td style="padding:10px 0;font-size:12px;color:#888;text-align:right;">Via Customer Portal, link in member area</td></tr>` +
      `</table>` +
      `<p style="font-size:12px;color:#888;line-height:1.6;margin:0 0 16px;">Questions: <a href="mailto:rainers@theerainers.com" style="color:#E11D2A;">rainers@theerainers.com</a></p>` +
      unsub + `</div>`
    );
  }
  // Unknown slug with a link: plain delivery, same voice.
  return wrap(
    line(`${DELIVERY_SUBJECTS[slug] ?? 'Your purchase'} is ready.`) +
    slots.filter((u): u is string => !!u).map((u) => btn(u, 'Download')).join(''),
  );
}

// ── Grade purchase confirmation (Phase 3, Step 4) ───────────────────────────
// Grade buyers previously got a thank-you page and silence -- no email, no
// tag. This is the fix: fires on checkout.session.completed for grade1/2/3,
// alongside the existing deliverProduct() call (which correctly no-ops for
// these slugs since there's no ASSET_MAP entry -- Grades aren't a file).
const GRADE_CALENDLY_URL = 'https://calendly.com/theerainers/1-1';

function buildGradeConfirmationHtml(gradeName: string, priceLabel: string, email: string): string {
  const unsubUrl = `${SITE_URL}/api/unsubscribe?email=${encodeURIComponent(email)}`;
  return (
    `<div style="font-family:monospace;max-width:540px;margin:0 auto;padding:32px 24px;color:#0A0A0A;">` +
    `<p style="font-size:11px;letter-spacing:0.12em;text-transform:uppercase;color:#888;margin:0 0 24px;">Thee Rainers</p>` +
    `<p style="font-size:15px;line-height:1.6;margin:0 0 8px;">You're in. Book your first call below.</p>` +
    `<p style="font-size:13px;color:#888;line-height:1.6;margin:0 0 24px;">${gradeName} &middot; ${priceLabel}</p>` +
    `<p style="margin:0 0 24px;"><a href="${GRADE_CALENDLY_URL}" style="display:inline-block;background:#E11D2A;color:#fff;font-family:monospace;font-size:13px;font-weight:700;letter-spacing:0.1em;text-transform:uppercase;text-decoration:none;padding:14px 28px;">Book Your Call</a></p>` +
    `<p style="font-size:12px;letter-spacing:0.1em;text-transform:uppercase;color:#888;margin:0 0 10px;">Before your first call</p>` +
    `<p style="font-size:13px;color:#0A0A0A;line-height:1.6;margin:0 0 20px;">Film a short clip of yourself shadowboxing or hitting pads, whatever you have access to. Good lighting, full body in frame.</p>` +
    `<p style="font-size:12px;letter-spacing:0.1em;text-transform:uppercase;color:#888;margin:0 0 10px;">Where to send it</p>` +
    `<p style="font-size:13px;color:#0A0A0A;line-height:1.6;margin:0 0 24px;">Email it to rainers@theerainers.com before your call, or bring it on the call itself.</p>` +
    `<p style="font-size:12px;color:#888;line-height:1.6;margin:0 0 16px;">Questions: <a href="mailto:rainers@theerainers.com" style="color:#E11D2A;">rainers@theerainers.com</a></p>` +
    `<p style="font-size:11px;text-align:center;margin:0;"><a href="${unsubUrl}" style="color:#ccc;text-decoration:underline;">Unsubscribe</a></p>` +
    `</div>`
  );
}

async function sendGradeConfirmation(
  resendKey: string,
  email: string,
  gradeName: string,
  priceLabel: string,
): Promise<void> {
  if (!resendKey) return;
  const subject = "You're in. Book your first call.";
  try {
    const unsubUrl = `${SITE_URL}/api/unsubscribe?email=${encodeURIComponent(email)}`;
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${resendKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: 'Thee Rainers <rainers@theerainers.com>',
        to: [email],
        subject,
        html: buildGradeConfirmationHtml(gradeName, priceLabel, email),
        headers: {
          'List-Unsubscribe': `<mailto:rainers@theerainers.com?subject=unsubscribe>, <${unsubUrl}>`,
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        },
      }),
    });
    if (!res.ok) {
      console.error('[stripe-webhook] Grade confirmation email failed', res.status, await res.text());
    } else {
      console.log('[stripe-webhook] Grade confirmation email sent for', gradeName);
    }
  } catch (err) {
    console.error('[stripe-webhook] Grade confirmation email fetch error:', String(err));
  }
}

// ── Live Workshop confirmation (date from src/data/live-workshop.ts) ───────
// Three tiers share this one email builder, each tier adding its own section
// below the shared Zoom/date block. Copy is limited to what the brief gave:
// clip-submission window (Dec 6) and 7-day breakdown turnaround for the
// review tier, Calendly booking for the call tier.
// Was hardcoded to the past Nov 29 event; now follows the current live date.
const WORKSHOP_DATE_LABEL = LIVE_WORKSHOP_DATE_LABEL;
const WORKSHOP_CALENDLY_URL = 'https://calendly.com/theerainers/1-1';

function buildWorkshopConfirmationHtml(
  tier: 'live' | 'review' | 'call',
  email: string,
  env: Record<string, string>,
): string {
  const unsubUrl = `${SITE_URL}/api/unsubscribe?email=${encodeURIComponent(email)}`;
  // MEET_WORKSHOP_URL (plain var in wrangler.jsonc) replaced Zoom for the Dec 26
  // workshop; ZOOM_WORKSHOP_URL (Secret) stays as the fallback.
  const zoomUrl = env['MEET_WORKSHOP_URL'] || env['ZOOM_WORKSHOP_URL'] || '';
  const zoomSection = zoomUrl
    ? `<p style="margin:0 0 24px;"><a href="${zoomUrl}" style="display:inline-block;background:#E11D2A;color:#fff;font-family:monospace;font-size:13px;font-weight:700;letter-spacing:0.1em;text-transform:uppercase;text-decoration:none;padding:14px 28px;">Join the live session</a></p>`
    : `<p style="font-size:13px;color:#888;line-height:1.6;margin:0 0 24px;">The join link is on its way in a separate email before the session.</p>`;

  let tierSection = '';
  if (tier === 'review') {
    tierSection =
      `<p style="font-size:12px;letter-spacing:0.1em;text-transform:uppercase;color:#888;margin:0 0 10px;">Your footage review</p>` +
      `<p style="font-size:13px;color:#0A0A0A;line-height:1.6;margin:0 0 12px;">Send one clip, an unlisted YouTube or Google Drive link, any time before Dec 6. Reply to this email with the link or submit it on the thank-you page.</p>` +
      `<p style="font-size:13px;color:#0A0A0A;line-height:1.6;margin:0 0 24px;">Your recorded breakdown arrives within 7 days of submitting.</p>`;
  } else if (tier === 'call') {
    tierSection =
      `<p style="font-size:12px;letter-spacing:0.1em;text-transform:uppercase;color:#888;margin:0 0 10px;">Your 1:1 call</p>` +
      `<p style="font-size:13px;color:#0A0A0A;line-height:1.6;margin:0 0 12px;">Book your 30-minute call for any time after the workshop.</p>` +
      `<p style="margin:0 0 24px;"><a href="${WORKSHOP_CALENDLY_URL}" style="display:inline-block;background:#0A0A0A;color:#fff;font-family:monospace;font-size:13px;font-weight:700;letter-spacing:0.1em;text-transform:uppercase;text-decoration:none;padding:14px 28px;">Book Your Call</a></p>`;
  }

  return (
    `<div style="font-family:monospace;max-width:540px;margin:0 auto;padding:32px 24px;color:#0A0A0A;">` +
    `<p style="font-size:11px;letter-spacing:0.12em;text-transform:uppercase;color:#888;margin:0 0 24px;">Thee Rainers</p>` +
    `<p style="font-size:15px;line-height:1.6;margin:0 0 8px;">You're in.</p>` +
    `<p style="font-size:13px;color:#888;line-height:1.6;margin:0 0 24px;">${WORKSHOP_DATE_LABEL}</p>` +
    zoomSection +
    `<p style="font-size:13px;color:#0A0A0A;line-height:1.6;margin:0 0 24px;">The replay is included, no matter which tier. If you can't make it live, it's yours after.</p>` +
    tierSection +
    `<p style="font-size:12px;color:#888;line-height:1.6;margin:0 0 16px;">Questions: <a href="mailto:rainers@theerainers.com" style="color:#E11D2A;">rainers@theerainers.com</a></p>` +
    `<p style="font-size:11px;text-align:center;margin:0;"><a href="${unsubUrl}" style="color:#ccc;text-decoration:underline;">Unsubscribe</a></p>` +
    `</div>`
  );
}

async function sendWorkshopConfirmation(
  resendKey: string,
  email: string,
  tier: 'live' | 'review' | 'call',
  env: Record<string, string>,
): Promise<void> {
  if (!resendKey) return;
  const unsubUrl = `${SITE_URL}/api/unsubscribe?email=${encodeURIComponent(email)}`;
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${resendKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: 'Thee Rainers <rainers@theerainers.com>',
        to: [email],
        subject: `You're in. Live Workshop, ${LIVE_WORKSHOP_SHORT_DATE}.`,
        html: buildWorkshopConfirmationHtml(tier, email, env),
        headers: {
          'List-Unsubscribe': `<mailto:rainers@theerainers.com?subject=unsubscribe>, <${unsubUrl}>`,
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        },
      }),
    });
    if (!res.ok) {
      console.error('[stripe-webhook] Workshop confirmation email failed', res.status, await res.text());
    } else {
      console.log('[stripe-webhook] Workshop confirmation email sent for tier', tier);
    }
  } catch (err) {
    console.error('[stripe-webhook] Workshop confirmation email fetch error:', String(err));
  }
}

function buildPaymentFailedHtml(portalUrl: string, email: string): string {
  const unsubUrl = `${SITE_URL}/api/unsubscribe?email=${encodeURIComponent(email)}`;
  return (
    `<div style="font-family:monospace;max-width:540px;margin:0 auto;padding:32px 24px;color:#0A0A0A;">` +
    `<p style="font-size:11px;letter-spacing:0.12em;text-transform:uppercase;color:#888;margin:0 0 24px;">Thee Rainers</p>` +
    `<p style="font-size:15px;line-height:1.6;margin:0 0 16px;">Your payment was declined.</p>` +
    `<p style="font-size:13px;color:#888;line-height:1.6;margin:0 0 24px;">Your Weekly Session access is preserved for the next 7 days while the charge retries.</p>` +
    `<p style="margin:0 0 24px;"><a href="${portalUrl}" style="display:inline-block;background:#E11D2A;color:#fff;font-family:monospace;font-size:13px;font-weight:700;letter-spacing:0.1em;text-transform:uppercase;text-decoration:none;padding:14px 28px;">UPDATE YOUR CARD</a></p>` +
    `<p style="font-size:12px;color:#888;line-height:1.6;margin:0 0 16px;">If you meant to cancel, ignore this. No charge will be made after retries are exhausted.</p>` +
    `<p style="font-size:12px;color:#888;line-height:1.6;margin:0 0 16px;">Questions: <a href="mailto:rainers@theerainers.com" style="color:#E11D2A;">rainers@theerainers.com</a></p>` +
    `<p style="font-size:11px;text-align:center;margin:0;"><a href="${unsubUrl}" style="color:#ccc;text-decoration:underline;">Unsubscribe</a></p>` +
    `</div>`
  );
}

function buildCanceledHtml(email: string): string {
  const unsubUrl = `${SITE_URL}/api/unsubscribe?email=${encodeURIComponent(email)}`;
  return (
    `<div style="font-family:monospace;max-width:540px;margin:0 auto;padding:32px 24px;color:#0A0A0A;">` +
    `<p style="font-size:11px;letter-spacing:0.12em;text-transform:uppercase;color:#888;margin:0 0 24px;">Thee Rainers</p>` +
    `<p style="font-size:15px;line-height:1.6;margin:0 0 16px;">Before you go.</p>` +
    `<p style="font-size:13px;color:#0A0A0A;line-height:1.6;margin:0 0 8px;">One question: what made you leave The Weekly Session?</p>` +
    `<p style="font-size:13px;color:#888;line-height:1.6;margin:0 0 24px;">Reply to this email. One sentence. I read every reply.</p>` +
    `<p style="font-size:13px;color:#888;line-height:1.6;margin:0 0 16px;">If you want back in: <a href="${SITE_URL}/community" style="color:#E11D2A;">${SITE_URL}/community</a></p>` +
    `<p style="font-size:12px;color:#888;line-height:1.6;margin:0 0 16px;">Rainers</p>` +
    `<p style="font-size:11px;text-align:center;margin:0;"><a href="${unsubUrl}" style="color:#ccc;text-decoration:underline;">Unsubscribe</a></p>` +
    `</div>`
  );
}

// ── Abandoned-checkout reminder ────────────────────────────────────────────
// Fires on checkout.session.expired. create-checkout.ts sets
// after_expiration.recovery and a 1-hour expiry, so this lands about an hour
// after someone leaves Stripe. Sent only when: the buyer ticked the optional
// reminder box (metadata.reminder_consent), we have an email,
// the person hasn't bought since, and they haven't had a reminder today.
function buildRecoveryHtml(productName: string, recoveryUrl: string, email: string): string {
  const unsubUrl = `${SITE_URL}/api/unsubscribe?email=${encodeURIComponent(email)}`;
  return (
    `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;max-width:540px;margin:0 auto;padding:32px 24px;color:#0A0A0A;">` +
    `<div style="text-align:center;margin:0 0 28px;"><img src="${SITE_URL}/images/trb-logo-nobg.png" alt="Thee Rainers" width="72" style="height:auto;display:inline-block;" /></div>` +
    `<p style="font-size:15px;line-height:1.6;margin:0 0 16px;">Hey,</p>` +
    `<p style="font-size:15px;line-height:1.6;margin:0 0 16px;">You were one step away from ${productName}. I saved your spot, so you can pick up right where you left off.</p>` +
    `<p style="margin:0 0 24px;"><a href="${recoveryUrl}" style="display:inline-block;background:#2348C6;color:#fff;font-size:14px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;text-decoration:none;padding:14px 28px;">Finish checkout</a></p>` +
    `<p style="font-size:14px;color:#555;line-height:1.6;margin:0 0 16px;">If something stopped you, a question, the price, anything, just reply. I read every reply.</p>` +
    `<p style="font-size:15px;line-height:1.6;margin:0 0 4px;">Keep winning,</p>` +
    `<p style="font-size:15px;line-height:1.6;margin:0 0 28px;">Rainers</p>` +
    `<div style="text-align:center;margin:0 0 12px;"><img src="${SITE_URL}/images/trb-logo-nobg.png" alt="" width="100" style="height:auto;display:inline-block;" /></div>` +
    `<p style="font-size:11px;text-align:center;margin:0;color:#bbb;">You're getting this because you started a checkout at theerainers.com. <a href="${unsubUrl}" style="color:#bbb;text-decoration:underline;">Unsubscribe</a></p>` +
    `</div>`
  );
}

async function handleExpiredCheckout(
  stripe: Stripe,
  session: Stripe.Checkout.Session,
  db: D1Database,
  resendKey: string,
): Promise<void> {
  const email = session.customer_details?.email ?? session.customer_email ?? '';
  const recoveryUrl = session.after_expiration?.recovery?.url ?? '';
  // Our own opt-in (pre-checkout step) or, for US accounts, Stripe's box.
  const consented = session.metadata?.reminder_consent === 'yes' || session.consent?.promotions === 'opt_in';
  const emailLog = email.replace(/(.).*(@.*)/, '$1***$2');
  if (!email || !recoveryUrl || !consented || !resendKey) {
    console.log('[stripe-webhook] expired checkout, no reminder', { email: !!email, recoveryUrl: !!recoveryUrl, consented });
    return;
  }
  // Bought since (e.g. retried in a new tab)? Then stay quiet.
  const later = await stripe.checkout.sessions.list({
    customer_details: { email }, status: 'complete', created: { gte: session.created }, limit: 1,
  });
  if (later.data.length > 0) {
    console.log('[stripe-webhook] expired checkout already converted, no reminder', emailLog);
    return;
  }
  // One reminder per person per day, reusing the event-id table as the lock.
  // The key is a hash so no plain email is stored in D1.
  const day = new Date().toISOString().slice(0, 10);
  const lockId = `recovery:${await sha256hex(email.toLowerCase())}:${day}`;
  try {
    await db.prepare('INSERT INTO processed_stripe_events (event_id, event_type, processed_at) VALUES (?, ?, ?)')
      .bind(lockId, 'recovery_email', Date.now()).run();
  } catch (err) {
    if (String(err).includes('UNIQUE constraint failed')) {
      console.log('[stripe-webhook] recovery reminder already sent today', emailLog);
      return;
    }
    throw err;
  }
  const lookupKey = session.metadata?.lookup_key ?? '';
  const rawName = PRODUCTS[lookupKey]?.displayName ?? '';
  // "the Masterclass", "The Footwork Blueprint", or a generic fallback.
  const productName = !rawName ? 'your order' : /^the\s/i.test(rawName) ? rawName : `the ${rawName}`;
  const unsubUrl = `${SITE_URL}/api/unsubscribe?email=${encodeURIComponent(email)}`;
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${resendKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: 'Rainers <rainers@theerainers.com>',
      to: [email],
      subject: `Still want ${productName}?`,
      html: buildRecoveryHtml(productName, recoveryUrl, email),
      headers: {
        'List-Unsubscribe': `<mailto:rainers@theerainers.com?subject=unsubscribe>, <${unsubUrl}>`,
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      },
    }),
  });
  if (!res.ok) console.error('[stripe-webhook] recovery email failed', res.status, await res.text());
  else console.log('[stripe-webhook] recovery email sent', { lookupKey, email: emailLog });
}

async function sendResendDelivery(
  resendKey: string,
  email: string,
  slug: string,
  slots: Array<string | undefined>,
  env?: Record<string, string>,
): Promise<void> {
  if (!resendKey) return;
  if (slots.filter(Boolean).length === 0) {
    console.error('[stripe-webhook] FATAL: no delivery URLs generated — Resend email NOT sent', { slug, email });
    await sendTelegramAlert(
      env?.['TELEGRAM_BOT_TOKEN'] ?? '',
      env?.['TELEGRAM_CHAT_ID'] ?? '',
      `DELIVERY FAILED: ${slug} bought by ${email.replace(/(.).*(@.*)/, '$1***$2')} — no delivery link generated, email NOT sent. Deliver manually.`,
    );
    return;
  }
  const subject = DELIVERY_SUBJECTS[slug] ?? 'Your purchase from Thee Rainers';
  try {
    const unsubUrl = `${SITE_URL}/api/unsubscribe?email=${encodeURIComponent(email)}`;
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${resendKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: 'Rainers <rainers@theerainers.com>',
        to: [email],
        subject,
        html: buildDeliveryHtml(slug, slots, email, env),
        headers: {
          'List-Unsubscribe': `<mailto:rainers@theerainers.com?subject=unsubscribe>, <${unsubUrl}>`,
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        },
      }),
    });
    if (!res.ok) {
      console.error('[stripe-webhook] Resend delivery failed', res.status, await res.text());
    } else {
      console.log('[stripe-webhook] Resend delivery sent for', slug);
    }
  } catch (err) {
    console.error('[stripe-webhook] Resend fetch error:', String(err));
  }
}

// ── delivery ───────────────────────────────────────────────────────────────

async function deliverProduct(email: string, productId: string, e: Record<string, string>, slugHint?: string): Promise<void> {
  const token       = generateToken();
  const productSlug = slugHint ?? PRODUCT_MAP[productId] ?? 'unknown';
  const expiringUrls: string[] = [];
  // One entry per file the buyer paid for (ASSET_MAP order, or the single
  // watch link). undefined = that link could not be made. `missing` names
  // them for the Telegram alert.
  const slots: Array<string | undefined> = [];
  const missing: string[] = [];

  if (productSlug === 'workshop-replay' || productSlug === 'defense-workshop') {
    const watchSecret = e['WATCH_TOKEN_SECRET'] ?? '';
    if (!watchSecret) {
      console.error('[stripe-webhook] WATCH_TOKEN_SECRET not set — ' + productSlug + ' buyer will receive no watch link');
    } else {
      try { expiringUrls.push(await generateWatchUrl(watchSecret, 'workshop-replay')); }
      catch (err) { console.error('[stripe-webhook] Watch URL signing error:', String(err)); }
    }
    slots.push(expiringUrls[0]);
    if (!expiringUrls[0]) missing.push('replay watch link');
  } else if (productSlug === 'masterclass') {
    const watchSecret = e['WATCH_TOKEN_SECRET'] ?? '';
    if (!watchSecret) {
      console.error('[stripe-webhook] WATCH_TOKEN_SECRET not set — masterclass buyer will receive no watch link');
    } else {
      try { expiringUrls.push(await generateWatchUrl(watchSecret, 'masterclass')); }
      catch (err) { console.error('[stripe-webhook] Watch URL signing error:', String(err)); }
    }
    slots.push(expiringUrls[0]);
    if (!expiringUrls[0]) missing.push('masterclass watch link');
  } else if (productSlug === 'greatness') {
    const watchSecret = e['WATCH_TOKEN_SECRET'] ?? '';
    if (watchSecret) {
      try { expiringUrls.push(await generateCommunityMagicLink(watchSecret)); }
      catch (err) {
        console.error('[stripe-webhook] Community magic link error:', String(err));
        expiringUrls.push(`${SITE_URL}/community/inside`);
      }
    } else {
      expiringUrls.push(`${SITE_URL}/community/inside`);
    }
    slots.push(expiringUrls[0]);
  } else {
    const objectKeys = ASSET_MAP[productSlug] ?? [];
    const r2AccountId = e['R2_ACCOUNT_ID'] ?? '';
    const r2AccessKey = e['R2_ACCESS_KEY_ID'] ?? '';
    const r2SecretKey = e['R2_SECRET_ACCESS_KEY'] ?? '';
    const r2Bucket    = e['R2_BUCKET_NAME'] ?? e['R2_BUCKET'] ?? '';
    const r2Ready = !!(r2AccountId && r2AccessKey && r2SecretKey && r2Bucket);
    if (!r2Ready && objectKeys.length > 0) console.error('[stripe-webhook] R2 credentials not set — ' + productSlug + ' buyer will receive no files');
    // Each file on its own: one failed presign no longer stops the rest.
    for (const key of objectKeys) {
      let url: string | undefined;
      if (r2Ready) {
        try { url = await generateR2PresignedUrl(r2AccountId, r2AccessKey, r2SecretKey, r2Bucket, key); }
        catch (err) { console.error('[stripe-webhook] R2 presign error for', key, String(err)); }
      }
      slots.push(url);
      if (url) expiringUrls.push(url);
      else missing.push(key);
    }
  }

  // Some but not all links made it: the email still goes out with what
  // exists (sendResendDelivery), and Rainers gets told which file to send
  // by hand. Zero links is handled inside sendResendDelivery (no email).
  if (missing.length > 0 && expiringUrls.length > 0) {
    await sendTelegramAlert(
      e['TELEGRAM_BOT_TOKEN'] ?? '',
      e['TELEGRAM_CHAT_ID'] ?? '',
      `DELIVERY INCOMPLETE: ${productSlug} bought by ${email.replace(/(.).*(@.*)/, '$1***$2')}. Missing: ${missing.join(', ')}. The email went out with the other links. Send the missing file manually.`,
    );
  }

  // Primary: Resend (direct, no middleman)
  const resendKey = e['RESEND_API_KEY'] ?? '';
  if (resendKey) {
    await sendResendDelivery(resendKey, email, productSlug, slots, e);
  }

  // Secondary: Make.com webhook (optional — fires if URL is set, for extra automations)
  // expiring_url/expiring_url_2 kept as named fields for backward compatibility with any
  // existing Make.com scenario; expiring_url_3 added for the 3-file Bundle case.
  const deliveryUrl = e['MAKE_DELIVERY_WEBHOOK_URL'] ?? '';
  if (deliveryUrl) {
    try {
      const res = await fetch(deliveryUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email, product_id: productId, product_slug: productSlug, token,
          expiring_url: expiringUrls[0] ?? null,
          expiring_url_2: expiringUrls[1] ?? null,
          expiring_url_3: expiringUrls[2] ?? null,
        }),
      });
      if (!res.ok) console.warn('[stripe-webhook] Make.com delivery responded', res.status);
      else console.log('[stripe-webhook] Make.com delivery success for', productSlug);
    } catch (err) {
      console.error('[stripe-webhook] Make.com delivery error:', String(err));
    }
  }

  if (!resendKey && !deliveryUrl) {
    console.error('[stripe-webhook] FATAL: No delivery method configured. Set RESEND_API_KEY (preferred) or MAKE_DELIVERY_WEBHOOK_URL. Buyer', email, 'purchased', productSlug, 'and received nothing.');
  }
}

// ── handler ────────────────────────────────────────────────────────────────

export async function POST({ request }: APIContext): Promise<Response> {
  const e = cfEnv as unknown as Record<string, string>;
  const webhookSecret = e['STRIPE_WEBHOOK_SECRET'] ?? '';
  const stripeKey     = e['STRIPE_SECRET_KEY'] ?? '';
  const kitKey        = e['KIT_API_KEY'] ?? '';
  const airtableToken = e['AIRTABLE_API_KEY'] ?? '';
  const airtableBase  = e['AIRTABLE_BASE_ID'] ?? '';
  const airtableTable = e['AIRTABLE_TABLE'] ?? 'Members';
  const resendKey     = e['RESEND_API_KEY'] ?? '';

  if (!webhookSecret || !stripeKey) {
    console.error('[stripe-webhook] Missing env vars');
    return new Response('Misconfigured', { status: 500 });
  }

  const rawBody   = await request.text();
  const sigHeader = request.headers.get('stripe-signature') ?? '';
  const webCrypto = Stripe.createSubtleCryptoProvider();

  const stripe = new Stripe(stripeKey, { apiVersion: '2025-04-30.basil', httpClient: Stripe.createFetchHttpClient() });

  let event: Stripe.Event;
  try {
    event = await stripe.webhooks.constructEventAsync(rawBody, sigHeader, webhookSecret, undefined, webCrypto);
  } catch (err) {
    console.warn('[stripe-webhook] Signature verification failed:', String(err));
    return new Response('Invalid signature', { status: 400 });
  }

  // Claim event.id via D1's PRIMARY KEY constraint before doing anything else.
  // Two webhook endpoints are currently registered on the same URL, so every
  // event is delivered twice — this insert is the atomic gate that makes the
  // second delivery a no-op instead of a second run of the full handler.
  const db = (cfEnv as unknown as { WEBHOOK_EVENTS: D1Database }).WEBHOOK_EVENTS;
  try {
    await db
      .prepare('INSERT INTO processed_stripe_events (event_id, event_type, processed_at) VALUES (?, ?, ?)')
      .bind(event.id, event.type, Date.now())
      .run();
  } catch (err) {
    const msg = String(err);
    if (msg.includes('UNIQUE constraint failed')) {
      console.log('[stripe-webhook] duplicate delivery ignored', event.id, event.type);
      return new Response(JSON.stringify({ received: true, duplicate: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    // Any other D1 failure is a real infrastructure error — surface it so
    // Stripe retries, rather than silently proceeding unclaimed.
    throw err;
  }

  try {
    // ── initial purchase ────────────────────────────────────────────────────
    if (event.type === 'checkout.session.completed') {
      const session = event.data.object as Stripe.Checkout.Session;
      const email   = session.customer_details?.email ?? session.customer_email ?? '';

      let productId = '';
      let lineItemPriceIds: string[] = [];
      try {
        const lineItems = await stripe.checkout.sessions.listLineItems(session.id, { expand: ['data.price.product'] });
        const product = lineItems.data[0]?.price?.product;
        if (product && typeof product === 'object' && 'id' in product) {
          productId = (product as Stripe.Product).id;
        }
        lineItemPriceIds = lineItems.data.map(li => li.price?.id ?? '').filter(Boolean);
      } catch (err) { console.error('[stripe-webhook] listLineItems error:', String(err)); }

      // Order bump (task 3): the $29 Workshop Replay optional_item, if the
      // buyer added it on the Blueprint checkout page.
      const WORKSHOP_REPLAY_BUMP_PRICE_ID = 'price_1UdSi8HzlarU775HTvJw8zvu';
      const hasReplayBump = lineItemPriceIds.includes(WORKSHOP_REPLAY_BUMP_PRICE_ID);
      // $11 cross-sell add-ons (create-checkout.ts). Footwork + Shadowboxing
      // add-on (or the reverse) = $30 = the Bundle, so it is fulfilled as a
      // Bundle: 4-file email, Bundle tag, Bundle sequence. Masterclass +
      // Shadowboxing add-on also gets the Shadowboxing Blueprint email.
      const SHADOWBOXING_ADDON_PRICE_ID = 'price_1UoQmLHzlarU775HmpU4Cjjc';
      const FOOTWORK_ADDON_PRICE_ID     = 'price_1UoQmMHzlarU775HisYBys35';
      const hasShadowboxingAddon = lineItemPriceIds.includes(SHADOWBOXING_ADDON_PRICE_ID);
      const hasFootworkAddon     = lineItemPriceIds.includes(FOOTWORK_ADDON_PRICE_ID);

      if (!email || !productId) {
        console.error('[stripe-webhook] checkout.session.completed missing email or productId', { sessionId: session.id, email: !!email, productId: !!productId });
      } else {
        const lookupSlug = LOOKUP_KEY_MAP[session.metadata?.lookup_key ?? ''];
        // With an add-on in the cart, line item 0 could be the add-on's own
        // product, so the checkout's lookup_key decides what was bought.
        const baseSlug = (hasShadowboxingAddon || hasFootworkAddon) && lookupSlug
          ? lookupSlug
          : (PRODUCT_MAP[productId] ?? lookupSlug);
        const completesBundle = (baseSlug === 'footwork' && hasShadowboxingAddon)
          || (baseSlug === 'shadowboxing' && hasFootworkAddon);
        const slug = completesBundle ? 'bundle' : baseSlug;
        await deliverProduct(email, productId, e, slug);
        // Masterclass + Shadowboxing add-on: second email with the PDF, plus
        // the Shadowboxing tag so later emails know they own it.
        const masterclassPlusShadowboxing = slug === 'masterclass' && hasShadowboxingAddon;
        if (masterclassPlusShadowboxing) {
          await deliverProduct(email, '', e, 'shadowboxing');
          const sbTag = resolveProductTagId('shadowboxing', e);
          if (sbTag) await tagKit(kitKey, email, sbTag);
        }
        // Grade purchase confirmation — deliverProduct() correctly no-ops for
        // grade1/2/3 and the two payment-plan slugs (no ASSET_MAP entry,
        // it's a call not a file), so this is the actual confirmation +
        // booking email. grade2-plan/grade3-plan get this on their FIRST
        // payment only -- invoice.payment_succeeded handles payments 2 and 3
        // without re-sending this email (see below).
        const isGradePurchase = !!slug && COACHING_SLUGS.has(slug);
        if (isGradePurchase) {
          const gradeName  = GA4_CATALOG[slug]?.name ?? slug;
          const priceCents = session.amount_total ?? null;
          const priceLabel = priceCents != null
            ? `$${(priceCents / 100).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`
            : '';
          await sendGradeConfirmation(resendKey, email, gradeName, priceLabel);
          const coachingTagId = e['KIT_COACHING_TAG_ID'] ?? '';
          if (coachingTagId) {
            await tagKit(kitKey, email, coachingTagId);
          } else {
            console.error('[stripe-webhook] KIT_COACHING_TAG_ID not set — ' + slug + ' buyer ' + email + ' was not tagged in Kit.');
          }
          // Mark payment 1 of 3 on the subscription itself, so
          // invoice.payment_succeeded knows not to re-fulfill and can count
          // up to the 3rd payment before canceling. One-time grade1/2/3
          // purchases have no subscription, this is a no-op for them.
          if (slug && PLAN_TOTAL_PAYMENTS[slug] && session.subscription) {
            try {
              await stripe.subscriptions.update(String(session.subscription), {
                metadata: { lookup_key: session.metadata?.lookup_key ?? '', payments_made: '1' },
              });
            } catch (err) {
              console.error('[stripe-webhook] failed to stamp payments_made=1 on new plan subscription:', String(err));
            }
          }
        }
        // Defense Workshop confirmation — same reasoning as Grades: no
        // ASSET_MAP entry, deliverProduct() no-ops, this is the real email.
        if (slug === 'defense-workshop' || slug === 'defense-workshop-review' || slug === 'defense-workshop-call') {
          const tier = slug === 'defense-workshop' ? 'live' : slug === 'defense-workshop-review' ? 'review' : 'call';
          await sendWorkshopConfirmation(resendKey, email, tier, e);
          const tierTagId = tier === 'review' ? e['KIT_WORKSHOP_REVIEW_TAG_ID']
            : tier === 'call' ? e['KIT_WORKSHOP_CALL_TAG_ID']
            : e['KIT_WORKSHOP_LIVE_TAG_ID'];
          if (tierTagId) {
            await tagKit(kitKey, email, tierTagId);
          } else {
            console.error(`[stripe-webhook] KIT_WORKSHOP_${tier.toUpperCase()}_TAG_ID not set — ${email} was not tagged for the ${tier} tier.`);
          }
        }
        // Order bump: buyer also gets Workshop Replay access on top of their
        // Blueprint purchase.
        if (hasReplayBump) {
          await deliverProduct(email, '', e, 'workshop-replay');
          if (slug && KIT_REPLAY_SEQ_ID) {
            await addToKitSequence(kitKey, email, KIT_REPLAY_SEQ_ID);
          }
        }
        // Telegram sale alert. Awaited: an un-awaited fetch gets cancelled
        // when the Worker returns its response, so the alert never lands.
        const bumpNote = (completesBundle ? ` (${baseSlug} + $11 ${baseSlug === 'footwork' ? 'shadowboxing' : 'footwork'} add-on)` : '')
          + (masterclassPlusShadowboxing ? ' + $11 shadowboxing add-on' : '')
          + (hasReplayBump ? ' + $29 replay bump' : '');
        await sendTelegramAlert(
          e['TELEGRAM_BOT_TOKEN'] ?? '',
          e['TELEGRAM_CHAT_ID'] ?? '',
          `SALE: ${slug ?? productId}${bumpNote}, $${((session.amount_total ?? 0) / 100).toFixed(0)}, ${email.replace(/(.).*(@.*)/, '$1***$2')}`,
        );
        // Sync member into Airtable + tag in Kit
        await upsertAirtable(airtableToken, airtableBase, airtableTable, {
          Email: email,
          Name: session.customer_details?.name ?? '',
          Status: 'active',
          Product: `${slug ?? productId}${completesBundle ? ' (via add-on)' : ''}${masterclassPlusShadowboxing ? ' + shadowboxing add-on' : ''}${hasReplayBump ? ' + replay bump' : ''}`,
          'Stripe Customer': String(session.customer ?? ''),
          'Stripe Subscription': String(session.subscription ?? ''),
        });
        if (slug) {
          const productTagId = resolveProductTagId(slug, e);
          if (productTagId) {
            await tagKit(kitKey, email, KIT_MEMBER_TAG);
            await tagKit(kitKey, email, productTagId);
          } else if (slug === 'footwork' || slug === 'masterclass' || slug === 'workshop-replay') {
            console.error(`[stripe-webhook] Kit tag for '${slug}' not set — ${email} was not tagged.`);
          }
        }
        // Post-purchase Kit sequences
        if (slug === 'workshop-replay' && KIT_REPLAY_SEQ_ID) {
          await addToKitSequence(kitKey, email, KIT_REPLAY_SEQ_ID);
        }
        if (slug === 'greatness' && KIT_COMMUNITY_SEQ_ID) {
          await addToKitSequence(kitKey, email, KIT_COMMUNITY_SEQ_ID);
        }
        // Blueprint buyer nurture: Footwork, Shadowboxing and Bundle buyers all
        // get the same sequence (until 2026-12-22 only Bundle did, and the
        // sequence itself was inactive in Kit, so nobody got it).
        if (slug && BLUEPRINT_SEQ_SLUGS.has(slug) && KIT_BUNDLE_SEQ_ID) {
          await addToKitSequence(kitKey, email, KIT_BUNDLE_SEQ_ID);
        }
        if (slug === 'masterclass' && KIT_MASTERCLASS_SEQ_ID) {
          await addToKitSequence(kitKey, email, KIT_MASTERCLASS_SEQ_ID);
        }
        // Start the 14-day Community trial for Blueprint buyers.
        if (slug && BLUEPRINT_TRIAL_SLUGS.has(slug)) {
          if (KIT_TRIAL_TAG_ID) {
            await tagKit(kitKey, email, KIT_TRIAL_TAG_ID);
          } else {
            console.error('[stripe-webhook] FATAL: ' + slug + ' purchased by ' + email + ' but KIT_TRIAL_TAG_ID is empty. Day-0/7/12/14 trial-conversion sequence will NOT fire. Create the tag in Kit (Grow > Tags), copy the numeric ID from app.kit.com/tags/XXXXX, paste into stripe-webhook.ts.');
          }
        }
        // Server-side GA4 purchase event — most accurate revenue signal
        if (slug) {
          const amountCents = session.amount_total ?? null;
          await sendGA4Purchase(e, {
            slug,
            transactionId: session.id,
            customerEmail: email,
            customerStripeId: String(session.customer ?? ''),
            actualValue: amountCents != null ? amountCents / 100 : undefined,
          });
        }
        // Kit purchase record — after tagging, so the subscriber already
        // carries the right tags by the time this purchase lands in Kit.
        if (slug && session.amount_total != null) {
          const kv = (cfEnv as unknown as { SESSION?: { get(k: string): Promise<string | null>; put(k: string, v: string): Promise<void> } }).SESSION;
          await sendKitPurchase(kv, e['KIT_OAUTH_CLIENT_ID'] ?? '', {
            slug,
            email,
            transactionId: session.id,
            amountCents: session.amount_total,
            currency: session.currency ?? 'usd',
          });
        }
      }
    }

    // ── subscription renewal ────────────────────────────────────────────────
    // ── abandoned checkout ──────────────────────────────────────────────────
    if (event.type === 'checkout.session.expired') {
      await handleExpiredCheckout(stripe, event.data.object as Stripe.Checkout.Session, db, resendKey);
    }

    if (event.type === 'invoice.payment_succeeded') {
      const invoice = event.data.object as Stripe.Invoice;
      if (invoice.billing_reason !== 'subscription_cycle') {
        return new Response(JSON.stringify({ received: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      const email = invoice.customer_email ?? '';
      let productId = '';
      const subId = typeof invoice.subscription === 'string' ? invoice.subscription : null;
      let subMeta: Stripe.Metadata = {};
      if (subId) {
        try {
          const sub = await stripe.subscriptions.retrieve(subId, { expand: ['items.data.price.product'] });
          const product = sub.items.data[0]?.price?.product;
          if (product && typeof product === 'object' && 'id' in product) productId = (product as Stripe.Product).id;
          subMeta = sub.metadata ?? {};
        } catch (err) { console.error('[stripe-webhook] subscription retrieve error:', String(err)); }
      }
      // Grade payment plans (task 5): PRODUCT_MAP won't resolve these, since
      // they have no product-ID entry -- fall back to the subscription's own
      // lookup_key metadata, set at checkout creation.
      const slug = PRODUCT_MAP[productId] ?? LOOKUP_KEY_MAP[subMeta.lookup_key ?? ''];
      const isGradePlan = !!slug && !!PLAN_TOTAL_PAYMENTS[slug];

      if (email && isGradePlan && subId) {
        // 3 payments and done -- fulfillment already happened on payment 1
        // (checkout.session.completed), never again here. Count this
        // payment, cancel the subscription outright once the 3rd lands so a
        // 4th charge never happens.
        const paymentsMade = (parseInt(subMeta.payments_made ?? '1', 10) || 1) + 1;
        const totalPayments = PLAN_TOTAL_PAYMENTS[slug] ?? 3;
        const amountCents = invoice.amount_paid ?? null;
        await sendGA4Purchase(e, {
          slug,
          transactionId: invoice.id,
          customerEmail: email,
          customerStripeId: typeof invoice.customer === 'string' ? invoice.customer : '',
          actualValue: amountCents != null ? amountCents / 100 : undefined,
        });
        await upsertAirtable(airtableToken, airtableBase, airtableTable, {
          Email: email,
          Status: 'active',
          Product: `${slug} (payment ${paymentsMade} of ${totalPayments})`,
          'Stripe Customer': typeof invoice.customer === 'string' ? invoice.customer : '',
          'Stripe Subscription': subId,
        });
        await sendTelegramAlert(
          e['TELEGRAM_BOT_TOKEN'] ?? '',
          e['TELEGRAM_CHAT_ID'] ?? '',
          `${slug} payment ${paymentsMade} of ${totalPayments} received, $${((amountCents ?? 0) / 100).toFixed(0)}, ${email.replace(/(.).*(@.*)/, '$1***$2')}`,
        );
        if (paymentsMade >= totalPayments) {
          try {
            // Stamp plan_completed before canceling -- customer.subscription.deleted
            // checks this to skip the "Before you go" win-back email, this
            // is a finished plan, not churn.
            await stripe.subscriptions.update(subId, { metadata: { ...subMeta, payments_made: String(paymentsMade), plan_completed: 'true' } });
            await stripe.subscriptions.cancel(subId);
          } catch (err) {
            console.error('[stripe-webhook] failed to cancel completed payment plan:', String(err));
          }
        } else {
          try {
            await stripe.subscriptions.update(subId, { metadata: { ...subMeta, payments_made: String(paymentsMade) } });
          } catch (err) {
            console.error('[stripe-webhook] failed to update payments_made on plan subscription:', String(err));
          }
        }
      } else if (email && productId) {
        // Legacy path -- any other subscription (historically Greatness).
        await deliverProduct(email, productId, e);
        if (slug) {
          const amountCents = invoice.amount_paid ?? null;
          await sendGA4Purchase(e, {
            slug,
            transactionId: invoice.id,
            customerEmail: email,
            customerStripeId: typeof invoice.customer === 'string' ? invoice.customer : '',
            actualValue: amountCents != null ? amountCents / 100 : undefined,
          });
        }
        // E11 — restore active status in Airtable (renewal and payment recovery)
        await upsertAirtable(airtableToken, airtableBase, airtableTable, {
          Email: email,
          Status: 'active',
          'Stripe Customer': typeof invoice.customer === 'string' ? invoice.customer : '',
          'Stripe Subscription': subId ?? '',
        });
        if (kitKey) await tagKit(kitKey, email, KIT_MEMBER_TAG);
      }
    }

    // ── payment failure — E10 ─────────────────────────────────────────────
    if (event.type === 'invoice.payment_failed') {
      const invoice = event.data.object as Stripe.Invoice;
      if (invoice.subscription) {
        const email = invoice.customer_email ?? '';
        const customerId = typeof invoice.customer === 'string' ? invoice.customer : '';
        if (email) {
          await upsertAirtable(airtableToken, airtableBase, airtableTable, {
            Email: email,
            Status: 'payment_failed',
            'Stripe Customer': customerId,
            'Stripe Subscription': typeof invoice.subscription === 'string' ? invoice.subscription : '',
          });
        }
        if (email && resendKey && customerId) {
          let portalUrl = `${SITE_URL}/community`;
          try {
            const portal = await stripe.billingPortal.sessions.create({
              customer: customerId,
              return_url: `${SITE_URL}/community`,
            });
            portalUrl = portal.url;
          } catch (err) {
            console.warn('[stripe-webhook] E10 portal session unavailable, using fallback:', String(err));
          }
          try {
            const emailRes = await fetch('https://api.resend.com/emails', {
              method: 'POST',
              headers: { 'Authorization': `Bearer ${resendKey}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({
                from: 'Thee Rainers <rainers@theerainers.com>',
                to: [email],
                subject: 'Your payment was declined.',
                html: buildPaymentFailedHtml(portalUrl, email),
                headers: {
                  'List-Unsubscribe': `<mailto:rainers@theerainers.com?subject=unsubscribe>, <${SITE_URL}/api/unsubscribe?email=${encodeURIComponent(email)}>`,
                  'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
                },
              }),
            });
            if (!emailRes.ok) console.error('[stripe-webhook] E10 Resend failed', emailRes.status, await emailRes.text());
            else console.log('[stripe-webhook] E10 card-update email sent', email.replace(/(.).*(@.*)/, '$1***$2'));
          } catch (err) {
            console.error('[stripe-webhook] E10 Resend error:', String(err));
          }
        }
      }
    }

    // ── subscription status changes ─────────────────────────────────────────
    if (event.type === 'customer.subscription.updated') {
      const sub = event.data.object as Stripe.Subscription;
      const customer = await stripe.customers.retrieve(String(sub.customer));
      const email = !customer.deleted ? customer.email ?? '' : '';
      const product = sub.items.data[0]?.price?.product;
      const productId = product && typeof product === 'object' && 'id' in product ? (product as Stripe.Product).id : String(product ?? '');
      const slug = PRODUCT_MAP[productId] ?? LOOKUP_KEY_MAP[sub.metadata?.lookup_key ?? ''];
      const isGradePlan = !!slug && !!PLAN_TOTAL_PAYMENTS[slug];
      await upsertAirtable(airtableToken, airtableBase, airtableTable, {
        Email: email,
        Status: sub.status,
        Product: slug ?? '',
        'Stripe Customer': String(sub.customer),
        'Stripe Subscription': sub.id,
      });
      // KIT_MEMBER_TAG drives the weekly Community Session Reminder/Recap
      // re-enrollment cron (trb-session-cron) -- Grade payment-plan buyers
      // are coaching customers, not Community members, so they're excluded
      // here. They're tagged with KIT_COACHING_TAG_ID instead, on their
      // first payment (see checkout.session.completed).
      if (email && !isGradePlan) {
        if (sub.status === 'active' || sub.status === 'trialing') {
          await tagKit(kitKey, email, KIT_MEMBER_TAG);
        } else if (sub.status === 'canceled' || sub.status === 'unpaid') {
          await untagKit(kitKey, email, KIT_MEMBER_TAG);
        }
        // past_due / incomplete / incomplete_expired: access preserved while Smart Retries runs
      }
    }

    if (event.type === 'customer.subscription.deleted') {
      const sub = event.data.object as Stripe.Subscription;
      const customer = await stripe.customers.retrieve(String(sub.customer));
      const email = !customer.deleted ? customer.email ?? '' : '';
      await upsertAirtable(airtableToken, airtableBase, airtableTable, {
        Email: email,
        Status: 'canceled',
        'Stripe Customer': String(sub.customer),
        'Stripe Subscription': sub.id,
      });
      if (email) await untagKit(kitKey, email, KIT_MEMBER_TAG);
      // E12 — why-you-left email + win-back Kit sequence. Skipped when a
      // Grade payment plan finished its 3 payments on purpose (see
      // invoice.payment_succeeded) -- that's a completed plan, not churn.
      const planCompleted = sub.metadata?.plan_completed === 'true';
      if (email && resendKey && !planCompleted) {
        try {
          const wlRes = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${resendKey}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              from: 'Rainers <rainers@theerainers.com>',
              to: [email],
              subject: 'Before you go.',
              html: buildCanceledHtml(email),
              headers: {
                'List-Unsubscribe': `<mailto:rainers@theerainers.com?subject=unsubscribe>, <${SITE_URL}/api/unsubscribe?email=${encodeURIComponent(email)}>`,
                'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
              },
            }),
          });
          if (!wlRes.ok) console.error('[stripe-webhook] E12 email failed', wlRes.status, await wlRes.text());
          else console.log('[stripe-webhook] E12 why-left email sent', email.replace(/(.).*(@.*)/, '$1***$2'));
        } catch (err) {
          console.error('[stripe-webhook] E12 email error:', String(err));
        }
      }
      if (email && kitKey && KIT_WINBACK_SEQ_ID && !planCompleted) {
        await addToKitSequence(kitKey, email, KIT_WINBACK_SEQ_ID).catch(() => {});
      }
    }

  } catch (err) {
    console.error('[stripe-webhook] handler error:', String(err));
    // Always 200 — never let downstream failures trigger Stripe retries
  }

  return new Response(JSON.stringify({ received: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}
