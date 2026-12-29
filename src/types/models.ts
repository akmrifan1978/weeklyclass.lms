import type { Timestamp } from 'firebase/firestore';
import type { AudienceMode } from './audience';
import type { PermissionMap } from './permissions';

/** Firestore timestamps arrive as `Timestamp`; we write `Date`/serverTimestamp. */
export type FireDate = Timestamp | Date | null;

export type UserRole = 'admin' | 'teacher' | 'student';
/**
 * `suspended` and `blocked` both stop somebody signing in, and are kept apart
 * because they are said for different reasons: suspended is a pause, blocked
 * is a decision. `inactive` is what a removed account is left as.
 */
export type UserStatus = 'active' | 'inactive' | 'suspended' | 'blocked' | 'pending';
export type ContentStatus = 'draft' | 'published' | 'archived';
export type LanguageCode = 'en' | 'ta' | 'si' | 'ar';

export interface BaseDoc {
  id: string;
  createdAt?: FireDate;
  updatedAt?: FireDate;
  createdBy?: string;
  /** Soft delete — records are hidden, never destroyed, unless purged by admin. */
  deleted?: boolean;
}

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------

/** A bookmarked surah, as saved on the device and on the account. */
export interface QuranBookmark {
  surah: number;
  name: string;
  arabicName: string;
  /** When it was made, in milliseconds. The newer of two copies wins. */
  at: number;
}

export interface AppUser extends BaseDoc {
  uid: string;
  fullName: string;
  /** Lowercased, unique. Mirrored into `usernames/{username}` for lookup. */
  username: string;
  /** Contact address. NOT unique — a household may share one inbox. */
  email: string;
  /**
   * The address the account signs in with. Equal to `email` unless that was
   * already held by another account, in which case it is derived from the
   * mobile number instead. Absent on accounts created before this existed.
   */
  authEmail?: string;
  /**
   * The number as the person typed it, leading zero kept: "0567560387".
   * Unique together with the country code - one number, one account.
   */
  mobile: string;
  /** "+966". Absent on accounts saved before country codes; those are Saudi numbers. */
  mobileCountryCode?: string;
  /** "+966567560387", for calling and WhatsApp links. */
  mobileE164?: string;
  role: UserRole;
  status: UserStatus;
  country: string;
  language: LanguageCode;
  /**
   * Per-dashboard language choices, so they follow someone to a new device.
   * The device's own stored choice wins where the two disagree.
   */
  dashboardLanguages?: Partial<Record<string, LanguageCode>>;
  /**
   * The daily Qur'an reading plan, mirrored from the device so it survives a
   * new phone. The device copy is the source of truth — see quranPlanService.
   */
  quranPlan?: unknown;
  /**
   * The surah they bookmarked, kept with the account so it follows them to
   * another phone or computer. See quranBookmarkService.
   */
  quranBookmark?: QuranBookmark | null;
  profileImage?: string | null;
  organizationId?: string | null;
  branchId?: string | null;
  classId?: string | null;
  /** Teachers may be assigned to several classes. */
  classIds?: string[];
  permissions?: PermissionMap;
  lastLoginAt?: FireDate;
  /**
   * Set by an admin to force a new password at the next sign-in.
   *
   * A flag, not a lock: it holds the person on a change-password screen until
   * they choose a new one. It cannot invalidate the old password, because only
   * the Admin SDK can do that — see userService.requirePasswordChange.
   */
  mustChangePassword?: boolean;
  /**
   * May rename other administrators.
   *
   * Not in the permission map and not settable from any screen — it is granted
   * by editing the user document directly. A privilege whose entire job is to
   * limit what one admin may do to another cannot be one an admin can hand
   * themselves, and the permissions screen is a screen admins can reach.
   */
  superAdmin?: boolean;

  // Student-specific
  studentId?: string;
  dateOfBirth?: string | null;
  gender?: 'male' | 'female' | null;
  /**
   * The teachers who come with this student's class group.
   *
   * Nobody chooses these. A student joins a group, and the group decides who
   * teaches them, so the allocation is copied from the class at registration
   * and kept in step afterwards — by userService when a student is moved to a
   * different group, and by orgService when a group's teachers change.
   *
   * Copied rather than looked up because the places that need it are lists:
   * an admin scanning who teaches whom, or a teacher's own roll. Resolving a
   * class document per row would turn one query into fifty.
   *
   * The class remains the source of truth. If these two ever disagree, the
   * class is right and this is stale — which is why both propagation paths
   * rewrite it wholesale rather than merging into it.
   */
  assignedTeacherIds?: string[];
  assignedTeacherNames?: string[];

  // Teacher-specific
  teacherId?: string;
  qualification?: string;
  /**
   * Whether this teacher appears on the public website.
   *
   * Opt-in and off by default. Nothing about a member of staff reaches a
   * signed-out visitor until an admin turns this on for them personally —
   * see publicSiteService for what is copied across when they do, and for
   * why the address and the mobile number never are.
   */
  publicProfile?: boolean;
  /** What they teach, in their own words, for that public profile. */
  publicSubjects?: string;

  /** Expo / FCM push tokens, keyed by device id. */
  pushTokens?: Record<string, string>;
  /**
   * Whether this person has notifications switched on, on at least one device.
   *
   * A summary, written by their own device - the subscriptions themselves are
   * readable by nobody, so this is how an admin can see who a notification will
   * actually reach. It can be out of date in one direction: somebody who
   * revokes permission in their browser settings, rather than in the app, still
   * reads as on until the app next looks.
   */
  pushEnabled?: boolean;
  pushEnabledAt?: FireDate;

  /** When the registration declaration was accepted. */
  declarationAcceptedAt?: FireDate;
}

/** `usernames/{usernameLower}` — enforces global username uniqueness. */
export interface UsernameIndex {
  uid: string;
  /** Contact address, kept for display. */
  email: string;
  /** What sign-in actually uses; falls back to `email` on older rows. */
  authEmail?: string;
  role: UserRole;
}

/** `mobiles/{mobileKey}` — the real uniqueness constraint on an account. */
export interface MobileIndex {
  uid: string;
  username: string;
  authEmail?: string;
}

// ---------------------------------------------------------------------------
// Organisation hierarchy: Organization > Branch > Class
// ---------------------------------------------------------------------------

export interface Organization extends BaseDoc {
  name: string;
  description?: string;
  status: 'active' | 'inactive';
}

export interface Country extends BaseDoc {
  name: string;
  /** ISO 3166-1 alpha-2, e.g. "SA", "LK", "IN", "GB". */
  code: string;
  dialCode?: string;
  status: 'active' | 'inactive';
}

export interface Branch extends BaseDoc {
  name: string;
  organizationId: string;
  countryCode: string;
  city?: string;
  address?: string;
  contactEmail?: string;
  contactPhone?: string;
  timezone?: string;
  status: 'active' | 'inactive';
}

/** The age bands classes are organised into. */
export type AgeBand = 'children' | 'teenagers' | 'adults';

/**
 * Who a class group is for.
 *
 * `mixed` exists because not every group is separated — a lecture open to
 * everybody is a real thing — and because a class created before this field
 * existed has no answer to the question. Making the absence explicit is better
 * than defaulting it to one of the two and quietly mis-sorting people.
 */
export type ClassGender = 'male' | 'female' | 'mixed';

