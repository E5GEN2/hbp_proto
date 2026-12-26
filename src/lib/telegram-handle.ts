// A client's Telegram username, as typed in a form. Pure file.
// Stored without the leading "@". Telegram's own rule: 5–32 characters,
// letters, digits and underscore.

export const TELEGRAM_HANDLE_ERROR = 'Telegram username must be 5–32 characters: letters, digits and underscore (for example @john_smith).';

/** What the person typed → the stored form, or null when the field is empty.
 *  Accepts "@name", "name", "t.me/name" and "https://t.me/name". */
export function normalizeTelegramHandle(raw: string | null | undefined): string | null {
  let v = String(raw ?? '').trim();
  if (!v) return null;
  v = v.replace(/^(https?:\/\/)?(www\.)?(t\.me|telegram\.me)\//i, '').replace(/^@+/, '').replace(/[/?#].*$/, '');
  return v || null;
}

export function telegramHandleValid(handle: string): boolean {
  return /^[a-zA-Z0-9_]{5,32}$/.test(handle);
}

/** For a form: the value to store (null = empty) or the error to show. */
export function parseTelegramHandle(raw: string | null | undefined): { value: string | null; error: string | null } {
  const value = normalizeTelegramHandle(raw);
  if (value === null) return { value: null, error: String(raw ?? '').trim() ? TELEGRAM_HANDLE_ERROR : null };
  return telegramHandleValid(value) ? { value, error: null } : { value: null, error: TELEGRAM_HANDLE_ERROR };
}
