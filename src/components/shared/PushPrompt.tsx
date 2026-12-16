import React, { useCallback, useEffect, useState } from 'react';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTranslation } from 'react-i18next';

import { useAuth } from '@/contexts/AuthContext';
import { useToast } from '@/contexts/ToastContext';
import { brand, colors, fontSize, fontWeight, radius, spacing } from '@/constants/theme';
import * as push from '@/services/webPushService';

/**
 * "Turn on alerts", asked once of somebody who has never been asked.
 *
 * Seventy-seven people use this and twenty-two had alerts switched on. The
 * other fifty-five were not refusing — the only way to turn them on was a
 * button on the Notifications screen, which you reach by going looking for
 * it, and nobody goes looking for a screen about messages they are not
 * getting. So an organiser approved a booking, the app did everything right,
 * and the family found out days later when they next opened it.
 *
 * NOBODY CAN TURN THIS ON FOR THEM. A browser only subscribes a device after
 * a tap by the person sitting at it; an admin switch that did it for everybody
 * is not something the app is permitted to have, by the same rule that stops
 * any website doing it. Asking well is the whole of what is available, so this
 * asks where they already are instead of where the setting lives.
 *
 * Shown only when there is a decision left to make. A browser that does not
 * support push, a person who has already allowed it, and a person who has
 * already blocked it are all left alone — the last of those especially, since
 * the browser will not ask again and a button that cannot work is worse than
 * no button.
 *
 * Dismissal is remembered, per person. Somebody who said "not now" is not
 * asked again on every screen for the rest of the year.
 */

const DISMISSED_KEY = 'weeklyclass.pushPrompt.dismissed';

export function PushPrompt() {
  const { t } = useTranslation();
  const { user } = useAuth();
  const toast = useToast();
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (Platform.OS !== 'web' || typeof window === 'undefined' || !user) return;

    let dismissed = false;
    try {
      // Keyed by uid: a shared family laptop should not hide the question from
      // the next person to sign in on it.
      dismissed = window.localStorage.getItem(`${DISMISSED_KEY}.${user.uid}`) === '1';
    } catch {
      // A browser refusing storage is not a reason to hide the prompt.
    }
    if (dismissed) return;

    // 'default' means the browser has not been asked yet — the only state
    // where asking can lead anywhere.
    if (push.pushState() !== 'default') return;

    // Already subscribed on this device, with the flag not yet written back.
    // Asking again would be asking for something they have.
    void push.isSubscribed().then((already) => {
      if (!already) setShow(true);
    });
  }, [user]);

  const remember = useCallback(() => {
    try {
      if (user) window.localStorage.setItem(`${DISMISSED_KEY}.${user.uid}`, '1');
    } catch {
      // Then they get asked again next time, which is the lesser harm.
    }
  }, [user]);

  if (!show || !user) return null;

  return (
    <View style={styles.bar}>
      <Ionicons name="notifications-outline" size={18} color={colors.textInverse} />

      <Text style={styles.label} numberOfLines={2}>
        {t('notification.enablePush')}
      </Text>

      <Pressable
        disabled={busy}
        onPress={async () => {
          setBusy(true);
          try {
            const result = await push.enablePush(user);
            if (result === 'granted') toast.success(t('notification.pushEnabled'));
            else if (result === 'denied') toast.error(t('notification.pushDenied'));
            // Asked and answered either way: the browser will not offer a
            // second chance, so the banner has done its job and goes.
            remember();
            setShow(false);
          } finally {
            setBusy(false);
          }
        }}
        style={styles.action}
      >
        <Text style={styles.actionText}>{t('common.yes')}</Text>
      </Pressable>

      <Pressable
        onPress={() => {
          remember();
          setShow(false);
        }}
        hitSlop={10}
        style={styles.close}
      >
        <Ionicons name="close" size={16} color={colors.textInverse} />
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    backgroundColor: brand.navy,
    borderRadius: radius.md,
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md,
    marginBottom: spacing.md,
  },
  label: { flex: 1, color: colors.textInverse, fontSize: fontSize.sm, fontWeight: fontWeight.semibold },
  action: {
    backgroundColor: colors.accent,
    borderRadius: radius.sm,
    paddingVertical: 5,
    paddingHorizontal: spacing.md,
  },
  actionText: { color: colors.textInverse, fontSize: fontSize.sm, fontWeight: fontWeight.bold },
  close: { padding: 2 },
});