export interface ClassRoom extends BaseDoc {
  name: string;
  code?: string;
  description?: string;
  /**
   * The two axes a class group is organised by, alongside its name.
   *
   * They are kept as their own fields rather than parsed out of the name so
   * they can be filtered on — the registration screen shows a student only the
   * groups matching the gender they gave, and a teacher's list is scoped the
   * same way. A name like "Children - Male" is for people to read; these are
   * for the app to reason about.
   */
  ageBand?: AgeBand;
  gender?: ClassGender;
  branchId: string;
  organizationId?: string;
  /** Primary teacher. */
  teacherId?: string | null;
  /** All teachers permitted to act on this class. */
  teacherIds: string[];
  /**
   * Their names, copied onto the group.
   *
   * Denormalised for one specific reason: the registration screen has to name
   * the teachers a student is about to be assigned to, and it runs signed out
   * — it cannot read the users collection, and it should not be able to. The
   * names are written here whenever the group is saved, so the one screen that
   * needs them can have them without opening up everything else about a
   * teacher to the public.
   */
  teacherNames?: string[];
  subjectIds?: string[];
  language: LanguageCode;
  schedule?: string;
  studentCount?: number;
  status: 'active' | 'inactive';
}

/**
 * `publicTeachers/{uid}` — the profile a visitor may read.
 *
 * A deliberate subset of AppUser. Every field here is one an admin chose to
 * publish; everything else about the account, contact details included, stays
 * in `users` where only signed-in staff can reach it.
 */
export interface PublicTeacher extends BaseDoc {
  name: string;
  qualification?: string | null;
  /** Free text, typed by the admin: "Aqeedah, Tajweed". */
  subjects?: string | null;
}

/**
 * `publicLessons/{lessonId}` — the syllabus line for one lesson.
 *
 * Title, subject, week and length: what a prospectus prints. The description,
 * the video, the audio and the PDF are all absent, so the public page can list
 * the curriculum while the material stays with the class it was written for.
 */
export interface PublicLesson extends BaseDoc {
  title: string;
  subject?: string | null;
  weekNumber: number;
  duration?: number | null;
  language: LanguageCode;
  className?: string | null;
  /** Only present where that teacher has a public profile of their own. */
  teacherName?: string | null;
}

export interface Subject extends BaseDoc {
  name: string;
  code?: string;
  description?: string;
  status: 'active' | 'inactive';
}

// ---------------------------------------------------------------------------
// Learning content
// ---------------------------------------------------------------------------

export interface Lesson extends BaseDoc {
  title: string;
  description: string;
  weekNumber: number;
  subject?: string;
  teacherId?: string | null;
  classId: string;
  branchId?: string | null;
  videoUrl?: string | null;
  audioUrl?: string | null;
  pdfUrl?: string | null;
  imageUrl?: string | null;
  /**
   * Who gave the lesson, and where, in words.
   *
   * Free text rather than a link to a user record. The speaker is often a
   * visiting scholar with no account here, and a lesson recorded at another
   * masjid still needs the masjid named — neither fits a dropdown of this
   * centre's own teachers.
   */
  speaker?: string | null;
  venue?: string | null;
  language: LanguageCode;
  /** Minutes. */
  duration?: number;
  publishDate?: FireDate;
  status: ContentStatus;
}

export type VideoKind = 'video' | 'recording';

export interface VideoItem extends BaseDoc {
  title: string;
  description?: string;
  speaker?: string;
  /** Where the programme was held, e.g. "Jeddah Dawah Center — Tamil Section". */
  venue?: string;
  /**
   * Town or country, kept apart from the venue.
   *
   * "Jeddah Dawah Center" and "Jeddah, Saudi Arabia" answer different questions —
   * one names the room, the other places it — and squeezing both into one field
   * makes it useless for grouping by either.
   */
  location?: string;
  /** Subject of the session, used for grouping and search. */
  topic?: string;
  /** Event/recording date, distinct from createdAt. */
  date?: FireDate;
  thumbnail?: string | null;

  // Branding is COPIED onto each recording rather than read from settings at
  // display time. Changing the organisation logo must not silently restyle
  // everything ever published — each recording keeps the identity it went out
  // with. New recordings pick up the current default when they are created.
  logoUrl?: string | null;
  bannerUrl?: string | null;
  videoUrl: string;
  /** Minutes. */
  duration?: number;
  language: LanguageCode;
  branchId?: string | null;
  classId?: string | null;
  teacherId?: string | null;
  /** Exactly one document should have this true; enforced by videoService. */
  isFeatured: boolean;
  /**
   * Broadcasting right now. A YouTube Live link embeds exactly like any other
   * video, so this changes nothing technical — it drives the LIVE badge and
   * pushes the item to the top of the student's home screen, which is the part
   * that actually matters when something is happening at this moment.
   */
  isLive?: boolean;
  kind: VideoKind;
  /**
   * Where imported content came from. binbaz.org.sa permits copying "on
   * condition that the source is cited", so for anything imported from there
   * these are not decoration — the attribution is the licence, and the screen
   * that shows the content shows them too.
   */
  sourceUrl?: string | null;
  sourceName?: string | null;
  status: ContentStatus;
}

export interface Article extends BaseDoc {
  title: string;
  content: string;
  summary: string;
  author: string;
  image?: string | null;
  language: LanguageCode;
  publishedAt?: FireDate;
  isFeatured: boolean;
  status: ContentStatus;
}

export type MaterialType = 'pdf' | 'audio' | 'image' | 'document' | 'link';

export interface Material extends BaseDoc {
  title: string;
  description?: string;
  type: MaterialType;
  url: string;
  /** Storage path, kept so the file can be deleted alongside the record. */
  storagePath?: string | null;
  /** Bytes. */
  size?: number;
  classId?: string | null;
  branchId?: string | null;
  lessonId?: string | null;
  language: LanguageCode;
  status: ContentStatus;
}

// ---------------------------------------------------------------------------
// Calendar
// ---------------------------------------------------------------------------

export type AudienceRole = 'all' | 'students' | 'teachers';

/**
 * Where an online class is hosted. Nothing is integrated with these services —
 * the app stores and opens a link, which is what keeps online classes free and
 * lets a branch use whichever platform it already has.
 */
export type MeetingProvider = 'zoom' | 'meet' | 'other';

/**
 * Whether an event is open for booking, and on what terms.
 *
 * `openingSoon` exists because announcing an event before booking opens is the
 * normal way these are run — people need to know it is coming and put the date
 * aside. Without it the choice is to hide the event or to let people book before
 * anyone is ready to take payment.
 */
export type RegistrationStatus = 'openingSoon' | 'open' | 'closed';

/**
 * Age bands, because a family books together and a coach seat for a babe in
 * arms is not the same product as one for an adult.
 */
export type AgeGroup = 'infant' | 'child' | 'teenage' | 'adult';

export type Gender = 'male' | 'female';

export const AGE_GROUPS: AgeGroup[] = ['infant', 'child', 'teenage', 'adult'];

