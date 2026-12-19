import { test, expect } from '@playwright/test';
import { writeFileSync } from 'fs';

const SMOKE_TS = Date.now();
const SMOKE_EMAIL = `smoke+${SMOKE_TS}@theerainers.com`;

function smokeUrl(path: string) {
  return `${path}${path.includes('?') ? '&' : '?'}smoke=1`;
}

// ── J1: Home renders non-blank ──────────────────────────────────────────────
test('J1 home renders non-blank with hero and nav', async ({ page }) => {
  const consoleErrors: string[] = [];
  page.on('console', m => {
    if (m.type() === 'error' && !m.text().includes('favicon')) {
      consoleErrors.push(m.text());
    }
  });

  await page.goto(smokeUrl('/'));
  await expect(page.locator('h1').first()).toBeVisible();
  // Desktop nav has `hidden md:flex` — attached on all viewports but visually hidden on mobile
  await expect(page.locator('nav').first()).toBeAttached();

  const h1Text = await page.locator('h1').first().textContent();
  expect((h1Text ?? '').trim().length).toBeGreaterThan(5);

  await page.screenshot({ path: `tests/smoke/artifacts/j1-home-${SMOKE_TS}.png` });
  expect(consoleErrors).toHaveLength(0);
});

// ── J2: Nav CTA is blue and routes to /first-training ──────────────────────
// Color law changed red (#E11D2A) -> blue (#2348C6) 2026-08-23. CTA target
// changed from /foundation to /first-training 2026-11-22 (Myron-audit nav
// rebuild, task 9) -- /foundation is a $19 paid product now, not a lead
// magnet, so the nav's "Free Guide" button points at the real one instead.
test('J2 nav CTA is blue fill and routes to /first-training', async ({ page }) => {
  await page.goto(smokeUrl('/'));

  // The nav's own "Free Guide" link now lives only inside the (closed) mobile
  // drawer, so target the first *visible* /first-training CTA, i.e. the hero's
  // "Free Training" button.
  const cta = page.locator('a[href="/first-training"]:visible').first();
  await expect(cta).toBeVisible();

  const bg = await cta.evaluate(el =>
    window.getComputedStyle(el).backgroundColor
  );
  // #2348C6 = rgb(35, 72, 198)
  expect(bg).toBe('rgb(35, 72, 198)');

  await page.screenshot({ path: `tests/smoke/artifacts/j2-nav-cta-${SMOKE_TS}.png` });
});

// ── J3: Opt-in end-to-end (first-training form) ────────────────────────────
// /foundation no longer has an opt-in form -- it's a paid product page now.
// The free opt-in path lives on /first-training (email only, no name field,
// inline success state instead of a thank-you redirect).
test('J3 opt-in: first-training form submits and shows success', async ({ page }) => {
  await page.goto(smokeUrl('/first-training'));
  await expect(page.locator('#ft-email')).toBeVisible();

  await page.fill('#ft-email', SMOKE_EMAIL);

  const [response] = await Promise.all([
    page.waitForResponse(r => r.url().includes('/api/lead-capture'), { timeout: 10_000 }),
    page.locator('#ft-submit').click(),
  ]);
  expect(response.status()).toBe(200);

  await expect(page.locator('#ft-success')).toBeVisible({ timeout: 8000 });

  writeFileSync('tests/smoke/artifacts/j3-smoke-email.txt', SMOKE_EMAIL);
  await page.screenshot({ path: `tests/smoke/artifacts/j3-optin-${SMOKE_TS}.png` });
});

// ── J4: Popup stays off (deliberately disabled) ────────────────────────────
// ENTRY_PAGES = [] in Base.astro disables the auto-trigger on purpose
// (markup/logic kept intact to re-enable later). This guards that
// invariant: the popup must never self-show on scroll while disabled.
test('J4 popup markup present but does not self-trigger on deep scroll', async ({ page }) => {
  await page.goto(smokeUrl('/'));
  await page.evaluate(() => localStorage.removeItem('tr_popup_v2'));
  await page.reload();

  await expect(page.locator('#tr-popup')).toBeAttached();

  // Scroll past the old 65% threshold
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await page.waitForTimeout(400);

  await expect(page.locator('#tr-popup')).toHaveClass(/hidden/);
  await page.screenshot({ path: `tests/smoke/artifacts/j4-popup-stays-hidden-${SMOKE_TS}.png` });
});

// ── J5: Buy buttons present (Checkout Session pattern, no charges) ─────────
test('J5 paid path: shop checkout buttons present; Workshop Replay link present on its page', async ({ page }) => {
  // Shop sells Footwork, Shadowboxing, and the Bundle, all via the
  // site-wide data-checkout -> /api/create-checkout flow, not raw
  // buy.stripe.com Payment Links. Defense Workshop is not listed on /shop.
  await page.goto(smokeUrl('/shop'));
  await expect(page.locator('button[data-checkout="footwork"]').first(),
    'Footwork Blueprint checkout button').toBeVisible();
  await expect(page.locator('button[data-checkout="shadowboxing"]').first(),
    'Shadowboxing Blueprint checkout button').toBeVisible();
  await expect(page.locator('button[data-checkout="bundle"]').first(),
    'Bundle checkout button').toBeVisible();
  await page.screenshot({ path: `tests/smoke/artifacts/j5-shop-${SMOKE_TS}.png` });

  // Workshop Replay sales page — data-checkout button wired to USD Checkout Session
  await page.goto(smokeUrl('/workshop-replay'));
  const replayBtn = page.locator('button[data-checkout="workshop_replay"]').first();
  await expect(replayBtn, 'Workshop Replay buy button on /workshop-replay').toBeVisible();
  await page.screenshot({ path: `tests/smoke/artifacts/j5-workshop-replay-${SMOKE_TS}.png` });
});

