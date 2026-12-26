'use server';

import { guarded } from './action-guard';

import { revalidatePath } from 'next/cache';
import { getServerSession } from 'next-auth';
import { authOptions } from './auth';
import { prisma } from './prisma';
import { normalizeIpOrCidr } from './ip';
import { hitRateLimit, peekRateLimit, recordHit } from './rate-limit';
import { checkProxy } from './proxy-health';
import { probeSummary, probeClientText } from './probe-rules';

async function getClientUserId() {
  const session = await getServerSession(authOptions);
  if (!session) throw new Error('Not signed in');
  if (session.user.role !== 'CLIENT') throw new Error('Client-only');
  if (!session.user.emailVerified) throw new Error('Verify your email to continue');
  return session.user.id;
}

async function ensureOwnership(proxyId: string, userId: string) {
  const a = await prisma.assignment.findFirst({
    where: { proxyId, releasedAt: null },
    include: { order: { select: { clientId: true } } },
  });
  if (!a || a.order.clientId !== userId) throw new Error('Forbidden');
  return a;
}

export const addWhitelistIpAction = guarded(async function addWhitelistIpAction(proxyId: string, ip: string) {
  const userId = await getClientUserId();
  await ensureOwnership(proxyId, userId);
  // Strict IPv4/IPv6/CIDR with canonicalization (P2-4) — the old regex
  // accepted 999.999.999.999, and without a canonical form the string
  // unique(proxyId, ip) let one IPv6 address in as several spellings.
  const parsed = normalizeIpOrCidr(ip);
  if (!parsed.ok) throw new Error(parsed.error);
  const value = parsed.value;
  // Duplicate check BEFORE the cap check — at 5/5 a re-add of an existing IP
  // must say "already whitelisted", not push the user to remove an entry.
  const dupe = await prisma.proxyWhitelist.findUnique({ where: { proxyId_ip: { proxyId, ip: value } } });
  if (dupe) throw new Error(`${value} is already whitelisted`);
  const count = await prisma.proxyWhitelist.count({ where: { proxyId } });
  if (count >= 5) throw new Error('Whitelist cap (5) reached. Remove one first.');
  try {
    await prisma.proxyWhitelist.create({ data: { proxyId, ip: value, addedBy: userId } });
  } catch (e: any) {
    if (e?.code === 'P2002') throw new Error(`${value} is already whitelisted`); // race with a concurrent add
    throw e;
  }
  await prisma.log.create({
    data: { actorId: userId, action: 'PROXY.WHITELIST_ADD', objectType: 'PROXY', objectId: proxyId, detail: `Client added ${value}` },
  });
  revalidatePath(`/proxies/${proxyId}`);
  return { ok: true, ip: value }; // canonical stored form — the toast shows it
});

export const removeWhitelistIpAction = guarded(async function removeWhitelistIpAction(proxyId: string, ip: string) {
  const userId = await getClientUserId();
  await ensureOwnership(proxyId, userId);
  // Exact-string delete on purpose — it keeps any legacy-format row removable.
  const r = await prisma.proxyWhitelist.deleteMany({ where: { proxyId, ip } });
  if (r.count === 0) throw new Error('That IP is not in the whitelist'); // stale tab / already removed
  await prisma.log.create({
    data: { actorId: userId, action: 'PROXY.WHITELIST_REMOVE', objectType: 'PROXY', objectId: proxyId, detail: `Client removed ${ip.slice(0, 64)}` },
  });
  revalidatePath(`/proxies/${proxyId}`);
  return { ok: true };
});

export const updateAutoRotateAction = guarded(async function updateAutoRotateAction(proxyId: string, minutes: number) {
  const userId = await getClientUserId();
  await ensureOwnership(proxyId, userId);
  const allowed = [0, 5, 10, 30, 60, 240];
  if (!allowed.includes(minutes)) throw new Error(`Interval must be one of ${allowed.join(', ')}`);
  await prisma.proxy.update({ where: { id: proxyId }, data: { autoRotateMin: minutes } });
  await prisma.log.create({
    data: {
      actorId: userId, action: 'PROXY.UPDATE', objectType: 'PROXY', objectId: proxyId,
      detail: minutes === 0 ? 'Auto-rotation disabled (manual / URL only)' : `Auto-rotation set to every ${minutes} min`,
    },
  });
  revalidatePath(`/proxies/${proxyId}`);
  return { ok: true };
});

export const updateProxyLabelAction = guarded(async function updateProxyLabelAction(proxyId: string, label: string) {
  const userId = await getClientUserId();
  await ensureOwnership(proxyId, userId);
  const clean = label.trim().slice(0, 40);
  await prisma.proxy.update({ where: { id: proxyId }, data: { label: clean || null } });
  await prisma.log.create({
    data: { actorId: userId, action: 'PROXY.UPDATE', objectType: 'PROXY', objectId: proxyId, detail: `Label set to "${clean}"` },
  });
  revalidatePath(`/proxies/${proxyId}`);
  return { ok: true };
});

export const logCredentialViewAction = guarded(async function logCredentialViewAction(proxyId: string) {
  const userId = await getClientUserId();
  await ensureOwnership(proxyId, userId);
  // Cheap audit — for any client view of credentials per LIFECYCLE_CONTRACT.md
  await prisma.log.create({
    data: { actorId: userId, action: 'PROXY.CREDENTIALS_VIEWED', objectType: 'PROXY', objectId: proxyId, detail: 'Client viewed credentials in portal' },
  });
  return { ok: true };
});

// ── Connection check: one real request through the client's own proxy ──────
// Stricter than ensureOwnership: a suspended order has its access withdrawn,
// so its proxy is not the client's to test either.
export const checkProxyAction = guarded(async function checkProxyAction(proxyId: string) {
  const userId = await getClientUserId();
  const id = String(proxyId);
  const a = await prisma.assignment.findFirst({
    where: { proxyId: id, releasedAt: null, order: { clientId: userId, status: { not: 'SUSPENDED' } } },
    select: { id: true },
  });
  if (!a) throw new Error('Forbidden');
  // Once a minute per proxy, and a ceiling per account: every check is a
  // real connection through the phone.
  const busy = peekRateLimit(`probe:user:${userId}`, 10, 10 * 60_000);
  if (busy) throw new Error(`Too many checks from your account. Try again in ${Math.ceil(busy / 60)} min.`);
  const wait = hitRateLimit(`probe:proxy:${id}`, 1, 60_000);
  if (wait) throw new Error(`You can check a proxy once a minute. Try again in ${wait} s.`);
  recordHit(`probe:user:${userId}`, 10 * 60_000);
  const c = await checkProxy(id);
  if (!c) throw new Error('Forbidden');
  const r = c.result;
  await prisma.log.create({ data: { actorId: userId, action: 'PROXY.HEALTH_CHECK', objectType: 'PROXY', objectId: id,
    detail: `Connection check by the client: ${probeSummary(r)}` } }).catch(() => undefined);
  revalidatePath(`/proxies/${id}`);
  // No response time for clients (owner decision 2026-12-26).
  return { ok: r.ok, ip: r.ok ? r.ip : null, message: r.ok ? null : probeClientText(r.fail) };
});
