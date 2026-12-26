// What the admin reads before a bulk "Confirm payment" (ODT-020). Pure file.

type Row = { id: string; kind: string; orderId: string | null; gross: number; status: string };

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function bulkConfirmImpact(rows: Row[], money: (n: number) => string): string[] {
  const total = rows.reduce((s, r) => s + r.gross, 0);
  const orders = rows.filter(r => r.orderId);
  const topups = rows.filter(r => !r.orderId);
  const review = rows.filter(r => r.status === 'MANUAL_REVIEW');
  const failed = rows.filter(r => r.status === 'FAILED');
  const out = [`${plural(rows.length, 'payment', 'payments')}, ${money(total)} in total`];
  if (orders.length) out.push(`${plural(orders.length, 'order payment', 'order payments')}: a new order is activated and gets proxies; a renewal extends its order, or is credited to the client's balance when the charge was dead`);
  if (topups.length) out.push(`${plural(topups.length, 'top-up', 'top-ups')}: the full invoiced amount is added to the client's balance`);
  if (review.length) out.push(`${plural(review.length, 'payment is', 'payments are')} in manual review: the funds arrived only in part or late. Confirming here accepts ${review.length === 1 ? 'it' : 'them'} in full — open the payment instead if less arrived`);
  if (failed.length) out.push(`${plural(failed.length, 'payment has', 'payments have')} the status Failed: confirm only when you have seen the money`);
  out.push('This cannot be undone here: a wrong confirmation is corrected by a refund or a balance adjustment');
  return out;
}