export interface EventRegistrationSettings {
  status: RegistrationStatus;
  /** Null means unlimited; a number is a hard cap the booking honours. */
  capacity: number | null;
  /**
   * The default price per person. Used for any age group with no price of its
   * own, and as the only price when the organiser has not set bands.
   */
  price: number;
  /**
   * Price per age band. Absent groups fall back to `price`, so an organiser who
   * only wants to make infants free sets that one number and nothing else.
   */
  pricesByAgeGroup?: Partial<Record<AgeGroup, number>>;
  currency: string;
  /**
   * Label for an extra reference the organiser needs from each booking — a
   * Nusuk number for an Umrah trip, a passport number for a coach crossing a
   * border. Absent means the field is not shown at all.
   */
  referenceLabel?: string | null;
  /**
   * Label for an ID number asked of EVERY participant, the booker included -
   * "Iqama Number" on a Umrah package, "Passport No." on a trip that leaves
   * the country. Absent means nobody is asked for one.
   *
   * A LABEL THE ORGANISER TYPES, like `referenceLabel` above and for the
   * same two reasons. It is their words in their language, so nothing here
   * has to be translated into four; and what a trip must collect differs by
   * trip, so a fixed "Iqama" field would be wrong the first time somebody
   * runs a coach to Bahrain.
   *
   * THE NUMBERS THEMSELVES ARE NOT STORED ON THE BOOKING. They live in
   * `bookingIdNumbers`, one document per booking, because a document is
   * granted whole or not at all and these must not be readable by everybody
   * who may read a door list.
   */
  participantIdLabel?: string | null;
  /**
   * Label for a SECOND number asked of every participant - a Nusuk permit on
   * an Umrah or Hajj package, which is issued per person and not per family.
   *
   * Separate from `referenceLabel` above, which asks ONCE per booking. A
   * permit number was collected there to begin with and that was wrong: a
   * party of five holds five permits, and one box for the family either
   * records one of them or none.
   *
   * Kept beside the ID number rather than merged with it because the two
   * answer different questions - who this person is, and what they are
   * permitted to do - and a manifest prints them in different columns.
   * Stored in the same private document for the same reason that one is.
   */
  participantPermitLabel?: string | null;
  /**
   * The coaches this event travels on, in the order they are filled.
   *
   * NAMED BY THE ORGANISER - "Bus A", "Bus B" - rather than generated, so
   * the words on a family's ticket are words somebody chose, in the language
   * they chose them in. Absent or empty means this event has no coaches and
   * nothing about buses appears anywhere.
   */
  buses?: string[] | null;
  /** How many places each coach holds. Every coach is assumed the same. */
  busSeats?: number | null;
  /** Shown in place of the usual "registration closed" wording. */
  note?: string | null;
  /**
   * An invite link to the event's WhatsApp group, handed to people who book.
   *
   * A link the organiser creates in WhatsApp and pastes here. Nothing is
   * automated and nothing could be: WhatsApp has no free interface for making
   * a group or adding somebody to one, so the honest version of "add attendees
   * to the group" is to give each of them the door and let them walk through
   * it.
   *
   * It lives inside `registration` rather than on the event because it is for
   * people who booked. That also keeps it out of the public schedule copy,
   * which only ever carries a boolean saying whether an event takes bookings —
   * an invite link on a page a stranger can read would let anybody join.
   */
  whatsappLink?: string | null;
  /**
   * Whether the people who paid may see a statement for this event.
   *
   * Off until an admin turns it on, per event, because an event's accounts are
   * the organisers' business until they decide otherwise. When it is on, each
   * attendee sees a statement of their OWN payment - what they paid, for how
   * many seats, and when - which is the receipt somebody asks for. It never
   * shows one family what another paid.
   */
  statementVisible?: boolean;
  /**
   * Whether the people booking are shown what it costs.
   *
   * Off by default, so every existing event keeps showing its price. Turned
   * on, the price per band, the price table, the total fee, the amount owed
   * and the figures on the ticket all leave the participant's side of the
   * app, and a booking ends with a message asking them to settle their
   * contribution with the organiser.
   *
   * NOTHING IS HIDDEN FROM THE ORGANISER, and nothing is hidden from the
   * accounts: the booking still carries its amount, the bookings list still
   * shows it, and the event's income is counted exactly as before. This
   * decides what is displayed to the person booking, never what is recorded.
   */
  hideAmount?: boolean;
  /**
   * Whether this event asks for a contribution at all.
   *
   * Stated by the organiser rather than guessed from the amount, because the
   * amount is optional: plenty of gatherings ask each family to contribute
   * what was allocated to them, and that figure is settled face to face and
   * never typed in here.
   *
   * So an event can ask for a contribution and hold no number, and reading
   * `price == 0` as "free" would put a Free badge on exactly that event.
   *
   * Absent on every event saved before this existed, which is why nothing
   * reads it on its own: `asksForContribution` falls back to the amounts.
   */
  contributionRequired?: boolean;
}

/**
 * One named person on a booking.
 *
 * Stored rather than counted, because an organiser chartering a bus needs the
 * names, and a headcount cannot be turned back into one.
 */
export interface EventParticipant {
  name: string;
  gender: Gender;
  ageGroup: AgeGroup;
  /** What this person was charged, frozen at booking time. */
  price: number;
}

/** One person's booking. Lives in its own collection; see supportService. */
/**
 * What a stranger with a camera may learn from a ticket.
 *
 * The QR on a ticket used to carry the six-character code and nothing else, so
 * scanning it produced the string "A7K3PQ" - true, useless, and identical in
 * appearance to a scan that had failed. It now carries a link to a page, and
 * this is the document that page reads.
 *
 * WHAT IS IN IT is decided by who can read it, which is anybody holding the
 * ticket: the event, the date, the door the ticket is for, how many seats, and
 * whether it is valid. The holder is named only as a first name and an initial
 * - enough for a steward to match the person in front of them, not enough to
 * be a directory of who is attending. No mobile number, no email, no amount
 * paid, no participant list. A document is granted whole or not at all, so
 * anything a stranger may read has to be a document holding only that.
 */
export interface PublicTicket extends BaseDoc {
  /** The printed code, which is also this document's id. */
  code: string;
  registrationId: string;
  eventTitle: string;
  date?: string | null;
  startTime?: string | null;
  venue?: string | null;
  /** "Mohamed R." */
  holder: string;
  /** The registration number, so a scan shows what the ticket in the app does. */
  serial?: number | null;
  seats: number;
  status: BookingStatus;
  paid?: boolean;
  /**
   * Which coach, by name.
   *
   * It belongs on a document a stranger may read because the person who
   * needs it most is the steward at the coach door, who has the ticket in
   * front of them and no account. "Bus B" identifies a vehicle, not a
   * person: it is the one fact here that is useless to anybody who is not
   * standing beside that bus.
   */
  bus?: string | null;
}

/**
 * One seat on one coach, held by one booking.
 *
 * THE DOCUMENT ID IS THE SEAT: `<eventId>_<coach>_<seat>`. Claiming a seat is
 * creating its document, and a create is refused where one already exists, so
 * the database itself is what stops two families taking seat 12 - not a count,
 * not a transaction, and not a map that something has to keep in step.
 *
 * `bus` and `seat` are stored as well as spelled into the id because drawing a
 * coach plan is a query by event and coach, and a query cannot read ids.
 */
export interface EventBusSeat extends BaseDoc {
  eventId: string;
  /** The coach's name, exactly as the event names it. */
  bus: string;
  /** 1-based, as printed on the coach. */
  seat: number;
  /**
   * The booking sitting here, or EMPTY on a seat an organiser has held back.
   *
   * Empty is what marks a reservation, and it is the field that decides -
   * `reserved` below is a label on it, not the fact itself. A seat kept for a
   * guide, for an elder who cannot climb to the back, or simply left free is
   * a seat with no booking in it, and anything reading these should ask
   * whether there is a booking rather than whether somebody set a flag.
   */
  registrationId: string;
  /**
   * Why this seat is held back, for the organiser who finds it next month.
   *
   * Only on a reservation. A blocked seat with no reason against it is a seat
   * somebody frees on the morning because nobody remembers what it was for.
   */
  reserved?: boolean;
  note?: string | null;
  /**
   * The account holding this seat. Deliberately the only thing here that points
   * at a person, and it points weakly.
   *
   * NO NAME IS STORED. Every signed-in member can read these documents, because
   * a seat cannot be drawn as taken without being read, and Firestore grants a
   * document whole or not at all - so a name here would be a passenger list
   * handed to anybody with an account. A uid names nobody, and a member cannot
   * list users to turn one into a name. Names live on the booking, which only
   * staff may read, and a manifest joins the two by `registrationId`.
   */
  userId: string;
}

