import React, { useCallback, useState } from 'react';
import { Linking, StyleSheet, Text, View } from 'react-native';
import { useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { Ionicons } from '@expo/vector-icons';

import { useAuth } from '@/contexts/AuthContext';
import { useLanguage } from '@/contexts/LanguageContext';
import { colors, fontSize, fontWeight, spacing } from '@/constants/theme';
import { useAsync } from '@/hooks/useAsync';
import { formatDate } from '@/utils/date';
import {
  groupByDate,
  groupByTimeSlot,
  listPast,
  listUpcomingForUser,
} from '@/services/calendarService';
import { EventRow } from '@/components/shared/ContentCards';
import {
  AppHeader,
  AsyncBoundary,
  ChipGroup,
  IconButton,
  Screen,
  SkeletonList,
} from '@/components/ui';
import { GuestEventsList } from '@/features/events/GuestEventsList';

type Mode = 'upcoming' | 'past';

export default function StudentCalendar() {
  const { t } = useTranslation();
  const { user, isGuest } = useAuth();
  const { language } = useLanguage();
  const router = useRouter();
  const [mode, setMode] = useState<Mode>('upcoming');

  const load = useCallback(async () => {
    // A guest is shown the public schedule instead, which carries no join links.
    if (isGuest) return [];
    // Upcoming goes through listUpcomingForUser, which includes the events
    // open to the whole centre. Filtering by classId alone hid every one of
    // them, because an event for everybody deliberately belongs to no class.
    if (mode === 'upcoming') {
      return listUpcomingForUser({
        classId: user?.classId ?? null,
        role: user?.role,
        pageSize: 40,
      });
    }
    const page = await listPast({ classId: user?.classId ?? undefined, pageSize: 40 });
    return page.items;
  }, [mode, user?.classId, user?.role, isGuest]);

  const { data, loading, refreshing, error, refresh, reload } = useAsync(load, [
    mode,
    user?.classId,
  ]);

  const grouped = groupByDate(data ?? []);
  const dates = Object.keys(grouped).sort((a, b) =>
    mode === 'upcoming' ? a.localeCompare(b) : b.localeCompare(a)
  );

  if (isGuest) {
    return <GuestEventsList titleKey="nav.calendar" onlyBookable={false} backButton={false} />;
  }

  return (
    <View style={{ flex: 1 }}>
      <AppHeader title={t('calendar.title')} />
      <Screen refreshing={refreshing} onRefresh={refresh}>
        <ChipGroup<Mode>
          options={[
            { value: 'upcoming', label: t('calendar.upcoming') },
            { value: 'past', label: t('calendar.past') },
          ]}
          value={mode}
          onChange={setMode}
          style={{ marginBottom: spacing.lg }}
        />

        <AsyncBoundary
          loading={loading}
          error={error}
          empty={dates.length === 0}
          onRetry={reload}
          skeleton={<SkeletonList count={4} />}
          emptyProps={{ icon: 'calendar-outline', title: t('calendar.noEvents') }}
        >
          <View style={{ gap: spacing.xl }}>
            {dates.map((date) => (
              <View key={date} style={{ gap: spacing.md }}>
                <Text style={styles.dateHeading} accessibilityRole="header">
                  {formatDate(date, language)}
                </Text>

                {groupByTimeSlot(grouped[date] ?? []).map((slot) => (
                  <View key={slot.startTime} style={{ gap: spacing.md }}>
                    {/*
                      Several classes often run at the same hour — different
                      languages or levels. Saying so explicitly stops a parallel
                      session looking like a duplicate or a scheduling mistake.
                    */}
                    {slot.events.length > 1 ? (
                      <View style={styles.slotHeading}>
                        <Ionicons name="git-branch-outline" size={13} color={colors.accent} />
                        <Text style={styles.slotHeadingText}>
                          {t('calendar.parallelSessions', { count: slot.events.length })}
                        </Text>
                      </View>
                    ) : null}

                    {slot.events.map((event) => (
                      <EventRow
                        key={event.id}
                        event={event}
                        locale={language}
                        // An event that takes bookings opens the events
                        // screen, where the places, the price and the Book
                        // button are. Until now this row was the only place a
                        // student ever saw such an event, and it was a dead
                        // end: no seats, no price, nothing to press, and no
                        // other route to the booking form anywhere in the app.
                        onPress={
                          event.registration
                            ? () =>
                              router.push({
                                pathname: '/(student)/events',
                                params: { event: event.id },
                              })
                            : undefined
                        }
                        trailing={
                          event.registration ? (
                            <IconButton
                              icon="ticket-outline"
                              label={t('event.book')}
                              background={colors.accentSoft}
                              color={colors.accent}
                              onPress={() =>
                              router.push({
                                pathname: '/(student)/events',
                                params: { event: event.id },
                              })}
                            />
                          ) : event.meetingUrl ? (
                            <IconButton
                              icon="videocam"
                              label={t(
                                event.meetingProvider === 'zoom'
                                  ? 'calendar.joinZoom'
                                  : event.meetingProvider === 'meet'
                                    ? 'calendar.joinMeet'
                                    : 'calendar.joinOnline'
                              )}
                              background={colors.accentSoft}
                              color={colors.accent}
                              onPress={() =>
                                Linking.openURL(event.meetingUrl!).catch(() => undefined)
                              }
                            />
                          ) : event.status === 'cancelled' ? (
                            <Ionicons name="close-circle" size={20} color={colors.danger} />
                          ) : undefined
                        }
                      />
                    ))}
                  </View>
                ))}
              </View>
            ))}
          </View>
        </AsyncBoundary>
      </Screen>
    </View>
  );
}

const styles = StyleSheet.create({
  slotHeading: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  slotHeadingText: {
    fontSize: fontSize.xs,
    color: colors.accent,
    fontWeight: fontWeight.semibold,
  },
  dateHeading: {
    fontSize: fontSize.sm,
    fontWeight: fontWeight.bold,
    color: colors.textSecondary,
    textTransform: 'uppercase',
    letterSpacing: 0.6,
  },
});
