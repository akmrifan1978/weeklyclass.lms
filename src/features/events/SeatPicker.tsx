import React, { useCallback, useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTranslation } from 'react-i18next';

import { colors, fontSize, fontWeight, radius, spacing } from '@/constants/theme';
import * as bookings from '@/services/eventRegistrationService';
import * as seating from '@/services/busSeatService';
import type { AppUser, CalendarEvent, EventBusSeat, EventRegistration } from '@/types';
import { Button, FormSheet } from '@/components/ui';
import { useToast } from '@/contexts/ToastContext';
import { friendlyMessage } from '@/utils/errors';

/**
 * The coach plan, for the family that is travelling on it.
 *
 * WHY THE TRAVELLER PICKS AND NOT THE ORGANISER. A trip of three coaches is a
 * hundred and seventy-four seats, and seating them by hand is an evening's work
 * that has to be redone every time somebody cancels. The people travelling
 * already know who needs the front, who gets sick at the back, and which two
 * families want to sit together - none of which is written down anywhere an
 * organiser could seat them from.
 *
 * WHAT IT DELIBERATELY DOES NOT SHOW: whose seat a taken seat is. A plan
 * naming every family would be a passenger list handed to anybody with an
 * account, and this is a women's section travelling. A taken seat is simply
 * taken; the organiser's manifest is where names belong.
 *
 * The plan is loaded when it opens and after every change, not after every tap,
 * because each seat already taken is a read. The refusal that matters - two
 * people choosing seat 12 in the same second - is not caught by reloading
 * anyway: it is caught by the database refusing the second write, which is the
 * whole reason a seat is a document rather than an entry in a map.
 */