/**
 * One line of an event's accounts: money in that did not come from a booking,
 * or money out.
 *
 * Booking income is deliberately absent - it lives on the bookings, frozen at
 * booking time, and a copy here would be the same riyal in two places, free to
 * disagree with itself.
 */
/**
 * A code that admits somebody to an event without paying.
 *
 * THE DOCUMENT ID IS THE CODE, in capitals. Two codes cannot collide, looking
 * one up is a direct read rather than a query, and the security rules can
 * check a claimed code on the booking itself — none of which is true of a
 * code stored in a field.
 *
 * Only "free" exists for now, and the kind is stored anyway so that a
 * half-price code can be added later without every existing document needing
 * to be rewritten to say what it already is.
 */
export interface PromoCode extends BaseDoc {
  /** Capitals, no spaces. Equal to the document id. */
  code: string;
  kind: 'free';
  /**
   * The one event it works on, or null for any event that charges.
   *
   * Scoped by default in the organiser's mind — "a code for the Umrah trip" —
   * so the form asks for an event and only a deliberate choice makes it
   * general.
   */
  eventId?: string | null;
  eventTitle?: string | null;
  /** Null means no limit. Counted in `usedCount` as bookings redeem it. */
  maxUses?: number | null;
  usedCount: number;
  /** Off without deleting, so a code can be stopped and its history kept. */
  active: boolean;
  /** ISO date. Absent means it never expires. */
  expiresOn?: string | null;
  /** Who it was given to, or why. For the organiser's own records. */
  note?: string | null;
}

/**
 * The ID numbers given for one booking's participants.
 *
 * ITS OWN DOCUMENT, not a field on the booking, and that is the entire
 * design. Firestore grants a document whole or not at all, so an Iqama
 * number written onto a registration is readable by everyone who may read
 * registrations - which is every member of staff who helps at a door. A
 * government ID number is not door-list material.
 *
 * Here it can be granted to admins and to the family it describes, and to
 * nobody else. The same reasoning built `PublicTicket`, from the other end:
 * what a stranger may read has to be a document holding only that.
 *
 * THE DOCUMENT ID IS THE REGISTRATION ID. No query, and no way for a
 * booking and its numbers to drift apart.
 *
 * Written only where the event asks for one - see `participantIdLabel`. An
 * event that asks for nothing has no document here at all, which is the
 * cheapest possible way to store nothing.
 */
export interface BookingIdNumbers extends BaseDoc {
  registrationId: string;
  eventId: string;
  /** The account that booked. The rules read this to grant the family. */
  userId: string;
  /**
   * One entry per participant, in booking order.
   *
   * The name travels with the numbers because they are useless apart: a list
   * of five numbers tells nobody which belongs to the child. Matching by
   * position alone would break the first time a party is edited.
   *
   * `permitNumber` is absent on entries written before permits were asked
   * for per person rather than per booking.
   */
  entries: { name: string; idNumber: string; permitNumber?: string }[];
}

export interface EventFinanceEntry extends BaseDoc {
  /** The event this belongs to. Every read is filtered by it. */
  eventId: string;
  eventTitle: string;
  type: 'income' | 'expense';
  /**
   * A PLANNED figure rather than a real one — a budget line.
   *
   * The budget and the accounts are the same shape (a category and an amount,
   * in or out), so they are the same document with this one flag to tell them
   * apart. That keeps them in one collection, under one set of rules, read in
   * one query: a screen showing "planned 4,000, spent 3,250" would otherwise
   * cost two reads to say one thing.
   *
   * Absent means a real one, so every entry recorded before budgets existed is
   * still an actual. Nothing that counts money may count a planned figure:
   * `summarise` filters these out of every total it calls received, spent or
   * net, and they are reported on their own.
   */
  planned?: boolean;
  /** What it was: "Hall and seating", "Donation from Br. Yusuf". */
  title: string;
  category: string;
  amount: number;
  currency: string;
  /** ISO date: of the payment for an actual, of the event for a budget line. */
  date: string;
  /** Who it was paid to, or received from. */
  party?: string | null;
  note?: string | null;
  /** A photograph of the receipt, on the image service the app already uses. */
  receiptUrl?: string | null;
}

export interface EventRegistration extends BaseDoc {
  eventId: string;
  eventTitle: string;
  userId: string;
  userName: string;
  userMobile?: string | null;
  userEmail?: string | null;
  /**
   * Everyone on this booking, the person who made it included.
   *
   * The first entry is always the booker, so a list of attendees reads in the
   * order a family would present itself at the door.
   */
  participants: EventParticipant[];
  /** Seats taken — the number of participants, kept for querying and sorting. */
  seats: number;
  /** The sum of the participants' prices, frozen at booking time so a later
   *  price change is not applied retrospectively to someone who already paid. */
  amount: number;
  /** Whatever `referenceLabel` asked for, if anything. */
  reference?: string | null;
  /**
   * This booking's place in the order they came in: 1 for the first family to
   * register, 2 for the next.
   *
   * Given once, at the moment the booking is made, and never recomputed. The
   * alternative — numbering a list on screen — gives the same family a
   * different number on the organiser's phone than on their own ticket, and a
   * different one again the week after somebody cancels. A number anybody
   * might read out at a door has to mean one booking for good.
   *
   * Gaps are expected and are not a fault: a declined or deleted booking keeps
   * its number the way a void invoice keeps its own.
   *
   * Absent on the bookings made before numbering existed, until they are
   * backfilled.
   */
  serial?: number;
  /**
   * The coach this party travels on, by name, or null for none.
   *
   * ONE COACH FOR THE WHOLE PARTY, always. A family split over two buses is
   * a family that will not board, so a party that does not fit in what is
   * left of a coach is put on the next one with room rather than divided -
   * the gap it leaves behind is filled by the next booking small enough.
   *
   * Null is a real answer and not a fault: it means every coach was too
   * full to take this party whole, which the organiser needs to see rather
   * than have papered over.
   */
  bus?: string | null;
  /**
   * A visitor an admin put on the list, who never booked and pays nothing.
   *
   * The booking carries the admin's `userId` so that one invariant holds
   * everywhere: a booking's userId is the account that wrote it. This flag is
   * what says the place is not theirs - the personal bookings list filters on
   * it, and the security rules read it to allow the write at all.
   */
  walkIn?: boolean;
  /**
   * The code that admitted this party free, and what it would have cost.
   *
   * Both recorded, because a booking owing nothing on a paid event is either
   * an invitation or a mistake, and only the code tells them apart. The
   * waived figure is what the accounts would have taken, which is the number
   * an organiser wants when deciding whether to keep issuing codes.
   */
  promoCode?: string | null;
  promoWaived?: number;
  /**
   * When the confirmation email went out, or null while one is owed.
   *
   * This IS the queue the local mail service works from — null means unsent, a
   * timestamp means done. Written null by the app rather than left absent,
   * because Firestore cannot query for a field that is not there.
   */
  confirmationEmailedAt?: FireDate;
  currency: string;
  /**
   * A booking is requested, not granted.
   *
   * `pending` still holds the seats — an organiser deciding overnight must not
   * find the event oversold by morning — but it is not yet a ticket. Only once
   * an admin confirms does the booker get something to show at the door.
   */
  status: BookingStatus;
  /** When it was confirmed, and by whom. Absent while pending. */
  confirmedAt?: unknown;
  confirmedBy?: string | null;
  /**
   * Who actually walked through the door, and when.
   *
   * A SEPARATE QUESTION FROM `status`, and the gathering is the reason the
   * two cannot be folded together: a confirmed booking says a place was
   * granted, not that anybody used it. Four of the places at a family
   * gathering are always somebody who stayed at home, and an organiser
   * ordering food from the approved count orders for them too.
   *
   * `arrivedSeats` is how many of the party turned up, which defaults to
   * all of them because that is the common case and the door is not the
   * place to ask a family to count themselves. It is corrected from the
   * list afterwards when somebody says four of us came, not five.
   *
   * Absent means not seen at the door. It is never written false: a
   * booking nobody scanned and a booking scanned and turned away are
   * different facts, and only the second of them is this field's business.
   */
  arrivedAt?: FireDate;
  arrivedBy?: string | null;
  arrivedSeats?: number | null;
  /** When a pending request was declined, by whom, and why. */
  rejectedAt?: unknown;
  rejectedBy?: string | null;
  /**
   * Shown to the person who asked. Optional, and worth writing: "the hall is
   * full" and "we could not reach you" are different answers, and neither is
   * conveyed by the word "rejected" on its own.
   */
  rejectionReason?: string | null;
  /** Set by an admin once payment is in hand IN FULL. */
  paid?: boolean;
  /**
   * How much has actually been received, which may be part of the total.
   *
   * People pay a deposit and settle later — for a trip, most do. Before this
   * existed the only answer was yes or no, so a family who had paid half were
   * recorded as unpaid and the event's income was understated by everything
   * already in hand.
   *
   * Absent means the old yes/no answer still applies, so every booking taken
   * before today reads correctly: `paid` true means the whole amount, false
   * means nothing. Read it through `receivedOn()` rather than directly.
   */
  paidAmount?: number;
  /**
   * How much has been given back, and when.
   *
   * A cancelled booking that was paid for leaves money owed to a person, and
   * an event's accounts have to show it leaving again — otherwise the income
   * stays on the books for a seat nobody used. Written in the same action as
   * the cancellation, because the rules refuse to touch a cancelled booking
   * afterwards.
   */
  refundedAmount?: number;
  refundedAt?: FireDate;
  /**
   * When the money was marked received.
   *
   * Kept so the attendee's statement can say *when* they paid rather than
   * only that they did. `updatedAt` would have been wrong for this: it moves
   * every time anything on the booking is edited, so a note added in March
   * would re-date a payment made in January.
   */
  paidAt?: FireDate;
  notes?: string | null;
}

