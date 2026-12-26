// Where a new account came from, recorded once at sign-up in User.acquisition.
// Links from outside (the Telegram bot, ads) carry ?src=<tag>; the register
// page sends it with the form and the API stores it. Only a short plain tag is
// kept: letters, digits, '-', '_' and ':' (anything else is dropped, never
// echoed), so the field cannot carry markup or a URL into the admin views.
const TAG = /^[A-Za-z0-9_:-]{1,48}$/;

export function acquisitionTag(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const t = raw.trim();
  return TAG.test(t) ? t.toLowerCase() : null;
}

/** The tag of a sign-in / sign-up link: its own ?src=, or the one inside the
 *  ?return= address (an ad link that points at the checkout carries it there:
 *  /register?return=%2Fcheckout%3Fplan%3D…%26src%3Dtg). */
export function acquisitionFromLink(src: unknown, ret: unknown): string | null {
  const own = acquisitionTag(src);
  if (own || typeof ret !== 'string') return own;
  const q = ret.indexOf('?');
  if (q < 0) return null;
  try { return acquisitionTag(new URLSearchParams(ret.slice(q + 1).split('#')[0]).get('src')); } catch { return null; }
}
