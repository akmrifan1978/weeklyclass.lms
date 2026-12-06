/**
 * The service worker that makes this usable with no connection at all.
 *
 * It used to cache nothing on purpose, and that was the right call at the time:
 * a stale shell served from a worker is the commonest way a deploy fails to
 * reach anybody, and this app is deployed often. What changed is that the
 * hosting cache headers were fixed — HTML now goes out `no-cache` and the
 * hashed bundles go out `immutable` — so the two kinds of file can finally be
 * treated as the different things they are:
 *
 *   /_expo/** and /assets/** carry a content hash in the filename. A given URL
 *   can never mean anything else, so serving it from the cache forever is not
 *   staleness, it is the whole point of the hash.
 *
 *   The HTML shell is fetched from the network first, every time, and only
 *   falls back to the cached copy when the network cannot answer. So an online
 *   visit always gets the newest build, and an offline one gets the last build
 *   that worked instead of the browser's dinosaur.
 *
 * NOTHING ELSE IS CACHED, and that exclusion is load-bearing. Firestore's own
 * requests carry authentication and are already cached properly by the SDK in
 * IndexedDB; a service worker replaying them from its own cache would serve one
 * student another student's answer. So only same-origin static assets are ever
 * stored here.
 */
/**
 * The build this worker belongs to.
 *
 * THIS LINE IS REWRITTEN AT EXPORT TIME by scripts/stamp-sw.js, and everything
 * about updating an installed app depends on it changing.
 *
 * A browser decides whether to install a new worker by comparing the bytes of
 * sw.js with the copy it already has. This file used to be identical in every
 * deploy, so `registration.update()` fetched it, found nothing new, and stopped
 * there: no new worker, no `controllerchange`, and so the reload that picks up
 * the new bundle never happened. The app asked for updates perfectly and had
 * no way to notice one had arrived.
 *
 * The stamp is the entry bundle's content hash, not a timestamp, so the bytes
 * change when the app changes and not when it is merely redeployed — a deploy
 * of identical code does not reload anybody's phone for nothing.
 */
const BUILD = 'dev';
const VERSION = 'weeklyclass-' + BUILD;
const SHELL = '/index.html';

/**
 * Pictures, kept across builds.
 *
 * NOT versioned, and that is the point. A banner, a flyer and a profile
 * photograph do not change when the app is rebuilt, and the moment somebody
 * is most likely to be offline is just after an update has downloaded over a
 * thin connection. Tying these to the build threw them away exactly then.
 *
 * Capped, because an event with thirty photographs would otherwise fill a
 * phone quietly. Oldest out first: the cache holds what has been looked at
 * recently, which is the best guess at what will be looked at next.
 */
const IMAGE_CACHE = 'weeklyclass-images';
const IMAGE_LIMIT = 80;

/**
 * Scripture, kept for good.
 *
 * THE ONE DELIBERATE EXCEPTION to the rule at the top of this file, and it
 * holds for the reason that rule exists. Firestore is not cached here because
 * its requests carry authentication and would serve one student another
 * student's work. These two carry no credentials and no per-user data at all:
 * the URL names a surah or a hadith, the answer is the same for every reader
 * on earth, and it has been the same for centuries.
 *
 * It is also the request most worth keeping. Somebody reading Qur'an on a bus
 * or in a masjid with no signal is the ordinary case, not the edge one, and an
 * app that needs a connection to open a surah it has already shown is of
 * little use to them.
 *
 * Not versioned: the text does not change when the app is rebuilt. Not
 * capped either — the whole Qur'an with a translation is a couple of
 * megabytes, which is less than the pictures on one event.
 */
const SCRIPTURE_CACHE = 'weeklyclass-scripture';

/**
 * Text, never recitation.
 *
 * The audio sits on the same CDN and is one file per ayah. Caching what gets
 * played would quietly grow to hundreds of megabytes on somebody's phone
 * without their ever asking for it, so it is left to the network.
 */
function isScripture(url) {
  if (url.hostname === 'api.alquran.cloud') return true;
  if (url.hostname === 'cdn.jsdelivr.net' && url.pathname.includes('/hadith-api')) return true;
  return false;
}

