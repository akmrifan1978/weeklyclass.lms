import React, { useEffect, useState } from 'react';
import { Platform, StyleSheet, View } from 'react-native';
import { Stack, usePathname, useRouter, useSegments } from 'expo-router';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { StatusBar } from 'expo-status-bar';
import * as SplashScreen from 'expo-splash-screen';

import '@/i18n';
// Imported for its side effect: it starts listening for the browser's one-tap
// install offer, which fires once and early. See installService.
import '@/services/installService';
import { relieveStorage } from '@/utils/storageRelief';
import { AuthProvider, useAuth } from '@/contexts/AuthContext';
import { MaintenanceScreen } from '@/components/shared/MaintenanceScreen';
import { watchSettings } from '@/services/settingsService';
import { LanguageProvider, useLanguage } from '@/contexts/LanguageContext';
import { OfflineBanner } from '@/components/shared/OfflineBanner';
import { scopeForSegments, type ScopeLanguages } from '@/i18n/scopes';
import { applyLanguage } from '@/i18n';
import { ToastProvider } from '@/contexts/ToastContext';
import { initAnalytics } from '@/firebase/analytics';
import { initAppCheck } from '@/firebase/appCheck';
import { addNotificationResponseListener } from '@/services/pushService';
import { NotificationsProvider } from '@/contexts/NotificationsContext';
import { PasswordChangeGate } from '@/components/shared/PasswordChangeGate';
import { NoticePopup } from '@/components/shared/NoticePopup';
import { NotificationTapHandler } from '@/components/shared/NotificationTapHandler';
import { CrashBoundary } from '@/components/shared/CrashBoundary';
import { brand } from '@/constants/theme';
import { useCalendarSystem } from '@/hooks/useCalendarSystem';
import { LoadingState } from '@/components/ui';
import { adoptFromProfile, type ReadingPlan } from '@/services/quranPlanService';
import { adoptBookmarkFromProfile } from '@/services/quranBookmarkService';

SplashScreen.preventAutoHideAsync().catch(() => undefined);
import { useDocumentBranding } from '@/hooks/useDocumentBranding';

/**
 * Routes each signed-in user into the section their role owns, and everyone
 * else back to the splash screen. This is convenience, not security — the real
 * boundary is Firestore Security Rules.
 */
