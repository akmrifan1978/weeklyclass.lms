import { deleteDoc, doc, runTransaction, serverTimestamp } from 'firebase/firestore';

import { db } from '@/firebase/config';
import { COLLECTIONS, PUBLIC_SITE_URL } from '@/constants/app';
import { AppError } from '@/utils/errors';
import { AGE_GROUPS } from '@/types';
import type {
  BookingIdNumbers,
  AgeGroup,
  AppUser,
  CalendarEvent,
  EventParticipant,
  EventRegistration,
  EventRegistrationSettings,
  Gender,
  PromoCode,
  PublicTicket,
} from '@/types';
import * as promo from './promoCodeService';

import { forgetCollection, getById, listPage, setDocById, updateDocById, type Page } from './firestore';

/**
 * Seats change inside transactions, which do not pass through the write helpers
 * that clear the query cache - so the lists that show how many are left are
 * told to forget here instead.
 */
function forgetBookings(): void {
  forgetCollection(COLLECTIONS.eventRegistrations);
  forgetCollection(COLLECTIONS.calendarEvents);
}
import { getSettings } from './settingsService';
import { ageRangeShort, formatDate } from '@/utils/date';
import * as audit from './auditService';
import { formatPhone } from '@/utils/phone';
import {
  money,
  netReceivedOn,
  outstandingOn,
  paymentStateOf,
  receivedOn,
  refundedOn,
  type PaymentState,
} from '@/utils/bookingMoney';

/**
 * Booking a place at an event.
 *
 * The seat count is the whole difficulty here. Two people booking the last two
 * seats at the same moment must not both succeed, and a count kept by reading
 * then writing would let them. So a booking is a transaction that re-reads the
 * event, checks the remaining seats and writes both the booking and the new
 * count together — the only place `registeredCount` is ever changed.
 */

export interface RegistrationQuery {
  eventId?: string;
  userId?: string;
  pageSize?: number;
}

export function listRegistrations(
  options: RegistrationQuery = {}
): Promise<Page<EventRegistration>> {
  return listPage<EventRegistration>(COLLECTIONS.eventRegistrations, {
    filters: [
      options.eventId ? ['eventId', '==', options.eventId] : null,
      options.userId ? ['userId', '==', options.userId] : null,
    ],
    orderByField: 'createdAt',
    direction: 'desc',
    pageSize: options.pageSize ?? 200,
  });
}

/**
 * What one person of this age is charged.
 *
 * A band with no price of its own falls back to the event's base price, so an
 * organiser who only wants infants free sets that single number rather than
 * four. Returning the base price for an unknown band is the safe direction: it
 * charges rather than silently admitting someone free.
 */
export function priceFor(
  settings: EventRegistrationSettings,
  ageGroup: AgeGroup
): number {
  const banded = settings.pricesByAgeGroup?.[ageGroup];
  return typeof banded === 'number' ? banded : (settings.price ?? 0);
}

/**
 * Whether this event asks anybody for anything.
 *
 * Not simply `price > 0`. A base of zero with per-band amounts set is a real
 * setup and a common one — children and infants free, adults contributing —
 * and reading only the base amount called such an event free on its card
 * while still asking its adults for money at the door.
 */
export function asksForContribution(settings: EventRegistrationSettings): boolean {
  // Said outright by the organiser. Checked first, because an event may ask
  // for a contribution whose figure is settled with each family and never
  // entered here.
  if (settings.contributionRequired === true) return true;
  return hasFigure(settings);
}

/** Whether any amount at all has been entered for this event. */
export function hasFigure(settings: EventRegistrationSettings): boolean {
  if ((settings.price ?? 0) > 0) return true;
  const bands = settings.pricesByAgeGroup;
  if (!bands) return false;
  return Object.values(bands).some((amount) => (amount ?? 0) > 0);
}

/**
 * Whether the participant's side of the app shows no figures for this event.
 *
 * Two ways to arrive here, and they deserve the same treatment. The organiser
 * may have an amount and have chosen to keep it to himself; or there may be no
 * amount to show, because this is an event whose contribution is allocated per
 * family and settled in person.
 *
 * In both cases a zero in place of the total would read as free, which is the
 * opposite of what is being asked. A free event is not either of these: it has
 * nothing to hide and nothing owing.
 */
export function hidesAmount(settings: EventRegistrationSettings): boolean {
  if (settings.hideAmount === true) return true;
  return settings.contributionRequired === true && !hasFigure(settings);
}

/** The total for a party, at the prices in force now. */
export function quote(
  settings: EventRegistrationSettings,
  participants: { ageGroup: AgeGroup }[]
): number {
  return participants.reduce((sum, p) => sum + priceFor(settings, p.ageGroup), 0);
}

/**
 * The code printed on the ticket.
 *
 * Derived from the booking id rather than stored, so it needs no second write
 * and no uniqueness check: the id is already unique, and the same booking
 * therefore always shows the same code — on the holder's phone, on the door
 * list, and on the exported sheet.
 *
 * Six characters from a 32-symbol alphabet with the letters that read as digits
 * left out, because this gets copied by hand and I/O/0/1 are where that goes
 * wrong.
 */
const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

/**
 * Registration numbers start at 1001, not at 1.
 *
 * Four digits from the first booking and four digits at the three hundredth,
 * so every number a steward reads off a list or an organiser types into a
 * search is the same length. "#7" beside "#142" invites the reading that one
 * of them is missing a digit; "#1007" beside "#1142" does not.
 *
 * It is the stored number that starts here, not a decoration added on the way
 * to the screen. A booking whose record says 1007 and whose ticket says #7
 * would be two numbers for one family, and the spreadsheet would carry
 * whichever of them the export happened to choose.
 */
const SERIAL_BASE = 1000;

export function ticketCode(registrationId: string): string {
  // FNV-1a. Not for security — only to spread ids that share a long prefix,
  // which every booking for the same event does.
  let hash = 0x811c9dc5;
  for (let i = 0; i < registrationId.length; i += 1) {
    hash ^= registrationId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }

  let code = '';
  for (let i = 0; i < 6; i += 1) {
    code += CODE_ALPHABET[hash % CODE_ALPHABET.length];
    hash = Math.floor(hash / CODE_ALPHABET.length) + Math.imul(hash, 31);
    hash >>>= 0;
  }
  return code;
}

/** Seats left, or null when the event has no cap. */
/**
 * The coaches this event runs, in the order they fill.
 *
 * Blank names are dropped rather than kept as an unnamed coach: the list is
 * typed into one box by an organiser, and a stray comma must not create a
 * bus called "" that a family can then be assigned to.
 */
export function busesOf(settings?: EventRegistrationSettings | null): string[] {
  return (settings?.buses ?? []).map((name) => String(name ?? '').trim()).filter(Boolean);
}

/** Places on one coach. Zero means coaches are not in use on this event. */
export function busSeatsOf(settings?: EventRegistrationSettings | null): number {
  const seats = Number(settings?.busSeats);
  return Number.isFinite(seats) && seats > 0 ? Math.floor(seats) : 0;
}

/** Whether this event seats anybody on coaches at all. */
export function runsBuses(settings?: EventRegistrationSettings | null): boolean {
  return busesOf(settings).length > 0 && busSeatsOf(settings) > 0;
}

/**
 * Which coach a party of this size travels on.
 *
 * THE WHOLE PARTY OR NONE OF IT. The first coach with room for all of them
 * takes them; a family is never divided to use up the last two places on a
 * bus, because a family divided over two buses is a family that holds both
 * of them up at the roadside. The three places left behind are filled by the
 * next booking small enough to fit, which on a trip booked by families
 * happens quickly.
 *
 * Null when no coach can take them whole - every bus too full, or the event
 * runs none. A real answer, and one the organiser is shown rather than
 * having it papered over by splitting somebody up.
 *
 * Pure: the load is passed in, read inside the booking transaction, so two
 * families booking in the same second cannot both take the last six places.
 */
export function allocateBus(
  settings: EventRegistrationSettings | null | undefined,
  load: Record<string, number> | null | undefined,
  seats: number,
  /** A coach to try first - the one this booking already had. */
  prefer?: string | null
): string | null {
  const buses = busesOf(settings);
  const perBus = busSeatsOf(settings);
  if (buses.length === 0 || perBus <= 0 || seats <= 0) return null;

  const taken = (bus: string): number => Math.max(0, Number(load?.[bus]) || 0);
  // Staying put beats moving. A family told "Bus B" last week should not
  // find itself on Bus A because somebody else cancelled and left a gap.
  const order = prefer && buses.includes(prefer) ? [prefer, ...buses] : buses;

  for (const bus of order) {
    if (taken(bus) + seats <= perBus) return bus;
  }
  return null;
}

/** The load map with one party's places taken off a coach. */
function releaseBus(
  load: Record<string, number> | null | undefined,
  bus: string | null | undefined,
  seats: number
): Record<string, number> {
  const next = { ...(load ?? {}) };
  if (!bus) return next;
  // Clamped, for the same reason the seat count is: a load that has drifted
  // must not be driven negative, which would let a coach oversell later.
  next[bus] = Math.max(0, (Number(next[bus]) || 0) - Math.max(0, seats));
  return next;
}

/** The load map with one party's places added to a coach. */
function occupyBus(
  load: Record<string, number> | null | undefined,
  bus: string | null | undefined,
  seats: number
): Record<string, number> {
  const next = { ...(load ?? {}) };
  if (!bus) return next;
  next[bus] = Math.max(0, (Number(next[bus]) || 0) + Math.max(0, seats));
  return next;
}

export function seatsRemaining(event: CalendarEvent): number | null {
  const capacity = event.registration?.capacity ?? null;
  if (capacity == null) return null;
  return Math.max(0, capacity - (event.registeredCount ?? 0));
}

export function isFull(event: CalendarEvent): boolean {
  const left = seatsRemaining(event);
  return left !== null && left <= 0;
}

