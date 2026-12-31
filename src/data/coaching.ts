// 1-1 coaching prices and terms, used by the homepage and /coaching.
// Checkout itself reads its price IDs from create-checkout.ts.

export const COACHING = {
  twelveWeeks: { price: 1997, payments: 3, payment: 697 },
  twelveMonths: { price: 5997, payments: 12, payment: 597 },
} as const;

export const usd = (n: number): string => `$${n.toLocaleString('en-US')}`;

/** "or 3 payments of $697 ($2,091 in total)" */
export const planLine = (p: { payments: number; payment: number }): string =>
  `or ${p.payments} payments of ${usd(p.payment)} (${usd(p.payments * p.payment)} in total)`;