function RoleGate({ children }: { children: React.ReactNode }) {
  // The tab's title and icon follow the organisation's own settings, live.
  useDocumentBranding();
  const { user, initialising, signingOut, isGuest } = useAuth();
  const { ready: languageReady } = useLanguage();

  /**
   * Whether the app is closed to everybody but administrators.
   *
   * STARTS FALSE AND ONLY EVER BECOMES TRUE ON A SUCCESSFUL READ. That is the
   * whole safety design: a flag that locked while it was unknown would turn a
   * dropped connection into a centre-wide outage, and the one person who could
   * undo it would be locked out along with everyone else. Unknown means open.
   *
   * Live rather than fetched once, so ending maintenance reaches every open
   * device by itself - nobody has to be told to reload.
   */
  const [locked, setLocked] = useState(false);
  useEffect(
    () => watchSettings((settings) => setLocked(settings?.maintenanceMode === true)),
    []
  );
  const segments = useSegments();
  const pathname = usePathname();
  const router = useRouter();

  const booting = initialising || !languageReady;

  useEffect(() => {
    if (!booting) SplashScreen.hideAsync().catch(() => undefined);
  }, [booting]);

  useEffect(() => {
    if (booting) return;

    const group = segments[0];
    const inPublicArea = group === undefined || group === '(auth)' || group === '(public)';

    /**
     * The one public screen a signed-in person is NOT bounced off.
     *
     * Everything else under `(auth)` is a way in — sign in, register, recover a
     * password — and somebody already signed in has no business on any of them.
     * The programme's mission is not a way in; it is something to read, and
     * bouncing a student who taps it back to their dashboard would make it
     * unreadable to precisely the people who joined because of it.
     *
     * Matched on the pathname rather than the segments: mid-navigation the
     * segment list is briefly empty, which read as "on a public screen" and
     * fired the redirect before the route had settled. The page appeared and
     * then threw the reader out again.
     */
    // The public reading screens. Everything else under `(auth)` is a way in,
    // and somebody already signed in has no business on those.
    //
    // The whole `(public)` group joins About and the guest view here for the
    // same reason: the website is something to read, and throwing a signed-in
    // student back to their dashboard the moment they tap Teachers would make
    // it unreadable to exactly the people who joined because of it.
    if (
      group === '(public)' ||
      pathname === '/about' ||
      pathname.endsWith('/about') ||
      pathname === '/guest' ||
      pathname.endsWith('/guest')
    ) {
      return;
    }

    // A guest may still reach sign-in, registration and the website — that is
    // how a guest stops being one. Only the other roles' areas stay closed.
    if (isGuest && inPublicArea) return;

    if (!user) {
      // Signed out but sitting in a protected area.
      if (!inPublicArea) router.replace('/');
      return;
    }

    const home = {
      admin: '/(admin)',
      teacher: '/(teacher)',
      student: '/(student)',
    }[user.role] as '/(admin)' | '/(teacher)' | '/(student)';

    const expectedGroup = `(${user.role})`;

    // Signed in and either on a public screen or inside somebody else's area.
    if (inPublicArea || (group?.startsWith('(') && group !== expectedGroup)) {
      router.replace(home);
    }
  }, [booting, user, isGuest, segments, pathname, router]);

  /**
   * Signing out, and the gap it used to leave.
   *
   * Clearing the session and arriving at the sign-in page are two separate
   * things, and between them the dashboard has unmounted while the router has
   * not yet finished. That gap rendered as a white screen — which read as a
   * crash rather than as progress, and was reported as one.
   *
   * A flag of its own, not `busy`: that is also true while signing IN, and
   * covering the sign-in form would hide the very field an error belongs in.
   * Showing the panel the app boots with turns the gap into an obviously
   * deliberate moment. It is brief
   * now that sign-out no longer waits on an audit write, but brief and blank is
   * still worse than brief and explained.
   */
  /*
   * THE DOOR STAYS OPEN FOR WHOEVER HOLDS THE KEY.
   *
   * An administrator passes through untouched - that is the point of the
   * setting. Everybody else meets the notice instead of the app, whatever
   * they were trying to reach: dashboards, public pages, tickets, all of it.
   *
   * The sign-in screens are the one exception, and they have to be. An admin
   * arriving on a new device is not yet an admin as far as this code is
   * concerned - they are a signed-out visitor - so covering the sign-in form
   * would make the lock impossible to undo by the only person allowed to undo
   * it. A student who signs in there simply arrives at this same notice.
   */
  const signingIn = segments[0] === '(auth)';
  const shut = locked && !signingIn && user?.role !== 'admin';

  if (booting || signingOut) {
    return (
      <View style={{ flex: 1, backgroundColor: brand.navyDeep, justifyContent: 'center' }}>
        <LoadingState />
      </View>
    );
  }

  /*
   * THE NOTICE COVERS THE APP; IT DOES NOT REPLACE IT.
   *
   * Returning the notice INSTEAD of the children unmounted the navigator, and
   * the navigator is what `router.push` pushes to - so the Admin Login link on
   * the notice did nothing at all, and the one person able to lift the lock was
   * the one person it shut out. The link was dead the moment the lock engaged.
   *
   * Laid over the top, the router stays mounted and the link works: pushing to
   * `(auth)` flips `signingIn`, the cover comes off, and the sign-in form is
   * there. The app continues to run underneath, which is the honest trade -
   * this gate was always convenience rather than security, and Firestore rules
   * remain the real boundary, so nothing is exposed by it still being there.
   */
  return (
    <>
      {children}
      {shut ? (
        <View style={[StyleSheet.absoluteFill, { zIndex: 9999, elevation: 9999 }]}>
          <MaintenanceScreen />
        </View>
      ) : null}
    </>
  );
}

/**
 * Pulls the per-dashboard language choices off the profile once it loads, so a
 * person signing in on a new device finds their dashboards already in the
 * languages they chose. The device's own stored choices still win — see
 * mergeScopeLanguages.
 */
