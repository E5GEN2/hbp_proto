// "Amount received" on admin Mark paid for a balance deposit (audit 2026-12
// MON-01). A crypto deposit can be parked for a human because only PART of the
// invoiced amount arrived; Mark paid used to credit the full invoiced amount
// whatever arrived. The admin now states what was received and that is what
// gets credited and recorded. Pure, so the bounds are unit-tested
// (scripts/test-renewal-charge.ts).

// Local copy of balance.ts roundCents — importing it would pull the Prisma
// client into this pure module (and into the browser bundle of the dialog).
function cents(n: number): number {
  return Math.round(n * 100) / 100;
}

export type DepositCredit = {
  amount: number;    // what is credited to the balance and stored as gross
  partial: boolean;  // true when it is less than the invoiced amount
};

/** `received` undefined = the admin left the field empty → the full invoiced
    amount, exactly as before. Otherwise it must be a real part of the invoice:
    more than $0 and no more than the invoiced amount. The upper bound is
    deliberate — a typo must not mint balance; an overpayment is rare and goes
    through Adjust balance, which leaves its own ledger row. */
export function resolveDepositCredit(invoiced: number, received: number | undefined | null): DepositCredit {
  const full = cents(invoiced);
  if (received === undefined || received === null) return { amount: full, partial: false };
  const amount = cents(Number(received));
  if (!(amount > 0) || amount > full) {
    throw new Error('Amount received must be more than $0 and no more than the invoiced amount');
  }
  return { amount, partial: amount < full };
}

/** Parse the dialog's text field. '' → undefined (credit in full). */
export function parseReceivedInput(text: string): { value: number | undefined; error: string | null } {
  const t = text.trim().replace(/^\$/, '').replace(',', '.');
  if (t === '') return { value: undefined, error: null };
  if (!/^\d+(\.\d{1,2})?$/.test(t)) return { value: undefined, error: 'Enter the amount in USD, for example 30 or 30.50' };
  return { value: Number(t), error: null };
}