/** True when this person can book right now, with the reason if not. */
export function bookingBlockedReason(
  event: CalendarEvent,
  existing: EventRegistration | null
): string | null {
  const registration = event.registration;
  if (!registration) return 'event.notBookable';
  if (registration.status === 'openingSoon') return 'event.openingSoon';
  if (registration.status === 'closed') return 'event.registrationClosed';
  // A rejected request is finished, and asking again with the same button would
  // just overwrite the organiser's answer.
  if (existing && existing.status === 'rejected') return 'event.bookingRejected';
  if (existing && existing.status !== 'cancelled') return 'event.alreadyBooked';
  // Being full is deliberately NOT a block. It changes what the button means —
  // joining a waiting list rather than taking a seat — and the screen says so.
  return null;
}

/** True when a booking made right now would have to wait for the organiser. */
export function wouldWaitlist(event: CalendarEvent): boolean {
  return isFull(event);
}

/**
 * Books seats, atomically.
 *
 * The capacity check happens inside the transaction against a fresh read, not
 * against whatever the screen was showing — which may be a minute old and two
 * bookings out of date.
 */
export async function book(
  event: CalendarEvent,
  /**
   * The people coming. `idNumber` is filled in only where the event asks for
   * one - see `participantIdLabel` - and never reaches the booking document:
   * it is split off into `bookingIdNumbers` below.
   */
  party: {
    name: string;
    gender: EventParticipant['gender'];
    ageGroup: AgeGroup;
    idNumber?: string;
  }[],
  user: AppUser,
  reference?: string | null,
  /**
   * A code that admits this party free, if the organiser issued one.
   *
   * Checked here rather than trusted from the screen, and checked again by
   * the security rules on the write — the form's verdict is a courtesy to the
   * person typing, not an authority on what they owe.
   */
  promoCode?: string | null
): Promise<string> {
  const named = party.filter((p) => p.name.trim().length > 0);
  if (named.length < 1) throw new AppError('event.seatsRequired', 'invalid-argument');
  const seats = named.length;

  const registration = event.registration;
  if (!registration || registration.status !== 'open') {
    throw new AppError('event.registrationClosed', 'failed-precondition');
  }

  // One booking per person per event, so the id is derived rather than random.
  // A double tap then writes the same document twice instead of taking two
  // seats, which is the failure this shape makes impossible.
  //
  // The cost of that choice: booking again after cancelling writes over the
  // same document, which Firestore sees as an update rather than a create. The
  // rules allow it explicitly for a cancelled or declined booking — see the
  // eventRegistrations block — because otherwise cancelling once would lock
  // somebody out of the event for good.
  const registrationId = `${event.id}_${user.uid}`;
  const eventRef = doc(db, COLLECTIONS.calendarEvents, event.id);
  const bookingRef = doc(db, COLLECTIONS.eventRegistrations, registrationId);

  // Read before the transaction, not inside it: a transaction may be retried,
  // and a settings read is neither part of the contention nor cheap to repeat.
  const appSettings = await getSettings().catch(() => null);
  const requireApproval = appSettings?.requireBookingApproval === true;

  /*
   * The promo code, read and judged before the transaction for the same
   * reason, and REFUSED LOUDLY rather than ignored.
   *
   * A code that has expired or run out must not quietly charge full price: the
   * person typed it because they believe they have a free place, and silently
   * billing them is how an argument starts at the door. They are told what is
   * wrong with it and can book without it.
   */
  const typedCode = promo.normaliseCode(promoCode ?? '');
  let redeemed: PromoCode | null = null;
  if (typedCode) {
    const verdict = promo.check(await promo.lookup(typedCode), event);
    if (!verdict.ok) throw new AppError(verdict.reason ?? 'promo.notFound', 'failed-precondition');
    redeemed = verdict.promo ?? null;
  }

  await runTransaction(db, async (tx) => {
    const fresh = await tx.get(eventRef);
    if (!fresh.exists()) throw new AppError('errors.notFound', 'not-found');

    const current = fresh.data() as CalendarEvent;
    const taken = current.registeredCount ?? 0;
    const capacity = current.registration?.capacity ?? null;

    const existing = await tx.get(bookingRef);
    const alreadyBooked =
      existing.exists() && (existing.data() as EventRegistration).status !== 'cancelled';
    if (alreadyBooked) throw new AppError('event.alreadyBooked', 'already-exists');

    // Being full is no longer a refusal. Somebody who wants a place they cannot
    // have should be able to ask for one, and the organiser decides — a hard
    // error at this point simply lost the request and told nobody about it.
    const roomFor = capacity == null || taken + seats <= capacity;

    // Priced against the event as it is NOW, not as the screen last saw it.
    // Someone sitting on the booking sheet while the organiser changes the
    // price should be charged what is actually being asked.
    const settings = current.registration!;
    const participants: EventParticipant[] = named.map((p) => ({
      name: p.name.trim(),
      gender: p.gender,
      ageGroup: p.ageGroup,
      price: priceFor(settings, p.ageGroup),
    }));
    /*
     * The code makes the place free, and says so on every line.
     *
     * Each participant's price goes to zero as well as the total, because the
     * attendee sheet is printed per person and a row showing 30 SAR under a
     * booking that owes nothing is a contradiction somebody has to resolve at
     * the door. The event's own prices are untouched — this is one party
     * admitted free, not a price change.
     */
    /*
     * The registration number, taken from the event inside the transaction.
     *
     * Inside, because two families pressing Book in the same second must not
     * be handed the same number — the transaction retries and the second one
     * reads the first one's increment. This is the same protection the seat
     * count already relies on.
     *
     * Somebody re-booking after a cancellation KEEPS the number they had. The
     * id is derived from the event and the person, so this writes over their
     * old document; giving them a fresh number would move them to the back of
     * a queue they never left, and strand their old number on nothing.
     */
    const previousSerial = existing.exists()
      ? (existing.data() as EventRegistration).serial
      : undefined;
    const serial = previousSerial ?? (current.registrationSerial ?? SERIAL_BASE) + 1;

    /*
     * Whether this booking actually takes its places now.
     *
     * The seat count, the coach and the ticket all follow this one answer, so
     * it is named once rather than re-derived three times. A request that is
     * waiting for the organiser holds nothing - not a seat, and not a place
     * on a bus that somebody else could be using meanwhile.
     */
    const holds = !requireApproval && roomFor;
    const bus = holds ? allocateBus(settings, current.busLoad, seats) : null;

    // Split off the ID numbers before the participants are written: these
    // must not land on the booking document, which half the staff can read.
    const idEntries = settings.participantIdLabel
      ? named
          .map((p) => ({ name: p.name.trim(), idNumber: String(p.idNumber ?? '').trim() }))
          .filter((entry) => entry.idNumber.length > 0)
      : [];

    const priced = participants.reduce((sum, p) => sum + p.price, 0);
    const amount = redeemed ? 0 : priced;
    const owes = !redeemed && asksForContribution(settings);
    const finalParticipants = redeemed
      ? participants.map((p) => ({ ...p, price: 0 }))
      : participants;

    tx.set(bookingRef, {
      eventId: event.id,
      eventTitle: event.title,
      userId: user.uid,
      userName: user.fullName,
      userMobile: user.mobile ? formatPhone(user.mobile, user.mobileCountryCode) : null,
      userEmail: user.email ?? null,
      participants: finalParticipants,
      seats,
      // Frozen at booking time. A price raised next week must not silently
      // change what someone already agreed to pay.
      amount,
      currency: settings.currency ?? '',
      reference: reference?.trim() || null,
      serial,
      bus,
      // Recorded on the booking so the organiser can see WHY this party owes
      // nothing, and what it would have cost — a free place that leaves no
      // trace is indistinguishable from a mistake.
      promoCode: redeemed ? redeemed.code : null,
      promoWaived: redeemed ? priced : 0,
      // Availability decides, and it is decided HERE — inside the transaction,
      // against a count re-read a moment ago, not against whatever the screen
      // was showing when the button was pressed.
      //
      // Room means the place is theirs and the ticket exists immediately. No
      // room means the request stands as pending for the organiser to accept or
      // decline; it is a waiting list, not a rejection, and not a silent loss.
      //
      // An organiser who wants to see every booking before it counts turns
      // `requireBookingApproval` on, and then nothing self-confirms.
      /*
       * Self-confirming still stops short of a ticket when a contribution is
       * asked for.
       *
       * With approval switched off a booking with room used to become
       * confirmed outright, which handed a valid QR code to somebody who had
       * paid nothing - the same hole approval was added to close, left open
       * whenever an organiser turned approval off.
       *
       * The test is what the event ASKS, not what it has priced. An event
       * that asks for a contribution and names no figure - the amount agreed
       * with each family - produces an amount of zero on every booking, so a
       * test on the figure let exactly those tickets through. A free event is
       * unaffected, and so is a promo code: that place is settled by the
       * centre giving it, and the holder is owed their ticket at once.
       */
      status:
        requireApproval || !roomFor
          ? 'pending'
          : owes
            ? 'awaitingPayment'
            : 'confirmed',
      paid: false,
      // Null, not absent: this is the queue the mail service reads, and a
      // missing field is not something Firestore can filter on.
      confirmationEmailedAt: null,
      deleted: false,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
      createdBy: user.uid,
    });

    /*
     * Only a confirmed booking occupies seats. Counting a waitlisted request
     * would push the event further past its own capacity and make the next
     * reader's "places left" a lie.
     *
     * The registration number is the opposite: it is spent the moment somebody
     * registers, whether or not the organiser has looked at them yet, because
     * a number given out twice is worse than a number with nothing against it.
     * Nothing to spend when re-booking — that family already holds one.
     */
    const bumpSerial = previousSerial === undefined;
    if (bumpSerial || holds) {
      tx.update(eventRef, {
        ...(bumpSerial ? { registrationSerial: serial } : {}),
        ...(holds ? { registeredCount: taken + seats } : {}),
        // The coach's load moves in the same write as the seat count, for
        // exactly the same reason: two families booking in the same second
        // must not both be given the last six places on Bus A.
        ...(holds && bus ? { busLoad: occupyBus(current.busLoad, bus, seats) } : {}),
      });
    }

    /*
     * The ID numbers, in their own document and written in the same
     * transaction.
     *
     * Same transaction so a booking never exists without the numbers it was
     * made with - a half-written pair would have the organiser chasing a
     * family for something they already typed. Written only where the event
     * asks and something was actually given: an event that asks for nothing
     * leaves no document here at all.
     */
    if (idEntries.length > 0) {
      tx.set(doc(db, COLLECTIONS.bookingIdNumbers, registrationId), {
        registrationId,
        eventId: event.id,
        userId: user.uid,
        entries: idEntries,
        deleted: false,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
        createdBy: user.uid,
      });
    }
  });
  forgetBookings();
  await refreshPublicTicket(registrationId);

  /*
   * Count the redemption AFTER the booking exists, and never let it undo one.
   *
   * Counting first would spend a use on a booking that then failed, and a
   * code limited to five would quietly admit four. Counting after can in
   * theory let two people redeem the last use at the same moment — a race
   * worth one free place at most, which is the cheaper of the two mistakes
   * for a centre inviting guests. A failure here is swallowed for the same
   * reason: the place has been given, and throwing now would tell the person
   * their booking failed when it did not.
   */
  if (redeemed) {
    await updateDocById<PromoCode>(COLLECTIONS.promoCodes, redeemed.code, {
      usedCount: (redeemed.usedCount ?? 0) + 1,
    }).catch(() => undefined);
  }

  await audit
    .log({
      actor: user,
      action: 'CREATE',
      collection: COLLECTIONS.eventRegistrations,
      documentId: registrationId,
      summary: `${user.fullName} booked ${named.length} place(s) for "${event.title}"`,
    })
    .catch(() => undefined);

  return registrationId;
}

