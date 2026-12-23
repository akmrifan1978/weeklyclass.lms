import React, { useCallback, useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { colors, fontSize, fontWeight, radius, spacing } from '@/constants/theme';
import * as bookings from '@/services/eventRegistrationService';
import * as seating from '@/services/busSeatService';
import type { AppUser, CalendarEvent, EventBusSeat, EventRegistration } from '@/types';
import { Button, ChipGroup, FormSheet, TextField } from '@/components/ui';
import { useToast } from '@/contexts/ToastContext';
import { friendlyMessage } from '@/utils/errors';

/**
 * The coach plan as the organiser sees it, which is a different document from
 * the one the travellers see.
 *
 * WHY NOT ONE SCREEN WITH A MODE. Almost nothing is shared but the grid. A
 * traveller is locked to their own coach, cannot be told whose a taken seat
 * is, and may only take or give back their own. An organiser moves between
 * coaches, needs the names precisely because they are the one who gets the
 * telephone call, seats families who never chose for themselves, and holds
 * seats back for a guide or for an elder who cannot climb to the back row.
 * Threading those through one component would put the rule that keeps
 * passenger names off a member's screen inside a branch.
 *
 * TAPPING A SEAT is the whole interface. A free seat offers what can be put in
 * it; an occupied one offers to move or clear it. Nothing is dragged, because
 * this is used on a phone at a desk with a paper list beside it.
 */
export function CoachSeatManager({
  event,
  rows,
  user,
  visible,
  onClose,
}: {
  event: CalendarEvent | null;
  /** Every booking on this event — the organiser's list, already loaded. */
  rows: EventRegistration[];
  user: AppUser | null;
  visible: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const toast = useToast();

  const coaches = bookings.busesOf(event?.registration);
  const perCoach = bookings.busSeatsOf(event?.registration);

  const [coach, setCoach] = useState<string>('');
  const [seats, setSeats] = useState<EventBusSeat[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  /** The seat the organiser has tapped, and what they are being asked about. */
  const [chosen, setChosen] = useState<number | null>(null);
  const [note, setNote] = useState('');
  /** A seat lifted to be put down somewhere else. */
  const [moving, setMoving] = useState<EventBusSeat | null>(null);

  const current = coach || coaches[0] || '';

  const load = useCallback(async () => {
    if (!event || !current) return;
    setLoading(true);
    try {
      setSeats(await seating.coachSeats(event.id, current));
    } catch (err) {
      toast.error(friendlyMessage(err, t));
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [event?.id, current]);

  useEffect(() => {
    if (visible) void load();
  }, [visible, load]);

  if (!event) return null;

  const held = (seat: number): EventBusSeat | null =>
    seats.find((row) => row.seat === seat) ?? null;

  /** Bookings on THIS coach that still have seats to be given. */
  const seatable = rows.filter(
    (row) =>
      row.bus === current &&
      (row.status === 'confirmed' || row.status === 'awaitingPayment') &&
      seating.seatsOfBooking(seats, row.id).length < (Number(row.seats) || 0)
  );

  const run = async (action: () => Promise<void>, done: string) => {
    if (!user) return;
    setBusy(true);
    try {
      await action();
      toast.success(done);
      setChosen(null);
      setMoving(null);
      setNote('');
      await load();
    } catch (err) {
      toast.error(friendlyMessage(err, t));
      // The plan on screen may be why this failed. Reload rather than leave a
      // seat drawn free that somebody has just taken.
      await load();
    } finally {
      setBusy(false);
    }
  };

  const tap = (seat: number) => {
    const occupant = held(seat);
    // A seat has been lifted and this is where it goes.
    if (moving) {
      if (occupant) {
        toast.error(t('event.seatTaken'));
        return;
      }
      void run(
        () => seating.moveSeat(event, moving, current, seat, user!, seats),
        t('event.seatMoved', { seat })
      );
      return;
    }
    setNote(occupant?.note ?? '');
    setChosen(seat);
  };

  const rowsOfSeats = seating.coachRows(perCoach);
  const occupant = chosen == null ? null : held(chosen);
  const holder = occupant ? seating.holderOf(occupant, rows) : null;

  return (
    <FormSheet visible={visible} title={t('event.coachSeats')} onClose={onClose}>
      {coaches.length === 0 || perCoach <= 0 ? (
        <Text style={styles.blocked}>{t('event.seatsNoCoaches')}</Text>
      ) : (
        <>
          {coaches.length > 1 ? (
            <ChipGroup
              options={coaches.map((name) => ({ label: name, value: name }))}
              value={current}
              onChange={(value) => {
                setCoach(value);
                setChosen(null);
              }}
            />
          ) : null}

          <Text style={styles.summary}>
            {t('event.coachFilled', {
              taken: seats.length,
              total: perCoach,
              reserved: seats.filter(seating.isReserved).length,
            })}
          </Text>

          {moving ? (
            <View style={styles.movingBar}>
              <Text style={styles.movingText}>
                {t('event.seatMovingFrom', { seat: moving.seat, bus: moving.bus })}
              </Text>
              <Button
                label={t('common.cancel')}
                size="sm"
                variant="ghost"
                onPress={() => setMoving(null)}
              />
            </View>
          ) : null}

          <ScrollView style={styles.planScroll} contentContainerStyle={styles.plan}>
            {rowsOfSeats.map((row) => (
              <View key={row[0]} style={styles.row}>
                {row.map((seat, index) => {
                  const on = held(seat);
                  const reserved = on ? seating.isReserved(on) : false;
                  return (
                    <React.Fragment key={seat}>
                      <Pressable
                        onPress={() => tap(seat)}
                        disabled={busy}
                        accessibilityRole="button"
                        accessibilityLabel={String(seat)}
                        style={[
                          styles.seat,
                          on && !reserved ? styles.seatTaken : null,
                          reserved ? styles.seatReserved : null,
                          chosen === seat ? styles.seatChosen : null,
                          moving?.seat === seat && moving?.bus === current
                            ? styles.seatLifted
                            : null,
                        ]}
                      >
                        <Text
                          style={[
                            styles.seatText,
                            on ? styles.seatTextOn : null,
                            chosen === seat ? styles.seatTextOn : null,
                          ]}
                        >
                          {seat}
                        </Text>
                      </Pressable>
                      {index === 1 && row.length > 2 ? <View style={styles.aisle} /> : null}
                    </React.Fragment>
                  );
                })}
              </View>
            ))}
          </ScrollView>

          <View style={styles.key}>
            <View style={styles.keyItem}>
              <View style={[styles.keyBox, styles.seatTaken]} />
              <Text style={styles.keyText}>{t('event.seatKeyBooked')}</Text>
            </View>
            <View style={styles.keyItem}>
              <View style={[styles.keyBox, styles.seatReserved]} />
              <Text style={styles.keyText}>{t('event.seatKeyReserved')}</Text>
            </View>
            <View style={styles.keyItem}>
              <View style={styles.keyBox} />
              <Text style={styles.keyText}>{t('event.seatKeyFree')}</Text>
            </View>
          </View>

          {/* What can be done with the seat that was tapped. Under the plan
              rather than over it, so the plan does not jump when a seat is
              chosen. */}
          {chosen != null ? (
            <View style={styles.panel}>
              <Text style={styles.panelTitle}>{t('event.seatNumber', { seat: chosen })}</Text>

              {occupant ? (
                <>
                  <Text style={styles.panelWho}>
                    {seating.isReserved(occupant)
                      ? occupant.note || t('event.seatKeyReserved')
                      : (holder?.userName ?? t('event.seatUnknownHolder'))}
                  </Text>
                  <Button
                    label={t('event.seatMove')}
                    icon="swap-horizontal-outline"
                    size="sm"
                    variant="outline"
                    onPress={() => {
                      setMoving(occupant);
                      setChosen(null);
                    }}
                  />
                  <Button
                    label={t('event.seatClear')}
                    icon="close-circle-outline"
                    size="sm"
                    variant="ghost"
                    loading={busy}
                    onPress={() =>
                      void run(
                        () => seating.releaseSeat(occupant),
                        t('event.seatCleared', { seat: chosen })
                      )
                    }
                  />
                </>
              ) : (
                <>
                  {/* Hold it back. The reason is asked for because a blocked
                      seat with nothing against it is one somebody frees on the
                      morning, not remembering what it was for. */}
                  <TextField
                    label={t('event.seatReserveReason')}
                    value={note}
                    onChangeText={setNote}
                    hint={t('event.seatReserveReasonHint')}
                    containerStyle={{ marginBottom: spacing.sm }}
                  />
                  <Button
                    label={t('event.seatReserve')}
                    icon="lock-closed-outline"
                    size="sm"
                    variant="outline"
                    loading={busy}
                    onPress={() =>
                      void run(
                        () => seating.reserveSeat(event, current, chosen, user!, note),
                        t('event.seatReserved', { seat: chosen })
                      )
                    }
                  />

                  {seatable.length > 0 ? (
                    <>
                      <Text style={styles.panelHint}>{t('event.seatAssignTo')}</Text>
                      {seatable.slice(0, 12).map((row) => (
                        <Button
                          key={row.id}
                          label={t('event.seatAssignRow', {
                            name: row.userName,
                            chosen: seating.seatsOfBooking(seats, row.id).length,
                            total: Number(row.seats) || 0,
                          })}
                          icon="person-outline"
                          size="sm"
                          variant="ghost"
                          loading={busy}
                          onPress={() =>
                            void run(
                              () =>
                                seating.assignSeat(event, current, chosen, row, user!, seats),
                              t('event.seatAssigned', { seat: chosen, name: row.userName })
                            )
                          }
                        />
                      ))}
                    </>
                  ) : (
                    <Text style={styles.panelHint}>{t('event.seatNobodyToSeat')}</Text>
                  )}
                </>
              )}

              <Button
                label={t('common.cancel')}
                size="sm"
                variant="ghost"
                onPress={() => setChosen(null)}
              />
            </View>
          ) : (
            <Text style={styles.hint}>{t('event.seatTapHint')}</Text>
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

const SEAT = 38;

const styles = StyleSheet.create({
  blocked: {
    fontSize: fontSize.sm,
    color: colors.textMuted,
    textAlign: 'center',
    paddingVertical: spacing.lg,
  },
  summary: {
    fontSize: fontSize.sm,
    color: colors.textMuted,
    textAlign: 'center',
    marginVertical: spacing.sm,
  },
  movingBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
    backgroundColor: colors.warningSoft,
    borderRadius: radius.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: 6,
    marginBottom: spacing.sm,
  },
  movingText: { fontSize: fontSize.xs, color: colors.warning, flexShrink: 1 },
  planScroll: { maxHeight: 280 },
  plan: { gap: spacing.xs, alignItems: 'center' },
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  aisle: { width: SEAT / 2 },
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
  seatTaken: { backgroundColor: colors.primary, borderColor: colors.primary },
  seatReserved: { backgroundColor: colors.warning, borderColor: colors.warning },
  seatChosen: { backgroundColor: colors.success, borderColor: colors.success },
  seatLifted: { opacity: 0.4 },
  seatText: { fontSize: fontSize.xs, fontWeight: fontWeight.semibold, color: colors.text },
  seatTextOn: { color: '#FFFFFF' },
  key: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'center',
    gap: spacing.md,
    marginTop: spacing.sm,
  },
  keyItem: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  keyBox: {
    width: 14,
    height: 14,
    borderRadius: 4,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  keyText: { fontSize: fontSize.xs, color: colors.textMuted },
  panel: {
    marginTop: spacing.md,
    padding: spacing.md,
    borderRadius: radius.md,
    backgroundColor: colors.surfaceMuted,
    gap: spacing.sm,
  },
  panelTitle: { fontSize: fontSize.md, fontWeight: fontWeight.bold, color: colors.primary },
  panelWho: { fontSize: fontSize.sm, color: colors.text },
  panelHint: { fontSize: fontSize.xs, color: colors.textMuted },
  hint: {
    fontSize: fontSize.xs,
    color: colors.textMuted,
    textAlign: 'center',
    marginTop: spacing.md,
  },
});