// ── J6: HMAC gate rejects invalid token (redirects to sales page) ──────────
test('J6 HMAC gate rejects invalid token and redirects to sales page', async ({ page }) => {
  // Expiry far in the future so we test sig mismatch, not expiry
  await page.goto('/watch/workshop-replay?sig=deadbeef&exp=9999999999');

  // Gate must redirect — URL must NOT be /watch/
  await expect(page).toHaveURL(/^https:\/\/theerainers\.com\/workshop-replay(?:\/.*)?$/);
  await expect(page.locator('h1').first()).toBeVisible();

  await page.screenshot({ path: `tests/smoke/artifacts/j6-gate-reject-${SMOKE_TS}.png` });
  // UNVERIFIED: valid token + R2 presign URL — requires WATCH_TOKEN_SECRET + purchase record.
  // Logged in context.md as next harness task.
});

// ── J7: Crawl — key routes return 200 ─────────────────────────────────────
test('J7 crawl: key routes return 200', async ({ page }) => {
  const routes = [
    '/', '/foundation', '/shop', '/workshop', '/workshop-replay',
    '/community', '/command', '/links', '/about',
    '/legal/privacy-policy', '/legal/terms', '/legal/refund-policy',
    '/thank-you/contact',
  ];
  const results: Array<{ path: string; status: number }> = [];

  for (const path of routes) {
    const res = await page.request.get(`https://theerainers.com${path}`);
    results.push({ path, status: res.status() });
  }

  const failed = results.filter(r => r.status >= 400);
  writeFileSync(
    `tests/smoke/artifacts/j7-crawl-${SMOKE_TS}.json`,
    JSON.stringify(results, null, 2)
  );
  if (failed.length > 0) console.error('Failed routes:', failed);
  expect(failed).toHaveLength(0);
});

// ── J8: Every buy button reaches a real Stripe Checkout ───────────────────
// J5 only checks that buttons are visible. Between Nov 22 and Dec 19, 2026
// every Footwork/Shadowboxing/Bundle button was visible but Stripe rejected
// the session (optional_items missing quantity), so sales silently stopped
// for 27 days. This test collects every data-checkout key on the selling
// pages and creates a live Checkout Session for each. A failure here means
// a buyer would see "Checkout temporarily unavailable" right now.
// Sessions use the smoke+ address: no reminder consent, so no recovery
// email, and the daily-pulse scoreboard ignores them. They expire unpaid.
test('J8 checkout: every buy button creates a Stripe session', async ({ page }, testInfo) => {
  // Server-side check, same on every device: run once per suite to keep
  // test sessions in Stripe to a minimum.
  test.skip(testInfo.project.name !== 'desktop', 'checkout API check runs on desktop only');
  const pages = [
    '/shop', '/bundle', '/foundation', '/shadowboxing', '/masterclass',
    '/workshop-replay', '/coaching', '/coaching/grade-1', '/coaching/grade-2',
    '/coaching/grade-3', '/defense-workshop',
  ];
  const keys = new Set<string>();
  for (const path of pages) {
    await page.goto(`https://theerainers.com${path}`, { waitUntil: 'domcontentloaded' });
    const found = await page.locator('[data-checkout]').evaluateAll(
      (els) => els.map((el) => (el as HTMLElement).dataset.checkout ?? ''),
    );
    found.filter(Boolean).forEach((k) => keys.add(k));
  }
  expect(keys.size, 'found buy buttons on the selling pages').toBeGreaterThan(5);

  const results: Array<{ key: string; ok: boolean; error?: string }> = [];
  for (const key of keys) {
    const res = await page.request.post('https://theerainers.com/api/create-checkout', {
      headers: { 'Content-Type': 'application/json', Origin: 'https://theerainers.com' },
      data: { lookupKey: key, customerEmail: SMOKE_EMAIL },
    });
    const body = await res.json().catch(() => ({})) as { url?: string; error?: string };
    const ok = typeof body.url === 'string' && body.url.startsWith('https://checkout.stripe.com/');
    results.push({ key, ok, ...(ok ? {} : { error: body.error ?? `HTTP ${res.status()}` }) });
  }

  writeFileSync(
    `tests/smoke/artifacts/j8-checkout-${SMOKE_TS}.json`,
    JSON.stringify(results, null, 2)
  );
  const failed = results.filter((r) => !r.ok);
  if (failed.length > 0) console.error('Broken checkouts:', failed);
  expect(failed, `broken checkouts: ${failed.map((f) => `${f.key} (${f.error})`).join(', ')}`).toHaveLength(0);
});