/**
 * Confirms a booking, which is what turns it into a ticket.
 *
 * No transaction: the seats were taken when the booking was made, so confirming
 * changes nothing that two people could race over. It is a decision being
 * recorded, not a resource being allocated.
 */
export async function confirmBooking(
  registration: EventRegistration,
  actor: AppUser
): Promise<void> {
  if (registration.status === 'cancelled') {
    throw new AppError('event.cannotConfirmCancelled', 'failed-precondition');
  }
  if (registration.status === 'confirmed') return;

  /**
   * Is there anything left to settle?
   *
   * Asked of the EVENT first, and that is the whole point. An event whose
   * contribution is agreed with each family holds no figure at all, so every
   * booking on it records a zero — and reading the zero as "nothing owed"
   * sent half the list straight to a ticket while the half booked back when
   * the event did have a price waited for payment. Same event, same evening,
   * two different states, for no reason the organiser could see.
   *
   * So: nothing to settle only when the event asks for nothing, when a code
   * waived it, or when the organiser has actually recorded the money. A
   * figure of zero on an event that does ask is not an answer.
   */
  let settledAlready = false;

  // A transaction, because confirming is the moment the seats are actually
  // taken. Between the organiser opening this list and pressing the button,
  // other people have been booking — so availability is checked again here,
  // against a fresh read, and the count moves in the same write.
  const eventRef = doc(db, COLLECTIONS.calendarEvents, registration.eventId);
  const bookingRef = doc(db, COLLECTIONS.eventRegistrations, registration.id);

  // Read inside the transaction and used after it: the event is already being
  // fetched there, and a second read afterwards could see a different one.
  let whatsappLink: string | null = null;
  let eventNow: CalendarEvent | null = null;
  let assignedBus: string | null = registration.bus ?? null;

  await runTransaction(db, async (tx) => {
    const fresh = await tx.get(eventRef);
    if (!fresh.exists()) throw new AppError('errors.notFound', 'not-found');

    const current = fresh.data() as CalendarEvent;
    const taken = current.registeredCount ?? 0;
    const capacity = current.registration?.capacity ?? null;
    whatsappLink = current.registration?.whatsappLink ?? null;
    eventNow = current;

    // Read here rather than before the transaction: the event is already in
    // hand, and the organiser may have changed what it asks for since this
    // list was drawn.
    const asks = current.registration
      ? asksForContribution(current.registration)
      : false;
    settledAlready =
      // A code admitted this party free, so there is nothing to wait for.
      // Read off the code rather than the waived figure, which is zero on an
      // event that never named an amount in the first place.
      Boolean(registration.promoCode) ||
      !asks ||
      registration.paid === true ||
      (receivedOn(registration) > 0 && outstandingOn(registration) <= 0);

    // Refused rather than silently oversold. An organiser who genuinely wants
    // to go over capacity raises the capacity, which is a decision with a
    // number attached rather than a side effect of a button.
    if (capacity != null && taken + registration.seats > capacity) {
      throw new AppError('event.notEnoughSeats', 'failed-precondition');
    }

    tx.update(bookingRef, {
      /*
       * Approved is not confirmed. The seats are held from this moment, but a
       * paid event waits for the money before it becomes a ticket - see
       * BookingStatus. A free event has nothing to wait for.
       *
       * AND NEITHER DOES ONE ALREADY PAID FOR. An organiser is as likely to
       * take the money first and approve afterwards - somebody pays at the
       * desk, then the booking is let in - and this used to send that booking
       * to "awaiting payment" for money already in hand. The ticket could then
       * never be issued: approval had happened, payment had happened, and the
       * one state that produces a ticket was unreachable from there. Asking
       * what is still owed rather than what the event costs answers both
       * orders the same way.
       */
      status: settledAlready ? 'confirmed' : 'awaitingPayment',
      // Re-queued on confirmation, which also picks up bookings made before
      // the field existed.
      confirmationEmailedAt: null,
      confirmedAt: serverTimestamp(),
      confirmedBy: actor.uid,
      updatedAt: serverTimestamp(),
    });
    // Approving is the moment the places are actually taken, so it is also
    // the moment a coach is chosen. A request waiting on the organiser was
    // holding neither.
    assignedBus =
      registration.bus ??
      allocateBus(current.registration, current.busLoad, registration.seats);
    if (assignedBus && assignedBus !== registration.bus) {
      tx.update(bookingRef, { bus: assignedBus });
    }

    tx.update(eventRef, {
      registeredCount: taken + registration.seats,
      ...(assignedBus && assignedBus !== registration.bus
        ? { busLoad: occupyBus(current.busLoad, assignedBus, registration.seats) }
        : {}),
    });
  });
  forgetBookings();

  /*
   * The confirmation is DONE at this point — the transaction committed, the
   * seats are taken, the booking says so. Everything below is follow-up, and
   * the organiser was being made to wait for all of it.
   *
   * Approving used to cost eight round trips before the button came back: the
   * transaction, then the booking read again and the event read again to
   * rewrite the scan page, then a notification document written, the
   * recipient looked up, and that document written a second time to record
   * how it went. Over a phone connection, with a list of seventeen to work
   * through, that is the difference between an afternoon's job and a minute's.
   *
   * The scan page is still written before returning, because it is part of
   * being confirmed and must not be left behind if the tab closes — but with
   * the event passed in, it is now one write rather than two reads and a
   * write. The notification is let go of: the booking is confirmed either
   * way, and nobody should hold a button down waiting for someone else's
   * phone to buzz.
   */
  await syncPublicTicket(
    {
      ...registration,
      status: settledAlready ? 'confirmed' : 'awaitingPayment',
      bus: assignedBus,
    },
    eventNow
  );

  // The ticket is worthless if nobody knows it exists. Best effort: a
  // notification that fails to send must not undo a confirmation that already
  // happened, so the admin is not told it failed either — the booking is
  // confirmed, which is what they asked for.
  // The group link rides along with the confirmation, because the moment
  // somebody learns they have a place is the moment they will join. Left unset
  // by the organiser, the sentence is simply absent — no empty heading, no
  // dead link.
  const joinLine = whatsappLink ? ` Join the event's WhatsApp group: ${whatsappLink}` : '';

  // What is STILL owed, not what the event costs: a booking already paid for
  // must not be told its ticket is waiting on money that has arrived.
  const owing = !settledAlready;

  void notify(
    registration,
    actor,
    owing ? 'Booking approved' : 'Booking confirmed',
    owing
      ? `Your place at "${registration.eventTitle}" is approved and your seats are held. ` +
        (Number(registration.amount) > 0
          ? `Your ticket is issued once the payment of ${registration.amount} ` +
            `${registration.currency} is received.`
          : // No figure on this event, so there is none to quote. The person
            // is told who to ask instead, which is the same thing the booking
            // confirmation told them.
            `Your ticket is issued once your contribution is received. ` +
            `Please contact the organisers to settle it.`) +
        joinLine
      : `Your place at "${registration.eventTitle}" is confirmed. Ticket ${ticketCode(
          registration.id
        )}.${joinLine}`
  );

  void audit.log({
    actor,
    action: 'UPDATE',
    collection: COLLECTIONS.eventRegistrations,
    documentId: registration.id,
    summary: `Confirmed ${registration.userName}'s booking for "${registration.eventTitle}"`,
  });
}

/**
 * Cancels a booking and returns the seats.
 *
 * The booking is marked cancelled rather than deleted: an admin reconciling
 * payments needs to see that somebody booked and pulled out, which a deleted
 * row cannot tell them.
 */
