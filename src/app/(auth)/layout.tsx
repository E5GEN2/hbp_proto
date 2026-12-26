import type { Metadata } from 'next';
import { Suspense } from 'react';
import { BRAND_NAME } from '@/lib/brand';
import { SiteLogo } from './SiteLogo';
import { SiteBacklink } from './SiteBacklink';
import { getActivePromo } from '@/lib/promo-banner';
import { getAnnouncement } from '@/lib/announcement';
import { AuthPromoRail } from '@/components/promo/PromoBanner';

// The trial rail reads the active promo plan at request time.
export const dynamic = 'force-dynamic';

// Group default title (login + forgot/reset/verify inherit it). Register overrides
// via its own nested layout. Brand comes from the env-driven config so the future
// Comet-market deployment gets "Sign in — Comet" without a code change.
export const metadata: Metadata = { title: `Sign in — ${BRAND_NAME}` };

// Auth shell, styled to match the marketing site: same cream + dotted background,
// the Comet logo pill at the top (same place as the site nav), an optional
// back-to-site link, and the auth card centred. (Demo credentials card removed
// for launch — owner ask 2026-07-29.)
export default async function AuthLayout({ children }: { children: React.ReactNode }) {
  const [promo, announcement] = await Promise.all([getActivePromo(), getAnnouncement().catch(() => null)]);
  return (
    <div className="theme-client auth-page">
      {/* Same font the marketing site loads — the Comet logo SVG text is set in
          Source Sans 3; without it the mark falls back to a wider system font
          and the wordmark clips on the right. */}
      <link rel="preconnect" href="https://fonts.googleapis.com" />
      <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="" />
      <link
        href="https://fonts.googleapis.com/css2?family=Source+Sans+3:wght@400;500;600&display=swap"
        rel="stylesheet"
      />
      <header className="auth-topbar">
        <SiteLogo />
        <Suspense fallback={null}>
          <SiteBacklink />
        </Suspense>
      </header>
      {promo && (
        <div className="auth-promo">
          <Suspense fallback={null}>
            <AuthPromoRail promo={promo} motionSec={announcement?.motionSec ?? 0} />
          </Suspense>
        </div>
      )}
      <main className="auth-main">{children}</main>
    </div>
  );
}
