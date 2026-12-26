import { normalizeTelegramHandle, parseTelegramHandle, telegramHandleValid, TELEGRAM_HANDLE_ERROR } from '../src/lib/telegram-handle';
let pass = 0, fail = 0;
function eq(name: string, got: unknown, want: unknown) {
  if (JSON.stringify(got) === JSON.stringify(want)) pass++; else { fail++; console.error(`FAIL ${name}\n  got  ${JSON.stringify(got)}\n  want ${JSON.stringify(want)}`); }
}
eq('empty field is allowed', [parseTelegramHandle(''), parseTelegramHandle('   '), parseTelegramHandle(null), parseTelegramHandle(undefined)].map(r => [r.value, r.error]), [[null, null], [null, null], [null, null], [null, null]]);
eq('the @ is dropped, spaces trimmed', [normalizeTelegramHandle('@john_smith'), normalizeTelegramHandle('  john_smith '), normalizeTelegramHandle('@@john_smith')], ['john_smith', 'john_smith', 'john_smith']);
eq('a link is accepted', ['https://t.me/john_smith', 't.me/john_smith', 'http://www.t.me/john_smith?start=1', 'https://telegram.me/john_smith/'].map(normalizeTelegramHandle), ['john_smith', 'john_smith', 'john_smith', 'john_smith']);
eq('valid names', ['abcde', 'A1_b2', 'x'.repeat(32)].map(telegramHandleValid), [true, true, true]);
eq('invalid names', ['abcd', 'x'.repeat(33), 'john smith', 'john-smith', 'имя_пользователя', '+15551234567'].map(telegramHandleValid), [false, false, false, false, false, false]);
eq('an invalid value gives the error that names the field', [parseTelegramHandle('abc'), parseTelegramHandle('@'), parseTelegramHandle('+1 555 123 4567')].map(r => [r.value, r.error]), [[null, TELEGRAM_HANDLE_ERROR], [null, TELEGRAM_HANDLE_ERROR], [null, TELEGRAM_HANDLE_ERROR]]);
eq('the error names the field', TELEGRAM_HANDLE_ERROR.startsWith('Telegram username'), true);
eq('a valid value is stored without @', parseTelegramHandle(' @John_Smith '), { value: 'John_Smith', error: null });
console.log(`telegram-handle: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
