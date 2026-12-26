'use server';

import { guarded } from './action-guard';

import { revalidatePath } from 'next/cache';
import { getServerSession } from 'next-auth';
import { authOptions } from './auth';
import { prisma } from './prisma';
import { addClientWhitelistIp, removeClientWhitelistIp } from './proxy-whitelist';
import { WHITELIST_COPY } from './whitelist-rules';
import { changeClientPassword, changeClientLink } from './proxy-credentials';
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

// Whitelist: every change is applied at the provider first (lib/proxy-whitelist).
// A ceiling per account: each change is a call to the provider.
function whitelistPace(userId: string) {
  const wait = hitRateLimit(`wl:user:${userId}`, 40, 10 * 60_000);
  if (wait) throw new Error(`Too many whitelist changes. Try again in ${Math.ceil(wait / 60)} min.`);
}

export const addWhitelistIpAction = guarded(async function addWhitelistIpAction(proxyId: string, ip: string) {
  const userId = await getClientUserId();
  whitelistPace(userId);
  const r = await addClientWhitelistIp(String(proxyId), userId, String(ip));
  revalidatePath(`/proxies/${proxyId}`);
  return { ok: true, ip: r.ip, first: r.first, pending: !!r.pending }; // canonical stored form — the toast shows it
});

export const removeWhitelistIpAction = guarded(async function removeWhitelistIpAction(proxyId: string, ip: string) {
  const userId = await getClientUserId();
  whitelistPace(userId);
  const r = await removeClientWhitelistIp(String(proxyId), userId, String(ip));
  revalidatePath(`/proxies/${proxyId}`);
  return { ok: true, last: r.last };
});

// Password and rotation link: the client changes them at the provider
// (lib/proxy-credentials — ownership, the daily limit per proxy and the
// provider calls). A ceiling per account on top: every press is a provider call.
function credentialPace(userId: string) {
  const wait = hitRateLimit(`cred:user:${userId}`, 20, 10 * 60_000);
  if (wait) throw new Error(`Too many requests from your account. Try again in ${Math.ceil(wait / 60)} min.`);
}

export const resetProxyPasswordAction = guarded(async function resetProxyPasswordAction(proxyId: string) {
  const userId = await getClientUserId();
  credentialPace(userId);
  const id = String(proxyId);
  try {
    const r = await changeClientPassword(id, userId);
    return { ok: true, cut: r.cut, hadLink: r.hadLink, linkDead: r.linkDead };
  } finally {
    // The page shows the stored values and the changes left, whatever happened.
    revalidatePath(`/proxies/${id}`);
    revalidatePath('/proxies');
  }
});

export const resetProxyLinkAction = guarded(async function resetProxyLinkAction(proxyId: string) {
  const userId = await getClientUserId();
  credentialPace(userId);
  const id = String(proxyId);
  try {
    await changeClientLink(id, userId);
    return { ok: true };
  } finally {
    revalidatePath(`/proxies/${id}`);
    revalidatePath('/proxies');
  }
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
  if (await prisma.proxyWhitelist.count({ where: { proxyId: id } })) throw new Error(WHITELIST_COPY.checkOff);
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