/**
 * Where a booking stands.
 *
 *  confirmed — there was room, the place is theirs, the ticket exists.
 *  pending   — asked for, not granted. Either the event was already full when
 *              they asked, or the organiser reviews every booking by hand.
 *  rejected  — the organiser considered a pending request and declined it.
 *  cancelled — it was granted and then given up, by either side.
 *
 * `rejected` is deliberately distinct from `cancelled`. One is a decision made
 * about somebody, the other is a place released, and a list that renders them
 * the same cannot tell an organiser who they still owe an answer to.
 *
 * None of these says anything about money — see `paid`. A confirmed booking is
 * a place held, not a payment received.
 */
/**
 * A booking's four steps, in the order the centre works through them.
 *
 *   pending          somebody has asked for places. Nothing is promised.
 *   awaitingPayment  an admin has approved it and the seats are held, but the
 *                    money has not arrived, so there is no ticket yet.
 *   confirmed        paid, and the ticket with its QR code is valid at the door.
 *
 * The middle step is the one that was missing: approving used to confirm
 * outright, which issued a valid ticket to somebody who had not paid. A free
 * event has nothing to wait for and goes from pending straight to confirmed.
 */
export type BookingStatus =
  | 'pending'
  | 'awaitingPayment'
  | 'confirmed'
  | 'rejected'
  | 'cancelled';

export interface CalendarEvent extends BaseDoc {
  title: string;
  description?: string;
  /** ISO date `YYYY-MM-DD` — queryable and timezone-stable for day grouping. */
  date: string;
  /** `HH:mm` 24h. */
  startTime: string;
  endTime: string;
  /** Venue name, for a session that also has a physical room. */
  venue?: string;
  /** Town or country — see the note on VideoItem.location. */
  location?: string;
  /** Subject of the session. */
  topic?: string;
  speaker?: string;
  /** Kept for events created before sessions could have several teachers. */
  teacherId?: string | null;
  /**
   * Everyone conducting this session.
   *
   * A class here is often taught by more than one person at once — a lead and a
   * second for the girls' side, or two teachers splitting a long session — so
   * this is a list, not a single id. `teacherId` above remains the first entry
   * for anything created before this existed.
   */
  teacherIds?: string[];

  /**
   * Online meeting. `provider` only decides the label and icon on the join
   * button — the link is what actually matters, and any provider works.
   */
  meetingProvider?: MeetingProvider;
  meetingUrl?: string | null;
  /** Meeting ID / passcode, shown for people who join from the app manually. */
  meetingId?: string | null;
  meetingPasscode?: string | null;

  // Branding is copied onto the event, exactly as it is for recordings, so a
  // published session keeps the identity it was announced with.
  logoUrl?: string | null;
  bannerUrl?: string | null;

  // --- Registration -------------------------------------------------------
  //
  // Absent on an ordinary calendar entry. An event only takes bookings once
  // `registration` is set, which keeps a class reminder and a ticketed family
  // gathering in one collection without one pretending to be the other.
  registration?: EventRegistrationSettings;
  /**
   * How many seats are taken.
   *
   * Denormalised onto the event so a list of twenty events costs twenty reads
   * rather than twenty aggregate queries. It is maintained by the booking
   * transaction, which is the only thing that may change it.
   */
  registeredCount?: number;
  /**
   * Places taken on each coach, keyed by the coach's name.
   *
   * Here on the event for the same reason `registeredCount` is: the booking
   * transaction already reads and writes this document, so a coach cannot be
   * oversold by two families pressing Book in the same second. Counting it
   * instead by reading every booking would be a query inside a transaction
   * that retries, which is both slow and wrong.
   */
  busLoad?: Record<string, number>;
  /**
   * The last registration number handed out for this event.
   *
   * Distinct from `registeredCount` in both what it counts and why. That one
   * is SEATS, it is the number capacity is judged against, and it goes down
   * again when a booking is cancelled. This one is BOOKINGS, it only ever goes
   * up, and a cancellation does not give the number back — otherwise the next
   * family to register would be handed a number another family is holding.
   */
  registrationSerial?: number;
  branchId?: string | null;
  classId?: string | null;
  targetAudience: AudienceRole;
  /** Precomputed for ordering/queries: `date` + `startTime` as a real instant. */
  startsAt: FireDate;
  status: 'scheduled' | 'cancelled' | 'completed';
}

// ---------------------------------------------------------------------------
// Support, feedback and Q&A
// ---------------------------------------------------------------------------

/**
 * What someone is writing in about. One collection rather than four, because a
 * complaint and a piece of feedback need exactly the same handling — reach the
 * admin, get a reply, be closed — and splitting them would give the admin four
 * inboxes to remember to check.
 */
export type SupportKind =
  | 'feedback'
  | 'complaint'
  | 'question'
  | 'contact'
  // The one kind that can be filed by somebody who is NOT signed in — that is
  // the whole point of it. See the rule and supportService.requestPasswordHelp.
  | 'passwordHelp';

export type SupportStatus = 'open' | 'answered' | 'closed';

export interface SupportRequest extends BaseDoc {
  kind: SupportKind;
  subject: string;
  message: string;
  /**
   * Who wrote it. Kept denormalised so the inbox needs no second read.
   *
   * Null for a `passwordHelp` request, which by definition comes from somebody
   * who could not sign in: there is no uid or role to record, and `userName` is
   * whatever they typed at the login box for an admin to match by hand.
   */
  userId: string | null;
  userName: string;
  userRole: UserRole | null;
  userMobile?: string | null;
  classId?: string | null;
  branchId?: string | null;
  status: SupportStatus;
  /**
   * A star rating, 1-5, on a `feedback` request only.
   *
   * Kept beside the message rather than in a collection of its own, because a
   * rating without the sentence explaining it is a number nobody can act on,
   * and the two arrive together.
   */
  rating?: number | null;
  /**
   * The language it was written in, as the writer said so themselves.
   *
   * Not guessed from the text. It is recorded so the inbox can say what an
   * admin is about to read before they read it, and so a message in a language
   * they do not have can be offered for translation rather than left as a
   * paragraph they will quietly skip.
   */
  language?: LanguageCode | null;
  /** The admin's reply, visible to the person who wrote in. */
  reply?: string | null;
  repliedBy?: string | null;
  repliedByName?: string | null;
  repliedAt?: FireDate | null;
}

