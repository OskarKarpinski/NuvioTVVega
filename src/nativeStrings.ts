/**
 * Native fallback strings for the rare case where the WebView cannot load.
 * The web UI ships its own full i18n bundle; these strings only cover the
 * native error screen that must work before any JavaScript is available.
 */
type NativeStrings = {
  title: string;
  tryAgain: string;
  exit: string;
};

const ENGLISH: NativeStrings = {
  title: 'Nuvio could not start',
  tryAgain: 'Try again',
  exit: 'Exit',
};

const POLISH: NativeStrings = {
  title: 'Nuvio nie mogło się uruchomić',
  tryAgain: 'Spróbuj ponownie',
  exit: 'Zamknij',
};

export function nativeStrings(): NativeStrings {
  try {
    const locale = String(
      Intl?.DateTimeFormat?.().resolvedOptions?.().locale || 'en',
    ).toLowerCase();
    if (locale.startsWith('pl')) {
      return POLISH;
    }
  } catch (_) {
    // Fall back to English when Intl is unavailable on this runtime.
  }
  return ENGLISH;
}