export function SeatPicker({
  event,
  registration,
  user,
  visible,
  onClose,
  onChanged,
}: {
  event: CalendarEvent | null;
  registration: EventRegistration | null;
  user: AppUser | null;
  visible: boolean;
  onClose: () => void;
  onChanged?: () => void;
}) {
  const { t } = useTranslation();
  const toast = useToast();

  const [seats, setSeats] = useState<EventBusSeat[]>([]);
  const [loading, setLoading] = useState(false);
  const [busySeat, setBusySeat] = useState<number | null>(null);

  const bus = registration?.bus ?? '';
  const perCoach = bookings.busSeatsOf(event?.registration);
  const blocked = seating.seatPickBlockedReason(event, registration);

  const load = useCallback(async () => {
    if (!event || !bus) return;
    setLoading(true);
    try {
      setSeats(await seating.coachSeats(event.id, bus));
    } catch (err) {
      toast.error(friendlyMessage(err, t));
    } finally {
      setLoading(false);
    }
    // The toast and the translator are stable for the life of the screen; the
    // coach and the event are what this actually depends on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [event?.id, bus]);

  useEffect(() => {
    if (visible && !blocked) void load();
  }, [visible, blocked, load]);

  if (!registration || !event) return null;

  const mine = seating.seatsOfBooking(seats, registration.id);
  const places = Number(registration.seats) || 0;
  const left = Math.max(0, places - mine.length);
  const takenByOthers = new Set(
    seats.filter((seat) => seat.registrationId !== registration.id).map((seat) => seat.seat)
  );
  const mineNumbers = new Set(mine.map((seat) => seat.seat));

  /**
   * One tap: take it, or give it back if it is already mine.
   *
   * A taken seat belonging to somebody else does nothing at all - no toast, no
   * explanation. It is drawn as unavailable, and a message every time a finger
   * brushes one would be noise.
   */
  const tap = async (seat: number) => {
    if (!user) return;
    if (takenByOthers.has(seat)) return;

    setBusySeat(seat);
    try {
      if (mineNumbers.has(seat)) {
        const held = mine.find((row) => row.seat === seat);
        if (held) await seating.releaseSeat(held);
        toast.success(t('event.seatGivenUp', { seat }));
      } else {
        if (left === 0) {
          // Every place already has a seat. Said rather than silently refused,
          // because the person is tapping for a reason - they want to move -
          // and the way to move is to give one up first.
          toast.error(t('event.seatsAllChosen', { count: places }));
          return;
        }
        await seating.takeSeat(event, registration, seat, user);
        toast.success(t('event.seatTakenOk', { seat }));
      }
      await load();
      onChanged?.();
    } catch (err) {
      toast.error(friendlyMessage(err, t));
      // Somebody got there first, so the plan on screen is out of date in a way
      // that matters: reload it rather than leaving a seat drawn free that is
      // not.
      await load();
    } finally {
      setBusySeat(null);
    }
  };

  const rows = seating.coachRows(perCoach);

  return (
    <FormSheet visible={visible} title={t('event.chooseSeats')} onClose={onClose}>
      {blocked ? (
        <Text style={styles.blocked}>{t(blocked)}</Text>
      ) : (
        <>
          <Text style={styles.coach}>{bus}</Text>
          <Text style={styles.progress}>
            {t('event.seatsChosenOf', { chosen: mine.length, total: places })}
          </Text>

          {/* The front of the coach, named. A plan with no orientation has
              somebody choosing the back row thinking it is the front. */}
          <View style={styles.front}>
            <Ionicons name="bus-outline" size={14} color={colors.textMuted} />
            <Text style={styles.frontText}>{t('event.coachFront')}</Text>
          </View>

          <View style={styles.plan}>
            {rows.map((row) => (
              <View key={row[0]} style={styles.row}>
                {row.map((seat, index) => {
                  const isMine = mineNumbers.has(seat);
                  const isTaken = takenByOthers.has(seat);
                  return (
                    <React.Fragment key={seat}>
                      <Pressable
                        onPress={() => void tap(seat)}
                        disabled={isTaken || busySeat !== null}
                        accessibilityRole="button"
                        accessibilityLabel={t(
                          isMine
                            ? 'event.seatMineLabel'
                            : isTaken
                              ? 'event.seatTakenLabel'
                              : 'event.seatFreeLabel',
                          { seat }
                        )}
                        style={[
                          styles.seat,
                          isTaken ? styles.seatTaken : null,
                          isMine ? styles.seatMine : null,
                          busySeat === seat ? styles.seatBusy : null,
                        ]}
                      >
                        <Text
                          style={[
                            styles.seatText,
                            isTaken ? styles.seatTextTaken : null,
                            isMine ? styles.seatTextMine : null,
                          ]}
                        >
                          {seat}
                        </Text>
                      </Pressable>
                      {/* The aisle, after the second seat of a row of four.
                          Without it a plan of four across is a grid, and a
                          grid is not a coach anybody recognises. */}
                      {index === 1 && row.length > 2 ? <View style={styles.aisle} /> : null}
                    </React.Fragment>
                  );
                })}
              </View>
            ))}
          </View>

          <View style={styles.key}>
            <View style={styles.keyItem}>
              <View style={[styles.keyBox, styles.seatMine]} />
              <Text style={styles.keyText}>{t('event.seatKeyMine')}</Text>
            </View>
            <View style={styles.keyItem}>
              <View style={[styles.keyBox, styles.seatTaken]} />
              <Text style={styles.keyText}>{t('event.seatKeyTaken')}</Text>
            </View>
            <View style={styles.keyItem}>
              <View style={styles.keyBox} />
              <Text style={styles.keyText}>{t('event.seatKeyFree')}</Text>
            </View>
          </View>

          {left > 0 ? (
            <Text style={styles.hint}>{t('event.seatsStillToChoose', { count: left })}</Text>
          ) : (
            <Text style={styles.done}>{t('event.seatsAllSet')}</Text>
          )}

          <Button
            label={t('common.refresh')}
            icon="refresh-outline"
            size="sm"
            variant="ghost"
            loading={loading}
            onPress={() => void load()}
          />
        </>
      )}
    </FormSheet>
  );
}

const SEAT = 40;

const styles = StyleSheet.create({
  blocked: {
    fontSize: fontSize.sm,
    color: colors.textMuted,
    textAlign: 'center',
    paddingVertical: spacing.lg,
  },
  coach: {
    fontSize: fontSize.md,
    fontWeight: fontWeight.bold,
    color: colors.primary,
    textAlign: 'center',
  },
  progress: {
    fontSize: fontSize.sm,
    color: colors.textMuted,
    textAlign: 'center',
    marginBottom: spacing.md,
  },
  front: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    marginBottom: spacing.sm,
  },
  frontText: {
    fontSize: fontSize.xs,
    color: colors.textMuted,
    textTransform: 'uppercase',
    letterSpacing: 1,
  },
  plan: {
    gap: spacing.sm,
    alignItems: 'center',
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  aisle: {
    width: SEAT / 2,
  },
  seat: {
    width: SEAT,
    height: SEAT,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
    alignItems: 'center',
    justifyContent: 'center',
  },
  seatTaken: {
    backgroundColor: colors.border,
    borderColor: colors.border,
  },
  seatMine: {
    backgroundColor: colors.primary,
    borderColor: colors.primary,
  },
  seatBusy: {
    opacity: 0.5,
  },
  seatText: {
    fontSize: fontSize.sm,
    fontWeight: fontWeight.semibold,
    color: colors.text,
  },
  seatTextTaken: {
    color: colors.textMuted,
  },
  seatTextMine: {
    color: '#FFFFFF',
  },
  key: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'center',
    gap: spacing.md,
    marginTop: spacing.md,
  },
  keyItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  keyBox: {
    width: 16,
    height: 16,
    borderRadius: 4,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  keyText: {
    fontSize: fontSize.xs,
    color: colors.textMuted,
  },
  hint: {
    fontSize: fontSize.sm,
    color: colors.textMuted,
    textAlign: 'center',
    marginTop: spacing.md,
  },
  done: {
    fontSize: fontSize.sm,
    fontWeight: fontWeight.semibold,
    color: colors.success,
    textAlign: 'center',
    marginTop: spacing.md,
  },
});