/**
 * Caches that survive the sweep on activate.
 *
 * A function, not a constant: BADGE_CACHE is declared further down with
 * `const`, and a top-level array built here would be evaluated before that
 * line had run. The worker would throw on load, which in a service worker
 * means no worker at all — no updates, no push, no offline shell.
 */
function keptCaches() {
  return [VERSION, IMAGE_CACHE, SCRIPTURE_CACHE, BADGE_CACHE];
}

const OFFLINE_PAGE =
  '<!doctype html><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width,initial-scale=1">' +
  '<title>WeeklyClass LMS</title>' +
  '<body style="margin:0;display:grid;place-items:center;height:100vh;background:#041E4A;color:#fff;' +
  'font-family:system-ui,sans-serif;text-align:center;padding:24px">' +
  '<div><h1 style="font-size:20px;margin:0 0 8px">You are offline</h1>' +
  '<p style="opacity:.75;margin:0;font-size:14px">Open the app again once you have a connection.</p></div>';

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      // Pull the shell in immediately so the very first offline visit works,
      // rather than only after the user has happened to load the app online
      // once since this worker took over.
      const cache = await caches.open(VERSION);
      const shell = await fetch(new Request(SHELL, { cache: 'reload' })).catch(() => null);
      if (shell && shell.ok) {
        await cache.put(SHELL, shell.clone());

        /*
         * And the script the shell cannot run without.
         *
         * Caching the HTML alone left a gap nobody would think to test: a
         * person installs the app, the connection drops before the bundle
         * finishes, and from then on the shell loads from cache and asks for
         * a script that is not there. A white page, with a working offline
         * cache behind it. The bundle's name is in the HTML, so it is read
         * out and fetched here while there is still a network.
         */
        const html = await shell.text().catch(() => '');
        const scripts = html.match(/src="([^"]*\/_expo\/[^"]+\.js)"/g) || [];
        await Promise.all(
          scripts
            .map((tag) => tag.slice(5, -1))
            /*
             * NO `cache: 'reload'` HERE, and the difference is a megabyte.
             *
             * These filenames carry a content hash and are served immutable,
             * so the browser's own cache holds exactly the right bytes — the
             * page is fetching the very same file as this runs. `reload`
             * bypasses that cache and goes to the network, which made every
             * device download the whole bundle a SECOND time on every
             * update, in parallel with the page it was already loading.
             *
             * The shell above keeps `reload` on purpose: it is small, it is
             * served no-cache, and getting a stale one is the failure this
             * whole worker exists to avoid.
             */
            .map((src) => cache.add(src).catch(() => undefined))
        );
      }
      await self.skipWaiting();
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      // Anything an earlier version cached is dropped, so a cache can never
      // outlive the code that understood its contents — except the two whose
      // contents are not version-specific at all. The badge cache was being
      // cleared by this too, which meant every deploy lost the unread count
      // a closed app shows on its icon.
      const keys = await caches.keys();
      const keep = keptCaches();
      await Promise.all(
        keys.filter((key) => !keep.includes(key)).map((key) => caches.delete(key))
      );
      await self.clients.claim();
    })()
  );
});

/** True for the content-hashed files it is always safe to serve from cache. */
function isImmutableAsset(url) {
  return (
    url.origin === self.location.origin &&
    // Only files whose NAME is their version. manifest.json and favicon.ico
    // used to be cached here too, forever — but neither carries a hash, and
    // the manifest changes whenever the logo does. Cached, an installed app
    // would have gone on reading the old icons however often they changed.
    (url.pathname.startsWith('/_expo/') || url.pathname.startsWith('/assets/'))
  );
}

/**
 * A notification arriving while the app is closed.
 *
 * This is the whole point of push: the phone shows it on the lock screen, in
 * the shade and on the app icon, whether or not the app is running. Everything
 * the app itself puts in its Notification Centre already worked; none of it
 * ever left the app.
 *
 * The payload is JSON the sender composed. It is parsed defensively — a push
 * that arrives malformed must still show something, because a browser that is
 * handed a push and shows nothing at all is required to show its own "this
 * site has been updated in the background" notice instead, which is worse than
 * anything we could write.
 */
