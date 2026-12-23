import { COLLECTIONS } from '@/constants/app';
import type { AppUser, CalendarEvent, EventBusSeat, EventRegistration } from '@/types';
import { AppError } from '@/utils/errors';

import { busSeatsOf, busesOf } from './eventRegistrationService';
import { forgetCollection, hardDelete, listAll, setDocById } from './firestore';

/**
 * Coach seats, chosen by the people travelling.
 *
 * WHY THIS IS NOT A FIELD ON THE BOOKING, AND NOT A MAP ON THE EVENT.
 *
 * A seat has exactly one holder, and two families tapping seat 12 in the same
 * second is the ordinary case on the evening a trip opens, not an edge one. A
 * list of seat numbers on each booking cannot see the other bookings, so it
 * cannot prevent anything. A map of taken seats on the event could be checked
 * - but only inside a transaction, and only by rules that must take the
 * client's arithmetic on trust, because a security rule cannot work out
 * whether a map of fifty-eight entries was edited honestly. One member's write
 * could replace the whole coach.
 *
 * So a seat is a DOCUMENT, and its id IS the seat: `<eventId>_<coach>_<seat>`.
 * Claiming one is creating it. The rules grant a member `create` and no
 * `update` at all, so writing to a seat that exists is an update, and is
 * refused - by the database, before any of this code runs. Nobody can take a
 * seat from anybody, and the second of two simultaneous taps loses cleanly.
 *
 * The cost of the choice: one read per seat already taken when a plan is
 * drawn, and one write per seat chosen. A fifty-eight seat coach is fifty-eight
 * reads at worst, which is why the plan is loaded when it is opened rather than
 * after every tap.
 */

/** The seat's document id, which is also the thing that makes it unique. */
export function seatId(eventId: string, bus: string, seat: number): string {
  return `${eventId}_${bus}_${seat}`;
}

/**
 * Every seat already taken on one coach.
 *
 * By coach rather than by event on purpose: a trip of three coaches is a
 * hundred and seventy-four documents, and a traveller looking at Bus-A has no
 * use for the other two. Fifty-eight reads against a daily fifty thousand, for
 * a screen opened once per family.
 */
export async function coachSeats(eventId: string, bus: string): Promise<EventBusSeat[]> {
  return listAll<EventBusSeat>(COLLECTIONS.eventBusSeats, {
    filters: [
      ['eventId', '==', eventId],
      ['bus', '==', bus],
    ],
    pageSize: 300,
  });
}

/** Every seat taken across the whole trip - for a manifest, not for a plan. */
export async function tripSeats(eventId: string): Promise<EventBusSeat[]> {
  return listAll<EventBusSeat>(COLLECTIONS.eventBusSeats, {
    filters: [['eventId', '==', eventId]],
    pageSize: 600,
  });
}

/**
 * Whether this booking may choose seats at all, and why not when it may not.
 *
 * Approval first, because a request still waiting for the organiser holds no
 * place on a coach - letting it reserve one would have somebody sitting in
 * seat 12 of a trip they were never accepted onto, and the organiser finding
 * out at the depot.
 */
export function seatPickBlockedReason(
  event: CalendarEvent | null | undefined,
  registration: EventRegistration | null | undefined
): 'event.seatsNoCoaches' | 'event.seatsNotConfirmed' | 'event.seatsNoCoachYet' | null {
  if (busesOf(event?.registration).length === 0 || busSeatsOf(event?.registration) <= 0) {
    return 'event.seatsNoCoaches';
  }
  if (!registration) return 'event.seatsNotConfirmed';
  if (registration.status !== 'confirmed' && registration.status !== 'awaitingPayment') {
    return 'event.seatsNotConfirmed';
  }
  // Approved, but the allocation could not place the party on any coach. Not
  // the traveller's problem to solve, and not something a seat plan can help
  // with - they are told to speak to the organiser instead of being shown a
  // plan with nothing they are allowed to touch.
  if (!registration.bus) return 'event.seatsNoCoachYet';
  return null;
}

/**
 * Takes one seat.
 *
 * Throws `event.seatTaken` where somebody got there first. That verdict comes
 * from the DATABASE refusing the write, not from this code checking a list it
 * read a moment ago - which is the whole point, because the list a plan was
 * drawn from is already out of date by the time a finger lands on it.
 */
export async function takeSeat(
  event: CalendarEvent,
  registration: EventRegistration,
  seat: number,
  user: AppUser
): Promise<void> {
  const blocked = seatPickBlockedReason(event, registration);
  if (blocked) throw new AppError(blocked, 'failed-precondition');

  const bus = registration.bus!;
  const perCoach = busSeatsOf(event.registration);
  if (!Number.isInteger(seat) || seat < 1 || seat > perCoach) {
    throw new AppError('event.seatOutOfRange', 'invalid-argument');
  }

  try {
    await setDocById<Omit<EventBusSeat, keyof { id: string }>>(
      COLLECTIONS.eventBusSeats,
      seatId(event.id, bus, seat),
      {
        eventId: event.id,
        bus,
        seat,
        registrationId: registration.id,
        // No name. Every signed-in member reads these to draw the plan, and a
        // document is granted whole or not at all - see the type.
        userId: user.uid,
      } as never,
      { actorId: user.uid },
      // NOT a merge. A merge onto an occupied seat would be an update, and the
      // rules refuse a member's update - which is exactly the refusal wanted,
      // but it has to be asked for as a write of the whole document so that a
      // free seat is a clean create.
      false
    );
  } catch (err) {
    // Permission denied here means the seat exists: a member has create and no
    // update, so the only way this write is refused on a well-formed seat is
    // that somebody is already in it. Said plainly rather than as "you are not
    // allowed", which would send a traveller to the organiser over nothing.
    const code = String((err as { code?: string })?.code ?? '');
    if (code.includes('permission-denied')) {
      throw new AppError('event.seatTaken', 'already-exists');
    }
    throw err;
  }
  forgetCollection(COLLECTIONS.eventBusSeats);
}

/**
 * Gives a seat back.
 *
 * Hard delete, not the usual soft one: a seat is either somebody's or free, and
 * a tombstone that still occupies seat 12 in every plan drawn afterwards is the
 * one state it must not be able to be in. There is nothing on it worth keeping
 * - who sat where is on the manifest, which is printed from the seats that
 * exist.
 */
export async function releaseSeat(seat: EventBusSeat): Promise<void> {
  await hardDelete(COLLECTIONS.eventBusSeats, seat.id);
  forgetCollection(COLLECTIONS.eventBusSeats);
}

/** This booking's own seats, out of the ones taken on its coach. */
export function seatsOfBooking(
  seats: EventBusSeat[],
  registrationId: string
): EventBusSeat[] {
  return seats
    .filter((seat) => seat.registrationId === registrationId)
    .sort((a, b) => a.seat - b.seat);
}

/**
 * How a coach's seats are laid out: rows of four with the aisle down the
 * middle, which is every 50-60 seat coach that runs this route.
 *
 * Returned as rows rather than drawn here, so the same arithmetic serves the
 * traveller's plan and anything printed later. The last row is short where the
 * coach's seat count is not a multiple of four, which is usual - a back row of
 * five is left as the remainder rather than invented.
 */
export function coachRows(perCoach: number, across = 4): number[][] {
  const rows: number[][] = [];
  for (let seat = 1; seat <= perCoach; seat += across) {
    const row: number[] = [];
    for (let offset = 0; offset < across && seat + offset <= perCoach; offset += 1) {
      row.push(seat + offset);
    }
    rows.push(row);
  }
  return rows;
}
