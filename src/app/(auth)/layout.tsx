import type { Metadata } from 'next';
import { Suspense } from 'react';
import { BRAND_NAME } from '@/lib/brand';
import { SiteLogo } from './SiteLogo';
import { SiteBacklink } from './SiteBacklink';

// Group default title (login + forgot/reset/verify inherit it). Register overrides
// via its own nested layout. Brand comes from the env-driven config so the future
// Comet-market deployment gets "Sign in — Comet" without a code change.
export const metadata: Metadata = { title: `Sign in — ${BRAND_NAME}` };

// Auth shell, styled to match the marketing site: same cream + dotted background,
// the Comet logo pill at the top (same place as the site nav), an optional
// back-to-site link, and the auth card centred. (Demo credentials card removed
// for launch — owner ask 2026-07-29.) No trial banner here (owner decision
// 2026-12-26): it distracts from the form; the landing page and the client
// portal carry it.
export default function AuthLayout({ children }: { children: React.ReactNode }) {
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
      <main className="auth-main">{children}</main>
    </div>
  );
}