export async function cancel(
  registration: EventRegistration,
  actor: AppUser,
  /**
   * Money handed back as part of the cancellation, if any.
   *
   * IN THE SAME WRITE AS THE CANCELLATION, and it has to be: the rules refuse
   * every later change to a cancelled booking, on purpose, so a refund
   * recorded afterwards would be rejected and the event would keep reporting
   * income for a seat nobody used. Undefined means no money changes hands —
   * a booking nobody had paid for, or one the centre is not refunding.
   */
  refund?: number
): Promise<void> {
  const eventRef = doc(db, COLLECTIONS.calendarEvents, registration.eventId);
  const bookingRef = doc(db, COLLECTIONS.eventRegistrations, registration.id);
  /**
   * Set inside the transaction, from the document as it really is.
   *
   * It used to be clamped against the copy the screen was holding, which can
   * be minutes old. An organiser who corrected a payment to zero and then
   * cancelled had 120 refunded against a booking showing nothing received —
   * leaving the event reporting MINUS 120 of income, money that had gone out
   * without ever having come in.
   */
  let given = 0;

  await runTransaction(db, async (tx) => {
    const fresh = await tx.get(eventRef);
    const booking = await tx.get(bookingRef);
    if (!booking.exists()) return;
    const live = booking.data() as EventRegistration;
    const before = live.status;
    if (before === 'cancelled') return;

    // Against the document, not the screen's copy of it.
    given = Math.max(0, Math.min(Number(refund) || 0, receivedOn(live)));

    tx.update(bookingRef, {
      status: 'cancelled',
      updatedAt: serverTimestamp(),
      ...(given > 0 ? { refundedAmount: given, refundedAt: serverTimestamp() } : {}),
    });

    /*
     * Every booking that was HOLDING seats gives them back.
     *
     * This used to release them only from `confirmed`, which was true when
     * confirming was the step that took them. It is not any more: approval
     * takes the seats and leaves the booking at `awaitingPayment` until the
     * money arrives. So a booking approved and then cancelled kept its seats
     * for ever — an event filling up with places nobody holds, and a "places
     * left" that only ever falls. A pending request still releases nothing,
     * because it was never given anything.
     *
     * The seat count comes from the fresh event read, and the seat NUMBER
     * from the booking as it stands, not from the copy passed in.
     */
    const heldSeats = before === 'confirmed' || before === 'awaitingPayment';
    if (fresh.exists() && heldSeats) {
      const current = fresh.data() as CalendarEvent;
      const taken = current.registeredCount ?? 0;
      // Clamped at zero: a count that has drifted must not be driven negative
      // by a cancellation, which would then let the event oversell.
      tx.update(eventRef, {
        registeredCount: Math.max(0, taken - (Number(live.seats) || 0)),
        // The coach gives its places back in the same write. A cancelled
        // family left occupying six seats on Bus A is six people who are
        // then told the bus is full.
        ...(live.bus
          ? { busLoad: releaseBus(current.busLoad, live.bus, Number(live.seats) || 0) }
          : {}),
      });
    }
    // The booking keeps no coach: it is not travelling.
    if (live.bus) tx.update(bookingRef, { bus: null });
  });
  forgetBookings();
  await refreshPublicTicket(registration.id);

  // Only when somebody else cancelled it. A person who cancels their own
  // booking does not need to be told they did.
  if (actor.uid !== registration.userId) {
    void notify(
      registration,
      actor,
      'Booking cancelled',
      given > 0
        ? `Your booking for "${registration.eventTitle}" has been cancelled and ${given} ${registration.currency} is being refunded.`
        : `Your booking for "${registration.eventTitle}" has been cancelled by the organisers.`
    );
  }

  void audit.log({
    actor,
    action: 'UPDATE',
    collection: COLLECTIONS.eventRegistrations,
    documentId: registration.id,
    summary:
      given > 0
        ? `Cancelled ${registration.userName}'s booking for "${registration.eventTitle}" and refunded ${given} ${registration.currency}`
        : `Cancelled ${registration.userName}'s booking for "${registration.eventTitle}"`,
  });
}

/**
 * Declines a pending request.
 *
 * Distinct from cancelling. Nothing is released, because a waitlisted request
 * was never holding anything — this is an answer, and the person is told they
 * have one so they are not left watching a list forever.
 */
export async function rejectBooking(
  registration: EventRegistration,
  actor: AppUser,
  reason?: string
): Promise<void> {
  if (registration.status === 'confirmed') {
    // Taking a place back is a cancellation, and it has to release the seat.
    // Routing it through here would leave the count holding a seat nobody has.
    throw new AppError('event.cannotRejectConfirmed', 'failed-precondition');
  }

  await updateDocById<EventRegistration>(COLLECTIONS.eventRegistrations, registration.id, {
    status: 'rejected',
    rejectedAt: serverTimestamp(),
    rejectedBy: actor.uid,
    rejectionReason: reason?.trim() || null,
  });

  void notify(
    registration,
    actor,
    'Booking not accepted',
    reason?.trim()
      ? `Your request for "${registration.eventTitle}" was not accepted: ${reason.trim()}`
      : `Your request for "${registration.eventTitle}" was not accepted. The event may be full.`
  );

  void audit.log({
    actor,
    action: 'UPDATE',
    collection: COLLECTIONS.eventRegistrations,
    documentId: registration.id,
    summary: `Rejected ${registration.userName}'s request for "${registration.eventTitle}"`,
  });
}

/** Tells the booker what just happened to their booking. Never throws. */
async function notify(
  registration: EventRegistration,
  actor: AppUser,
  title: string,
  message: string
): Promise<void> {
  try {
    const notifications = await import('./notificationService');
    await notifications.send(
      {
        title,
        message,
        category: 'event_reminder',
        targetRole: 'user',
        userId: registration.userId,
      },
      actor
    );
  } catch {
    // Swallowed on purpose — see the call sites.
  }
}

/**
 * Where a scanned ticket leads.
 *
 * The origin is taken from the page the ticket was opened on, so a ticket
 * shown from the live site links to the live site and one shown from a test
 * build links to that. Native has no such page, and falls back to the address
 * the app is published at.
 */
export function ticketUrl(code: string): string {
  const origin =
    typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : PUBLIC_SITE_URL;
  return `${origin}/ticket/${code}`;
}

