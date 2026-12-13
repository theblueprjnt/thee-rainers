// Time-boxed promos. One source of truth read by the product page (shown
// price), create-checkout.ts (discount applied at Stripe), so the email, the
// page and the checkout always agree. Nov 2026 lesson: a "save $30" email
// landed on a full-price page and a $79 checkout, and nobody bought.
//
// The Stripe coupon must exist in live mode with exactly this ID
// (amount_off in USD cents, duration "once"). If it is missing,
// create-checkout falls back to full price and sends a Telegram alert.

export interface Promo {
  lookupKey: string;
  couponId: string;
  name: string;          // shown on the page, used in emails
  startIso: string;      // inclusive
  endIso: string;        // exclusive
  regularPrice: number;  // USD
  promoPrice: number;    // USD
  endsLabel: string;     // human deadline for copy
}

export const PROMOS: Promo[] = [
  {
    lookupKey: 'masterclass',
    couponId: 'NEWYEAR2027_MASTERCLASS', // $18 off once -> $57 becomes $39
    name: 'New Year price',
    startIso: '2026-12-27T05:00:00Z',    // Sun Dec 27, 00:00 ET
    endIso: '2027-01-05T05:00:00Z',      // end of Mon Jan 4, ET
    regularPrice: 57,
    promoPrice: 39,
    endsLabel: 'Monday, Jan 4',
  },
];

export function activePromo(lookupKey: string, now: number = Date.now()): Promo | null {
  return PROMOS.find((p) =>
    p.lookupKey === lookupKey &&
    now >= Date.parse(p.startIso) &&
    now < Date.parse(p.endIso),
  ) ?? null;
}
