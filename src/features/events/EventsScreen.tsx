import React, { useCallback, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { useAuth } from '@/contexts/AuthContext';
import { useToast } from '@/contexts/ToastContext';
import { useAsync } from '@/hooks/useAsync';
import { colors, fontSize, radius, spacing } from '@/constants/theme';
import { friendlyMessage } from '@/utils/errors';
import { saveTextFile, safeFilename } from '@/utils/download';
import * as calendar from '@/services/calendarService';
import * as bookings from '@/services/eventRegistrationService';
import type { CalendarEvent, EventRegistration } from '@/types';
import { CrashBoundary } from '@/components/shared/CrashBoundary';
import { EventCard } from './EventCard';
import { BookingSheet, type PartyMember } from './BookingSheet';
import { BookingsSheet } from './BookingsSheet';
import { TicketSheet } from './TicketSheet';
import { SeatPicker } from './SeatPicker';
import {
  AppHeader,
  Button,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  Screen,
  SkeletonList,
} from '@/components/ui';
import { GuestEventsList } from './GuestEventsList';

/**
 * Events, with booking.
 *
 * One screen for everybody, differing only in what it offers: an organiser gets
 * Edit, Delete and the attendee export; everyone else gets a Book button, or
 * the reason there isn't one. Two screens would have meant two places to change
 * the card every time an event gained a field.
 */
export function EventsScreen({
  basePath,
  focusId = null,
}: {
  basePath: string;
  /**
   * One event to show, instead of the whole list.
   *
   * Opening an event from the calendar or the dashboard used to land on this
   * screen with every event on it, so tapping "Annual Gathering" showed the
   * Umrah and Haj packages as well and left the reader to find the one they
   * had asked for. With an id, this is that event's page: the same card, the
   * same booking form, the same ticket, and nothing else competing with it.
   */
  focusId?: string | null;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const { user, can, isGuest } = useAuth();

  // Owning the event: creating it, editing it, deleting it.
  const isOrganiser = can('MANAGE_CALENDAR');
  /*
   * Working its door, which is a smaller job and a separate grant.
   *
   * An organiser holds it implicitly — nobody who can create an event should
   * have to be given permission to see who booked it.
   */
  const canManageBookings = isOrganiser || can('MANAGE_EVENT_BOOKINGS');

  const [booking, setBooking] = useState<CalendarEvent | null>(null);
  const [manage, setManage] = useState<CalendarEvent | null>(null);
  const [ticket, setTicket] = useState<EventRegistration | null>(null);
  /** The booking whose coach plan is open, if any. */
  const [seating, setSeating] = useState<EventRegistration | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<CalendarEvent | null>(null);
  const [busy, setBusy] = useState(false);
  /** The event just booked, when its confirmation has to be read and closed. */
  /**
   * What to say once a booking is in.
   *
   * The paragraphs are worked out at the moment of booking rather than in the
   * dialog, because that is where the event and the party are both in hand.
   */
  const [confirmed, setConfirmed] = useState<{ title: string; lines: string[] } | null>(
    null
  );

  const load = useCallback(async () => {
    // A guest is shown the public schedule instead — see GuestEventsList. The
    // full events would be refused, and they carry the meeting links that
    // list deliberately leaves out.
    if (isGuest) return { events: [] as CalendarEvent[], mine: [] as EventRegistration[] };

    /*
     * An organiser is shown events that have ALREADY HAPPENED too.
     *
     * This screen is the only way to reach a booking: the attendee list, the
     * approvals, the payments and the refunds all live behind its Bookings
     * button. Loading only upcoming events meant that the day after a
     * gathering, every one of those became unreachable — money still owed
     * could never be marked received, and nobody could look up who actually
     * came. An organiser's work on an event starts when it is announced and
     * does not finish when it ends.
     *
     * Attendees still see only what is coming: a finished event is not
     * something to book.
     */
    const [soon, gone] = await Promise.all([
      calendar.listUpcoming({ pageSize: 50 }),
      canManageBookings
        ? calendar.listPast({ pageSize: 25 }).catch(() => ({ items: [] as CalendarEvent[] }))
        : Promise.resolve({ items: [] as CalendarEvent[] }),
    ]);
    // Only events that actually take bookings. A class reminder lives in the
    // same collection and has no business on a page about tickets.
    const events = [...soon.items, ...gone.items].filter((event) => Boolean(event.registration));

    // Visitors an admin signed in carry that admin's userId - the one invariant
    // the security rules lean on - so they come back from this query too. They
    // are not the organiser's own tickets and must not bury them: filtered here
    // rather than in the query, because a `walkIn != true` filter would need a
    // composite index and would also drop every booking written before the
    // field existed.
    const mine = user
      ? await bookings
          .listRegistrations({ userId: user.uid, pageSize: 100 })
          .then((p) => p.items.filter((row) => row.walkIn !== true))
          .catch(() => [] as EventRegistration[])
      : [];

    return { events, mine };
    // canManageBookings decides whether past events are fetched at all, so a
    // change of role or permission has to reload the list rather than keep
    // showing the previous answer.
  }, [user?.uid, isGuest, canManageBookings]);

  const { data, loading, refreshing, error, reload, refresh } = useAsync(load, [load]);

  /*
   * Narrowed to the one asked for — unless it is not in the list, in which
   * case the whole list is better than an empty screen. A student arriving
   * from a link to an event that has since closed should see what IS on,
   * not a page saying nothing exists.
   */
  const shown = (() => {
    const all = data?.events ?? [];
    if (!focusId) return all;
    const one = all.filter((event) => event.id === focusId);
    return one.length > 0 ? one : all;
  })();

  // A cancelled booking is not "mine" any more — it must leave the Book button
  // in place so the person can try again.
  const myBookingFor = (event: CalendarEvent) =>
    data?.mine.find((m) => m.eventId === event.id && m.status !== 'cancelled') ?? null;

  const submitBooking = async (party: PartyMember[], reference: string, promoCode = '') => {
    if (!booking || !user) return;
    setBusy(true);
    try {
      await bookings.book(booking, party, user, reference, promoCode || null);
      /*
       * A dialog rather than a toast, and it says what THIS event asks for.
       *
       * Three events, three different things to tell somebody who has just
       * booked, and a line that slides away after three seconds tells them
       * none of it. The rule is the same one the card uses: if the card shows
       * a figure, so does this; if the event asks for a contribution without
       * naming a figure, it says who to ask; if it asks for nothing, it says
       * nothing about money at all.
       */
      const settings = booking.registration;
      const lines: string[] = [];

      if (promoCode) {
        // A free place is worth saying out loud: somebody who used a code
        // should see that it worked, not just that a booking was made.
        lines.push(t('promo.bookedFree'));
      } else if (settings && bookings.asksForContribution(settings)) {
        const named = party.filter((person) => person.name.trim().length > 0);
        const owed = bookings.quote(settings, named);
        if (!bookings.hidesAmount(settings) && owed > 0) {
          // The figure is known and this event shows it, so there is nothing
          // to go and ask: the amount, and who collects it.
          lines.push(t('event.totalDue', { amount: owed, currency: settings.currency }));
          lines.push(t('event.payNote'));
        } else {
          // No figure on this side of the app, so the only way the person
          // learns what to contribute is by being told to ask.
          lines.push(t('event.bookingPendingBody'));
        }
      } else {
        lines.push(t('event.booked'));
      }

      /*
       * Said when the request is MADE, not only when it is looked at.
       *
       * This dialog is already the pending one - its title says so
       * unconditionally - because every booking waits for an organiser while
       * approval is required. Should that ever be switched off, the title and
       * this note stop being true together, and want fixing together.
       */
      lines.push(t('event.awaitingDecisionNote'));

      lines.push(t('event.jazakallah'));
      setConfirmed({ title: booking.title, lines });
      setBooking(null);
      void reload();
    } catch (err) {
      toast.error(friendlyMessage(err, t));
    } finally {
      setBusy(false);
    }
  };

  /**
   * Every participant of every event, in one sheet.
   *
   * Per-event lists live inside each event's bookings sheet. This is the other
   * question an organiser asks — who is coming to anything at all — and it is
   * one file rather than one download per event, which is what makes it worth
   * having separately.
   *
   * Written as CSV, which Excel opens natively: a real .xlsx would need a
   * spreadsheet library and a megabyte of bundle to produce a file that opens
   * exactly the same way.
   */
  const exportEveryone = async () => {
    try {
      const privateEvents = new Set(
        (data?.events ?? [])
          .filter((e) => e.registration && bookings.hidesAmount(e.registration))
          .map((e) => e.id)
      );
      const everything = await bookings
        .listRegistrations({ pageSize: 1000 })
        .then((p) => p.items);
      // The same rule every report follows: cancelled and not-yet-approved
      // bookings are not people who are coming.
      const rows = bookings.forReports(everything);

      if (rows.length === 0) {
        toast.error(t(everything.length === 0 ? 'event.noAttendees' : 'event.noneApproved'));
        return;
      }

      await saveTextFile(
        safeFilename(`all-participants-${new Date().toISOString().slice(0, 10)}`, 'csv'),
        bookings.toCsv(rows, (row) => privateEvents.has(row.eventId))
      );
      toast.success(t('event.exported', { count: rows.length }));
    } catch (err) {
      toast.error(friendlyMessage(err, t));
    }
  };

  if (isGuest) return <GuestEventsList />;

  return (
    <>
      <AppHeader title={t('nav.events')} showBack />
      <Screen refreshing={refreshing} onRefresh={refresh}>
        {/* The whole-list export sits above the events rather than on any one
            of them, because it is not about any one of them. */}
        {canManageBookings && (data?.events.length ?? 0) > 0 ? (
          <View style={styles.toolbar}>
            <Button
              label={t('event.exportAll')}
              icon="albums-outline"
              size="sm"
              variant="outline"
              onPress={() => void exportEveryone()}
            />
          </View>
        ) : null}

        {loading ? (
          <SkeletonList count={2} />
        ) : error ? (
          <ErrorState error={error} onRetry={reload} />
        ) : shown.length === 0 ? (
          <EmptyState
            icon="calendar-outline"
            title={t('event.none')}
            message={t('event.noneHelp')}
          />
        ) : (
          shown.map((event) => {
            const mine = myBookingFor(event);
            const blocked = bookings.bookingBlockedReason(event, mine);
            const waitlist = bookings.wouldWaitlist(event);

            return (
              <EventCard
                key={event.id}
                event={event}
                actions={
                  <>
                    {canManageBookings ? (
                      <>
                        {/* The event itself is the calendar's business, not
                            the door's: somebody handed the bookings cannot
                            edit or delete the event they belong to. */}
                        {isOrganiser ? (
                          <>
                            <Button
                              label={t('common.edit')}
                              icon="create-outline"
                              size="sm"
                              variant="outline"
                              onPress={() =>
                                // Editing lives on the calendar screen, which
                                // already has the full form; duplicating it here
                                // would mean two forms to keep in step.
                                void import('expo-router').then(({ router }) =>
                                  router.push(`${basePath}/calendar` as never)
                                )
                              }
                            />
                            <Button
                              label={t('common.delete')}
                              icon="trash-outline"
                              size="sm"
                              variant="ghost"
                              onPress={() => setConfirmDelete(event)}
                            />
                          </>
                        ) : null}
                        <Button
                          label={t('event.bookings')}
                          icon="people-outline"
                          size="sm"
                          onPress={() => setManage(event)}
                        />
                      </>
                    ) : null}

                    {/*
                      Beside the door buttons, never instead of them.

                      Somebody handed MANAGE_EVENT_BOOKINGS is a helper AND a
                      person with a family to bring. This used to REPLACE
                      their own Book button with the organiser's, so the two
                      students running the desk were the only two who could
                      not register for the gathering they were registering
                      everybody else for - and nothing on the screen said why.
                      An organiser attends their own events.
                    */}
                    {mine ? (
                      <>
                        {/*
                          The registration number, on the card as well.

                          This is where somebody looks when they want to know
                          where they stand, and until now the card was the one
                          place their own booking appeared without it - the
                          number was on the ticket, which a person waiting to
                          settle their contribution cannot open yet. Shown for
                          every state of their booking, since the number is
                          theirs from the moment they register, not from the
                          moment they are approved.
                        */}
                        {mine.serial ? (
                          <View style={styles.serialTag}>
                            <Text style={styles.serialText}>#{mine.serial}</Text>
                          </View>
                        ) : null}

                        {/* Confirmed means there is a ticket to show. Pending
                            means the organiser has not decided yet, and saying
                            so plainly is better than a button that opens a
                            half-ticket. */}
                        {/* The coach plan, for a party that has a coach to
                            choose on. Beside the ticket rather than inside
                            it: a booking awaiting a contribution has no
                            ticket yet and still travels on a seat, and
                            somebody who has not settled up is exactly who
                            wants to know the front row is still free. */}
                        {mine.bus &&
                        (mine.status === 'confirmed' || mine.status === 'awaitingPayment') &&
                        bookings.busSeatsOf(event.registration) > 0 ? (
                          <Button
                            label={t('event.chooseSeats')}
                            icon="grid-outline"
                            size="sm"
                            variant="outline"
                            onPress={() => setSeating(mine)}
                          />
                        ) : null}

                        {mine.status === 'confirmed' ? (
                        <Button
                          label={t('event.viewTicket')}
                          icon="ticket-outline"
                          size="sm"
                          onPress={() => setTicket(mine)}
                        />
                      ) : mine.status === 'rejected' ? (
                        <Text style={styles.blocked}>
                          {mine.rejectionReason || t('event.bookingRejected')}
                        </Text>
                      ) : mine.status === 'awaitingPayment' ? (
                        /* Approved is not the same as waiting to be looked at,
                           and saying "waiting for the organiser" to somebody
                           whose place is already held tells them to sit still
                           when the next move is theirs. This says what is owed
                           — the balance, so a deposit is counted — or, when
                           nothing is owed, that the ticket is on its way. */
                        <Text style={styles.awaiting}>
                          {/* With the amount hidden, the figure cannot be in
                              this line either — it is replaced by the same
                              thing the confirmation says: speak to the
                              organiser. */}
                          {event.registration && bookings.hidesAmount(event.registration)
                            ? t('event.contributionPending')
                            : bookings.outstandingOn(mine) > 0
                              ? t('event.awaitingPaymentLine', {
                                  amount: bookings.outstandingOn(mine),
                                  currency: mine.currency,
                                })
                              : t('event.paidAwaitingTicket')}
                        </Text>
                        ) : (
                          /* What is being waited ON, not merely who is being
                             waited for. "Waiting for the organiser" reads as a
                             formality that will come good; the honest answer is
                             that a place may not exist, and somebody who learns
                             that only when they are declined has been let down
                             twice. */
                          <View style={styles.awaitingBlock}>
                            <Text style={styles.awaiting}>
                              {t('event.awaitingDecision', { seats: mine.seats })}
                            </Text>
                            <Text style={styles.awaitingNote}>
                              {t('event.awaitingDecisionNote')}
                            </Text>
                          </View>
                        )}
                      </>
                    ) : blocked ? (
                      /* Why it cannot be booked is for the person who came to
                         book. Somebody working the door either set that state
                         or can read it off the event, and does not need the
                         sentence repeated on every card. */
                      canManageBookings ? null : (
                        <Text style={styles.blocked}>{t(blocked)}</Text>
                      )
                    ) : (
                      // A full event still takes requests. The button says which
                      // it is, because "Book" on a full event promises a seat
                      // that does not exist.
                      <Button
                        label={t(waitlist ? 'event.waitlistBook' : 'event.book')}
                        icon={waitlist ? 'hourglass-outline' : 'ticket-outline'}
                        variant={waitlist ? 'outline' : 'primary'}
                        size="sm"
                        onPress={() => setBooking(event)}
                      />
                    )}
                  </>
                }
              />
            );
          })
        )}
      </Screen>

      {/* Keyed on the event so the party list starts empty each time rather
          than carrying the previous event's family into the next one. */}
      <BookingSheet
        key={booking?.id ?? 'none'}
        event={booking}
        visible={Boolean(booking)}
        submitting={busy}
        onClose={() => setBooking(null)}
        onConfirm={submitBooking}
      />

      {/* Each sheet in its own boundary, named.
          A sheet that throws while drawing took the whole screen down with it
          and left a blank page — the bookings list and the ticket are the two
          most involved things here, and the two most worth being told about by
          name rather than by silence. */}
      <CrashBoundary where="bookings list">
        <BookingsSheet
          key={manage?.id ?? 'no-manage'}
          event={manage}
          visible={Boolean(manage)}
          onClose={() => setManage(null)}
          onChanged={() => void reload()}
        />
      </CrashBoundary>

      {/* Read and closed, not decided — one button.
          The event's own title sits above the sentence rather than inside
          it, because the full name of a gathering is longer than a sentence
          can carry and still read well. */}
      <ConfirmDialog
        visible={Boolean(confirmed)}
        title={t('event.bookingPendingTitle')}
        message={[confirmed?.title ?? '', ...(confirmed?.lines ?? [])].join('\n\n')}
        confirmLabel={t('common.ok')}
        acknowledge
        onConfirm={() => setConfirmed(null)}
        onCancel={() => setConfirmed(null)}
      />

      <CrashBoundary where="ticket">
        <TicketSheet
          registration={ticket}
          event={data?.events.find((e) => e.id === ticket?.eventId) ?? null}
          visible={Boolean(ticket)}
          onClose={() => setTicket(null)}
        />
      </CrashBoundary>

      <CrashBoundary where="seats">
        <SeatPicker
          event={data?.events.find((e) => e.id === seating?.eventId) ?? null}
          registration={seating}
          user={user}
          visible={Boolean(seating)}
          onClose={() => setSeating(null)}
        />
      </CrashBoundary>

      <ConfirmDialog
        visible={Boolean(confirmDelete)}
        title={t('confirm.deleteTitle')}
        message={t('event.deleteWarning', {
          count: confirmDelete?.registeredCount ?? 0,
        })}
        confirmLabel={t('common.delete')}
        destructive
        loading={busy}
        onCancel={() => setConfirmDelete(null)}
        onConfirm={async () => {
          if (!confirmDelete || !user) return;
          setBusy(true);
          try {
            await calendar.deleteEvent(confirmDelete.id, user);
            setConfirmDelete(null);
            void reload();
          } catch (err) {
            toast.error(friendlyMessage(err, t));
          } finally {
            setBusy(false);
          }
        }}
      />
    </>
  );
}

const styles = StyleSheet.create({
  toolbar: { flexDirection: 'row', justifyContent: 'flex-end', marginBottom: spacing.md },
  booked: { fontSize: fontSize.sm, color: colors.success, fontWeight: '600' },
  awaiting: { fontSize: fontSize.sm, color: colors.warning, fontWeight: '600' },
  // The block keeps the note with the line it belongs to when the card's
  // actions wrap, rather than letting a stray sentence drift under a button.
  awaitingBlock: { gap: 2, flexShrink: 1 },
  // Quieter than the line above it: a caveat, not a second headline.
  awaitingNote: { fontSize: fontSize.xs, color: colors.textMuted, lineHeight: 16 },
  // A quiet pill, not a chip in the event's colours: it sits beside buttons
  // and a warning line, and it must not compete with either.
  serialTag: {
    backgroundColor: colors.surfaceMuted,
    borderRadius: radius.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: 4,
    alignSelf: 'center',
  },
  serialText: { fontSize: fontSize.sm, color: colors.textMuted, fontWeight: '700' },
  blocked: { fontSize: fontSize.sm, color: colors.textMuted },
  total: { fontSize: fontSize.md, color: colors.text, fontWeight: '700', marginBottom: spacing.md },
  payNote: { fontSize: fontSize.xs, color: colors.textMuted, lineHeight: 16 },
});
