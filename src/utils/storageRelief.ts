import { Platform } from 'react-native';

/**
 * Frees the browser storage this app filled, before anything else needs it.
 *
 * WHY THIS RUNS FIRST, AND SYNCHRONOUSLY. On the web every one of these lives
 * in the same `window.localStorage`: the signed-in session that Firebase Auth
 * persists, the chosen language, and — until recently — the whole Qur'an.
 * That box is about five megabytes. The Qur'an with one translation is around
 * three, so saving it could leave Auth with nowhere to write, and an app whose
 * session cannot be stored sits on loading placeholders for ever rather than
 * failing with anything a reader could act on.
 *
 * The Qur'an is no longer kept there — the service worker holds it instead —
 * but the megabytes already written are still on every device that saved it,
 * and nothing reads them any more. This takes them back at startup, before
 * Auth or anything else has had to compete for the space.
 *
 * It uses `window.localStorage` directly rather than AsyncStorage, because
 * the point is to finish before React renders, and AsyncStorage's web
 * implementation wraps these same synchronous calls in promises that would
 * resolve a tick too late.
 *
 * It never throws. A browser that refuses storage entirely (private mode,
 * blocked cookies) is a browser this app must still start in.
 */

/** Keys this app wrote and no longer reads. Prefix-matched, nothing else. */
const DEAD_PREFIXES = ['@weeklyclass/quran/v2/', '@weeklyclass/quran/'];

export interface ReliefResult {
  removed: number;
  freedKB: number;
}

export function relieveStorage(): ReliefResult {
  const nothing: ReliefResult = { removed: 0, freedKB: 0 };
  if (Platform.OS !== 'web') return nothing;

  try {
    const store = typeof window !== 'undefined' ? window.localStorage : null;
    if (!store) return nothing;

    const doomed: string[] = [];

    for (let i = 0; i < store.length; i += 1) {
      const key = store.key(i);
      if (!key) continue;
      if (!DEAD_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;
      doomed.push(key);
    }

    /*
     * The keys are read, the VALUES are not.
     *
     * This first reported how many kilobytes it had freed, which meant
     * reading every doomed value to measure it — up to three megabytes of
     * synchronous string reads at startup, before React renders, to produce
     * one line in a console nobody has open. The cleanup meant to make the
     * app start faster was itself a freeze on the launch that ran it.
     */

    for (const key of doomed) {
      try {
        store.removeItem(key);
      } catch {
        // One key that will not go is not a reason to abandon the rest.
      }
    }

    const result = { removed: doomed.length, freedKB: 0 };
    if (result.removed > 0) {
      console.info(`[WeeklyClass] removed ${result.removed} stale storage entries`);
    }
    return result;
  } catch {
    return nothing;
  }
}