/**
 * A question asked in the open, for a class to see — not the same thing as a
 * support request, which is private between one person and the admin. Answers
 * here are teaching, so everyone in the class benefits from reading them.
 */
export interface QaQuestion extends BaseDoc {
  question: string;
  /**
   * A spoken question, uploaded alongside (or instead of) the text.
   *
   * Typing Tamil or Arabic on a phone is slow, and someone who reads more
   * easily than they write should still be able to ask. The text field stays
   * required as a short label so the list is scannable and searchable —
   * a wall of unlabelled play buttons is not a question list.
   */
  audioUrl?: string | null;
  audioSeconds?: number | null;
  askedBy: string;
  askedByName: string;
  classId?: string | null;
  /** Optionally tied to the online class it was asked during. */
  eventId?: string | null;
  answer?: string | null;
  /** A spoken answer. Teachers benefit from this at least as much as students. */
  answerAudioUrl?: string | null;
  answerAudioSeconds?: number | null;
  answeredBy?: string | null;
  answeredByName?: string | null;
  answeredAt?: FireDate | null;
  status: 'open' | 'answered';
  /** Staff can hide a question without deleting what someone wrote. */
  hidden?: boolean;
  /**
   * The Mowlavi the question is for, chosen by the asker.
   *
   * The name is COPIED onto the question, not looked up, so a question still
   * says who it was for after that Mowlavi is renamed or removed from the list.
   */
  scholarId?: string | null;
  scholarName?: string | null;
  /** The account that Mowlavi signs in with, copied when the question is asked. */
  scholarUserId?: string | null;
  /**
   * Set when an admin makes the answer public. Until then only the student
   * who asked is notified about the answer; from then on the class is told.
   */
  answerPublic?: boolean;
  answerPublicAt?: FireDate | null;
}

// ---------------------------------------------------------------------------
// Attendance
// ---------------------------------------------------------------------------

export type AttendanceStatus = 'present' | 'absent' | 'late' | 'excused';

export interface AttendanceRecord extends BaseDoc {
  studentId: string;
  studentName?: string;
  classId: string;
  branchId?: string | null;
  /** ISO `YYYY-MM-DD`. */
  date: string;
  /** `YYYY-MM` — lets monthly reports be a single equality query. */
  month: string;
  status: AttendanceStatus;
  note?: string;
  markedBy: string;
  lessonId?: string | null;
}

export interface AttendanceSummary {
  total: number;
  present: number;
  absent: number;
  late: number;
  excused: number;
  percentage: number;
}

// ---------------------------------------------------------------------------
// Quizzes & results
// ---------------------------------------------------------------------------

export type QuizStatus = 'draft' | 'published' | 'closed';

export interface Quiz extends BaseDoc {
  title: string;
  description?: string;
  classId: string;
  branchId?: string | null;
  teacherId?: string | null;
  lessonId?: string | null;
  language: LanguageCode;
  /** Minutes; 0 = untimed. */
  timeLimit: number;
  totalMarks: number;
  passMark: number;
  questionCount: number;
  /** Attempts allowed per student; 0 = unlimited. */
  maxAttempts: number;
  opensAt?: FireDate;
  closesAt?: FireDate;
  status: QuizStatus;
}

/** Stored at `quizzes/{quizId}/questions/{questionId}`. */
export interface Question extends BaseDoc {
  quizId: string;
  text: string;
  options: string[];
  /** Index into `options`. Never exposed to students before submission. */
  correctIndex: number;
  marks: number;
  order: number;
  explanation?: string;
}

/** Answers for one sitting of a quiz. */
export interface QuizAttempt extends BaseDoc {
  quizId: string;
  quizTitle: string;
  studentId: string;
  studentName?: string;
  classId: string;
  /** questionId -> selected option index. */
  answers: Record<string, number>;
  startedAt?: FireDate;
  submittedAt?: FireDate;
  attemptNumber: number;
  status: 'in_progress' | 'submitted';
}

export interface Result extends BaseDoc {
  attemptId: string;
  quizId: string;
  quizTitle: string;
  studentId: string;
  studentName?: string;
  classId: string;
  branchId?: string | null;
  score: number;
  totalMarks: number;
  percentage: number;
  correctCount: number;
  wrongCount: number;
  unansweredCount: number;
  grade: string;
  passed: boolean;
  completedAt?: FireDate;
}

// ---------------------------------------------------------------------------
// Notifications & announcements
// ---------------------------------------------------------------------------

export type NotificationTarget =
  | 'all'
  | 'students'
  | 'teachers'
  | 'class'
  | 'branch'
  | 'user';

export type NotificationKind = 'immediate' | 'scheduled';

export type NotificationCategory =
  | 'general'
  | 'class_reminder'
  | 'new_lesson'
  | 'new_video'
  | 'quiz_available'
  | 'quiz_closing'
  | 'new_article'
  | 'event_reminder'
  | 'attendance_reminder'
  /**
   * An admin answering something one person wrote in.
   *
   * Its own category rather than 'general' because it is addressed to one
   * student about one thing they asked, and because the rules distinguish a
   * broadcast somebody composed from the automatic tail of an action they were
   * already allowed to take.
   */
  | 'support_reply'
  /** A Live Q&A question, sent only to the Mowlavi it was asked of. */
  | 'qa_question'
  /** The Mowlavi's answer, sent only to the student who asked. */
  | 'qa_answer'
  | 'announcement';

export interface AppNotification extends BaseDoc {
  title: string;
  message: string;
  image?: string | null;
  category: NotificationCategory;
  kind: NotificationKind;
  targetRole: NotificationTarget;
  targetClassId?: string | null;
  targetBranchId?: string | null;
  /** Set when `targetRole === 'user'`. */
  userId?: string | null;
  /** Deep link route, e.g. `/student/quiz/abc123`. */
  route?: string | null;
  scheduledAt?: FireDate;
  sentAt?: FireDate;
  status: 'draft' | 'scheduled' | 'sent' | 'failed' | 'cancelled';
  /** uids that have opened it. */
  readBy?: string[];
  deliveryNote?: string;
}

export type Priority = 'low' | 'normal' | 'high' | 'urgent';

export interface Announcement extends BaseDoc {
  title: string;
  message: string;
  image?: string | null;
  targetRole: NotificationTarget;
  targetClassId?: string | null;
  targetBranchId?: string | null;
  /** Set when `targetRole === 'user'`. */
  userId?: string | null;
  priority: Priority;
  publishedAt?: FireDate;
  expiresAt?: FireDate;
  status: ContentStatus;
  /**
   * Shown as a notice over the screen rather than as a line in a list.
   *
   * Off by default and deliberately so. A popup is the loudest thing this app
   * can do to somebody, and an announcement that interrupts every student on
   * every device should be a decision an admin makes on purpose — a bank
   * detail everybody must read, a class cancelled an hour before it starts —
   * rather than the default shape of an announcement.
   *
   * Shown once per person per announcement. Closing it is final: it does not
   * return tomorrow, and the same text is still in the announcements list for
   * anybody who wants it again.
   */
  popup?: boolean;
}