/** "Mohamed Rifan" -> "Mohamed R." Enough to match a face, not a directory. */
function holderName(fullName: string): string {
  const parts = String(fullName ?? '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '';
  if (parts.length === 1) return parts[0];
  return `${parts[0]} ${parts[parts.length - 1][0].toUpperCase()}.`;
}

/**
 * Publishes the thin copy a scan reads, and keeps it true.
 *
 * Called after every change that alters what the door should be told:
 * booking, confirming, cancelling, declining, and marking paid. Best effort -
 * a booking that saved but whose public copy did not is a ticket that still
 * works at the door by its printed code, and rolling the booking back over it
 * would be the worse outcome by a wide margin.
 */
/**
 * Re-copy every ticket of one event.
 *
 * A public ticket is a COPY — it has to be, since the person scanning it is
 * not signed in and cannot be allowed to read the event or the booking. The
 * copy is written when the booking changes, and nothing rewrote it when the
 * EVENT changed. So moving a gathering to a new date left every ticket
 * already issued showing the old one, while tickets issued after the change
 * showed the new one: the same event, and the tickets disagreed about when it
 * was. Whoever had looked at their ticket first would turn up on the wrong
 * day, and nothing on the ticket would tell them.
 *
 * Called when an event's date, time, place or name changes. One read and one
 * write per booking, and only when one of those fields actually moved.
 */
export async function resyncPublicTickets(eventId: string): Promise<number> {
  const page = await listRegistrations({ eventId, pageSize: 500 });
  for (const row of page.items) await syncPublicTicket(row);
  return page.items.length;
}

export async function syncPublicTicket(
  registration: EventRegistration,
  /**
   * The event, when the caller already has it.
   *
   * Confirming a booking reads the event inside its transaction and then used
   * to read it straight back out again here, and the booking with it, to
   * rewrite a document it had everything for. Three round trips to Jeddah and
   * back for one write, with the organiser's button held down for all of
   * them. A caller holding the event passes it; everyone else pays for the
   * read as before.
   */
  known?: CalendarEvent | null
): Promise<void> {
  const event =
    known ??
    (await getById<CalendarEvent>(COLLECTIONS.calendarEvents, registration.eventId).catch(
      () => null
    ));

  await setDocById(
    COLLECTIONS.publicTickets,
    ticketCode(registration.id),
    {
      code: ticketCode(registration.id),
      registrationId: registration.id,
      // Live where it can be. The title on the booking is frozen at the
      // moment it was made, so an event renamed afterwards left its tickets
      // announcing the old name to whoever scanned them.
      eventTitle: event?.title ?? registration.eventTitle,
      date: event?.date ?? null,
      startTime: event?.startTime ?? null,
      venue: event?.venue ?? event?.location ?? null,
      holder: holderName(registration.userName),
      serial: registration.serial ?? null,
      seats: registration.seats,
      status: registration.status,
      paid: registration.paid === true,
      // For the steward at the coach door, who has the ticket in front of
      // them and no account to read it with.
      bus: registration.bus ?? null,
    },
    { actorId: registration.userId }
  ).catch((error: unknown) => {
    console.warn('[WeeklyClass] booking saved, but its public ticket did not:', error);
  });
}

/** Re-reads a booking and republishes its public copy. */
async function refreshPublicTicket(registrationId: string): Promise<void> {
  const row = await getById<EventRegistration>(
    COLLECTIONS.eventRegistrations,
    registrationId
  ).catch(() => null);
  if (row) await syncPublicTicket(row);
}

/** What a scanned ticket shows. Readable by anybody holding the code. */
export function publicTicket(code: string): Promise<PublicTicket | null> {
  return getById<PublicTicket>(COLLECTIONS.publicTickets, String(code ?? '').toUpperCase());
}

/** Marks a booking as paid. Admin bookkeeping, not a payment gateway. */
/*
 * A booking's money is worked out in `@/utils/bookingMoney`, and re-exported
 * here so every existing caller keeps one import. It lives there because the
 * accounts need the same arithmetic, and neither service should have to load
 * the other to get it.
 */
export { receivedOn, refundedOn, netReceivedOn, outstandingOn, paymentStateOf };
export type { PaymentState };

/**
 * Records money received against a booking — all of it, or part.
 *
 * THE TICKET WAITS FOR THE WHOLE AMOUNT. A deposit is real money and is
 * recorded as such, but it does not open the door: the booking stays waiting
 * until the balance is in, and only then is the ticket issued and the person
 * told. Recording a part payment against a booking that had been settled in
 * full takes the ticket back out of use, which is what reversing a payment
 * means.
 *
 * A booking that was never approved is left where it is: paying does not jump
 * the queue, and a cancelled or declined one is not revived by it.
 */
export async function setPaidAmount(
  registration: EventRegistration,
  amount: number,
  actor: AppUser,
  /**
   * Whether this payment settles the booking, when the figures cannot say.
   *
   * Only `setPaid` passes it, and only for a booking with no amount on it.
   * Everything else leaves it undefined and the arithmetic decides, exactly
   * as before.
   */
  settledOverride?: boolean
): Promise<void> {
  const total = Number(registration.amount) || 0;
  // Clamped to the booking: an organiser mistyping 5000 for 500 should not
  // leave the event showing income it never took.
  const received = Math.max(0, Math.min(Number(amount) || 0, total));
  /*
   * With no figure on the booking there is no arithmetic to do, so this
   * cannot decide it: `settled` is passed in by the caller instead.
   *
   * It matters because an event whose contribution is agreed face to face
   * books everybody at zero. Mark paid there used to compute "received > 0",
   * which a zero can never satisfy — so the button recorded a payment, said
   * the ticket was ready, and left the booking exactly where it was.
   */
  const settled = settledOverride ?? (total > 0 ? received >= total : received > 0);

  const next: Partial<EventRegistration> = {
    paidAmount: received,
    paid: settled,
    // Dated at the moment it is recorded, since that is the only moment that
    // knows it. Cleared when a payment is reversed to nothing.
    paidAt: received > 0 ? new Date() : null,
  };

  if (settled && registration.status === 'awaitingPayment') {
    next.status = 'confirmed';
    next.confirmedAt = new Date();
    next.confirmedBy = actor.uid;
  } else if (!settled && registration.status === 'confirmed') {
    next.status = 'awaitingPayment';
  }

  await updateDocById<EventRegistration>(COLLECTIONS.eventRegistrations, registration.id, next);
  forgetBookings();
  await refreshPublicTicket(registration.id);

  if (next.status === 'confirmed') {
    void notify(
      registration,
      actor,
      'Ticket ready',
      `${
        received > 0 ? `Payment received` : `Contribution received`
      } for "${registration.eventTitle}". Your ticket ${ticketCode(
        registration.id
      )} is ready - show its QR code at the entrance.`
    ).catch(() => undefined);
  } else if (received > 0 && !settled) {
    // Told, and told what is left. A person who paid a deposit and hears
    // nothing assumes they are done.
    void notify(
      registration,
      actor,
      'Part payment received',
      `${received} ${registration.currency} received for "${registration.eventTitle}". ${
        total - received
      } ${registration.currency} is still to pay, and the ticket follows once it is settled.`
    ).catch(() => undefined);
  }

  void audit.log({
    actor,
    action: 'UPDATE',
    collection: COLLECTIONS.eventRegistrations,
    documentId: registration.id,
    summary:
      total > 0
        ? `Recorded ${received} of ${total} ${registration.currency} on ${registration.userName}'s booking`
        : `Marked ${registration.userName}'s booking ${settled ? 'settled' : 'unsettled'}`,
  });
}

/**
 * The old yes/no call, kept so nothing that used it has to change.
 *
 * Paid means the whole amount, unpaid means nothing received — which is
 * exactly what this function has always meant.
 */
export function setPaid(
  registration: EventRegistration,
  paid: boolean,
  actor: AppUser
): Promise<void> {
  const total = Number(registration.amount) || 0;
  // A booking with no figure: "paid" is the organiser's word that the family
  // has given what was agreed, not a sum. Nothing can be worked out from the
  // numbers here, so the answer is stated rather than computed.
  if (total <= 0) return setPaidAmount(registration, 0, actor, paid);
  return setPaidAmount(registration, paid ? total : 0, actor);
}

/**
 * Corrects a booking: who is coming, what band they are in, the reference.
 *
 * ADMIN ONLY, matching the rule. The alternative was deleting the booking and
 * asking the person to make it again, which throws away the payment record
 * and the ticket to fix a misspelt name.
 *
 * REPRICED FROM THE EVENT, not from what the screen believes. A party of five
 * becoming four pays four people's prices at the event's CURRENT bands, worked
 * out here the same way `book()` works them out, so an organiser cannot set a
 * price by typing one and the two paths cannot drift apart.
 *
 * The seat count moves by the difference, and only when this booking is
 * actually holding seats. Growing a booking is checked against capacity for
 * the same reason booking is: the hall does not get bigger because the edit
 * came from an admin.
 */
/**
 * A booking's party, split into the booker's own place and everybody else's.
 *
 * THE BOOKER IS NO LONGER ALWAYS THE FIRST PARTICIPANT. They were, for as long
 * as their place could not be given up; the edit form read `participants[0]`
 * as theirs and `slice(1)` as the family. Once a father who cannot come can be
 * taken off his own booking, the first entry is his wife - and that reading
 * silently drops her the next time anybody opens the form.
 *
 * So the place is found by NAME rather than by position, against the name on
 * the booking itself. Two people on one booking sharing a name is possible and
 * costs nothing: the first is taken, which is the one that was the booker's by
 * the old invariant anyway.
 *
 * A booking from before participants were recorded has no names to match, and
 * its seats belong to somebody: the booker is reported as taking a place, which
 * is what the form showed before any of this existed.
 */
export function splitParty(registration: EventRegistration): {
  booker: { name: string; gender: Gender; ageGroup: AgeGroup; attending: boolean };
  family: { name: string; gender: Gender; ageGroup: AgeGroup }[];
} {
  const key = (value: string): string => value.trim().replace(/\s+/g, ' ').toLowerCase();
  const party = registration.participants ?? [];
  const mine = party.findIndex((person) => key(person.name) === key(registration.userName));
  const place = mine >= 0 ? party[mine] : null;

  return {
    booker: {
      name: registration.userName,
      gender: place?.gender ?? 'male',
      ageGroup: place?.ageGroup ?? 'adult',
      attending: place != null || party.length === 0,
    },
    family: party
      .filter((_, index) => index !== mine)
      .map((person) => ({
        name: person.name,
        gender: person.gender,
        ageGroup: person.ageGroup,
      })),
  };
}

export async function updateBooking(
  registration: EventRegistration,
  party: { name: string; gender: Gender; ageGroup: AgeGroup; idNumber?: string }[],
  reference: string,
  actor: AppUser
): Promise<void> {
  const named = party.filter((p) => p.name.trim().length > 0);
  if (named.length === 0) throw new AppError('event.nobodyNamed', 'failed-precondition');

  const eventRef = doc(db, COLLECTIONS.calendarEvents, registration.eventId);
  const bookingRef = doc(db, COLLECTIONS.eventRegistrations, registration.id);

  await runTransaction(db, async (tx) => {
    const eventSnap = await tx.get(eventRef);
    const bookingSnap = await tx.get(bookingRef);
    if (!eventSnap.exists() || !bookingSnap.exists()) {
      throw new AppError('errors.notFound', 'not-found');
    }

    const event = eventSnap.data() as CalendarEvent;
    const live = bookingSnap.data() as EventRegistration;
    if (live.status === 'cancelled') {
      throw new AppError('event.cannotEditCancelled', 'failed-precondition');
    }

    const settings = event.registration;
    if (!settings) throw new AppError('event.notBookable', 'failed-precondition');

    const participants: EventParticipant[] = named.map((p) => ({
      name: p.name.trim(),
      gender: p.gender,
      ageGroup: p.ageGroup,
      price: priceFor(settings, p.ageGroup),
    }));
    const amount = participants.reduce((sum, p) => sum + p.price, 0);

    // Holding seats, so a change in party size changes the event's count.
    const holds = live.status === 'confirmed' || live.status === 'awaitingPayment';
    const delta = participants.length - (Number(live.seats) || 0);
    const taken = event.registeredCount ?? 0;
    const capacity = settings.capacity ?? null;

    if (holds && delta > 0 && capacity != null && taken + delta > capacity) {
      throw new AppError('event.notEnoughSeats', 'failed-precondition');
    }

    /*
     * The coach, re-checked against the party's new size.
     *
     * A party that grew may no longer fit where it was sitting, and one that
     * shrank has places to give back. Both are settled by taking this
     * booking off its coach first and then seating it again, preferring the
     * coach it was already on - a family told "Bus B" last week should not
     * be moved because they dropped one place.
     */
    const freed = releaseBus(event.busLoad, live.bus, Number(live.seats) || 0);
    const bus = holds
      ? allocateBus(settings, freed, participants.length, live.bus)
      : null;

    tx.update(bookingRef, {
      participants,
      seats: participants.length,
      amount,
      reference: reference.trim() || null,
      bus,
      updatedAt: serverTimestamp(),
    });

    const movedCoach = holds && (bus !== live.bus || delta !== 0);
    if ((holds && delta !== 0) || movedCoach) {
      tx.update(eventRef, {
        ...(holds && delta !== 0 ? { registeredCount: Math.max(0, taken + delta) } : {}),
        ...(movedCoach ? { busLoad: occupyBus(freed, bus, participants.length) } : {}),
      });
    }

    /*
     * The ID numbers are rewritten wholesale, or cleared.
     *
     * Wholesale because the party itself was rewritten wholesale: a name
     * removed must not leave its number behind attached to nobody. Cleared
     * when the event no longer asks or nothing was given, which is how a
     * number typed in by mistake is taken back out.
     */
    const idRef = doc(db, COLLECTIONS.bookingIdNumbers, registration.id);
    const idEntries = settings.participantIdLabel
      ? named
          .map((p) => ({ name: p.name.trim(), idNumber: String(p.idNumber ?? '').trim() }))
          .filter((entry) => entry.idNumber.length > 0)
      : [];
    if (idEntries.length > 0) {
      tx.set(idRef, {
        registrationId: registration.id,
        eventId: registration.eventId,
        userId: live.userId,
        entries: idEntries,
        deleted: false,
        updatedAt: serverTimestamp(),
      }, { merge: true });
    } else {
      tx.delete(idRef);
    }
  });

  forgetBookings();
  forgetCollection(COLLECTIONS.calendarEvents);
  // The public copy carries the seat count a steward reads at the door.
  await refreshPublicTicket(registration.id);

  void audit.log({
    actor,
    action: 'UPDATE',
    collection: COLLECTIONS.eventRegistrations,
    documentId: registration.id,
    summary: `Edited ${registration.userName}'s booking for "${registration.eventTitle}" (${named.length} place(s))`,
  });
}

/**
 * Moves one party to another coach, by hand.
 *
 * Automatic allocation fills the buses in order, which is right for nearly
 * everybody and wrong for the cases an organiser can see and a rule cannot:
 * a grandmother who should travel with her daughter's family, two parties
 * who asked to be together, a coach being kept for people boarding late.
 *
 * REFUSED WHEN THE COACH CANNOT TAKE THEM. An organiser who wants fifty-nine
 * people on a fifty-eight-seat bus is not expressing a preference, they are
 * making a mistake that is only discovered at the roadside. Raising the
 * seats per coach is the deliberate version of that, with a number attached.
 *
 * Passing null takes them off every coach, which is how somebody travelling
 * by their own car is recorded.
 */
export async function moveToBus(
  registration: EventRegistration,
  bus: string | null,
  actor: AppUser
): Promise<void> {
  const eventRef = doc(db, COLLECTIONS.calendarEvents, registration.eventId);
  const bookingRef = doc(db, COLLECTIONS.eventRegistrations, registration.id);

  await runTransaction(db, async (tx) => {
    const eventSnap = await tx.get(eventRef);
    const bookingSnap = await tx.get(bookingRef);
    if (!eventSnap.exists() || !bookingSnap.exists()) {
      throw new AppError('errors.notFound', 'not-found');
    }

    const event = eventSnap.data() as CalendarEvent;
    const live = bookingSnap.data() as EventRegistration;
    const seats = Number(live.seats) || 0;
    if (bus === (live.bus ?? null)) return;

    // Off the old coach first, so a move within the same event cannot count
    // this party on two buses at once.
    const freed = releaseBus(event.busLoad, live.bus, seats);

    if (bus) {
      const buses = busesOf(event.registration);
      if (!buses.includes(bus)) throw new AppError('errors.notFound', 'not-found');
      const room = busSeatsOf(event.registration) - (Number(freed[bus]) || 0);
      if (seats > room) throw new AppError('event.notEnoughSeats', 'failed-precondition');
    }

    tx.update(bookingRef, { bus, updatedAt: serverTimestamp() });
    tx.update(eventRef, { busLoad: occupyBus(freed, bus, seats) });
  });

  forgetBookings();
  forgetCollection(COLLECTIONS.calendarEvents);
  await refreshPublicTicket(registration.id);

  void audit.log({
    actor,
    action: 'UPDATE',
    collection: COLLECTIONS.eventRegistrations,
    documentId: registration.id,
    summary: bus
      ? `Moved ${registration.userName}'s party to ${bus} for "${registration.eventTitle}"`
      : `Took ${registration.userName}'s party off the coaches for "${registration.eventTitle}"`,
  });
}

/**
 * The ID numbers given for one booking.
 *
 * Read on demand, one booking at a time, and never listed. The rules refuse
 * a query here at all - there is no `allow list` - so a screen wanting every
 * family's numbers at once cannot have them, which is the point. An admin
 * opening one booking is a deliberate act about one family.
 *
 * Null when the event asks for no numbers, when the family gave none, or
 * when the reader is not entitled to them. The caller cannot tell those
 * apart and does not need to: in all three the answer is that there is
 * nothing to show.
 */
export function idNumbersFor(registrationId: string): Promise<BookingIdNumbers | null> {
  return getById<BookingIdNumbers>(COLLECTIONS.bookingIdNumbers, registrationId).catch(
    () => null
  );
}

/**
 * Removes ONE booking, for good.
 *
 * Admin only, like the bulk version, and offered for every status — a
 * cancelled booking has no other button on its row, so without this the only
 * way to clear one was to delete every booking on the event.
 *
 * Releases the seats if that booking was still holding them, which a
 * cancelled one is not: cancelling gave them back already, and taking them
 * off twice would let the event oversell.
 */
export async function deleteBooking(
  registration: EventRegistration,
  actor: AppUser
): Promise<void> {
  // The public copy first — a copy outliving its booking is a QR code that
  // still opens the door.
  await deleteDoc(doc(db, COLLECTIONS.publicTickets, ticketCode(registration.id))).catch(
    () => undefined
  );
  // And the ID numbers. Government ID numbers outliving the booking they
  // were given for are numbers nobody decided to keep.
  await deleteDoc(doc(db, COLLECTIONS.bookingIdNumbers, registration.id)).catch(
    () => undefined
  );
  await deleteDoc(doc(db, COLLECTIONS.eventRegistrations, registration.id));

  if (registration.status === 'confirmed' || registration.status === 'awaitingPayment') {
    const event = await getById<CalendarEvent>(COLLECTIONS.calendarEvents, registration.eventId);
    if (event) {
      await updateDocById<CalendarEvent>(COLLECTIONS.calendarEvents, registration.eventId, {
        registeredCount: Math.max(0, (event.registeredCount ?? 0) - (registration.seats || 0)),
        // The coach gets its places back too, or the next family is told a
        // bus is full on behalf of somebody who no longer exists.
        ...(registration.bus
          ? { busLoad: releaseBus(event.busLoad, registration.bus, registration.seats || 0) }
          : {}),
      } as Partial<CalendarEvent>);
    }
  }

  forgetBookings();
  forgetCollection(COLLECTIONS.calendarEvents);

  void audit.log({
    actor,
    action: 'DELETE',
    collection: COLLECTIONS.eventRegistrations,
    documentId: registration.id,
    summary: `Deleted ${registration.userName}'s booking for "${registration.eventTitle}"`,
  });
}

/**
 * Removes every booking for one event, for good.
 *
 * ADMIN ONLY, and the security rules agree: `allow delete: if isAdmin()`. This
 * is the one genuinely destructive action in the booking screens, and it is a
 * HARD delete rather than the soft one used everywhere else — partly because
 * the rules refuse to update a cancelled booking at all, so a soft delete
 * could not touch those, and partly because the thing it exists for is
 * clearing test bookings off a real event, where a row that is merely hidden
 * is not actually gone.
 *
 * WHAT IT TAKES WITH IT, deliberately:
 *   - the public ticket copies, because those are what a scanned QR reads. A
 *     deleted booking whose public copy survived would go on admitting people
 *     at the door, which is the worst possible leftover.
 *   - the event's seat count, reset to zero, since every seat those bookings
 *     held has just been given back.
 *
 * WHAT IT DESTROYS, which is why the screen asks twice: the record of money
 * received. An event's accounts read the bookings, so deleting them erases
 * what attendees paid. On an event with real payments that is a decision for
 * the person who took the money, not a tidy-up.
 */
export async function deleteAllForEvent(
  event: CalendarEvent,
  actor: AppUser
): Promise<number> {
  // Soft-deleted ones included: "all" has to mean all, or a second press
  // would find rows the first one left behind.
  const page = await listPage<EventRegistration>(COLLECTIONS.eventRegistrations, {
    filters: [['eventId', '==', event.id]],
    excludeDeleted: false,
    orderByField: 'createdAt',
    pageSize: 500,
  });

  for (const row of page.items) {
    // The copy first. If the run stops half way, a booking without its public
    // copy is a ticket that stops working — the safe direction — while a
    // public copy without its booking is one that still opens the door.
    await deleteDoc(doc(db, COLLECTIONS.publicTickets, ticketCode(row.id))).catch(
      () => undefined
    );
    await deleteDoc(doc(db, COLLECTIONS.bookingIdNumbers, row.id)).catch(() => undefined);
    await deleteDoc(doc(db, COLLECTIONS.eventRegistrations, row.id));
  }

  if (page.items.length > 0) {
    await updateDocById<CalendarEvent>(COLLECTIONS.calendarEvents, event.id, {
      registeredCount: 0,
      // Every coach empties with them. Loads left behind would have the
      // first family of the next intake told Bus A is full.
      busLoad: {},
    } as Partial<CalendarEvent>);
  }

  forgetBookings();
  forgetCollection(COLLECTIONS.calendarEvents);

  void audit.log({
    actor,
    action: 'DELETE',
    collection: COLLECTIONS.eventRegistrations,
    documentId: event.id,
    summary: `Deleted all ${page.items.length} booking(s) for "${event.title}"`,
  });

  return page.items.length;
}

/**
 * The bookings as CSV, for Excel.
 *
 * CSV rather than a real .xlsx because Excel opens it natively and it needs no
 * library — a spreadsheet writer would add a megabyte to the bundle to produce
 * a file that opens the same way.
 */
export function toCsv(
  rows: EventRegistration[],
  /**
   * Which rows must leave their figures behind.
   *
   * A predicate rather than a flag because this sheet is also produced across
   * every event at once, where one event may keep its contribution private
   * and the next may not. Where EVERY row is private the columns go entirely;
   * where only some are, the columns stay and those cells are left empty, so
   * one sheet still has one shape.
   */
  hideAmountFor?: (row: EventRegistration) => boolean
): string {
  const hidden = (row: EventRegistration) => hideAmountFor?.(row) === true;
  const hideAll = rows.length > 0 && rows.every(hidden);

  // One row per PERSON, not per booking. An organiser printing a list at the
  // door needs every name; a row saying "Rifan, 4 seats" makes them ask who the
  // other three are.
  const header = [
    // Ticket and event lead, because this sheet is now also produced across
    // every event at once, where "which event is this row" is the first
    // question a reader has.
    // The registration number leads: it is the column a sheet gets sorted by,
    // and the one an organiser reads out. Empty for bookings made before
    // numbering existed.
    'No.',
    'Ticket',
    'Event',
    'Booked by',
    'Mobile',
    'Email',
    'Reference',
    'Participant',
    'Gender',
    'Age group',
    // Against every name rather than the first of a family. This is the
    // sheet somebody stands at a coach door with, ticking people aboard one
    // at a time, and a blank beside a child's name is a question they have
    // to look up the page to answer.
    'Bus',
    ...(hideAll
      ? []
      : [
          'Price',
          'Currency',
          // Three columns where there was one. "Paid: No" was the same answer
          // for a family who had paid half and one who had paid nothing, and
          // said nothing at all about money handed back on a cancellation.
          'Payment',
          'Received',
          'Refunded',
          'Outstanding',
        ]),
    'Status',
    'Booked at',
  ];

  // Quote everything and double any inner quote. A name with a comma in it
  // would otherwise split into two columns and shift the whole row.
  const escape = (value: unknown): string =>
    `"${String(value ?? '').replace(/"/g, '""')}"`;

  const lines = rows.flatMap((row) => {
    // A booking made before participants were recorded has none; it still needs
    // a row, so it contributes one line naming the booker alone.
    const people: EventParticipant[] = row.participants?.length
      ? row.participants
      : [
          {
            name: row.userName,
            gender: 'male',
            ageGroup: 'adult',
            price: row.amount,
          },
        ];

    return people.map((person, index) =>
      [
        index === 0 ? (row.serial ?? '') : '',
        ticketCode(row.id),
        row.eventTitle,
        row.userName,
        // Contact details on the first line only, so a family reads as a block
        // rather than repeating the same number four times.
        index === 0 ? (row.userMobile ?? '') : '',
        index === 0 ? (row.userEmail ?? '') : '',
        index === 0 ? (row.reference ?? '') : '',
        person.name,
        person.gender,
        person.ageGroup,
        row.bus ?? '',
        ...(hideAll
          ? []
          : hidden(row)
            ? ['', '', '', '', '', '']
            : [
                person.price,
                row.currency,
                // On the first line of a booking only, so a family reads as a
                // block rather than repeating one payment against every name.
                index === 0 ? paymentStateOf(row) : '',
                index === 0 ? receivedOn(row) : '',
                index === 0 ? refundedOn(row) || '' : '',
                index === 0 ? outstandingOn(row) : '',
              ]),
        index === 0 ? row.status : '',
        index === 0 ? toDateString(row.createdAt) : '',
      ]
        .map(escape)
        .join(',')
    );
  });

  // A BOM, so Excel reads the file as UTF-8 and Arabic and Tamil names survive
  // instead of arriving as mojibake.
  return '﻿' + [header.map(escape).join(','), ...lines].join('\r\n');
}

/**
 * The sheet an organiser plans from: one line per booking, with the party
 * broken down by age band.
 *
 * A second sheet rather than a mode of the first, because the two answer
 * different questions. The attendee list answers "who is coming" and carries a
 * row per person; this answers "what is coming" - how many high chairs, how
 * many children's portions - and carries a row per booking. One sheet doing
 * both would need a column that is sometimes a name and sometimes a count.
 *
 * WHY HTML RATHER THAN A REAL .xlsx: Excel and Google Sheets both open an HTML
 * table as a formatted sheet, and producing one costs nothing. A true .xlsx
 * would mean carrying a 400-900 KB library in an app that is already slow to
 * start, for the sake of one report. The price is Excel's notice that the
 * format differs from the extension - one click - after which what opens is a
 * correct, formatted sheet.
 */
export function toSummarySheet(
  rows: EventRegistration[],
  event?: CalendarEvent | null,
  /**
   * Whether the figures appear.
   *
   * Defaults to leaving them out, which is the safe direction: a caller that
   * forgets to pass it produces a sheet with no money on it, rather than one
   * that hands somebody helping at the door every family's balance. The
   * bookings screen passes the organiser's own admin flag.
   */
  showMoney = false
): string {
  const model = summaryModel(rows, event);
  const { lines, bandTotals, currency } = model;

  // The app's navy and orange, written out rather than imported: the theme
  // module pulls in react-native, which has no business in a service, and a
  // spreadsheet's palette does not have to track the app's.
  const NAVY = '#092F6B';
  const ORANGE = '#ED5B03';
  const SETTLED = '#1A7F4B';
  const MUTED = '#F0F3F8';
  const LINE = '#DFE5EF';

  const columns = showMoney ? 12 : 9;

  const th = (label: string, hint: string): string =>
    `<th style="background:${NAVY};color:#FFFFFF;border:1px solid ${NAVY};` +
    `padding:6px 8px;font-size:11pt;text-align:center;">${esc(label)}<br>` +
    `<span style="font-size:8pt;font-weight:normal;color:#C7D4EA;">${esc(hint)}</span></th>`;

  const body = lines
    .map((line, index) => {
      const fill = index % 2 ? MUTED : '#FFFFFF';
      const cell = (value: unknown, extra = ''): string =>
        `<td style="background:${fill};border:1px solid ${LINE};padding:5px 8px;` +
        `${extra}">${esc(value)}</td>`;
      // A zero is greyed rather than blanked: an empty cell reads as "not
      // counted", and a party with no infants is a fact worth stating.
      const count = (value: number): string =>
        cell(
          value,
          `text-align:center;mso-number-format:'0';${value === 0 ? `color:${LINE};` : ''}`
        );
      /**
       * What one booking owes.
       *
       * A balance of nothing is printed in green rather than left blank: an
       * empty cell is the one thing a reader chasing contributions must not
       * have to guess about, and "settled" and "never asked" look identical
       * when both are blank.
       */
      const figure = (value: number, extra: string): string =>
        `<td style="background:${fill};border:1px solid ${LINE};padding:5px 8px;` +
        `text-align:right;mso-number-format:'0.00';${extra}">${value}</td>`;

      return (
        '<tr>' +
        cell(line.no, `text-align:center;font-weight:bold;color:${NAVY};`) +
        cell(line.code, 'text-align:center;font-family:Consolas,monospace;letter-spacing:1px;') +
        cell(line.name) +
        // Stored as text, not as a number: Excel reads +966 56... as a sum and
        // a leading 0 as a typo, and either way the number stops being dialable.
        cell(line.contact, "mso-number-format:'\\@';") +
        AGE_GROUPS.map((band) => count(line.bands[band])).join('') +
        cell(line.seats, `text-align:center;font-weight:bold;color:${ORANGE};`) +
        (showMoney
          ? figure(line.due, '') +
            figure(line.paid, line.paid === 0 ? `color:${LINE};` : '') +
            figure(
              line.balance,
              `font-weight:bold;color:${line.balance > 0 ? ORANGE : SETTLED};`
            )
          : '') +
        '</tr>'
      );
    })
    .join('');

  const foot = (value: unknown, extra = ''): string =>
    `<td style="background:${NAVY};color:#FFFFFF;border:1px solid ${NAVY};` +
    `padding:7px 8px;text-align:center;font-weight:bold;${extra}">${esc(value)}</td>`;

  // The workbook block is what freezes the header row and names the tab;
  // Excel reads it, every other reader ignores it.
  const sheet =
    '<!--[if gte mso 9]><xml><x:ExcelWorkbook><x:ExcelWorksheets><x:ExcelWorksheet>' +
    '<x:Name>Registration Summary</x:Name><x:WorksheetOptions><x:FreezePanes/>' +
    '<x:FrozenNoSplit/><x:SplitHorizontal>5</x:SplitHorizontal>' +
    '<x:TopRowBottomPane>5</x:TopRowBottomPane><x:ActivePane>2</x:ActivePane>' +
    '</x:WorksheetOptions></x:ExcelWorksheet></x:ExcelWorksheets></x:ExcelWorkbook></xml><![endif]-->';

  const banner = (text: string, extra: string): string =>
    `<tr><td colspan="${columns}" style="${extra}">${esc(text)}</td></tr>`;

  // A BOM for the same reason the attendee list carries one: without it Excel
  // guesses the encoding and Tamil and Arabic names arrive as mojibake.
  return (
    '\ufeff<html xmlns:x="urn:schemas-microsoft-com:office:excel"><head>' +
    '<meta charset="utf-8">' +
    sheet +
    '</head><body><table cellspacing="0" cellpadding="0" ' +
    'style="border-collapse:collapse;font-family:Calibri,Arial,sans-serif;font-size:11pt;">' +
    '<col style="width:70px"><col style="width:85px"><col style="width:220px">' +
    '<col style="width:120px">' +
    '<col style="width:70px"><col style="width:70px"><col style="width:80px">' +
    '<col style="width:70px"><col style="width:70px">' +
    (showMoney
      ? '<col style="width:80px"><col style="width:80px"><col style="width:85px">'
      : '') +
    banner(
      model.title,
      `font-size:16pt;font-weight:bold;color:${NAVY};padding:10px 8px 2px;`
    ) +
    (model.subtitle
      ? banner(model.subtitle, 'font-size:10pt;color:#7A879F;padding:0 8px 2px;')
      : '') +
    banner(
      `Registration summary \u00b7 ${model.standing}`,
      'font-size:10pt;color:#7A879F;padding:0 8px 10px;'
    ) +
    `<tr><td colspan="${columns}" style="height:6px;"></td></tr>` +
    '<tr>' +
    th('No.', 'serial') +
    th('Ticket', 'code') +
    th('Main participant', 'booked by') +
    th('Contact', 'mobile') +
    AGE_GROUPS.map((band) => th(bandLabel(band), ageRangeShort(band))).join('') +
    th('Total', 'seats') +
    (showMoney
      ? th('Due', currency) + th('Paid', currency) + th('Balance', currency)
      : '') +
    '</tr>' +
    body +
    '<tr>' +
    foot('TOTAL') +
    foot('') +
    foot(`${lines.length} bookings`, 'text-align:left;') +
    foot('') +
    AGE_GROUPS.map((band) => foot(bandTotals[band])).join('') +
    foot(model.seats, `background:${ORANGE};border-color:${ORANGE};`) +
    (showMoney
      ? foot(model.due, "text-align:right;mso-number-format:'0.00';") +
        foot(model.paid, "text-align:right;mso-number-format:'0.00';") +
        foot(
          model.balance,
          `text-align:right;mso-number-format:'0.00';background:${ORANGE};border-color:${ORANGE};`
        )
      : '') +
    '</tr>' +
    // Credit is stated only where there is some, and only on the copy that
    // carries figures at all. A standing "Overpaid: 0" line teaches a reader
    // to stop reading it.
    (showMoney && model.credit > 0
      ? banner(
          `Overpaid ${money(model.credit)} ${currency} \u00b7 ${model.overpaid.join(', ')}` +
            ' \u00b7 more received than the booking now asks for',
          `font-size:10pt;color:${ORANGE};padding:8px;`
        )
      : '') +
    '</table></body></html>'
  );
}

/**
 * The same report, laid out for paper.
 *
 * It reads from `summaryModel` for exactly one reason: a PDF handed to a
 * committee and a spreadsheet opened by the organiser must never disagree
 * about what a family owes. Two renderers over one model can differ in how
 * they look and in nothing else.
 *
 * Landscape, because twelve columns across a portrait page leaves the names
 * broken over three lines. The heading repeats on every sheet (`thead` is a
 * table header group) and no row is split across a page break, so a reader
 * holding page four still knows which column is the balance.
 */
export function toPrintableReport(
  rows: EventRegistration[],
  event?: CalendarEvent | null,
  showMoney = false
): string {
  const model = summaryModel(rows, event);
  const { lines, bandTotals, currency } = model;

  const th = (label: string, hint: string, cls = ''): string =>
    `<th class="${cls}">${esc(label)}<span>${esc(hint)}</span></th>`;

  const body = lines
    .map(
      (line) =>
        '<tr>' +
        `<td class="no">${esc(line.no)}</td>` +
        `<td class="code">${esc(line.code)}</td>` +
        `<td>${esc(line.name)}</td>` +
        `<td class="tel">${esc(line.contact)}</td>` +
        AGE_GROUPS.map(
          (band) =>
            `<td class="n${line.bands[band] === 0 ? ' z' : ''}">${line.bands[band]}</td>`
        ).join('') +
        `<td class="seats">${line.seats}</td>` +
        (showMoney
          ? `<td class="m">${line.due}</td>` +
            `<td class="m${line.paid === 0 ? ' z' : ''}">${line.paid}</td>` +
            `<td class="m ${line.balance > 0 ? 'owing' : 'settled'}">${line.balance}</td>`
          : '') +
        '</tr>'
    )
    .join('');

  return (
    '<!DOCTYPE html><html><head><meta charset="utf-8">' +
    `<title>${esc(model.title)}</title><style>` +
    '@page{size:A4 landscape;margin:12mm}' +
    'body{font-family:Calibri,Segoe UI,Arial,sans-serif;font-size:10pt;color:#1A1A1A;margin:0}' +
    'h1{font-size:15pt;color:#092F6B;margin:0 0 3px;font-weight:700}' +
    'p.sub{font-size:9pt;color:#7A879F;margin:0 0 2px}' +
    'table{border-collapse:collapse;width:100%;margin-top:10px}' +
    // A table header group, so the heading reprints at the top of every sheet.
    'thead{display:table-header-group}' +
    'tr{break-inside:avoid;page-break-inside:avoid}' +
    'th{background:#092F6B;color:#FFF;border:1px solid #092F6B;padding:5px 6px;' +
    'font-size:9pt;text-align:center;font-weight:700}' +
    'th span{display:block;font-size:7pt;font-weight:400;color:#C7D4EA}' +
    'td{border:1px solid #DFE5EF;padding:4px 6px}' +
    'tbody tr:nth-child(even) td{background:#F0F3F8}' +
    'td.no{text-align:center;font-weight:700;color:#092F6B}' +
    'td.code{text-align:center;font-family:Consolas,monospace;letter-spacing:.5px}' +
    'td.tel{white-space:nowrap;font-variant-numeric:tabular-nums}' +
    'td.n,td.seats{text-align:center}' +
    'td.seats{font-weight:700;color:#ED5B03}' +
    'td.m{text-align:right;font-variant-numeric:tabular-nums}' +
    'td.z{color:#DFE5EF}' +
    'td.owing{font-weight:700;color:#ED5B03}' +
    'td.settled{font-weight:700;color:#1A7F4B}' +
    'tfoot td{background:#092F6B;color:#FFF;border:1px solid #092F6B;padding:6px;' +
    'font-weight:700;text-align:center}' +
    'tfoot td.name{text-align:left}' +
    'tfoot td.grand{background:#ED5B03;border-color:#ED5B03}' +
    'tfoot td.m{text-align:right}' +
    'p.credit{font-size:9pt;color:#ED5B03;margin:8px 0 0;font-weight:700}' +
    '</style></head><body>' +
    `<h1>${esc(model.title)}</h1>` +
    (model.subtitle ? `<p class="sub">${esc(model.subtitle)}</p>` : '') +
    `<p class="sub">Registration summary \u00b7 ${esc(model.standing)}</p>` +
    '<table><thead><tr>' +
    th('No.', 'serial') +
    th('Ticket', 'code') +
    th('Main participant', 'booked by') +
    th('Contact', 'mobile') +
    AGE_GROUPS.map((band) => th(bandLabel(band), ageRangeShort(band))).join('') +
    th('Total', 'seats') +
    (showMoney
      ? th('Due', currency) + th('Paid', currency) + th('Balance', currency)
      : '') +
    '</tr></thead><tbody>' +
    body +
    '</tbody><tfoot><tr>' +
    '<td>TOTAL</td><td></td>' +
    `<td class="name">${lines.length} bookings</td><td></td>` +
    AGE_GROUPS.map((band) => `<td>${bandTotals[band]}</td>`).join('') +
    `<td class="grand">${model.seats}</td>` +
    (showMoney
      ? `<td class="m">${model.due}</td><td class="m">${model.paid}</td>` +
        `<td class="m grand">${model.balance}</td>`
      : '') +
    '</tr></tfoot></table>' +
    // The same statement the spreadsheet makes, so a committee reading the
    // paper and an organiser reading the sheet are told about a credit by
    // the same words.
    (showMoney && model.credit > 0
      ? `<p class="credit">Overpaid ${money(model.credit)} ${esc(currency)} \u00b7 ` +
        `${esc(model.overpaid.join(', '))} \u00b7 ` +
        'more received than the booking now asks for</p>'
      : '') +
    '</body></html>'
  );
}

/** One line of the report, with everything either renderer needs. */
interface SummaryLine {
  no: string;
  code: string;
  name: string;
  contact: string;
  bands: Record<AgeGroup, number>;
  seats: number;
  due: number;
  paid: number;
  balance: number;
  /**
   * Received MORE than this booking now asks for.
   *
   * Its own figure rather than a negative balance, because the balance
   * column means "still to collect" and one family's credit must not net
   * off another family's debt in the total. It arises when a party shrinks
   * after paying - a place dropped because somebody cannot come - and
   * without a line of its own it is invisible: `outstandingOn` floors at
   * zero, so an overpaid booking reads exactly like a settled one.
   */
  credit: number;
}

/**
 * Everything both the spreadsheet and the printed report are built from.
 *
 * Shared rather than written twice, because the two are read side by side -
 * one on a laptop, one on paper at a committee table - and a report that
 * disagrees with itself about a balance is worse than having only one of them.
 */
function summaryModel(
  rows: EventRegistration[],
  event?: CalendarEvent | null
): {
  lines: SummaryLine[];
  bandTotals: Record<AgeGroup, number>;
  seats: number;
  due: number;
  paid: number;
  balance: number;
  credit: number;
  /** Each overpaid booking, named, or empty when none is. */
  overpaid: string[];
  currency: string;
  title: string;
  subtitle: string;
  standing: string;
} {
  // Numbered bookings in order, then any still without a number. A booking
  // made before numbering existed holds seats like any other, so leaving it
  // off would put the report's total at odds with the door's.
  const ordered = [...rows].sort(
    (a, b) =>
      (a.serial ?? Number.MAX_SAFE_INTEGER) - (b.serial ?? Number.MAX_SAFE_INTEGER)
  );

  const lines: SummaryLine[] = ordered.map((row) => {
    const bands: Record<AgeGroup, number> = {
      infant: 0,
      child: 0,
      teenage: 0,
      adult: 0,
    };
    // A booking from before participants were recorded has no ages to count.
    // Its seats are shown as adults rather than dropped, so the line still adds
    // up to the seats it holds.
    if (!row.participants?.length) bands.adult = row.seats;
    else for (const person of row.participants) bands[person.ageGroup] += 1;

    return {
      no: row.serial ? `#${row.serial}` : '-',
      code: ticketCode(row.id),
      // The first participant is the booker, so this names the person a
      // steward at the door would ask for.
      name: row.participants?.[0]?.name ?? row.userName,
      // Already formatted when the booking was made, so it reads here exactly
      // as it does on the booking itself.
      contact: row.userMobile ?? '',
      bands,
      seats: AGE_GROUPS.reduce((sum, band) => sum + bands[band], 0),
      // The figures come from bookingMoney rather than being worked out again
      // here, so a balance on this report is the same balance the bookings
      // screen and the accounts show. `amount` is read as stored, not
      // recomputed at today's prices: a family who booked under one rate is
      // not silently re-billed under the next.
      due: Number(row.amount) || 0,
      paid: receivedOn(row),
      balance: outstandingOn(row),
      credit: Math.max(0, receivedOn(row) - (Number(row.amount) || 0)),
    };
  });

  const bandTotals = lines.reduce<Record<AgeGroup, number>>(
    (sum, line) => {
      for (const band of AGE_GROUPS) sum[band] += line.bands[band];
      return sum;
    },
    { infant: 0, child: 0, teenage: 0, adult: 0 }
  );

  const when = event?.date ? formatDate(event.date) : '';
  const capacity = event?.registration?.capacity;
  const seats = lines.reduce((sum, line) => sum + line.seats, 0);

  return {
    lines,
    bandTotals,
    seats,
    due: lines.reduce((sum, line) => sum + line.due, 0),
    paid: lines.reduce((sum, line) => sum + line.paid, 0),
    balance: lines.reduce((sum, line) => sum + line.balance, 0),
    credit: lines.reduce((sum, line) => sum + line.credit, 0),
    // Named rather than counted. "35 overpaid somewhere" sends somebody
    // through fifty-two rows looking for it.
    overpaid: lines
      .filter((line) => line.credit > 0)
      .map((line) => `${line.no} ${line.name} (${money(line.credit)})`),
    currency: event?.registration?.currency ?? '',
    title: event?.title ?? 'Event',
    subtitle: [when, event?.startTime, event?.venue ?? event?.location]
      .filter(Boolean)
      .join(' \u00b7 '),
    standing: [
      `${lines.length} bookings`,
      `${seats} participants`,
      ...(capacity ? [`${capacity} seats capacity`] : []),
    ].join(' \u00b7 '),
  };
}

/** Markup-safe text for both renderers. */
function esc(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * An age band's name for the spreadsheet.
 *
 * English, like every other heading in both exports. The band's range is
 * printed beneath it as numerals, which read the same in all four languages,
 * so a reader who does not read the word still reads the band.
 */
function bandLabel(band: AgeGroup): string {
  const labels: Record<AgeGroup, string> = {
    infant: 'Infant',
    child: 'Child',
    teenage: 'Teenager',
    adult: 'Adult',
  };
  return labels[band];
}


function toDateString(value: unknown): string {
  const date =
    value && typeof (value as { toDate?: () => Date }).toDate === 'function'
      ? (value as { toDate: () => Date }).toDate()
      : value instanceof Date
        ? value
        : null;
  return date ? date.toISOString().slice(0, 16).replace('T', ' ') : '';
}