function ScopeLanguageSync() {
  const { user, isGuest } = useAuth();
  const { adoptScopeLanguages, languageFor } = useLanguage();

  /*
   * The reading plan and the Qur'an bookmark follow the ACCOUNT, and are taken
   * onto this device as soon as the profile arrives - not when somebody next
   * happens to open the reading plan screen, which left a new phone's dashboard
   * showing no progress until then. Keyed on the content, so a profile update
   * that changes neither does nothing. A guest has no account to take them from.
   */
  const profilePlan = isGuest
    ? undefined
    : (user as { quranPlan?: ReadingPlan } | null)?.quranPlan ?? undefined;
  const profileBookmark = isGuest ? undefined : user?.quranBookmark ?? undefined;
  const planKey = profilePlan ? JSON.stringify(profilePlan) : '';
  const bookmarkKey = profileBookmark ? JSON.stringify(profileBookmark) : '';

  useEffect(() => {
    if (profilePlan) void adoptFromProfile(profilePlan);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [planKey]);

  useEffect(() => {
    if (profileBookmark) void adoptBookmarkFromProfile(profileBookmark);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookmarkKey]);
  const segments = useSegments();
  const stored = user?.dashboardLanguages;

  useEffect(() => {
    adoptScopeLanguages(stored as ScopeLanguages | undefined);
  }, [stored, adoptScopeLanguages]);

  // Applying from the route covers every screen in a dashboard, not only the
  // ones that ask. Without this, walking from the Qur'an into Lessons left
  // Lessons in the Qur'an's language.
  //
  // Persisting is off on purpose: reading one section in Arabic must not change
  // what the rest of the app opens in next time.
  const scope = scopeForSegments(segments as string[]);
  const scopeLanguage = scope ? languageFor(scope) : null;

  useEffect(() => {
    if (scopeLanguage) void applyLanguage(scopeLanguage, { persist: false });
  }, [scopeLanguage]);

  return null;
}

function RootNavigator() {
  const router = useRouter();

  // Mounted here and nowhere else: the whole app prints dates through the same
  // formatters, so the calendar setting is read once at the root and every
  // screen below picks it up.
  useCalendarSystem();

  // Opening a push notification jumps straight to the relevant screen.
  useEffect(() => {
    return addNotificationResponseListener((data) => {
      const route = typeof data.route === 'string' ? data.route : null;
      if (route) router.push(route as never);
    });
  }, [router]);

  return (
    <RoleGate>
      <ScopeLanguageSync />
      <NotificationTapHandler />
      {/* Above the navigator so it cannot be present on one screen and missing
          on the next. */}
      <OfflineBanner />
      {/* Wraps the navigator rather than sitting on a screen: a person who
          owes a new password must not be able to reach any route at all, and
          a gate inside one screen is a gate with a way around it. */}
      <PasswordChangeGate>
        {/* Around the navigator, so a screen that throws while drawing says so
            instead of leaving a blank page. Inside the gate rather than outside
            it, because a crash must not become a way past the gate. */}
        <CrashBoundary where="app">
          <Stack screenOptions={{ headerShown: false, animation: 'fade' }}>
            <Stack.Screen name="index" />
            <Stack.Screen name="(auth)" />
            <Stack.Screen name="(public)" />
            <Stack.Screen name="(student)" />
            <Stack.Screen name="(teacher)" />
            <Stack.Screen name="(admin)" />
          </Stack>
        </CrashBoundary>

        {/* Over whatever screen is showing. An admin marks an
            announcement as a notice and it interrupts once, then never
            again for that person. */}
        <NoticePopup />
      </PasswordChangeGate>
    </RoleGate>
  );
}

/*
 * Before React renders, and before Firebase Auth asks for somewhere to keep
 * the session.
 *
 * At module scope on purpose. An app whose storage is full sits on loading
 * placeholders because the session cannot be written, and a cleanup that runs
 * inside a component has already missed the moment that matters. This is a
 * synchronous pass over this app's own dead keys, wrapped so that a browser
 * refusing storage altogether still starts.
 */
relieveStorage();

export default function RootLayout() {
  useEffect(() => {
    void initAnalytics();
    void initAppCheck();
  }, []);

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider>
        <LanguageProvider>
          <AuthProvider>
            <ToastProvider>
              {/* Above the navigator: one subscription feeding the inbox
                  screen, the tab badge and the device notifications, so a
                  deletion reaches all three at once. */}
              <NotificationsProvider>
                <StatusBar style="light" />
                <RootNavigator />
              </NotificationsProvider>
            </ToastProvider>
          </AuthProvider>
        </LanguageProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

export const unstable_settings = {
  initialRouteName: 'index',
};

// Web needs an explicit document title before the router mounts a screen.
if (Platform.OS === 'web' && typeof document !== 'undefined') {
  document.title = 'WeeklyClass LMS';

  // The manifest is what tells a browser this can be installed, and it has to
  // be linked from the document rather than merely present in the deploy.
  if (!document.querySelector('link[rel="manifest"]')) {
    const link = document.createElement('link');
    link.rel = 'manifest';
    link.href = '/manifest.json';
    document.head.appendChild(link);
  }

  // iOS ignores the manifest's icons entirely and reads this link instead, so
  // without it an iPhone home screen shows a shrunken screenshot of the page
  // rather than the centre's logo.
  if (!document.querySelector('link[rel="apple-touch-icon"]')) {
    const touch = document.createElement('link');
    touch.rel = 'apple-touch-icon';
    touch.href = '/icons/apple-touch-icon.png';
    document.head.appendChild(touch);
  }

  // And a service worker is the other half of the browser's test.
  //
  // Waiting for `load` was wrong: this module is itself part of the bundle the
  // load event waits for, so by the time it runs that event has usually already
  // fired and the listener was never called. The worker never registered and
  // the browser never offered an install. Register now when the document is
  // already done, and on load only when it genuinely has not happened yet.
  //
  // Silent throughout — a failure here costs an install prompt and nothing
  // else, and the app works identically without one.
  if ('serviceWorker' in navigator) {
    /**
     * Registering the worker is the easy half. Making an installed app notice
     * that a new version exists is the half that was missing.
     *
     * An installed PWA is not a browser tab. Nobody presses reload on it, and
     * on Android reopening it from the recents list resumes the page that was
     * already running rather than navigating afresh — so the JavaScript it
     * started with can stay on screen for days while the server has moved on.
     * That is why the app "was not updating" even though the site itself was
     * serving the newest build all along.
     *
     * Two additions fix it, and both are needed:
     *
     *   ASK. Every time the app comes back to the foreground, ask the browser
     *   to re-fetch sw.js. Without this the check happens on navigation or
     *   roughly once a day, neither of which an installed app reliably does.
     *
     *   ACT. When a new worker takes control, reload once so the page picks up
     *   the new bundle. The worker calls skipWaiting and claim, so control
     *   changes as soon as the new version installs.
     *
     * The reload is guarded twice: only when a worker was already in control —
     * otherwise the very first install would reload the page somebody just
     * opened — and only once, because a reload loop is a far worse bug than a
     * stale screen.
     */
    /**
     * Noticing a new build WITHOUT going through the service worker.
     *
     * The worker route works and is still below, but it has one dependency
     * that cannot be verified from here: the browser has to agree to re-fetch
     * sw.js, install the new one and hand over control. On an installed iOS
     * app that has proven unreliable — the app was reported as not updating
     * twice, and a phone running an old worker is also a phone running an old
     * push handler, which is how "no notifications" and "no updates" turn out
     * to be the same fault.
     *
     * This asks a simpler question that nothing can refuse to answer: fetch
     * index.html, read which bundle it points at, and compare it with the
     * bundle actually running. They differ only when a new version has been
     * deployed. `cache: 'no-store'` so the answer is the server's and not a
     * copy of the question.
     *
     * Reloads once, and only when the tab is visible — a reload behind
     * somebody's back loses whatever they were typing.
     */
    const watchForNewBuild = () => {
      const running = Array.from(document.querySelectorAll('script[src]'))
        .map((el) => (el as HTMLScriptElement).src.match(/entry-([a-f0-9]+)\.js/)?.[1])
        .find(Boolean);

      // No hashed bundle in the page means this is the dev server, where the
      // question is meaningless and the answer would be a reload loop.
      if (!running) return;

      let reloaded = false;

      const check = async () => {
        if (reloaded || document.visibilityState !== 'visible' || !navigator.onLine) return;
        try {
          const html = await fetch('/index.html', { cache: 'no-store' }).then((r) => r.text());
          const deployed = html.match(/entry-([a-f0-9]+)\.js/)?.[1];
          if (deployed && deployed !== running) {
            reloaded = true;
            window.location.reload();
          }
        } catch {
          // Offline, or the server is unreachable. Ask again next time.
        }
      };

      document.addEventListener('visibilitychange', () => void check());
      window.addEventListener('focus', () => void check());
      // Coming back online is the other moment a device may have missed a
      // release - the check it tried while offline was swallowed.
      window.addEventListener('online', () => void check());
      /*
       * Every three minutes for a device left open on one screen.
       *
       * It was thirty, which is defensible on paper and was not what the centre
       * experienced: an admin publishes something, looks at the screen already
       * in front of them, and waits half an hour to see it. The request is for
       * index.html alone - about a kilobyte, no-cache, no bundle - so twenty
       * checks an hour per open device is nothing next to being told for a week
       * that updates do not arrive.
       */
      setInterval(() => void check(), 3 * 60 * 1000);
      void check();
    };

    watchForNewBuild();

    const register = () => {
      const hadController = Boolean(navigator.serviceWorker.controller);
      let reloading = false;

      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (!hadController || reloading) return;
        reloading = true;
        window.location.reload();
      });

      void navigator.serviceWorker
        .register('/sw.js')
        .then((registration) => {
          const check = () => {
            if (document.visibilityState !== 'visible') return;
            void registration.update().catch(() => undefined);
          };

          document.addEventListener('visibilitychange', check);
          window.addEventListener('focus', check);
          // A backstop for a device left open on one screen all day.
          // Same reasoning as the build check above: hourly was too slow to
          // feel like the app updates itself.
          setInterval(check, 10 * 60 * 1000);
          check();
        })
        .catch(() => undefined);
    };

    if (document.readyState === 'complete') register();
    else window.addEventListener('load', register, { once: true });
  }
}
