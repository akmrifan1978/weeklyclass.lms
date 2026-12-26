import { collection, deleteDoc, doc, runTransaction, serverTimestamp } from 'firebase/firestore';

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
import { toHijri } from '@/utils/hijri';
import * as audit from './auditService';
import { DIAL_COUNTRIES, formatPhone } from '@/utils/phone';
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
    permitNumber?: string;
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
    const idEntries = travelPapers(settings, named);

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
 * Puts a visitor on the list who never booked - somebody at the door, or a
 * guest the centre invited - with no account and nothing to pay.
 *
 * SEPARATE FROM book() rather than a flag on it, because almost every
 * assumption book() rests on is untrue here. There is no signed-in person to
 * take a name from, no price to apply, no approval to wait for, and no
 * promo code to honour. Threading four conditionals through the booking path
 * would put the riskiest branch - the one that admits somebody free - inside
 * the function every ordinary booking also runs through.
 *
 * THE ID IS RANDOM, which is the one place this deliberately gives something
 * up. An ordinary booking derives its id from the event and the person, so a
 * double tap writes the same document twice instead of taking two seats. A
 * visitor has no account to derive anything from, and deriving it from their
 * name or number would collide for the husband and wife who share a phone -
 * a real case here, and a worse failure than the one it would prevent. The
 * screen guards the double tap instead.
 *
 * The booking carries the ADMIN's userId, which keeps one invariant true
 * across every branch of the security rules: a booking's userId is the
 * account that wrote it. `walkIn` is what marks it as somebody else's place,
 * and the personal bookings list filters on it so an organiser's own tickets
 * are not buried under thirty guests they signed in.
 */
