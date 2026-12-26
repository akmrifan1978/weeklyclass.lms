import React, { useEffect, useState } from 'react';
import { Linking, Pressable, StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import QRCode from 'react-native-qrcode-svg';
import { useTranslation } from 'react-i18next';

import { brand, colors, fontSize, fontWeight, radius, spacing } from '@/constants/theme';
import { formatDate } from '@/utils/date';
import { printDocument, safeFilename } from '@/utils/download';
import {
  outstandingOn,
  paymentStateOf,
  receivedOn,
  refundedOn,
} from '@/utils/bookingMoney';
import * as bookings from '@/services/eventRegistrationService';
import * as seating from '@/services/busSeatService';
import type { CalendarEvent, EventRegistration } from '@/types';
import { FormSheet } from '@/components/ui';
import { RatingPrompt } from '@/components/shared/RatingPrompt';

/**
 * The ticket, once an admin has confirmed the booking.
 *
 * Shaped like a paper ticket on purpose — a stub above a perforation, the code
 * large enough to read across a table, the names underneath. Somebody is going
 * to hold a phone up at a door in bad light, and the thing being checked is the
 * code and the headcount, so those are what the layout gives room to.
 *
 * A pending booking gets no ticket at all. Showing a greyed-out one would
 * suggest the place is held pending a formality, when in fact the organiser has
 * not yet agreed.
 */
export function TicketSheet({
  registration,
  event,
  visible,
  onClose,
}: {
  registration: EventRegistration | null;
  event: CalendarEvent | null;
  visible: boolean;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();

  /**
   * The seats this party chose, fetched when the ticket is opened.
   *
   * Above the early return because it is a hook, and hooks cannot sit behind a
   * condition. Asked for only on a coach event with a coach assigned, so the
   * gathering - which runs none - spends nothing on this.
   */
  const [seatNumbers, setSeatNumbers] = useState<number[]>([]);
  const seatEventId = registration?.eventId;
  const seatBookingId = registration?.id;
  const seatBus = registration?.bus;
  useEffect(() => {
    if (!visible || !seatEventId || !seatBookingId || !seatBus) {
      setSeatNumbers([]);
      return;
    }
    let alive = true;
    void seating
      .coachSeats(seatEventId, seatBus)
      .then((rows) => {
        if (alive) {
          setSeatNumbers(seating.seatsOfBooking(rows, seatBookingId).map((row) => row.seat));
        }
      })
      // A ticket that cannot reach the seat list is still a ticket. The coach
      // and the code are what get somebody through the door; the seat is a
      // convenience, and failing to fetch it must not blank the page.
      .catch(() => {
        if (alive) setSeatNumbers([]);
      });
    return () => {
      alive = false;
    };
  }, [visible, seatEventId, seatBookingId, seatBus]);

  if (!registration) return null;

  const code = bookings.ticketCode(registration.id);
  /*
   * What has actually been received, which may be a deposit.
   *
   * `paid` alone would tell the holder of a half-settled booking that they
   * have paid nothing, while their own statement showed the deposit - two
   * different answers on one card.
   */
  const received = receivedOn(registration);
  const refunded = refundedOn(registration);
  const owing = outstandingOn(registration);
  const paid = registration.paid === true;
  const state = paymentStateOf(registration);

  /**
   * Whether this event's organiser has opened the books to the people in them.
   *
   * Per event and off until switched on: the accounts of a trip are not the
   * accounts of a dinner, and the two are run by different people. Compared
   * against `true` rather than taken as truthy, so an older event with no
   * such field keeps the statement closed.
   */
  const statement = event?.registration?.statementVisible === true;
  /*
   * Prices kept off the holder's ticket, by the organiser's choice.
   *
   * The payment column goes with them: "Paid" beside a hidden amount still
   * tells somebody they are settled, which is what they want to know at the
   * door, so that one stays. The statement is nothing but figures, so it
   * cannot survive the amount being hidden.
   */
  const hideAmount = event?.registration
    ? bookings.hidesAmount(event.registration)
    : false;

  /*
   * A QR code is a ticket, so it waits until there is one.
   *
   * Before, every booking showed the code the moment it was made - a person
   * whose request had not been looked at yet held something that looked
   * exactly like a ticket, and so did somebody who had not paid. The door
   * cannot tell those apart at arm's length, and neither can the holder.
   * Until the booking is confirmed this sheet says which step it is at.
   */
  const issued = registration.status === 'confirmed';
  const awaiting = registration.status === 'awaitingPayment';

  /**
   * Read from the event rather than copied onto the booking.
   *
   * An organiser who has to remake the group — it happens — pastes the new
   * link once and every ticket already issued points at the new group. A copy
   * frozen at booking time would send half the attendees somewhere nobody is.
   */
  const whatsapp = event?.registration?.whatsappLink ?? null;

  /**
   * Whether the event has happened, so the rating can be asked afterwards.
   *
   * Compared as the plain date strings the event stores rather than by parsing
   * into instants: both sides are `YYYY-MM-DD`, which sorts correctly as text,
   * and doing it this way asks no questions about which timezone "today" means
   * for somebody who booked from another country.
   */
  const today = new Date().toISOString().slice(0, 10);
  const hasHappened = Boolean(event?.date) && String(event?.date) < today;

  /**
   * The ticket as a WhatsApp message.
   *
   * Text, not a picture: a screenshot of a QR code is unreadable on half the
   * phones it reaches, while the link opens the real ticket page, which shows
   * the QR at whatever size that screen can manage and says plainly whether
   * it is valid. The code is written out as well, because a door with no
   * signal can still check a six-character code against the list.
   *
   * No amount when the organiser has hidden it. A message is forwarded, and
   * a figure kept off the screen must not travel in a line the holder pastes
   * into a family group.
   */
  const shareOnWhatsApp = () => {
    const names = registration.participants?.map((person) => person.name).filter(Boolean) ?? [];
    const text = [
      registration.eventTitle,
      event ? `${event.date}  ${event.startTime}` : null,
      event && (event.venue || event.location)
        ? [event.venue, event.location].filter(Boolean).join(', ')
        : null,
      '',
      `${t('event.ticketCode')}: ${code}`,
      `${t('event.totalSeats')}: ${registration.seats}`,
      // Carried into the forwarded message, because this is the copy that
      // actually reaches the family's phone.
      registration.bus ?? null,
      names.length ? names.join(', ') : null,
      hideAmount ? null : `${t('event.payment')}: ${t(paid ? 'event.paidYes' : 'event.paidNo')}`,
      /*
       * The figures, when the organiser has opened the statement.
       *
       * Only then: a "Paid" with no number was all this line ever carried,
       * which is no use to the person in the family who actually sent the
       * money and wants to know what reached the centre. These are the
       * holder's OWN figures, already on their own screen, and it is their
       * choice to forward them. Nothing about anybody else's booking, and no
       * total for the event, has ever been on this card to leak.
       */
      statement && !hideAmount
        ? `${t('event.totalDue')}: ${registration.amount} ${registration.currency}`
        : null,
      statement && !hideAmount
        ? `${t('eventDash.received')}: ${received} ${registration.currency}`
        : null,
      statement && !hideAmount && owing > 0
        ? `${t('eventDash.outstanding')}: ${owing} ${registration.currency}`
        : null,
      '',
      t('event.ticketScan'),
      bookings.ticketUrl(code),
    ]
      .filter((line) => line !== null && line !== undefined)
      .join('\n');

    // No number in the link: WhatsApp then asks who to send it to, which is
    // the question the holder is answering.
    Linking.openURL(`https://wa.me/?text=${encodeURIComponent(text)}`).catch(() => undefined);
  };

  /**
   * The statement as a page to keep, print or attach.
   *
   * The WhatsApp line is for telling somebody; this is for filing. A family
   * that gave 245 for seven people wants the seven lines, and a treasurer
   * asked to reconcile wants something with a reference on it.
   */
  const printStatement = async () => {
    await printDocument(
      safeFilename(`${registration.eventTitle ?? 'event'}-statement`, 'html'),
      bookings.statementDocument(registration, event, {
        title: t('eventDash.statementTitle'),
        forWhom: t('event.mainParticipant'),
        reference: t('event.bookingNumber'),
        ticket: t('event.ticketCode'),
        issued: t('event.statementIssued'),
        person: t('event.participant'),
        band: t('event.ageGroup'),
        amount: t('event.contribution'),
        seats: t('event.totalSeats'),
        due: t('event.totalDue'),
        received: t('eventDash.received'),
        refunded: t('eventDash.refunded'),
        outstanding: t('eventDash.outstanding'),
        paidOn: t('eventDash.statementPaidOn'),
        notPaid: t('eventDash.statementNotPaid'),
        settled: t('event.statementSettled'),
        thanks: t('event.statementThanks'),
        bandLabel: (band: string) => t(`event.age_${band}`, { defaultValue: band }),
      })
    ).catch(() => undefined);
  };

  return (
    <FormSheet
      visible={visible}
      title={t('event.ticket')}
      onClose={onClose}
      // No submit: a ticket is something to look at, not a form to send.
      submitLabel={t('common.close')}
      onSubmit={onClose}
    >
      <View style={styles.ticket}>
        <View style={styles.stub}>
          <Ionicons name="ticket" size={18} color={colors.surface} />
          <Text style={styles.stubText}>{t('event.ticketConfirmed')}</Text>
        </View>

        <View style={styles.body}>
          <Text style={styles.eventTitle}>{registration.eventTitle}</Text>

          {event ? (
            <>
              <Fact icon="calendar-outline" text={`${event.date}  ·  ${event.startTime}`} />
              {event.venue || event.location ? (
                <Fact
                  icon="location-outline"
                  text={[event.venue, event.location].filter(Boolean).join(', ')}
                />
              ) : null}
            </>
          ) : null}

          {/* The perforation. Above it, what the event is; below it, what the
              holder must be able to prove. */}
          <View style={styles.perforation} />

          {/* The code, twice: once for a camera and once for a person.
              A scanner is faster and cannot mis-read a G as a 6, but a phone
              with a cracked screen or a flat battery still has to get in, so
              the printed code stays exactly as prominent as it was. */}
          {!issued ? (
            <View style={styles.pendingBox}>
              <Ionicons
                name={awaiting ? 'cash-outline' : 'time-outline'}
                size={26}
                color={awaiting ? colors.warning : colors.textMuted}
              />
              <Text style={styles.pendingTitle}>
                {t(awaiting ? 'event.ticketAwaitingTitle' : 'event.ticketPendingTitle')}
              </Text>
              <Text style={styles.pendingBody}>
                {t(awaiting ? 'event.ticketAwaitingBody' : 'event.ticketPendingBody')}
              </Text>
            </View>
          ) : null}

          <View style={[styles.qrFrame, !issued && styles.hidden]}>
            <QRCode
              // A LINK, not the bare code. Scanned with any phone camera this
              // opens the ticket's own page - the event, the date, the door,
              // the seats and whether it is valid. The code alone produced the
              // string "A7K3PQ", which tells a steward nothing and looks
              // exactly like a scan that failed.
              value={bookings.ticketUrl(code)}
              size={QR_SIZE}
              // Black on white, not the brand colours. This is read by a
              // camera in whatever light the doorway has, and contrast is the
              // one thing that decides whether that works.
              color="#000000"
              backgroundColor="#FFFFFF"
              // Highest error correction. Six characters fit in the smallest
              // symbol either way, so the redundancy is free, and it buys a
              // scan through glare, a thumb over a corner or a scuffed screen.
              ecl="H"
              // The quiet margin is part of the symbol: without it a scanner
              // cannot find the edges against the card.
              quietZone={QR_QUIET_ZONE}
            />
          </View>
          {issued ? <Text style={styles.qrHint}>{t('event.ticketScan')}</Text> : null}

          {/* The registration number, printed above the code it is not.
              No label: a number behind a hash is read the same in every
              language this app speaks, and inventing a word for it in four
              of them would mean inventing three. */}
          {registration.serial ? (
            <Text style={styles.serial}>#{registration.serial}</Text>
          ) : null}

          {/* The coach, for the same reason the number above carries no label:
              "Bus A" is what the organiser typed, in the language they chose,
              and putting a translated word in front of it would mean inventing
              that word in three more. Given prominence because on the morning
              it is the only thing on this ticket anybody needs. */}
          {registration.bus ? (
            <View style={styles.bus}>
              <Ionicons name="bus" size={16} color={brand.navy} />
              <Text style={styles.busName}>{registration.bus}</Text>
              {/* The seats, where they have been chosen. On the ticket because
                  this is the screen held up at the door of the coach, and a
                  coach name without a seat still leaves somebody standing in
                  the aisle asking. Absent rather than "none" when nothing has
                  been chosen: the Choose seats button is on the event card and
                  an empty label here would look like a seat called none. */}
              {seatNumbers.length > 0 ? (
                <Text style={styles.busSeats}>
                  {t('event.seatNumbers', { seats: seatNumbers.join(', ') })}
                </Text>
              ) : null}
            </View>
          ) : null}

          <Text style={styles.codeLabel}>{t('event.ticketCode')}</Text>
          <Text style={styles.code} selectable>
            {code}
          </Text>

          <View style={styles.counts}>
            <View style={styles.count}>
              <Text style={styles.countValue}>{registration.seats}</Text>
              <Text style={styles.countLabel}>{t('event.totalSeats')}</Text>
            </View>
            {hideAmount ? null : (
              <View style={styles.count}>
                <Text style={styles.countValue}>
                  {registration.amount} {registration.currency}
                </Text>
                <Text style={styles.countLabel}>{t('event.totalFee')}</Text>
              </View>
            )}
            <View style={styles.count}>
              {/* "0 SAR" and "Unpaid" side by side read as a debt on a ticket
                  that is perfectly in order. A place nothing was asked for is
                  FREE, and it is settled - so it wears the settled colour. */}
              <Text
                style={[
                  styles.countValue,
                  paid || state === 'free' ? styles.paid : styles.unpaid,
                ]}
              >
                {state === 'free'
                  ? t('event.freeOfCharge')
                  : state === 'partial'
                    ? `${received} / ${registration.amount}`
                    : t(paid ? 'event.paidYes' : 'event.paidNo')}
              </Text>
              <Text style={styles.countLabel}>{t('event.payment')}</Text>
            </View>
          </View>

          {registration.reference ? (
            <Fact icon="card-outline" text={registration.reference} />
          ) : null}

          {/* The statement, if the organiser of THIS event has allowed it.
              Off by default, read from the event and not from the booking, so
              one event's openness is not another's. It is the holder's own
              payment and nobody else's: what was due, what came in, what is
              left, and the day it was received. */}
          {statement && !hideAmount ? (
            <View style={styles.statement}>
              <Text style={styles.statementTitle}>{t('eventDash.statementTitle')}</Text>
              <Line label={t('event.totalSeats')} value={String(registration.seats)} />
              <Line
                label={t('event.totalDue')}
                value={`${registration.amount} ${registration.currency}`}
              />
              <Line
                label={t('eventDash.received')}
                value={`${received} ${registration.currency}`}
              />
              {refunded > 0 ? (
                <Line
                  label={t('eventDash.refunded')}
                  value={`− ${refunded} ${registration.currency}`}
                  strong
                />
              ) : null}
              <Line
                label={t('eventDash.outstanding')}
                value={`${owing} ${registration.currency}`}
                strong={owing > 0}
              />
              <Line
                label={t('eventDash.statementPaidOn')}
                value={
                  received > 0 && registration.paidAt
                    ? formatDate(registration.paidAt, i18n.language)
                    : t('eventDash.statementNotPaid')
                }
              />
              {/* A copy that leaves the app. The figures above are already
                  theirs; this is the form of them they can file or forward. */}
              <Pressable
                onPress={() => void printStatement()}
                accessibilityRole="button"
                style={styles.statementButton}
              >
                <Ionicons name="download-outline" size={16} color={brand.orange} />
                <Text style={styles.statementButtonText}>
                  {t('event.statementDownload')}
                </Text>
              </Pressable>
            </View>
          ) : null}

          {/* Everyone admitted on this ticket. The door needs the list, not the
              number — a family arriving one at a time is checked off by name. */}
          <Text style={styles.holdersLabel}>{t('event.ticketHolders')}</Text>
          {registration.participants?.map((person, index) => (
            <View key={`${person.name}-${index}`} style={styles.holder}>
              <Text style={styles.holderIndex}>{index + 1}</Text>
              <Text style={styles.holderName} numberOfLines={1}>
                {person.name}
              </Text>
              <Text style={styles.holderBand}>{t(`event.age_${person.ageGroup}`)}</Text>
            </View>
          ))}
        </View>
      </View>

      {/* Sending the ticket on.
          A family books together and one person holds it; the others arrive
          separately and need something to show. WhatsApp is where that gets
          sent here, so the ticket carries its own way of being sent rather
          than leaving somebody to photograph their screen.

          Offered only once the ticket exists. Forwarding a pending request
          as though it were a ticket is how somebody turns up to a door that
          has no record of them. */}
      {issued ? (
        <Pressable
          onPress={shareOnWhatsApp}
          accessibilityRole="button"
          accessibilityLabel={t('event.shareWhatsapp')}
          style={({ pressed }) => [styles.whatsapp, { opacity: pressed ? 0.85 : 1 }]}
        >
          <Ionicons name="share-social-outline" size={18} color={colors.textInverse} />
          <Text style={styles.whatsappText}>{t('event.shareWhatsapp')}</Text>
        </Pressable>
      ) : null}

      {whatsapp ? (
        <Pressable
          onPress={() => Linking.openURL(whatsapp).catch(() => undefined)}
          accessibilityRole="link"
          accessibilityLabel={t('event.joinWhatsapp')}
          style={({ pressed }) => [styles.whatsapp, { opacity: pressed ? 0.85 : 1 }]}
        >
          <Ionicons name="logo-whatsapp" size={18} color={colors.textInverse} />
          <Text style={styles.whatsappText}>{t('event.joinWhatsapp')}</Text>
        </Pressable>
      ) : null}

      {/* Only once it is over. Asking somebody how an event was while they are
          still holding the ticket to get into it is asking them to guess. */}
      {hasHappened && event ? (
        <RatingPrompt target="event" targetId={event.id} targetTitle={event.title} />
      ) : null}

      <Text style={styles.note}>{t('event.ticketNote')}</Text>
    </FormSheet>
  );
}

function Fact({ icon, text }: { icon: keyof typeof Ionicons.glyphMap; text: string }) {
  return (
    <View style={styles.factRow}>
      <Ionicons name={icon} size={13} color={colors.textSecondary} />
      <Text style={styles.factText}>{text}</Text>
    </View>
  );
}

/** One line of the statement: what it is on the left, the figure on the right. */
function Line({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <View style={styles.lineRow}>
      <Text style={styles.lineLabel} numberOfLines={1}>
        {label}
      </Text>
      <Text style={[styles.lineValue, strong && styles.lineValueStrong]}>{value}</Text>
    </View>
  );
}

/** Big enough to scan from across a table, small enough to leave the ticket a ticket. */
const QR_SIZE = 132;
const QR_QUIET_ZONE = 10;

/** WhatsApp's own green. Borrowed knowingly: a button that opens WhatsApp is
 *  recognised by its colour before its label is read, and in four languages
 *  that matters more than usual here. */
const WHATSAPP_GREEN = '#25D366';

const styles = StyleSheet.create({
  whatsapp: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    marginTop: spacing.lg,
    minHeight: 48,
    borderRadius: radius.md,
    backgroundColor: WHATSAPP_GREEN,
  },
  whatsappText: {
    color: colors.textInverse,
    fontSize: fontSize.md,
    fontWeight: fontWeight.bold,
  },
  ticket: {
    borderRadius: radius.lg,
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  stub: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    backgroundColor: colors.success,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  stubText: {
    color: colors.surface,
    fontSize: fontSize.sm,
    fontWeight: fontWeight.bold,
    letterSpacing: 0.5,
  },
  body: { padding: spacing.md },
  eventTitle: {
    fontSize: fontSize.md,
    fontWeight: fontWeight.bold,
    color: colors.text,
    marginBottom: spacing.sm,
  },
  factRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 3 },
  factText: { fontSize: fontSize.xs, color: colors.textSecondary, flex: 1 },
  perforation: {
    borderTopWidth: 1,
    borderStyle: 'dashed',
    borderColor: colors.border,
    marginVertical: spacing.md,
  },
  qrFrame: {
    alignSelf: 'center',
    backgroundColor: '#FFFFFF',
    borderRadius: radius.md,
    // No padding: the quiet zone the QR draws for itself is the margin, and
    // adding a second one only makes the symbol smaller for no gain.
    marginBottom: 2,
  },
  qrHint: {
    fontSize: 10,
    color: colors.textMuted,
    textAlign: 'center',
    marginBottom: spacing.sm,
  },
  codeLabel: {
    fontSize: fontSize.xs,
    color: colors.textMuted,
    textAlign: 'center',
    letterSpacing: 1,
  },
  serial: {
    fontSize: fontSize.md,
    fontWeight: fontWeight.bold,
    color: colors.textMuted,
    textAlign: 'center',
    marginBottom: spacing.xs,
  },
  bus: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'center',
    gap: 6,
    marginTop: 6,
    paddingHorizontal: 12,
    paddingVertical: 4,
    borderRadius: radius.pill,
    backgroundColor: colors.surfaceMuted,
  },
  busName: { fontSize: fontSize.md, fontWeight: fontWeight.bold, color: brand.navy },
  busSeats: { fontSize: fontSize.sm, fontWeight: fontWeight.semibold, color: brand.navy },
  code: {
    fontSize: 34,
    fontWeight: fontWeight.bold,
    color: colors.primary,
    textAlign: 'center',
    // Wide tracking, because this gets read aloud and typed in by hand.
    letterSpacing: 6,
    marginTop: 2,
    marginBottom: spacing.md,
  },
  counts: {
    flexDirection: 'row',
    backgroundColor: colors.surfaceMuted,
    borderRadius: radius.md,
    paddingVertical: spacing.sm,
    marginBottom: spacing.sm,
  },
  count: { flex: 1, alignItems: 'center' },
  countValue: { fontSize: fontSize.sm, fontWeight: fontWeight.bold, color: colors.text },
  countLabel: { fontSize: 10, color: colors.textMuted, marginTop: 2 },
  hidden: { display: 'none' },
  pendingBox: {
    alignItems: 'center',
    gap: spacing.sm,
    paddingVertical: spacing.xl,
    paddingHorizontal: spacing.lg,
  },
  pendingTitle: { fontSize: fontSize.md, fontWeight: fontWeight.bold, color: colors.text },
  pendingBody: {
    fontSize: fontSize.xs,
    color: colors.textMuted,
    textAlign: 'center',
    lineHeight: 18,
  },
  paid: { color: colors.success },
  unpaid: { color: colors.warning },
  statementButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    marginTop: spacing.sm,
    paddingVertical: spacing.sm,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: brand.orange,
  },
  statementButtonText: { fontSize: fontSize.sm, fontWeight: fontWeight.semibold, color: brand.orange },
  statement: {
    marginTop: spacing.sm,
    padding: spacing.sm,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    backgroundColor: colors.surfaceMuted,
  },
  statementTitle: {
    fontSize: fontSize.xs,
    fontWeight: fontWeight.bold,
    color: colors.textSecondary,
    marginBottom: spacing.xs,
  },
  lineRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
    paddingVertical: 3,
  },
  lineLabel: { flex: 1, fontSize: fontSize.xs, color: colors.textMuted },
  lineValue: { fontSize: fontSize.xs, fontWeight: fontWeight.semibold, color: colors.text },
  lineValueStrong: { color: colors.warning },
  holdersLabel: {
    fontSize: fontSize.xs,
    fontWeight: fontWeight.semibold,
    color: colors.textSecondary,
    marginTop: spacing.sm,
    marginBottom: spacing.xs,
  },
  holder: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingVertical: 5,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
  },
  holderIndex: {
    fontSize: 10,
    color: colors.textMuted,
    width: 16,
    textAlign: 'center',
  },
  holderName: { flex: 1, fontSize: fontSize.sm, color: colors.text },
  holderBand: { fontSize: fontSize.xs, color: colors.textSecondary },
  note: {
    fontSize: fontSize.xs,
    color: colors.textMuted,
    lineHeight: 16,
    marginTop: spacing.md,
    textAlign: 'center',
  },
});