/**
 * The count on the app icon, kept across restarts.
 *
 * A service worker is stopped and started constantly, so a plain variable
 * forgets everything between one push and the next. The Cache API is the
 * simplest store that survives that — a single response holding a number.
 *
 * The worker keeps its own running count because it cannot ask the app: when a
 * push arrives the app is usually closed, which is the entire reason a badge
 * is wanted. Whenever the app IS open it sends the true count over and this is
 * overwritten, so any drift lasts only until somebody next opens the app.
 */
const BADGE_CACHE = 'weeklyclass-badge';
const BADGE_KEY = '/__badge';

async function readBadge() {
  try {
    const cache = await caches.open(BADGE_CACHE);
    const hit = await cache.match(BADGE_KEY);
    if (!hit) return 0;
    const value = Number(await hit.text());
    return Number.isFinite(value) && value > 0 ? value : 0;
  } catch {
    return 0;
  }
}

async function writeBadge(count) {
  try {
    const cache = await caches.open(BADGE_CACHE);
    await cache.put(BADGE_KEY, new Response(String(count)));
  } catch {
    // A badge that forgets its count is a badge that starts again from one.
    // Not worth failing a notification over.
  }
}

/** Marks the icon, or takes the mark off at zero. Never throws. */
async function paintBadge(count) {
  await writeBadge(count);
  try {
    if (count > 0) await self.navigator.setAppBadge?.(count);
    else await self.navigator.clearAppBadge?.();
  } catch {
    // Not installed, unsupported, or badges denied in the OS. All three mean
    // no badge, and none is an error worth surfacing.
  }
}

/**
 * The app telling the worker what is actually unread.
 *
 * The app has the real number — it is watching the inbox — so whatever it says
 * wins over the worker's running count.
 */
self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || data.type !== 'badge') return;
  event.waitUntil(paintBadge(Number(data.count) || 0));
});

self.addEventListener('push', (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = { body: event.data ? event.data.text() : '' };
  }

  const title = payload.title || 'WeeklyClass LMS';

  const options = {
    body: payload.body || '',
    // The app's own mark, so the notification is recognisably from this app
    // among a dozen others in the shade.
    icon: payload.icon || '/icons/icon-192.png',
    // Android draws this as a white silhouette in the status bar. Passing the
    // full-colour logo here gets a white blob.
    badge: '/icons/badge-96.png',
    // The large picture, where the thing being announced has one — a lesson's
    // cover, an event's banner.
    image: payload.image || undefined,
    // Same tag replaces rather than stacks, so three edits to one lesson do
    // not become three notifications about it.
    tag: payload.tag || 'weeklyclass',
    /*
     * True, and reverted from false deliberately.
     *
     * Setting it false was meant to stop a second buzz when the pushed copy
     * replaces the one the app had already shown. But de-duplication was
     * already solved by giving both paths the same per-notification tag; this
     * was belt on top of braces, and iOS appears to take it as licence to
     * deliver the whole notification silently — which is indistinguishable
     * from push being broken, and was reported as exactly that.
     *
     * A notification that alerts twice in the rare case of both paths landing
     * is a far smaller fault than one that never alerts at all.
     */
    renotify: true,
    timestamp: payload.timestamp || Date.now(),
    requireInteraction: false,
    data: { route: payload.route || '/', id: payload.id || null },
  };

  event.waitUntil(
    (async () => {
      await self.registration.showNotification(title, options);

      // One more unread thing than a moment ago. The app corrects this to the
      // true figure the next time somebody opens it.
      await paintBadge((await readBadge()) + 1);

      // The count on the app icon, where the platform supports it.
      if (typeof payload.badgeCount === 'number' && 'setAppBadge' in self.navigator) {
        await self.navigator.setAppBadge(payload.badgeCount).catch(() => undefined);
      }
    })()
  );
});