// ---------------------------------------------------------------------------
// Platform
// ---------------------------------------------------------------------------

export type AuditAction =
  | 'CREATE'
  | 'UPDATE'
  | 'DELETE'
  | 'LOGIN'
  | 'LOGOUT'
  | 'ACTIVATE'
  | 'DEACTIVATE'
  | 'PERMISSION_CHANGED';

/** Where a flyer is shown. */
export type FlyerPosition = 'home' | 'dashboard' | 'both';

/**
 * A promotional flyer or poster an admin puts in front of people.
 *
 * The file may be an image or a PDF. An image is shown; a PDF cannot be, so it
 * is offered as something to open — a flyer nobody can see is not a flyer, and
 * silently rendering a broken image is worse than an honest "open this".
 *
 * Scheduling is by plain `YYYY-MM-DD` strings rather than instants. A poster
 * runs "from the first to the fifteenth" in the centre's own reckoning, and
 * turning that into a timestamp only raises the question of whose midnight.
 * Either end may be empty: no start means "already running", no end means
 * "until it is switched off".
 */
export interface Flyer extends BaseDoc {
  title: string;
  description?: string | null;
  /** The uploaded image or PDF. */
  fileUrl: string;
  fileType: 'image' | 'pdf';
  /** Where the file lives, so replacing one can clean up after itself. */
  storagePath?: string | null;
  /** Opened when somebody taps the flyer. Falls back to the file itself. */
  link?: string | null;
  position: FlyerPosition;
  startDate?: string | null;
  endDate?: string | null;
  /**
   * Times of day, paired with the dates above. `HH:mm`, both optional.
   *
   * A flyer for an evening event should come down when the evening ends, not
   * at the stroke of the following midnight, which is what date-only
   * scheduling meant. No start time means the start of that day; no end time
   * means the end of it, so a flyer scheduled by date alone behaves exactly as
   * it did before.
   */
  startTime?: string | null;
  endTime?: string | null;
  /** Off means it is not shown, whatever its dates say. */
  active: boolean;
  /** Higher shows first. Equal priorities fall back to newest. */
  priority: number;
}

/** What a rating is about. */
export type RatingTarget = 'app' | 'lesson' | 'event';

/**
 * One person's opinion of one thing, out of five.
 *
 * ONE COLLECTION for the app, for lessons and for events, rather than three.
 * They are the same question asked about different objects, and keeping them
 * together means an admin reads every rating on one screen and the averaging
 * is written once. `target` says which kind, `targetId` which one.
 *
 * The document id is `${target}_${targetId}_${uid}`, so a person has exactly
 * one rating per thing and changing their mind overwrites it rather than
 * stacking a second opinion on top of the first. Same trick the bookings use.
 *
 * `targetTitle` is copied in rather than looked up. A lesson can be renamed or
 * deleted, and a rating whose subject can no longer be named is a number
 * nobody can act on.
 */
export interface Rating extends BaseDoc {
  target: RatingTarget;
  /** Null for the app itself, which is the only thing there is one of. */
  targetId?: string | null;
  targetTitle?: string | null;
  /** 1-5. Nothing else is accepted, in the rules as well as here. */
  stars: number;
  comment?: string | null;
  userId: string;
  userName: string;
  role: UserRole;
  /** So a teacher can see how their own class answered. */
  classId?: string | null;
}

export interface AuditLog extends BaseDoc {
  actorId: string;
  actorName: string;
  actorRole: UserRole | 'system';
  action: AuditAction;
  collection: string;
  documentId?: string;
  summary: string;
  /** Field-level before/after for UPDATE actions. */
  changes?: Record<string, { from: unknown; to: unknown }>;
  at: FireDate;
}

export interface AppLanguage extends BaseDoc {
  code: string;
  name: string;
  nativeName: string;
  rtl: boolean;
  enabled: boolean;
  /** Order in the language picker. */
  order: number;
}

/**
 * Which calendar the app prints dates in. See `utils/hijri.ts`.
 *
 * `both` shows the Gregorian date with the Hijri one beside it, which is what
 * most people here actually want: one date to act on, one to place it in the
 * Islamic year.
 */
export type CalendarSystem = 'gregorian' | 'hijri' | 'both';

/** How the logo is framed wherever it appears. */
export type LogoShape = 'round' | 'square' | 'original';

/** One Mowlavi a Live Q&A question can be addressed to. */
export interface QaScholar {
  id: string;
  name: string;
  /**
   * The account told when a question is asked of this Mowlavi. Without one
   * the question still appears in Live Q&A, but nobody is notified.
   */
  userId?: string | null;
  /** Which screen the notification opens: the teacher's or the admin's. */
  userRole?: 'teacher' | 'admin' | null;
}

/** One image or video in the app banner. */
export interface BannerItem {
  id: string;
  type: 'image' | 'video';
  url: string;
  /** Read aloud and shown in Settings. Usually the title of what it came from. */
  title?: string | null;
}

