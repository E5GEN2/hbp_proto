import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { placeOrderForUser } from '@/lib/checkout-place';

export async function POST(req: Request) {
  const session = await getServerSession(authOptions);
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  // Client accounts only (audit ACC-01 follow-up): an admin session passed
  // this gate (admins count as email-verified) and could place an order, a
  // payment and an invoice onto its own ADM- id — rows no admin page shows.
  if (session.user.role !== 'CLIENT') return NextResponse.json({ error: 'This action is for client accounts only' }, { status: 403 });
  if (!session.user.emailVerified) return NextResponse.json({ error: 'Verify your email to continue' }, { status: 403 });
  return placeOrderForUser(session.user.id, await req.json().catch(() => null));
}