/**
 * Tapping the notification.
 *
 * An already-open window is focused and told where to go rather than a second
 * copy of the app being opened — somebody who taps a notification expects to
 * land in the app they already had, not a duplicate of it.
 */
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const route = (event.notification.data && event.notification.data.route) || '/';

  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      });

      for (const client of windows) {
        if (new URL(client.url).origin !== self.location.origin) continue;
        await client.focus();
        // The app routes on this message; posting is what lets a focused
        // window navigate without being reloaded out from under the reader.
        client.postMessage({ type: 'notification-open', route });
        return;
      }

      await self.clients.openWindow(route);
    })()
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;

  // Only GET is ever cacheable, and a request that opts out of the cache is
  // asking for the network for a reason.
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  // The page itself: network first, cache second, explanation last.
  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          const fresh = await fetch(request);
          // Keep the newest shell for the next time there is no network. Only
          // a real answer is stored — caching a 404 or a captive-portal login
          // page would make the app unopenable until the cache was cleared.
          if (fresh && fresh.ok) {
            const cache = await caches.open(VERSION);
            await cache.put(SHELL, fresh.clone());
          }
          return fresh;
        } catch {
          const cached = await caches.match(SHELL);
          return (
            cached ??
            new Response(OFFLINE_PAGE, {
              headers: { 'Content-Type': 'text/html; charset=utf-8' },
            })
          );
        }
      })()
    );
    return;
  }

  // Hashed assets: cache first. The filename is the version, so a hit is never
  // stale and a miss is fetched once and kept.
  if (isImmutableAsset(url)) {
    event.respondWith(
      (async () => {
        const cached = await caches.match(request);
        if (cached) return cached;
        const fresh = await fetch(request);
        if (fresh && fresh.ok && fresh.type === 'basic') {
          const cache = await caches.open(VERSION);
          await cache.put(request, fresh.clone());
        }
        return fresh;
      })()
    );
    return;
  }

  /*
   * Qur'an and hadith: the cached copy first, always.
   *
   * Cache first and then the network, so a surah already read opens with no
   * connection and without waiting for one. A revealed text is not going to
   * be revised, so there is nothing to go stale.
   */
  if (isScripture(url)) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(SCRIPTURE_CACHE);
        const hit = await cache.match(request);
        if (hit) return hit;
        const fresh = await fetch(request);
        if (fresh && fresh.ok) await cache.put(request, fresh.clone());
        return fresh;
      })()
    );
    return;
  }

  /*
   * Pictures: the cached copy first, the network once.
   *
   * These are the one kind of remote request worth keeping. They carry no
   * credentials, they are addressed by a URL that names the image rather
   * than the viewer, and without them an offline app is a page of empty grey
   * rectangles where the event banner, the flyer and the photographs were.
   *
   * Cache first rather than network first, deliberately: an image at a given
   * URL does not change, and a reader on a slow connection should not wait
   * for the network to confirm what is already on the disk. An image that is
   * genuinely replaced gets a new URL from the upload service.
   *
   * Opaque responses are kept too. An <img> loads without CORS, so most of
   * these cannot be read by script — but they draw perfectly from the cache,
   * and refusing them would mean caching almost nothing.
   */
  if (request.destination === 'image') {
    event.respondWith(
      (async () => {
        const cache = await caches.open(IMAGE_CACHE);
        const hit = await cache.match(request);
        if (hit) return hit;
        try {
          const fresh = await fetch(request);
          // An error page stored under an image's URL would show a broken
          // picture for as long as the cache lived.
          if (fresh && (fresh.ok || fresh.type === 'opaque')) {
            await cache.put(request, fresh.clone());
            void trimCache(cache, IMAGE_LIMIT);
          }
          return fresh;
        } catch (error) {
          // Offline with nothing stored: let the image fail as an image,
          // rather than resolving to something that is not one.
          throw error;
        }
      })()
    );
    return;
  }

  // Everything else — Firestore, the upload service's API, fonts, the
  // translation service — goes straight to the network and is never stored.
  // See the note at the top: these carry credentials or per-user data and are
  // not this worker's to keep.
});

/**
 * Keeps a cache under a fixed number of entries, oldest first.
 *
 * `cache.keys()` returns them in insertion order, so the front of the list is
 * the least recently added. Trimming after the write rather than before it
 * means a request never waits on housekeeping.
 */
async function trimCache(cache, limit) {
  try {
    const keys = await cache.keys();
    if (keys.length <= limit) return;
    await Promise.all(keys.slice(0, keys.length - limit).map((key) => cache.delete(key)));
  } catch {
    // A cache that cannot be trimmed is not a reason to fail a request.
  }
}