export interface AppSettings {
  /**
   * Closes the app to everybody but administrators.
   *
   * For the twenty minutes a real change needs - a database migration, a
   * release that has to land in one piece - when half-finished state in front
   * of 98 students is worse than a locked door. An admin keeps the whole app
   * and is the only one who does, so there is always somebody who can switch
   * it back off.
   *
   * READ FAILURES MUST LEAVE THE APP OPEN. A flag that locks when it cannot be
   * read turns a network blip into a centre-wide outage that nobody can sign
   * in to repair - the lock would be holding the door shut against the only
   * person with the key.
   */
  maintenanceMode?: boolean;
  /**
   * When an admin last asked everybody to turn notifications on.
   *
   * A date rather than a flag, because the ask has to be repeatable: each time
   * it is pressed, the card comes back for everybody who has not switched them
   * on - including people who dismissed the previous one. A phone's permission
   * can only be granted on the phone, by the person holding it; this is the
   * nearest an administrator can honestly get to doing it for them.
   */
  notifyPromptAt?: FireDate;
  appName: string;
  tagline: string;
  /**
   * Where the platform is run from, shown on the sign-in screen beneath the
   * name — e.g. "Jeddah Dawah Center – Tamil Section".
   *
   * Deliberately part of the identity rather than the contact block: it tells
   * someone opening the app for the first time whose platform this is, which
   * matters most on the one screen they see before signing in.
   */
  venue?: string;
  /**
   * How the app greets people, overriding the built-in translation.
   *
   * Optional and usually empty. The app already says "Assalamu Alaikum" in
   * every language it speaks; this exists for a centre that wants its own
   * wording, and a centre that does not should not have to type the default
   * back in to get it.
   */
  greeting?: string;
  /**
   * Set once here and inherited by everything created afterwards — recordings,
   * videos and calendar events all start from these. Each record then keeps its
   * own copy, so changing a default never restyles anything already published.
   */
  logoUrl?: string | null;
  faviconUrl?: string | null;
  bannerUrl?: string | null;
  /** Fallback card image when a video has no thumbnail of its own. */
  thumbnailUrl?: string | null;
  primaryColor: string;
  secondaryColor: string;
  supportEmail: string;
  contactPhone: string;
  social: {
    facebook?: string;
    youtube?: string;
    instagram?: string;
    x?: string;
    whatsapp?: string;
    website?: string;
  };
  defaultLanguage: LanguageCode;
  availableLanguages: string[];
  registrationEnabled: boolean;
  /** New student/teacher signups land in `pending` until an admin approves. */
  requireApproval: boolean;
  /**
   * Holds EVERY booking for review, even when there is obviously room.
   *
   * Off by default, and off is the behaviour most events want: a booking with
   * seats available confirms itself and the ticket appears at once, while one
   * made against a full event waits as a request for the organiser to accept or
   * decline. Turning this on removes the first half — nothing self-confirms,
   * and every booking is a request.
   */
  requireBookingApproval?: boolean;
  /**
   * A line of text scrolling above the bottom menu on every screen.
   *
   * Its point is that it needs no release: an announcement, a term date, a
   * closure, typed here and live on every phone the next time the app opens.
   */
  tickerEnabled?: boolean;
  tickerText?: string;
  /**
   * Who answers in Live Q&A, shown as "Live Q&A with …".
   *
   * A setting rather than a constant because the scholar changes and the app
   * should not need a release when they do.
   */
  qaScholarName?: string;
  /**
   * The Mowlavis a student may address a question to.
   *
   * Replaces the single name above, which is kept so a centre that set one
   * before the list existed still has it — see scholarsFrom().
   */
  qaScholars?: QaScholar[];
  /**
   * The logo's frame, everywhere it appears — including the browser tab and
   * the installed app icon. Unset leaves every logo exactly as it was.
   */
  logoShape?: LogoShape;
  /** The images and videos shown in the banner at the top of the home screens. */
  bannerItems?: BannerItem[];
  /**
   * Whether a student must supply a class id to register.
   *
   * Off where classes are assigned afterwards by an admin, which is most
   * places — asking somebody for an id they have not been given yet is a wall
   * in front of the first screen they ever see.
   */
  requireClassId?: boolean;
  /** Named groups offered when registering and when setting assignments. */
  classGroups?: string[];
  /** Event name presets, so recurring events are typed once. */
  eventNames?: string[];
  /**
   * A contact address given to the translation service, which raises the free
   * daily allowance roughly tenfold.
   *
   * Optional, and everything works without it — there is simply less translated
   * per day before the limit is reached. It is a setting rather than a constant
   * because it is the organisation's own address being handed to a third party,
   * which is theirs to decide rather than ours.
   */
  translationContactEmail?: string;
  /**
   * Minutes of inactivity before a session is ended, or 0 to never end one.
   *
   * The phones this runs on are shared — a family tablet, a classroom device —
   * so an abandoned session is a real exposure, not a theoretical one.
   */
  sessionTimeoutMinutes?: number;
  /**
   * Which Islamic sections are switched on, platform-wide.
   *
   * The same set is offered to students, teachers and admins alike — these are
   * for the person, not tools tied to a role — so the admin decides once here
   * rather than per role. Absent means on: a platform that upgrades into this
   * release should not silently lose sections it was already showing.
   */
  islamicFeatures?: Partial<Record<IslamicFeature, boolean>>;
  /**
   * Which calendar dates are printed in, everywhere at once.
   *
   * Organisation-wide rather than per person, because a date on a ticket, a
   * poster and a lesson card has to be the same date in every conversation
   * about it. See `utils/hijri.ts` for what the Hijri date is and is not.
   */
  calendarSystem?: CalendarSystem;
  updatedAt?: FireDate;
  updatedBy?: string;
}

/** The optional Islamic sections an admin can switch on or off. */
/** A Friday sermon, or a talk given on some other occasion. */
export type KhutbahKind = 'jumuah' | 'bayan';

/**
 * A khutbah or bayan and the translations of it this centre has written.
 *
 * `translations` is keyed by language and holds only what somebody actually
 * wrote — see khutbahService for why nothing here is ever machine-generated.
 */
export interface KhutbahEntry extends BaseDoc {
  kind: KhutbahKind;
  title: string;
  /** ISO date of the sermon or talk, not of the record. */
  date: string;
  speaker?: string | null;
  venue?: string | null;
  /** The language it was actually delivered in. Usually Arabic here. */
  deliveredIn: LanguageCode;
  /** Language code to the written translation. Absent means not translated. */
  translations?: Partial<Record<LanguageCode, string>>;
  /**
   * A recording, where one exists.
   *
   * Two fields because they are two different things. `audioUrl` is a link
   * somebody pasted — YouTube, Drive, anywhere — and costs this project
   * nothing. `mediaUrl` is a file uploaded through the app, which is the only
   * option when the recording exists solely on the phone in somebody's hand.
   * Either may be present; the screen offers whichever there is.
   */
  audioUrl?: string | null;
  mediaUrl?: string | null;
  mediaType?: 'audio' | 'video' | null;
  /**
   * One picture for this khutbah or bayan — a poster, the speaker, the venue.
   *
   * A single field, so one image by construction: choosing another replaces it
   * rather than adding a second.
   */
  imageUrl?: string | null;
  status: ContentStatus;
}

export type IslamicFeature =
  | 'prayer'
  | 'names'
  | 'khutbah'
  | 'quran'
  | 'readingPlan'
  | 'tajweed'
  | 'zakat'
  | 'hadith'
  | 'dua';

/**
 * A private note, belonging to exactly one person.
 *
 * Not shared, not visible to staff, and not part of any report. Somebody
 * listening to a lesson wants somewhere to write "ask about this" without
 * composing a message to anybody — the value is that nobody else reads it, and
 * the rules enforce that rather than the screen.
 */
export interface Note extends BaseDoc {
  userId: string;
  title: string;
  body: string;
  /** Kept at the top of the list until unpinned. */
  pinned?: boolean;
}

/**
 * A teacher's page of handwriting, published to students.
 *
 * The opposite of a Note in every way that matters. A note is private to the
 * person who wrote it and enforced as such by the rules; a workbook exists to
 * be given out, and carries an audience saying to whom.
 *
 * The pages live in a subcollection rather than on this document. A page of
 * handwriting is a few tens of kilobytes and Firestore stops at a megabyte, so
 * a workbook of twenty pages could not be one document — and a student opening
 * page one should not have to download page twenty to see it.
 */
export interface Workbook extends BaseDoc {
  title: string;
  /** Typed text, alongside or instead of the handwriting. */
  body?: string;
  /** The author. Named `authorId` because an admin may write one too. */
  authorId: string;
  authorName: string;
  authorRole: UserRole;
  /**
   * The day it was made, as `YYYY-MM-DD`, stamped when it is created and never
   * afterwards. A lesson belongs to the day it was taught, and a workbook
   * edited a week later is still that lesson — so this is deliberately not
   * `updatedAt`, which moves every time somebody fixes a spelling.
   */
  date: string;
  status: ContentStatus;
  publishedAt?: FireDate | null;
  pageCount: number;
  /** Who it is for. See types/audience.ts for why these are flat. */
  audienceMode?: AudienceMode;
  audienceClassIds?: string[];
  audienceStudentIds?: string[];
  audienceKeys?: string[];
  /** Set when it began life as somebody's private note. */
  fromNoteId?: string | null;
  /** Learning material handed out with it. */
  attachments?: { name: string; url: string }[];
}

/** Stored at `workbooks/{workbookId}/pages/{pageId}`. */
export interface WorkbookPage extends BaseDoc {
  workbookId: string;
  order: number;
  /** Strokes as JSON — see features/workbook/strokes.ts for the shape. */
  strokes: string;
  /** Typed text belonging to this page. */
  text?: string;
  /** A photo or scan written on top of. */
  backgroundUrl?: string | null;
}

export interface DashboardStats {
  totalStudents: number;
  activeStudents: number;
  totalTeachers: number;
  activeTeachers: number;
  totalClasses: number;
  totalLessons: number;
  totalVideos: number;
  totalArticles: number;
  upcomingEvents: number;
  /** Accounts waiting to be let into the app at all. */
  pendingRegistrations: number;
  /**
   * BOOKING requests waiting for a decision, across every event.
   *
   * A different question from `pendingRegistrations`, and the names are close
   * enough that it is worth saying so: that one counts people waiting for an
   * account, this counts people who have an account and have asked for a place.
   */
  waitingRequests: number;
  notificationsSent: number;
}
