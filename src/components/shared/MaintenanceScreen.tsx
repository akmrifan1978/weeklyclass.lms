import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';

import { brand } from '@/constants/theme';

/**
 * The whole app, replaced by one honest sentence.
 *
 * Shown to everybody except an administrator while `maintenanceMode` is on.
 * No menu, no tabs, no sign-in loop: a person who opens the app during a
 * release should meet a door that is plainly shut rather than a half-working
 * screen they have to diagnose for themselves.
 *
 * NO RETRY BUTTON ON PURPOSE. A button that reloads into the same locked
 * screen teaches people to press it, and the app already reacts the moment
 * the setting changes - `watchSettings` is live, so this screen disappears by
 * itself the instant maintenance ends, on every device, without anybody
 * touching anything.
 *
 * THE WAY BACK IN IS ON THIS SCREEN. The admin sign-in used to be a button on
 * the splash page, and this notice replaces that page - so without the link at
 * the foot of this card, switching maintenance on would hide the only door and
 * leave nobody able to switch it off. It is deliberately quiet rather than
 * hidden: a student who presses it meets a password prompt and gets no further,
 * which is exactly what the sign-in screen is for.
 *
 * Beyond that it takes no props and reads nothing but the translation and the
 * brand, so it cannot fail for the same reason the app is already down.
 */
export function MaintenanceScreen() {
  const { t } = useTranslation();
  const router = useRouter();

  return (
    <View style={styles.screen}>
      <View style={styles.card}>
        <View style={styles.badge}>
          <Ionicons name="construct-outline" size={30} color={brand.orange} />
        </View>
        <Text style={styles.title}>{t('maintenance.title')}</Text>
        <Text style={styles.body}>{t('maintenance.sorry')}</Text>
        <Text style={styles.body}>{t('maintenance.back')}</Text>

        <Pressable
          onPress={() => router.push({ pathname: '/(auth)/login', params: { role: 'admin' } })}
          accessibilityRole="button"
          accessibilityLabel={t('auth.adminLogin')}
          style={({ pressed }) => [styles.adminLink, { opacity: pressed ? 0.6 : 1 }]}
        >
          <Ionicons name="shield-checkmark-outline" size={15} color={brand.slate} />
          <Text style={styles.adminText}>{t('auth.adminLogin')}</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: brand.navyDeep,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  card: {
    width: '100%',
    maxWidth: 380,
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    paddingVertical: 36,
    paddingHorizontal: 26,
    alignItems: 'center',
  },
  badge: {
    width: 62,
    height: 62,
    borderRadius: 31,
    backgroundColor: '#FDF0E6',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 18,
  },
  title: {
    fontSize: 19,
    fontWeight: '600',
    color: brand.navy,
    textAlign: 'center',
    marginBottom: 10,
  },
  body: {
    fontSize: 15,
    lineHeight: 24,
    color: '#4A4A4A',
    textAlign: 'center',
  },
  adminLink: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 26,
    paddingTop: 18,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: '#E4E4E4',
    alignSelf: 'stretch',
    justifyContent: 'center',
  },
  adminText: {
    fontSize: 13.5,
    color: brand.slate,
  },
});