export async function addWalkIn(
  event: CalendarEvent,
  party: {
    name: string;
    gender: EventParticipant['gender'];
    ageGroup: AgeGroup;
    idNumber?: string;
    permitNumber?: string;
  }[],
  mobile: string | null,
  admin: AppUser,
  reference?: string | null
): Promise<string> {
  const named = party.filter((p) => p.name.trim().length > 0);
  if (named.length < 1) throw new AppError('event.seatsRequired', 'invalid-argument');
  const seats = named.length;

  const registration = event.registration;
  if (!registration) throw new AppError('event.registrationClosed', 'failed-precondition');

  // A CLOSED event still takes a visitor. Registration closing is a message
  // to the public, not to the organiser standing at the door with somebody in
  // front of them - and closing it is exactly when walk-ins start arriving.

  const registrationId = doc(collection(db, COLLECTIONS.eventRegistrations)).id;
  const eventRef = doc(db, COLLECTIONS.calendarEvents, event.id);
  const bookingRef = doc(db, COLLECTIONS.eventRegistrations, registrationId);

  await runTransaction(db, async (tx) => {
    const fresh = await tx.get(eventRef);
    if (!fresh.exists()) throw new AppError('errors.notFound', 'not-found');

    const current = fresh.data() as CalendarEvent;
    const taken = current.registeredCount ?? 0;
    const capacity = current.registration?.capacity ?? null;

    // Checked here AND in the rules. An admin may be the authority on who
    // comes in, but a count that quietly passes its own capacity makes every
    // other reader's "places left" a lie - including the public page still
    // taking bookings. Raising the capacity is the honest way through, and it
    // takes one field.
    if (capacity != null && taken + seats > capacity) {
      throw new AppError('event.notEnoughSeats', 'failed-precondition');
    }

    const settings = current.registration!;
    // Priced at nothing, and SAID to be nothing on every line. The attendee
    // sheet prints per person, and a row showing 30 SAR under a booking that
    // owes nothing is a contradiction somebody has to settle at the door.
    const participants: EventParticipant[] = named.map((p) => ({
      name: p.name.trim(),
      gender: p.gender,
      ageGroup: p.ageGroup,
      price: 0,
    }));

    const serial = (current.registrationSerial ?? SERIAL_BASE) + 1;
    const bus = allocateBus(settings, current.busLoad, seats);
    const idEntries = travelPapers(settings, named);

    tx.set(bookingRef, {
      eventId: event.id,
      eventTitle: event.title,
      userId: admin.uid,
      userName: named[0].name.trim(),
      userMobile: mobile?.trim() || null,
      userEmail: null,
      participants,
      seats,
      amount: 0,
      currency: settings.currency ?? '',
      reference: reference?.trim() || null,
      serial,
      bus,
      promoCode: null,
      promoWaived: 0,
      // Marks the place as somebody else's, and is what the rules read to
      // allow an admin to write a booking that is not their own.
      walkIn: true,
      // Confirmed outright. The organiser is looking at them.
      status: 'confirmed',
      paid: false,
      confirmationEmailedAt: null,
      deleted: false,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
      createdBy: admin.uid,
    });

    tx.update(eventRef, {
      registrationSerial: serial,
      registeredCount: taken + seats,
      ...(bus ? { busLoad: occupyBus(current.busLoad, bus, seats) } : {}),
    });

    if (idEntries.length > 0) {
      tx.set(doc(db, COLLECTIONS.bookingIdNumbers, registrationId), {
        registrationId,
        eventId: event.id,
        userId: admin.uid,
        entries: idEntries,
        deleted: false,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
        createdBy: admin.uid,
      });
    }
  });

  forgetBookings();
  await refreshPublicTicket(registrationId);

  await audit
    .log({
      actor: admin,
      action: 'CREATE',
      collection: COLLECTIONS.eventRegistrations,
      documentId: registrationId,
      summary:
        `${admin.fullName} added visitor ${named[0].name.trim()} ` +
        `(${seats} place(s), free) to "${event.title}"`,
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
 * Takes an approval back, and puts the request where it was.
 *
 * WHY THIS EXISTS. Approving was a one-way door. The only way out of a
 * booking approved by mistake - the wrong row on a list of sixty, a name read
 * twice - was to cancel it, which ends the booking and makes the person apply
 * again. That is a heavy answer to a slip of the thumb, and it loses the
 * request: the serial, the party, the reference, the coach preference, all of
 * it gone so somebody can retype it.
 *
 * So this undoes exactly what `confirmBooking` did and nothing else. The
 * status goes back to `pending`, the seats go back to the event, the coach
 * gives back the places it was holding, and the stamps that say who approved
 * it and when are cleared - a booking that reads "approved by Rifan" while
 * sitting in the pending list is a worse lie than no record at all. The
 * booking itself is untouched: who is coming, what they owe, what number they
 * were given.
 *
 * WHAT IT REFUSES. A booking with money on it. Taking the approval back from
 * somebody whose contribution you have already accepted is not a correction,
 * it is a refund decision - which `cancel` asks about by name and this does
 * not ask about at all. The remedy is said in the message: reverse the
 * payment first, or cancel and refund. Two steps, each one reversible, each
 * one leaving its own line in the audit log.
 *
 * It is also the reason the figures stay honest. A pending request marked
 * paid is a state nothing else in the app knows how to read.
 */
export async function unapprove(
  registration: EventRegistration,
  actor: AppUser
): Promise<void> {
  if (registration.status !== 'confirmed' && registration.status !== 'awaitingPayment') {
    throw new AppError('event.notApproved', 'failed-precondition');
  }
  if (registration.paid === true || netReceivedOn(registration) > 0) {
    throw new AppError('event.unapprovePaid', 'failed-precondition');
  }

  const eventRef = doc(db, COLLECTIONS.calendarEvents, registration.eventId);
  const bookingRef = doc(db, COLLECTIONS.eventRegistrations, registration.id);

  await runTransaction(db, async (tx) => {
    const fresh = await tx.get(eventRef);
    const booking = await tx.get(bookingRef);
    if (!booking.exists()) return;
    const live = booking.data() as EventRegistration;

    /*
     * Both questions asked again, of the document rather than the screen.
     *
     * The list this button was pressed from may be minutes old, and in that
     * time the money may have arrived or somebody else may have cancelled the
     * booking outright. Releasing seats twice is how a count goes wrong in the
     * direction nobody notices until the hall is oversold.
     */
    if (live.status !== 'confirmed' && live.status !== 'awaitingPayment') return;
    if (live.paid === true || netReceivedOn(live) > 0) {
      throw new AppError('event.unapprovePaid', 'failed-precondition');
    }

    tx.update(bookingRef, {
      status: 'pending',
      // Not travelling: a request waiting on the organiser holds no coach,
      // which is the state `confirmBooking` allocates one out of.
      bus: null,
      confirmedAt: null,
      confirmedBy: null,
      // Re-queued, so approving again tells the person again.
      confirmationEmailedAt: null,
      updatedAt: serverTimestamp(),
    });

    if (fresh.exists()) {
      const current = fresh.data() as CalendarEvent;
      const taken = current.registeredCount ?? 0;
      tx.update(eventRef, {
        // Clamped at zero for the same reason cancelling clamps it: a count
        // that has already drifted must not be driven negative here and let
        // the event oversell afterwards.
        registeredCount: Math.max(0, taken - (Number(live.seats) || 0)),
        ...(live.bus
          ? { busLoad: releaseBus(current.busLoad, live.bus, Number(live.seats) || 0) }
          : {}),
      });
    }
  });
  forgetBookings();
  // The scan page reads its status from here, so the ticket stops being valid
  // at the door in the same breath.
  await refreshPublicTicket(registration.id);

  // They were told they were approved. Being told nothing now, and finding a
  // ticket that no longer scans, is the worse of the two messages.
  if (actor.uid !== registration.userId) {
    void notify(
      registration,
      actor,
      'Booking back with the organisers',
      `Your place at "${registration.eventTitle}" is being looked at again and is not approved ` +
        `at the moment. Nothing else about your booking has changed. Please contact the ` +
        `organisers if you were expecting it to be confirmed.`
    );
  }

  void audit.log({
    actor,
    action: 'UPDATE',
    collection: COLLECTIONS.eventRegistrations,
    documentId: registration.id,
    summary: `Undid the approval of ${registration.userName}'s booking for "${registration.eventTitle}"`,
  });
}

/**
 * The code a scan produced, or null when it was not one of ours.
 *
 * A ticket's QR carries a LINK, so a camera hands back the whole address and
 * the code is its last segment. A six-character code typed in by hand is
 * accepted on the same terms, because the code is printed under the QR for
 * exactly the night the camera will not read it.
 *
 * NOTHING IS GUESSED AT. The alphabet a code is built from has no 0, 1, O or
 * I in it, precisely so none of those four can be misread as another - which
 * also means a typed O is not a ticket, and there is no honest character to
 * turn it into. A code that is not one this app could have issued is refused
 * and the door is told so, rather than quietly becoming somebody else's
 * booking. Spacing and punctuation are dropped; letters and digits are not.
 */
export function codeFromScan(scanned: string): string | null {
  const text = String(scanned ?? '').trim();
  if (!text) return null;

  // A link: everything after the last slash, before any ?query or #hash.
  const tail = text.split(/[?#]/)[0].replace(/\/+$/, '').split('/').pop() ?? text;

  const code = tail.toUpperCase().replace(/[^A-Z0-9]/g, '');

  if (code.length !== 6) return null;
  // Every character must be one the generator can produce. A URL from
  // somewhere else that happens to end in six characters is not a ticket.
  for (const character of code) if (!CODE_ALPHABET.includes(character)) return null;
  return code;
}

/**
 * The booking a scanned code belongs to, found in a list already in hand.
 *
 * NO READ. The door sheet holds every booking for the event, and the code is
 * a function of the booking's id, so the match is arithmetic over a list that
 * is already in memory. At a door with two hundred people queueing, a scan
 * that costs a round trip to Jeddah is a scan that holds up the queue - and
 * one that fails when the hall's signal does.
 */
export function bookingForCode(
  rows: EventRegistration[],
  code: string
): EventRegistration | null {
  return rows.find((row) => ticketCode(row.id) === code) ?? null;
}

/** Whether this booking may be let in at all. */
export function arrivalBlockedReason(
  registration: EventRegistration
): 'event.scanNotApproved' | null {
  return registration.status === 'confirmed' || registration.status === 'awaitingPayment'
    ? null
    : 'event.scanNotApproved';
}

/**
 * Writes down that these people walked in.
 *
 * WHY A SEAT COUNT AND NOT A YES. A booking is a family, and the family that
 * booked five seats arrives as four more often than not. An organiser
 * counting plates from the approved list lays five; counting them from this
 * one lays four. The default is the whole party because the door is not the
 * place to make a family count themselves, and the number is corrected from
 * the list afterwards when somebody says otherwise.
 *
 * NOT AUDITED, deliberately. Two hundred arrivals would be two hundred lines
 * in a log read for the unusual, burying everything else that happened that
 * evening - and the fact is already on the booking, with the steward who
 * scanned it and the minute they did. Undoing one IS audited, below, because
 * that erases a record rather than making one.
 *
 * SCANNING TWICE IS NOT AN ERROR here: this refuses it so the door is told
 * plainly, rather than quietly moving the time and losing when they really
 * came in.
 */
export async function markArrived(
  registration: EventRegistration,
  actor: AppUser,
  seats?: number
): Promise<void> {
  const blocked = arrivalBlockedReason(registration);
  if (blocked) throw new AppError(blocked, 'failed-precondition');
  if (registration.arrivedAt) throw new AppError('event.alreadyArrived', 'already-exists');

  const booked = Number(registration.seats) || 0;
  // Clamped to the booking. Nobody arrives in greater numbers than they
  // booked without booking again, and a count above the party would put the
  // evening's total above the list it is checked against.
  const came = Math.max(1, Math.min(Math.round(Number(seats ?? booked)) || booked, booked));

  await updateDocById<EventRegistration>(COLLECTIONS.eventRegistrations, registration.id, {
    arrivedAt: new Date(),
    arrivedBy: actor.uid,
    arrivedSeats: came,
  });
  forgetBookings();
}

/** Corrects how many of a party turned up, once they are already in. */
export async function setArrivedSeats(
  registration: EventRegistration,
  seats: number
): Promise<void> {
  if (!registration.arrivedAt) throw new AppError('event.notArrived', 'failed-precondition');
  const booked = Number(registration.seats) || 0;
  const came = Math.max(1, Math.min(Math.round(Number(seats) || booked), booked));
  await updateDocById<EventRegistration>(COLLECTIONS.eventRegistrations, registration.id, {
    arrivedSeats: came,
  });
  forgetBookings();
}

/**
 * Takes an arrival back - the wrong ticket scanned, or the right one twice.
 *
 * Audited where marking one is not: this is the only action here that makes
 * a record disappear, and an attendance count that quietly went down is the
 * sort of thing somebody asks about a week later.
 */
export async function undoArrival(
  registration: EventRegistration,
  actor: AppUser
): Promise<void> {
  if (!registration.arrivedAt) throw new AppError('event.notArrived', 'failed-precondition');

  await updateDocById<EventRegistration>(COLLECTIONS.eventRegistrations, registration.id, {
    arrivedAt: null,
    arrivedBy: null,
    arrivedSeats: null,
  });
  forgetBookings();

  void audit.log({
    actor,
    action: 'UPDATE',
    collection: COLLECTIONS.eventRegistrations,
    documentId: registration.id,
    summary: `Took back the door arrival of ${registration.userName} at "${registration.eventTitle}"`,
  });
}

/** How many people are actually in the room, across a whole list. */
export function arrivedCount(rows: EventRegistration[]): number {
  return rows.reduce(
    (total, row) =>
      row.arrivedAt ? total + (Number(row.arrivedSeats) || Number(row.seats) || 0) : total,
    0
  );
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
 * Hands money back WITHOUT cancelling the booking.
 *
 * The only way to refund anybody used to be to cancel them, because the first
 * refund this app ever needed was part of a cancellation. That made an
 * ordinary correction impossible: a family who sent 280 for a 245 booking
 * could not be given their 35 back unless the centre also took away the seats
 * they had paid for. The organiser's real choice was to keep money that was
 * not theirs or to cancel seven people over an overpayment.
 *
 * SO THIS CHANGES MONEY AND NOTHING ELSE. The status does not move, the seats
 * are not released, the coach places stay with the names on them. It is the
 * counterpart to `cancel`'s refund, not a replacement: cancelling still hands
 * money back in its own write, because the rules seal a cancelled booking
 * against every later change.
 *
 * CLAMPED AGAINST THE DOCUMENT, NEVER THE SCREEN. The same lesson `cancel`
 * records: a screen's copy can be minutes old, and refunding against a stale
 * figure lets more go out than ever came in - an event reporting negative
 * income for money it never held. The ceiling is what this booking has
 * received, less whatever has already gone back.
 */
export async function refundWithoutCancelling(
  registration: EventRegistration,
  amount: number,
  actor: AppUser
): Promise<void> {
  const bookingRef = doc(db, COLLECTIONS.eventRegistrations, registration.id);
  let given = 0;

  await runTransaction(db, async (tx) => {
    const booking = await tx.get(bookingRef);
    if (!booking.exists()) return;
    const live = booking.data() as EventRegistration;

    /*
     * A cancelled booking is refunded through `cancel`, in the write that
     * cancels it. The rules refuse to touch one afterwards, so attempting it
     * here would fail at the database with an error about permissions that
     * says nothing about the real reason.
     */
    if (live.status === 'cancelled' || live.status === 'rejected') {
      throw new Error('event.refundCancelledBooking');
    }

    const alreadyBack = refundedOn(live);
    const ceiling = money(receivedOn(live) - alreadyBack);
    given = money(Math.max(0, Math.min(Number(amount) || 0, ceiling)));
    if (given <= 0) throw new Error('event.refundNothingToGive');

    tx.update(bookingRef, {
      // Added to what has already gone back, not replacing it: a booking can
      // be corrected more than once, and each correction is real money.
      refundedAmount: money(alreadyBack + given),
      refundedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  });

  if (given <= 0) return;

  // The ticket carries the figures, so it has to be told.
  await refreshPublicTicket(registration.id);

  if (actor.uid !== registration.userId) {
    void notify(
      registration,
      actor,
      'Refund recorded',
      `${given} ${registration.currency} is being refunded against your booking for ` +
        `"${registration.eventTitle}". Your place is unchanged.`
    );
  }

  void audit.log({
    actor,
    action: 'UPDATE',
    collection: COLLECTIONS.eventRegistrations,
    documentId: registration.id,
    summary:
      `Refunded ${given} ${registration.currency} to ${registration.userName} for ` +
      `"${registration.eventTitle}" without cancelling the booking`,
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

/**
 * One family's own statement of what they gave, as a page they can keep.
 *
 * THE FIGURES ARE ALREADY ON THEIR TICKET when the organiser has turned the
 * statement on. What was missing was a form of it that leaves the app: a
 * receipt to file, to forward, or to hand to whoever in the family actually
 * paid. A screenshot of a card is not that.
 *
 * BUILT ENTIRELY FROM THE BOOKING, which the holder may already read. It
 * touches nothing in the event's accounts, so there is no path here from a
 * person's own receipt to what the gathering cost the centre.
 *
 * ONE PERSON'S OWN MONEY AND NOBODY ELSE'S. No other booking is read, no
 * total for the event appears, and the only names on it are the people this
 * family booked for.
 *
 * The per-person breakdown is the point rather than a decoration: a family of
 * six paying 35 each wants to see six lines of 35, not a bare 210 they have to
 * take on trust - and an infant at zero is the line that most often needs
 * explaining.
 */
export function statementDocument(
  registration: EventRegistration,
  event: CalendarEvent | null | undefined,
  words: {
    title: string;
    forWhom: string;
    reference: string;
    ticket: string;
    issued: string;
    person: string;
    band: string;
    amount: string;
    seats: string;
    due: string;
    received: string;
    refunded: string;
    outstanding: string;
    paidOn: string;
    notPaid: string;
    settled: string;
    thanks: string;
    /** "adult" -> "Adult", in the reader's language. */
    bandLabel: (band: string) => string;
  }
): string {
  const currency = registration.currency ?? '';
  const people = registration.participants?.length
    ? registration.participants
    : [{ name: registration.userName, ageGroup: 'adult' as const, price: registration.amount }];
  const received = receivedOn(registration);
  const refunded = refundedOn(registration);
  const owing = outstandingOn(registration);
  const figure = (value: number): string => `${money(value)} ${currency}`;

  const line = (label: string, value: string, strong = false): string =>
    `<tr${strong ? ' class="strong"' : ''}><td>${esc(label)}</td>` +
    `<td class="n">${esc(value)}</td></tr>`;

  return (
    '<!DOCTYPE html><html><head><meta charset="utf-8" />' +
    `<title>${esc(words.title)}</title><style>` +
    '@page{size:A4 portrait;margin:18mm}' +
    "body{font-family:Calibri,Segoe UI,Arial,sans-serif;font-size:11pt;color:#1A1A1A;margin:0}" +
    'h1{font-size:17pt;color:#1F5C8B;margin:0 0 2px}' +
    'p.sub{color:#6B7A8C;margin:0 0 14px;font-size:10pt}' +
    'table{border-collapse:collapse;width:100%;margin-bottom:14px}' +
    'th,td{border:1px solid #B8C9D9;padding:6px 8px;text-align:left}' +
    'th{background:#F2F6FA;color:#1F5C8B}' +
    'td.n{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}' +
    'tr.strong td{font-weight:700;background:#F2F6FA}' +
    'p.thanks{margin-top:18px;color:#1F5C8B}' +
    '</style></head><body>' +
    `<h1>${esc(words.title)}</h1>` +
    `<p class="sub">${esc(
      [event?.title ?? registration.eventTitle, event?.date, event?.venue ?? event?.location]
        .filter(Boolean)
        .join('  \u00b7  ')
    )}</p>` +
    '<table>' +
    `<tr><td>${esc(words.forWhom)}</td><td>${esc(registration.userName)}</td></tr>` +
    `<tr><td>${esc(words.reference)}</td><td>#${esc(
      registration.serial ?? ''
    )}</td></tr>` +
    `<tr><td>${esc(words.ticket)}</td><td>${esc(ticketCode(registration.id))}</td></tr>` +
    `<tr><td>${esc(words.issued)}</td><td>${esc(
      new Date().toISOString().slice(0, 10)
    )}</td></tr>` +
    '</table>' +
    `<table><tr><th>${esc(words.person)}</th><th>${esc(words.band)}</th>` +
    `<th class="n">${esc(words.amount)}</th></tr>` +
    people
      .map(
        (person) =>
          `<tr><td>${esc(person.name)}</td>` +
          `<td>${esc(person.ageGroup ? words.bandLabel(person.ageGroup) : '')}</td>` +
          `<td class="n">${esc(figure(Number(person.price) || 0))}</td></tr>`
      )
      .join('') +
    '</table>' +
    '<table>' +
    line(words.seats, String(registration.seats ?? people.length)) +
    line(words.due, figure(Number(registration.amount) || 0)) +
    line(words.received, figure(received)) +
    (refunded > 0 ? line(words.refunded, `\u2212 ${figure(refunded)}`) : '') +
    line(words.outstanding, owing > 0 ? figure(owing) : words.settled, true) +
    line(
      words.paidOn,
      received > 0 && registration.paidAt
        ? toDateString(registration.paidAt).slice(0, 10)
        : words.notPaid
    ) +
    '</table>' +
    `<p class="thanks">${esc(words.thanks)}</p>` +
    '</body></html>'
  );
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

/**
 * The papers a party gave, ready for their own document.
 *
 * Written once and used by both booking and editing, because the two must
 * agree about what is kept: a correction that quietly dropped the permit
 * numbers would be discovered at an airport.
 *
 * A person with neither number is left out entirely rather than stored as a
 * pair of empty strings - the document is a record of what was given, and
 * blank rows in it only make the organiser wonder what went wrong.
 */
function travelPapers(
  settings: EventRegistrationSettings,
  party: { name: string; idNumber?: string; permitNumber?: string }[]
): { name: string; idNumber: string; permitNumber: string }[] {
  if (!settings.participantIdLabel && !settings.participantPermitLabel) return [];
  return party
    .map((person) => ({
      name: person.name.trim(),
      idNumber: String(person.idNumber ?? '').trim(),
      permitNumber: String(person.permitNumber ?? '').trim(),
    }))
    .filter((entry) => entry.idNumber.length > 0 || entry.permitNumber.length > 0);
}

export async function updateBooking(
  registration: EventRegistration,
  party: {
    name: string;
    gender: Gender;
    ageGroup: AgeGroup;
    idNumber?: string;
    permitNumber?: string;
  }[],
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
    const idEntries = travelPapers(settings, named);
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
 * Whether this booking still holds the places it asked for.
 *
 * THE ONE RULE EVERY REPORT SHARES. A cancelled booking and one still waiting
 * to be approved stay on the screen deliberately - an organiser asks who was
 * turned away and who is still waiting, and that question has nowhere else to
 * be asked - but neither is coming. Counting them tells the caterer to cook
 * for people who will not arrive, the treasurer to chase a contribution
 * nobody owes, and the committee a number that is not the number.
 *
 * `awaitingPayment` DOES hold a place: approval granted it and the place is
 * being kept. What is outstanding there is the money, and the report has a
 * column for exactly that.
 */
export function holdsAPlace(row: EventRegistration): boolean {
  return row.status === 'confirmed' || row.status === 'awaitingPayment';
}

/**
 * The rows a report is made of, in the order they were given.
 *
 * Applied both here and inside each report, which is deliberate rather than
 * careless: the screen needs the filtered count for its own guard and its
 * "exported N" message, and a report must not depend on having been handed a
 * list somebody remembered to filter.
 */
export function forReports(rows: EventRegistration[]): EventRegistration[] {
  return rows.filter(holdsAPlace);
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
  // Cancelled and not-yet-approved bookings are left out: see `holdsAPlace`.
  const counted = forReports(rows);
  const hidden = (row: EventRegistration) => hideAmountFor?.(row) === true;
  const hideAll = counted.length > 0 && counted.every(hidden);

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

  const lines = counted.flatMap((row) => {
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
  showMoney = false,
  idNumbers?: IdNumberIndex
): string {
  const model = summaryModel(rows, event, idNumbers);
  const { lines, bandTotals, currency } = model;
  const travel = model.travel;

  // The app's navy and orange, written out rather than imported: the theme
  // module pulls in react-native, which has no business in a service, and a
  // spreadsheet's palette does not have to track the app's.
  const NAVY = '#092F6B';
  const ORANGE = '#ED5B03';
  const SETTLED = '#1A7F4B';
  const MUTED = '#F0F3F8';
  const LINE = '#DFE5EF';

  const columns = 9 + (travel ? 2 : 0) + (showMoney ? 3 : 0);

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
        // Both stored as text. A Nusuk reference and a ten-digit Iqama are
        // identifiers, and Excel reading either as a sum drops a leading zero
        // and then writes the rest in scientific notation.
        (travel
          ? cell(line.nusuk, "mso-number-format:'\\@';") +
            cell(line.iqama, "mso-number-format:'\\@';")
          : '') +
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
    (travel ? '<col style="width:150px"><col style="width:120px">' : '') +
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
    // After the age bands and their total rather than between them, so the
    // four numbers still add up to the figure sitting beside them.
    (travel
      ? th('Nusuk Confirmation Number', 'per booking') +
        th('Iqama Number', 'main participant')
      : '') +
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
    (travel ? foot('') + foot('') : '') +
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
  showMoney = false,
  idNumbers?: IdNumberIndex
): string {
  const model = summaryModel(rows, event, idNumbers);
  const { lines, bandTotals, currency } = model;
  const travel = model.travel;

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
        (travel
          ? `<td class="code">${esc(line.nusuk)}</td>` +
            `<td class="code">${esc(line.iqama)}</td>`
          : '') +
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
    (travel
      ? th('Nusuk Confirmation Number', 'per booking') +
        th('Iqama Number', 'main participant')
      : '') +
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
    (travel ? '<td></td><td></td>' : '') +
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

/**
 * Every booking's ID numbers, keyed by booking id.
 *
 * Passed IN rather than fetched, so the renderers stay pure functions that
 * can be tested without a database - and so the reads happen once, in the
 * screen that pressed the button, instead of once per row inside a loop.
 */
export type IdNumberIndex = Record<
  string,
  { name: string; idNumber: string; permitNumber?: string }[]
>;

/**
 * What the manifest would print NOTHING for, counted before it prints.
 *
 * Here rather than on the screen that shows it, because a count drawn up
 * somewhere else drifts: it would match a name slightly differently, or forget
 * that a booking with no participants still prints one line, and then warn
 * about a hole the sheet does not have - or worse, miss one it does.
 *
 * Counted in LINES, the way the sheet is read, except the mobile and the
 * seats, which belong to a booking: a family shares a phone number, and a
 * block of seats is the party's rather than any one person's.
 *
 * A column NOBODY WAS EVER ASKED TO FILL is reported as its own thing, not as
 * a tally of people who failed to answer. The Umrah manifest printed an empty
 * Iqama column and the honest-looking reading - one traveller has not given
 * their number - was wrong in a way that sends an organiser chasing the
 * traveller. The event does not ask. Nobody can answer. Those are different
 * problems with different fixes, and a count cannot tell them apart.
 */
export function manifestGaps(
  rows: EventRegistration[],
  idNumbers?: IdNumberIndex,
  nationalityByBooking?: Record<string, string>,
  seatsByBooking?: Record<string, number[]>,
  event?: CalendarEvent | null
): {
  mobile: number;
  iqama: number;
  nusuk: number;
  nationality: number;
  seat: number;
  /** The event asks for no ID number, so the column cannot be filled by anyone. */
  neverAsksId: boolean;
  /** The same for the permit. */
  neverAsksPermit: boolean;
} {
  const neverAsksId = !String(event?.registration?.participantIdLabel ?? '').trim();
  const neverAsksPermit = !String(event?.registration?.participantPermitLabel ?? '').trim();
  const gaps = {
    mobile: 0,
    iqama: 0,
    nusuk: 0,
    nationality: 0,
    seat: 0,
    neverAsksId,
    neverAsksPermit,
  };
  for (const row of forReports(rows)) {
    const people = row.participants?.length
      ? row.participants
      : [{ name: row.userName, gender: 'male' as const, ageGroup: 'adult' as const, price: 0 }];
    if (!String(row.userMobile ?? '').trim()) gaps.mobile += 1;
    if (!(seatsByBooking?.[row.id] ?? []).length) gaps.seat += 1;
    if (!(nationalityByBooking?.[row.id] ?? '').trim()) gaps.nationality += people.length;
    for (const person of people) {
      const papers = papersFor(idNumbers, row.id, person.name);
      // Only counted where the question was actually put. Where it was not,
      // `neverAsksId` says so once instead of once per traveller.
      if (!neverAsksId && !papers.idNumber.trim()) gaps.iqama += 1;
      // The permit falls back to the booking's reference on the sheet, so it
      // is only a hole when there is no reference either.
      if (
        !neverAsksPermit &&
        !papers.permitNumber.trim() &&
        !String(row.reference ?? '').trim()
      ) {
        gaps.nusuk += 1;
      }
    }
  }
  return gaps;
}

/**
 * One person's numbers, found by name rather than by position.
 *
 * By name because the numbers live in their own document: the two lists are
 * only ever as aligned as the last edit left them, and a party that had
 * somebody removed would otherwise hand every number after that point to the
 * wrong person - on a travel manifest, the worst possible place for it.
 */
function papersFor(
  index: IdNumberIndex | undefined,
  bookingId: string,
  name: string
): { idNumber: string; permitNumber: string } {
  const key = (value: string): string => value.trim().replace(/\s+/g, ' ').toLowerCase();
  const found = (index?.[bookingId] ?? []).find((entry) => key(entry.name) === key(name));
  return { idNumber: found?.idNumber ?? '', permitNumber: found?.permitNumber ?? '' };
}

/* ===========================================================================
 * THE COACH MANIFEST
 *
 * One sheet per bus, in the layout the centre already hands to a carrier: a
 * header block naming the vehicle, the driver and the day, then one line per
 * PERSON with the papers Saudi transport asks for.
 *
 * Not a variant of the summary report. That one is per BOOKING and answers
 * "who is coming and what do they owe"; this is per PERSON and answers "who is
 * on this vehicle and may they travel". Different readers, different documents.
 *
 * THE BLANK COLUMNS ARE DELIBERATE. The plate, the driver and the carrier are
 * filled in by hand on the day, exactly as they are on the centre's own
 * template - they are not known when the manifest is printed. The Arabic name
 * and the nationality are blank for a plainer reason: the app does not collect
 * them. A column left for a pen beats a column that is not there.
 * ======================================================================== */

/** One person's line on a manifest. */
interface ManifestPerson {
  serial: number;
  mobile: string;
  name: string;
  iqama: string;
  gender: string;
  nusuk: string;
  /** Where this person is from, as the account that booked them registered it. */
  nationality: string;
  /**
   * The seats this PARTY chose, on the party's first line only.
   *
   * Not per person, because the app does not know which of a family sits in
   * which seat and will not pretend to: seats are chosen as a block of four,
   * not assigned to four names. Printing the block against the lead name is
   * true; spreading it down four rows would invent an allocation nobody made.
   */
  seats: string;
}

interface ManifestCoach {
  bus: string;
  people: ManifestPerson[];
}

function manifestModel(
  rows: EventRegistration[],
  event?: CalendarEvent | null,
  idNumbers?: IdNumberIndex,
  /** Seats chosen across the trip, keyed by booking. Absent before any were. */
  seatsByBooking?: Record<string, number[]>,
  /**
   * Where each booking's people are from, keyed by booking.
   *
   * THE BOOKER'S COUNTRY, APPLIED TO THEIR WHOLE PARTY, and that is an
   * assumption rather than a fact: a family registers on one account, and the
   * account holds one country. It is right for most parties here and wrong for
   * a mixed marriage, which is not rare. The column is filled because an empty
   * one helps nobody at a checkpoint and a wrong one is correctable by hand;
   * the proper answer is a nationality per traveller, collected where the ID
   * numbers already are.
   *
   * Carries the ISO CODE the account registered - 'LK' - not a country's name.
   * The name is settled here, where the language is known; a caller handing
   * over "Sri Lanka" would have answered that question before anybody chose a
   * language.
   */
  nationalityByBooking?: Record<string, string>,
  lang: ManifestLang = 'both'
): {
  coaches: ManifestCoach[];
  title: string;
  venue: string;
  day: string;
  hijri: string;
  gregorian: string;
  total: number;
  /** The app's own words, in the language this model was built for. */
  words: ReturnType<typeof manifestWords>;
} {
  // Only parties that are actually travelling. A cancelled booking on a coach
  // manifest is a name the driver calls out to nobody.
  const words = manifestWords(lang);
  const travelling = forReports(rows);
  const ordered = [...travelling].sort(
    (a, b) =>
      (a.serial ?? Number.MAX_SAFE_INTEGER) - (b.serial ?? Number.MAX_SAFE_INTEGER)
  );

  // The event's own coaches first, in the order the organiser named them, then
  // anybody with no coach. The unseated are LAST and not dropped: a party the
  // allocation could not place is the one thing an organiser must not miss.
  const named = busesOf(event?.registration);
  const groups: ManifestCoach[] = [...named, ''].map((bus) => ({ bus, people: [] }));

  let total = 0;
  for (const row of ordered) {
    const coach = groups.find((group) => group.bus === (row.bus ?? '')) ?? groups[groups.length - 1];
    const people = row.participants?.length
      ? row.participants
      : [{ name: row.userName, gender: 'male' as const, ageGroup: 'adult' as const, price: 0 }];

    for (const [index, person] of people.entries()) {
      total += 1;
      coach.people.push({
        // Numbered within the coach, not across the trip. The sheets print
        // one vehicle to a page, and a driver counting heads against a list
        // that reads 1, 2, ... 57, 61, 63 - because 58 to 60 are on another
        // bus - cannot tell a gap from a missing passenger. Per coach it
        // runs 1 to n and the last number IS the headcount.
        serial: coach.people.length + 1,
        // The party's seats, on the party's FIRST line only - the same shape
        // the contact column deliberately does not use, and for the opposite
        // reason: a phone number is true of every line, a block of four seats
        // is true of the booking and of no one line in it.
        seats:
          index === 0 ? (seatsByBooking?.[row.id] ?? []).slice().sort((a, b) => a - b).join(', ') : '',
        // On EVERY line, unlike the booking exports, where a number repeated
        // down a family is noise. This sheet is handed to somebody outside the
        // centre who may have to telephone about one person on it, and a blank
        // beside a child's name sends them hunting up the page.
        mobile: row.userMobile ?? '',
        name: person.name,
        iqama: papersFor(idNumbers, row.id, person.name).idNumber,
        gender: person.gender === 'female' ? words.female : words.male,
        // THIS PERSON'S permit, not the family's. A party of five holds five
        // of them, and a column repeating one number down five rows is a
        // manifest that fails at the first checkpoint it is read at. The
        // booking's reference stands in only where no per-person permit was
        // ever collected.
        nusuk:
          papersFor(idNumbers, row.id, person.name).permitNumber || (row.reference ?? ''),
        nationality: (() => {
          const iso = (nationalityByBooking?.[row.id] ?? '').toUpperCase();
          if (!iso) return '';
          return words.country(
            iso,
            DIAL_COUNTRIES.find((country) => country.iso === iso)?.name ?? iso
          );
        })(),
      });
    }
  }

  const when = event?.date ? new Date(`${event.date}T12:00:00`) : null;
  const valid = when && !Number.isNaN(when.getTime()) ? when : null;
  const two = (value: number): string => String(value).padStart(2, '0');

  let hijri = '';
  if (valid) {
    // The centre's own template writes the Hijri date day-first, so it is built
    // from the parts rather than formatted: Intl in an English locale would
    // hand back 09/03/1447 for the third of Ramadan.
    const h = toHijri(valid);
    hijri = `${two(h.day)}/${two(h.month)}/${h.year}\u0647\u0640`;
  }

  let day = '';
  if (valid) {
    // Arabic weekday from the runtime, not from a list written here: the four
    // locales this app ships are translated by people, and a weekday invented
    // in a service would be the one Arabic word nobody had approved.
    try {
      day = new Intl.DateTimeFormat('ar', { weekday: 'long' }).format(valid);
    } catch {
      day = valid.toLocaleDateString('en', { weekday: 'long' });
    }
  }

  return {
    // Coaches with nobody on them are dropped: a printed sheet headed "Bus C"
    // with no names is one more piece of paper to work out the meaning of.
    coaches: groups.filter((group) => group.people.length > 0),
    title: event?.title ?? 'Event',
    venue: event?.venue ?? event?.location ?? '',
    day,
    words,
    hijri,
    gregorian: valid
      ? `${two(valid.getDate())}/${two(valid.getMonth() + 1)}/${valid.getFullYear()}\u0645`
      : '',
    total,
  };
}

/**
 * The manifest's column headings, copied from the centre's own template rather
 * than written here - including its bilingual pairs and its spacing. A document
 * a carrier already recognises should not arrive looking like a different one,
 * and the Arabic in it is theirs, not an invention of this file.
 */
/**
 * Which language the manifest's own words are printed in.
 *
 * `both` is what the centre's template does and stays the default, so an
 * organiser who never touches this gets exactly the sheet they had.
 */
export type ManifestLang = 'both' | 'en' | 'ar';

/**
 * The columns, in the chosen language.
 *
 * NOTHING HERE IS TRANSLATED BY THIS FILE. The Arabic is the centre's own,
 * lifted from the template this sheet copies, and the Arabic-only mode works
 * by REMOVING the English half of a label rather than by rendering the English
 * into Arabic. Where the template gave no Arabic - Serial, Gender, the Nusuk
 * permit, and the seat column, which the template predates - the English
 * stands in every mode. A guessed heading on a document handed to a travel
 * agent is worse than an English one, and these four are waiting on the
 * centre's own words.
 */
function manifestColumns(lang: ManifestLang): { label: string; width: number }[] {
  const AR = {
    mobile: '\u0627\u0644\u062c\u0648\u0627\u0644',
    arabicName: '\u0639\u0631\u0628\u064a-\u0627\u0633\u0645',
    name: '\u0627\u0644\u0627\u0633\u0645',
    iqama: '\u0631\u0642\u0645 \u0627\u0644\u0627\u0642\u0627\u0645\u0629',
    nationality: '\u0627\u0644\u062c\u0646\u0633\u064a\u0629',
  };
  const pick = (en: string, ar: string): string =>
    lang === 'en' ? en : lang === 'ar' ? ar : `${en} ${ar}`;

  return [
    { label: lang === 'ar' ? '\u0645' : 'Serial', width: 55 },
    { label: pick('Mobail', AR.mobile), width: 110 },
    // Arabic in every mode: the column asks for the name AS WRITTEN in Arabic,
    // so its heading is the one word that is the same question either way.
    { label: AR.arabicName, width: 170 },
    { label: lang === 'en' ? 'Name' : lang === 'ar' ? AR.name : `${AR.name} -Name`, width: 200 },
    { label: pick('Iqama No.', AR.iqama), width: 120 },
    { label: lang === 'ar' ? '\u0627\u0644\u062c\u0646\u0633' : 'Gender', width: 70 },
    { label: pick('Nationality', AR.nationality), width: 110 },
    {
      label:
        lang === 'ar'
          ? '\u0631\u0642\u0645 \u062a\u0635\u0631\u064a\u062d \u0646\u0633\u0643'
          : 'Nusuk Permit Number',
      width: 140,
    },
    {
      label: lang === 'ar' ? '\u0631\u0642\u0645 \u0627\u0644\u0645\u0642\u0639\u062f' : 'Seat',
      width: 70,
    },
  ];
}

/**
 * The words the APP puts on the sheet, as against the words the organiser
 * typed into the event.
 *
 * An Arabic sheet with "Male", "Sri Lanka" and "1 travelling" on it is an
 * Arabic sheet in name only - the headings were translated and then every
 * value under them was not. What cannot change is the centre's own data: the
 * event's title, the venue, a coach called "Bus-A" and a person's name are
 * what somebody typed, and this has no business rewriting them.
 */
function manifestWords(lang: ManifestLang): {
  male: string;
  female: string;
  travelling: (count: number) => string;
  noBus: string;
  tab: string;
  country: (iso: string, english: string) => string;
} {
  if (lang !== 'ar') {
    return {
      male: 'Male',
      female: 'Female',
      travelling: (count) => `${count} travelling`,
      noBus: 'No bus',
      tab: 'Manifest',
      country: (_iso, english) => english,
    };
  }
  // Only the countries the account form offers. Anything else falls back to
  // the English name rather than to a guess.
  const COUNTRIES: Record<string, string> = {
    SA: '\u0627\u0644\u0633\u0639\u0648\u062f\u064a\u0629',
    LK: '\u0633\u0631\u064a\u0644\u0627\u0646\u0643\u0627',
    IN: '\u0627\u0644\u0647\u0646\u062f',
    AE: '\u0627\u0644\u0625\u0645\u0627\u0631\u0627\u062a',
    QA: '\u0642\u0637\u0631',
    KW: '\u0627\u0644\u0643\u0648\u064a\u062a',
    BH: '\u0627\u0644\u0628\u062d\u0631\u064a\u0646',
    OM: '\u0639\u0645\u0627\u0646',
    PK: '\u0628\u0627\u0643\u0633\u062a\u0627\u0646',
    BD: '\u0628\u0646\u063a\u0644\u0627\u062f\u064a\u0634',
    MV: '\u0627\u0644\u0645\u0627\u0644\u062f\u064a\u0641',
    NP: '\u0646\u064a\u0628\u0627\u0644',
    MY: '\u0645\u0627\u0644\u064a\u0632\u064a\u0627',
    SG: '\u0633\u0646\u063a\u0627\u0641\u0648\u0631\u0629',
    ID: '\u0625\u0646\u062f\u0648\u0646\u064a\u0633\u064a\u0627',
    PH: '\u0627\u0644\u0641\u0644\u0628\u064a\u0646',
    EG: '\u0645\u0635\u0631',
    JO: '\u0627\u0644\u0623\u0631\u062f\u0646',
    YE: '\u0627\u0644\u064a\u0645\u0646',
    SD: '\u0627\u0644\u0633\u0648\u062f\u0627\u0646',
    GB: '\u0627\u0644\u0645\u0645\u0644\u0643\u0629 \u0627\u0644\u0645\u062a\u062d\u062f\u0629',
    US: '\u0627\u0644\u0648\u0644\u0627\u064a\u0627\u062a \u0627\u0644\u0645\u062a\u062d\u062f\u0629',
    AU: '\u0623\u0633\u062a\u0631\u0627\u0644\u064a\u0627',
  };
  return {
    male: '\u0630\u0643\u0631',
    female: '\u0623\u0646\u062b\u0649',
    travelling: (count) =>
      `\u0639\u062f\u062f \u0627\u0644\u0645\u0633\u0627\u0641\u0631\u064a\u0646: ${count}`,
    noBus: '\u0628\u062f\u0648\u0646 \u062d\u0627\u0641\u0644\u0629',
    tab: '\u0643\u0634\u0641 \u0627\u0644\u0631\u0643\u0627\u0628',
    country: (iso, english) => COUNTRIES[iso.toUpperCase()] ?? english,
  };
}

/**
 * The fill-in-by-hand header block's labels, in the chosen language.
 *
 * These were missed when the columns were made to follow the language, and it
 * showed: an Arabic-only sheet still printed "(Day)" and "(Date)" in the
 * corner, which is the one place a reader looks first. Same rule as the
 * columns - the Arabic is the centre's own and the English half is REMOVED
 * rather than rendered - so Arabic mode needed nothing invented.
 *
 * The English words are mine, and only ever appear in English mode, where the
 * alternative is an English sheet with Arabic corners. `MATCHING` is the
 * Gregorian date set against the Hijri one, which is what the Arabic says.
 */
function manifestLabels(lang: ManifestLang): {
  plate: string;
  driver: string;
  carrier: string;
  day: string;
  date: string;
  matching: string;
} {
  const AR = {
    plate: '\u0627\u0644\u0644\u0648\u062d\u0647',
    driver: '\u0627\u0644\u0633\u0627\u0626\u0642:',
    carrier: '\u0627\u0644\u0646\u0627\u0642\u0644:',
    day: '\u0627\u0644\u064a\u0648\u0645',
    date: '\u0627\u0644\u062a\u0627\u0631\u064a\u062e',
    matching: '\u0627\u0644\u0645\u0648\u0627\u0641\u0642:',
  };
  if (lang === 'en') {
    return {
      plate: 'Plate',
      driver: 'Driver:',
      carrier: 'Carrier:',
      day: 'Day:',
      date: 'Date:',
      matching: 'Gregorian:',
    };
  }
  if (lang === 'ar') {
    return { ...AR, day: `${AR.day}:`, date: `${AR.date}:` };
  }
  return { ...AR, day: `${AR.day} (Day):`, date: `${AR.date} (Date):` };
}

/**
 * The coach manifests as a spreadsheet, one block per bus.
 *
 * One sheet rather than one per coach: Excel-from-HTML can be made to produce
 * several tabs, but only by a workbook block fragile enough that a reader
 * opening it in Google Sheets or LibreOffice gets one tab anyway. Blocks down
 * a single sheet work everywhere, and the page breaks in the printed version
 * put each coach on its own paper, which is where the separation matters.
 */
export function toBusManifest(
  rows: EventRegistration[],
  event?: CalendarEvent | null,
  idNumbers?: IdNumberIndex,
  seatsByBooking?: Record<string, number[]>,
  lang: ManifestLang = 'both',
  nationalityByBooking?: Record<string, string>
): string {
  const model = manifestModel(
    rows,
    event,
    idNumbers,
    seatsByBooking,
    nationalityByBooking,
    lang
  );
  const NAVY = '#1F5C8B';
  const LINE = '#B8C9D9';
  const headings = manifestColumns(lang);
  const { plate: PLATE, driver: DRIVER, carrier: CARRIER, day: DAY, date: DATE,
    matching: MATCHING } = manifestLabels(lang);
  const columns = headings.length;

  const banner = (text: string, extra: string): string =>
    `<tr><td colspan="${columns}" style="${extra}">${esc(text)}</td></tr>`;

  /** One cell of the fill-in-by-hand header block. */
  const slot = (label: string, value: string, span: number): string =>
    `<td colspan="${span}" style="border:1px solid ${LINE};padding:5px 8px;` +
    `font-weight:bold;text-align:center;">${esc(label)}</td>` +
    `<td colspan="${span}" style="border:1px solid ${LINE};padding:5px 8px;` +
    `text-align:center;">${esc(value)}</td>`;

  const header = (bus: string, count: number): string =>
    banner(
      bus || model.words.noBus,
      `font-size:15pt;font-weight:bold;color:${NAVY};padding:12px 8px 2px;`
    ) +
    banner(
      [model.title, model.venue, model.words.travelling(count)]
        .filter(Boolean)
        .join(' \u00b7 '),
      'font-size:10pt;color:#6B7A8C;padding:0 8px 8px;'
    ) +
    // Left to be written in on the day, exactly as they are on the centre's
    // own sheet: none of the three is known when this is printed.
    `<tr>${slot(PLATE, '', 2)}${slot(DAY, model.day, 2)}</tr>` +
    `<tr>${slot(DRIVER, '', 2)}${slot(DATE, model.hijri, 2)}</tr>` +
    `<tr>${slot(CARRIER, '', 2)}${slot(MATCHING, model.gregorian, 2)}</tr>` +
    `<tr><td colspan="${columns}" style="height:8px;"></td></tr>` +
    '<tr>' +
    headings.map(
      (column) =>
        `<th style="background:${NAVY};color:#FFFFFF;border:1px solid ${NAVY};` +
        `padding:6px 8px;font-size:10pt;text-align:center;">${esc(column.label)}</th>`
    ).join('') +
    '</tr>';

  const body = (coach: ManifestCoach): string =>
    coach.people
      .map((person, index) => {
        const fill = index % 2 ? '#F2F6FA' : '#FFFFFF';
        const cell = (value: unknown, extra = ''): string =>
          `<td style="background:${fill};border:1px solid ${LINE};padding:4px 8px;` +
          `${extra}">${esc(value)}</td>`;
        // Mobile, Iqama and the Nusuk reference are all identifiers. Excel
        // reading any of them as a number drops a leading zero and then writes
        // what is left in scientific notation, which is how a manifest arrives
        // at a checkpoint with nobody's real number on it.
        const text = "mso-number-format:'\\@';";
        return (
          '<tr>' +
          cell(person.serial, `text-align:center;font-weight:bold;color:${NAVY};`) +
          cell(person.mobile, `${text}text-align:center;`) +
          cell('') +
          cell(person.name) +
          cell(person.iqama, `${text}text-align:center;`) +
          cell(person.gender, 'text-align:center;') +
          cell(person.nationality, 'text-align:center;') +
          cell(person.nusuk, `${text}text-align:center;`) +
          cell(person.seats, 'text-align:center;font-weight:bold;') +
          '</tr>'
        );
      })
      .join('');

  return (
    '\ufeff<html xmlns:x="urn:schemas-microsoft-com:office:excel"><head>' +
    '<meta charset="utf-8">' +
    '<!--[if gte mso 9]><xml><x:ExcelWorkbook><x:ExcelWorksheets><x:ExcelWorksheet>' +
    `<x:Name>${esc(model.words.tab)}</x:Name></x:ExcelWorksheet></x:ExcelWorksheets>` +
    '</x:ExcelWorkbook></xml><![endif]-->' +
    '</head><body><table cellspacing="0" cellpadding="0" ' +
    'style="border-collapse:collapse;font-family:Calibri,Arial,sans-serif;font-size:10pt;">' +
    headings.map((column) => `<col style="width:${column.width}px">`).join('') +
    model.coaches
      .map(
        (coach) =>
          header(coach.bus, coach.people.length) +
          body(coach) +
          `<tr><td colspan="${columns}" style="height:18px;"></td></tr>`
      )
      .join('') +
    (model.coaches.length === 0
      ? banner(model.words.travelling(0), 'padding:10px 8px;color:#6B7A8C;')
      : '') +
    '</table></body></html>'
  );
}

/**
 * The same manifests on paper, ONE COACH TO A PAGE.
 *
 * That is the whole reason this exists separately from the spreadsheet: the
 * sheet is handed to a driver, who should be holding his own vehicle's list and
 * not three vehicles' lists with his somewhere in the middle. Portrait, because
 * eight columns fit a portrait page and a manifest is read standing up.
 */
export function toPrintableManifest(
  rows: EventRegistration[],
  event?: CalendarEvent | null,
  idNumbers?: IdNumberIndex,
  seatsByBooking?: Record<string, number[]>,
  lang: ManifestLang = 'both',
  nationalityByBooking?: Record<string, string>
): string {
  const model = manifestModel(
    rows,
    event,
    idNumbers,
    seatsByBooking,
    nationalityByBooking,
    lang
  );
  const headings = manifestColumns(lang);
  const { plate: PLATE, driver: DRIVER, carrier: CARRIER, day: DAY, date: DATE,
    matching: MATCHING } = manifestLabels(lang);

  const sheet = (coach: ManifestCoach, last: boolean): string =>
    `<section class="coach${last ? ' last' : ''}">` +
    `<h1>${esc(coach.bus || model.words.noBus)}</h1>` +
    `<p class="sub">${esc(
      [model.title, model.venue, model.words.travelling(coach.people.length)]
        .filter(Boolean)
        .join(' \u00b7 ')
    )}</p>` +
    '<table class="head"><tbody>' +
    `<tr><th>${esc(PLATE)}</th><td class="fill"></td>` +
    `<th>${esc(DAY)}</th><td>${esc(model.day)}</td></tr>` +
    `<tr><th>${esc(DRIVER)}</th><td class="fill"></td>` +
    `<th>${esc(DATE)}</th><td>${esc(model.hijri)}</td></tr>` +
    `<tr><th>${esc(CARRIER)}</th><td class="fill"></td>` +
    `<th>${esc(MATCHING)}</th><td>${esc(model.gregorian)}</td></tr>` +
    '</tbody></table>' +
    '<table class="people"><thead><tr>' +
    headings.map((column) => `<th>${esc(column.label)}</th>`).join('') +
    '</tr></thead><tbody>' +
    coach.people
      .map(
        (person) =>
          '<tr>' +
          `<td class="no">${person.serial}</td>` +
          `<td class="tel">${esc(person.mobile)}</td>` +
          '<td></td>' +
          `<td>${esc(person.name)}</td>` +
          `<td class="tel">${esc(person.iqama)}</td>` +
          `<td class="c">${esc(person.gender)}</td>` +
          `<td class="c">${esc(person.nationality)}</td>` +
          `<td class="tel">${esc(person.nusuk)}</td>` +
          `<td class="c">${esc(person.seats)}</td>` +
          '</tr>'
      )
      .join('') +
    '</tbody></table></section>';

  return (
    '<!DOCTYPE html><html><head><meta charset="utf-8">' +
    `<title>${esc(model.title)}</title><style>` +
    '@page{size:A4 portrait;margin:10mm}' +
    'body{font-family:Calibri,Segoe UI,Arial,sans-serif;font-size:9pt;color:#1A1A1A;margin:0}' +
    // One coach to a page. The last one does not force a blank sheet after it.
    'section.coach{break-after:page;page-break-after:always}' +
    'section.coach.last{break-after:auto;page-break-after:auto}' +
    'h1{font-size:16pt;color:#1F5C8B;margin:0 0 2px;font-weight:700}' +
    'p.sub{font-size:9pt;color:#6B7A8C;margin:0 0 8px}' +
    'table{border-collapse:collapse;width:100%}' +
    'table.head{margin-bottom:10px}' +
    'table.head th,table.head td{border:1px solid #B8C9D9;padding:4px 8px;font-size:9pt}' +
    'table.head th{background:#F2F6FA;text-align:center;width:16%}' +
    'table.head td{text-align:center;width:34%}' +
    // Left empty on purpose, and tall enough to write in.
    'table.head td.fill{height:18px}' +
    'thead{display:table-header-group}' +
    'tr{break-inside:avoid;page-break-inside:avoid}' +
    'table.people th{background:#1F5C8B;color:#FFF;border:1px solid #1F5C8B;' +
    'padding:5px 4px;font-size:8pt;text-align:center;font-weight:700}' +
    'table.people td{border:1px solid #B8C9D9;padding:4px 6px;height:16px}' +
    'table.people tbody tr:nth-child(even) td{background:#F2F6FA}' +
    'td.no{text-align:center;font-weight:700;color:#1F5C8B}' +
    'td.c{text-align:center}' +
    'td.tel{text-align:center;white-space:nowrap;font-variant-numeric:tabular-nums}' +
    '</style></head><body>' +
    (model.coaches.length === 0
      ? `<p class="sub">${esc(model.words.travelling(0))}</p>`
      : model.coaches
          .map((coach, index) => sheet(coach, index === model.coaches.length - 1))
          .join('')) +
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
  /** The booking's own reference - a Nusuk number on an Umrah package. */
  nusuk: string;
  /** The MAIN participant's ID number. The rest are on the manifest. */
  iqama: string;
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
  event?: CalendarEvent | null,
  idNumbers?: IdNumberIndex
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
  /** Whether this event asks for travel papers at all. */
  travel: boolean;
  /** How many bookings this report refused to count, and why it says so. */
  leftOut: number;
} {
  // Cancelled and not-yet-approved bookings first: see `holdsAPlace`.
  const counted = forReports(rows);
  const leftOut = rows.length - counted.length;

  // Numbered bookings in order, then any still without a number. A booking
  // made before numbering existed holds seats like any other, so leaving it
  // off would put the report's total at odds with the door's.
  const ordered = [...counted].sort(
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

    const main = papersFor(idNumbers, row.id, row.participants?.[0]?.name ?? row.userName);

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
      // The MAIN participant's own, on a report that has one line per booking.
      // Every other traveller's is on the manifest, which has one line per
      // person - which is where a permit belongs, since each person holds one.
      // The booking's reference stands in for anything taken before permits
      // were asked for per person.
      nusuk: main.permitNumber || (row.reference ?? ''),
      iqama: main.idNumber,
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
    leftOut,
    // What was left out is PRINTED, not merely left out. A reader who counts
    // sixty-eight bookings on the screen and finds sixty-five here must be
    // able to see why on the report itself, or the report is the thing they
    // stop trusting.
    standing: [
      `${lines.length} bookings`,
      `${seats} participants`,
      ...(capacity ? [`${capacity} seats capacity`] : []),
      ...(leftOut > 0 ? [`${leftOut} cancelled or unapproved, not counted`] : []),
    ].join(' \u00b7 '),
    travel: Boolean(
      event?.registration?.referenceLabel ||
        event?.registration?.participantIdLabel ||
        event?.registration?.participantPermitLabel
    ),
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
