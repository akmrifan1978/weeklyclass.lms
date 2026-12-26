import React, { useCallback, useState } from 'react';
import { Linking, Pressable, StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTranslation } from 'react-i18next';

import { useAuth } from '@/contexts/AuthContext';
import { useToast } from '@/contexts/ToastContext';
import { useAsync } from '@/hooks/useAsync';
import { colors, fontSize, fontWeight, radius, spacing } from '@/constants/theme';
import { friendlyMessage } from '@/utils/errors';
import { printDocument, saveTextFile, safeFilename } from '@/utils/download';
import { toE164 } from '@/utils/phone';
import { whatsappGroupLink } from '@/utils/validation';
import * as bookings from '@/services/eventRegistrationService';
import * as seating from '@/services/busSeatService';
import { getUser } from '@/services/userService';
import * as calendar from '@/services/calendarService';
import { BookingSheet, type PartyMember } from './BookingSheet';
import { DoorScanner } from './DoorScanner';
import { CoachSeatManager } from './CoachSeatManager';
import type { AgeGroup, CalendarEvent, EventRegistration, Gender } from '@/types';
import {
  Button,
  ChipGroup,
  ConfirmDialog,
  EmptyState,
  FormSheet,
  SkeletonList,
  TextField,
} from '@/components/ui';

/**
 * The organiser's side of the door: every booking for one event.
 *
 * A booking arrives pending and waits here for a decision. Confirming it is
 * what produces the holder's ticket, so this screen is the only place that
 * grants one — which is why the two actions are given equal weight rather than
 * hiding cancel behind a menu. An organiser turning people away is doing
 * something as ordinary as letting them in.
 */
/**
 * Puts each person's stored ID number back beside their name for the form.
 *
 * Matched BY NAME rather than by position. The numbers live in their own
 * document - see bookingIdNumbers - so the two lists are only ever as
 * aligned as the last edit left them, and a family who had somebody removed
 * would otherwise have every number after that point attached to the wrong
 * person. A name with no stored number simply has none, which is how a
 * participant added since the numbers were collected reads.
 */
function withIdNumbers(
  split: ReturnType<typeof bookings.splitParty>,
  entries: { name: string; idNumber: string; permitNumber?: string }[],
  rest: { reference: string }
): {
  booker: {
    name: string;
    gender: Gender;
    ageGroup: AgeGroup;
    attending: boolean;
    idNumber?: string;
    permitNumber?: string;
  };
  family: PartyMember[];
  reference: string;
} {
  const key = (value: string): string => value.trim().replace(/\s+/g, ' ').toLowerCase();
  const found = (name: string): { idNumber: string; permitNumber: string } => {
    const entry = entries.find((candidate) => key(candidate.name) === key(name));
    return { idNumber: entry?.idNumber ?? '', permitNumber: entry?.permitNumber ?? '' };
  };

  return {
    booker: { ...split.booker, ...found(split.booker.name) },
    family: split.family.map((person) => ({ ...person, ...found(person.name) })),
    ...rest,
  };
}

/**
 * Everything about a booking worth searching, folded flat.
 *
 * Spaces and punctuation come out of BOTH the needle and the haystack: the
 * ticket code is shown as "8 AYJ9M" and nobody types the space, the mobile
 * is stored as "+966 538230355" and is read off a phone as "0538230355".
 * A search that only matched what the screen happens to render is a search
 * the organiser stops trusting after the first miss.
 *
 * EVERY participant's name is in here, not just the booker's. Half the
 * people at a gathering are somebody's wife or child and appear nowhere but
 * the party list - looking one up by name is exactly when a search is
 * reached for.
 */
function searchable(row: EventRegistration): string {
  return fold(
    [
      row.userName,
      row.userMobile,
      row.reference,
      row.bus,
      row.serial != null ? String(row.serial) : '',
      bookings.ticketCode(row.id),
      ...(row.participants ?? []).map((person) => person.name),
    ]
      .filter(Boolean)
      .join(' ')
  );
}

/** Lowercased with spacing and punctuation dropped, so typing is forgiving. */
function fold(value: string): string {
  // The serial is SHOWN as #1062, so #1062 is what gets typed. Every mark a
  // number or a code is written with goes, and nothing else: letters are left
  // alone in every script, because the names here are also Tamil and Arabic.
  return value.toLowerCase().replace(/[\s\-_.()+#*&,;:'"!?/\\[\]{}]/g, '');
}

/**
 * What the organiser typed, ready to compare.
 *
 * A leading zero is dropped from an all-digit search because a Saudi mobile
 * is written 0538230355 by the person holding the phone and +966538230355
 * by the form that stored it. Without this the commonest search of all -
 * reading a number off a screen - finds nothing.
 */
function needle(query: string): string {
  const folded = fold(query);
  return /^\d+$/.test(folded) ? folded.replace(/^0+/, '') : folded;
}

export function BookingsSheet({
  event,
  visible,
  onClose,
  onChanged,
}: {
  event: CalendarEvent | null;
  visible: boolean;
  onClose: () => void;
  onChanged: () => void;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const { user, isAdmin, can } = useAuth();

  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmCancel, setConfirmCancel] = useState<EventRegistration | null>(null);
  const [confirmUnapprove, setConfirmUnapprove] = useState<EventRegistration | null>(null);
  /**
   * Which language the coach manifest prints its own words in.
   *
   * `both` is the centre's template and the default, so an organiser who never
   * touches this gets the sheet they already had. Held on the screen rather
   * than saved on the event: it is a property of the copy being printed - one
   * for the driver, one for the agent - not of the trip.
   */
  const [manifestLang, setManifestLang] = useState<bookings.ManifestLang>('both');
  /** Showing only the requests still waiting, rather than the whole list. */
  const [waitingOnly, setWaitingOnly] = useState(false);
  const [rejecting, setRejecting] = useState<EventRegistration | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [partPaying, setPartPaying] = useState<EventRegistration | null>(null);
  const [partAmount, setPartAmount] = useState('');
  const [refunding, setRefunding] = useState<EventRegistration | null>(null);
  const [refundAmount, setRefundAmount] = useState('');
  /* Handing money back WITHOUT cancelling - an overpayment corrected, not a
     withdrawal. Its own state, because the two sheets ask different questions
     and sharing one would let a half-typed cancellation leak into a refund. */
  const [refundOnly, setRefundOnly] = useState<EventRegistration | null>(null);
  const [refundOnlyAmount, setRefundOnlyAmount] = useState('');
  const [confirmDeleteAll, setConfirmDeleteAll] = useState(false);
  const [deletingAll, setDeletingAll] = useState(false);
  const [confirmDeleteOne, setConfirmDeleteOne] = useState<EventRegistration | null>(null);
  const [editingBooking, setEditingBooking] = useState<EventRegistration | null>(null);
  /**
   * The ID numbers for the booking being edited, fetched when it is opened.
   *
   * Fetched one booking at a time rather than for the whole list, which is
   * both what the rules allow - `bookingIdNumbers` has no list rule at all -
   * and what is right: a screenful of government ID numbers is not something
   * to have on display while somebody walks past.
   */
  const [editingIds, setEditingIds] = useState<
    { name: string; idNumber: string; permitNumber?: string }[]
  >([]);
  const [movingBus, setMovingBus] = useState<EventRegistration | null>(null);
  const [search, setSearch] = useState('');
  const [addingVisitor, setAddingVisitor] = useState(false);
  const [savingVisitor, setSavingVisitor] = useState(false);
  const [editingLink, setEditingLink] = useState(false);
  const [linkDraft, setLinkDraft] = useState('');
  const [savingLink, setSavingLink] = useState(false);
  /**
   * The link as this sheet last saved it, overriding the event it was handed.
   *
   * The event is a snapshot the screen behind us is holding; reloading the
   * list behind does not replace the object passed in here. Without this, an
   * organiser who pasted the link would press Send and be asked for it again.
   * `undefined` means nothing has been saved from here, which is different
   * from `null` - a link deliberately removed.
   */
  const [savedLink, setSavedLink] = useState<string | null | undefined>(undefined);
  const [scanning, setScanning] = useState(false);
  /** The organiser's coach plan, where seats are moved and held back. */
  const [seatPlan, setSeatPlan] = useState(false);
  /** The manifest export sheet: which language, then which format. */
  const [manifestSheet, setManifestSheet] = useState(false);
  /**
   * What the manifest will have nothing to print, counted before it is.
   *
   * A sheet came out with five empty columns and said nothing about it, and
   * every blank was honest - no mobile on the booking, no country on the
   * account, no ID numbers recorded, a seat held by a booking since deleted.
   * Honest and useless: this document is read at a depot or a checkpoint, and
   * a hole in it is discovered there, by somebody who cannot fix it.
   */
  const [manifestGaps, setManifestGaps] = useState<string[] | null>(null);

  const buses = bookings.busesOf(event?.registration);
  /*
   * Changing the event itself - which the link is part of - is the calendar
   * permission, not the bookings one. Somebody trusted with the door list is
   * not thereby trusted to redirect every attendee to another group, and the
   * database says the same thing: calendarEvents takes MANAGE_CALENDAR.
   */
  const mayEditEvent = can('MANAGE_CALENDAR');
  const groupLink = savedLink !== undefined ? savedLink : (event?.registration?.whatsappLink ?? null);
  const asksPapers = Boolean(
    event?.registration?.participantIdLabel || event?.registration?.participantPermitLabel
  );

  /**
   * Hands one booking the group link, as a WhatsApp message to their number.
   *
   * It opens WhatsApp with the message written and the chat already chosen;
   * the organiser reads it and presses send. Deliberately not sent from here:
   * no automatic message goes out in somebody's name, and the one line that
   * needs changing - a word to a family, a different greeting - is changed
   * while it is still a draft.
   *
   * With no number on the booking the chat is left unchosen rather than the
   * button taken away: a walk-in added at the door has no number stored, and
   * WhatsApp asking who to send it to is a question the organiser standing
   * there can answer.
   */
  const sendGroupLink = (row: EventRegistration, link: string): void => {
    const text = [
      row.userName,
      '',
      row.eventTitle || event?.title || '',
      event ? [event.date, event.startTime].filter(Boolean).join('  ') : null,
      event && (event.venue || event.location)
        ? [event.venue, event.location].filter(Boolean).join(', ')
        : null,
      '',
      t('event.whatsappInvite'),
      link,
    ]
      .filter((line) => line !== null && line !== undefined && line !== '')
      .join('\n');

    const number = toE164(row.userMobile).replace('+', '');
    Linking.openURL(
      `https://wa.me/${number}?text=${encodeURIComponent(text)}`
    ).catch(() => undefined);
  };

  /** Opens the edit form, with this booking's numbers already in it. */
  const openEdit = async (row: EventRegistration): Promise<void> => {
    // Only where the event asks for them. An event that asks for none must
    // not spend a read discovering that on every edit.
    setEditingIds(asksPapers ? ((await bookings.idNumbersFor(row.id))?.entries ?? []) : []);
    setEditingBooking(row);
  };

  const load = useCallback(async () => {
    if (!event) return [] as EventRegistration[];
    const page = await bookings.listRegistrations({ eventId: event.id, pageSize: 500 });
    return page.items;
  }, [event?.id]);

  const { data, loading, error, reload } = useAsync(load, [load]);
  const rows = data ?? [];

  /*
   * Whether figures belong on this list at all.
   *
   * The same question the participant's side asks, asked here too. It used to
   * be settled by "the organiser sees everything" — fair while this screen
   * was the organiser's alone, and no longer true now it can be handed to
   * somebody helping with the door.
   */
  const showAmounts = event?.registration
    ? !bookings.hidesAmount(event.registration)
    : true;

  /** Runs one admin action, then refreshes both this list and the card behind it. */
  const run = async (row: EventRegistration, action: () => Promise<void>) => {
    setBusyId(row.id);
    try {
      await action();
      await reload();
      // The event card shows a seat count that a cancellation changes.
      onChanged();
    } catch (err) {
      toast.error(friendlyMessage(err, t));
    } finally {
      setBusyId(null);
    }
  };

  const exportSheet = async () => {
    if (reportRows.length === 0) {
      toast.error(t(rows.length === 0 ? 'event.noAttendees' : 'event.noneApproved'));
      return;
    }
    try {
      await saveTextFile(
        safeFilename(`${event?.title ?? 'event'}-attendees`, 'csv'),
        // The sheet follows the screen: an event that keeps its
        // contribution private does not hand the figures out in a
        // spreadsheet either.
        bookings.toCsv(reportRows, () => !showAmounts)
      );
      toast.success(t('event.exported', { count: reportRows.length }));
    } catch (err) {
      toast.error(friendlyMessage(err, t));
    }
  };

  /**
   * The planning sheet, beside the attendee list rather than instead of it.
   *
   * Two buttons because they are two documents: the list is taken to the door
   * and has a line per person, this is taken to the caterer and has a line per
   * booking. Folding them into one download with a chooser would put a
   * question in front of an organiser who already knows which one they want.
   */
  /**
   * Every booking's ID numbers, fetched together for a report.
   *
   * One read per booking, and no way around it: `bookingIdNumbers` has no
   * list rule, deliberately, so the numbers cannot be pulled as a set by
   * anybody - including this. A hundred reads against a daily fifty thousand
   * is a price worth paying to keep that door shut.
   *
   * Skipped entirely where the event asks for no ID, which is every event but
   * a package: an undefined index renders the columns away.
   */
  const loadIdNumbers = async (): Promise<bookings.IdNumberIndex | undefined> => {
    if (!asksPapers) return undefined;
    const found = await Promise.all(
      // The reported rows only. One read per booking, and a cancelled booking's
      // permit numbers are a read spent on a line that will not be printed.
      reportRows.map(
        async (row) => [row.id, (await bookings.idNumbersFor(row.id))?.entries ?? []] as const
      )
    );
    const index: bookings.IdNumberIndex = {};
    for (const [id, entries] of found) if (entries.length > 0) index[id] = entries;
    return index;
  };

  const exportSummary = async () => {
    if (reportRows.length === 0) {
      toast.error(t(rows.length === 0 ? 'event.noAttendees' : 'event.noneApproved'));
      return;
    }
    try {
      await saveTextFile(
        safeFilename(`${event?.title ?? 'event'}-summary`, 'xls'),
        // Figures for the organiser, not for whoever is handed this screen to
        // work the door. The same line the delete-everything button draws.
        bookings.toSummarySheet(reportRows, event, isAdmin, await loadIdNumbers()),
        'application/vnd.ms-excel;charset=utf-8;'
      );
      toast.success(t('event.exported', { count: reportRows.length }));
    } catch (err) {
      toast.error(friendlyMessage(err, t));
    }
  };

  /**
   * The same report on paper.
   *
   * No success toast: the print dialog is its own acknowledgement, and one
   * appearing behind it would be read after the fact as "already saved".
   */
  const exportPdf = async () => {
    if (reportRows.length === 0) {
      toast.error(t(rows.length === 0 ? 'event.noAttendees' : 'event.noneApproved'));
      return;
    }
    try {
      await printDocument(
        safeFilename(`${event?.title ?? 'event'}-summary`, 'html'),
        bookings.toPrintableReport(reportRows, event, isAdmin, await loadIdNumbers())
      );
    } catch (err) {
      toast.error(friendlyMessage(err, t));
    }
  };

  /**
   * The coach manifests - the sheet a driver is handed, not the one the
   * organiser reads.
   *
   * Offered only on an event that runs coaches. On a family gathering it
   * would be two more buttons producing a document about vehicles nobody is
   * travelling on.
   */
  /**
   * Everything the manifest needs beyond the bookings themselves.
   *
   * One place, because the warning and the sheet have to be looking at the
   * same thing: a count drawn from a second, separate read could name a hole
   * the document does not have, or miss one it does.
   */
  const loadManifestExtras = async (): Promise<{
    index: bookings.IdNumberIndex | undefined;
    nationalityByBooking: Record<string, string>;
    seatsByBooking: Record<string, number[]>;
  }> => {
    const index = await loadIdNumbers();

    /*
     * Where each party is from, taken from the account that booked them.
     *
     * The ISO CODE goes over, not a country's name: which name is the
     * report's question, and answering it here would quietly settle the
     * sheet's language before the organiser had chosen one.
     *
     * One read per DISTINCT booker rather than per booking, and the whole lot
     * in parallel. A failure on any one is swallowed to a blank: a manifest
     * missing one nationality is still the document that gets the coach away.
     * What a blank is no longer allowed to be is SILENT.
     */
    const nationalityByBooking: Record<string, string> = {};
    const byUser = new Map<string, string>();
    const uids = [...new Set(reportRows.map((row) => row.userId).filter(Boolean))];
    await Promise.all(
      uids.map(async (uid) => {
        const account = await getUser(uid).catch(() => null);
        const iso = (account?.country ?? '').toUpperCase();
        if (iso) byUser.set(uid, iso);
      })
    );
    for (const row of reportRows) {
      const iso = byUser.get(row.userId);
      if (iso) nationalityByBooking[row.id] = iso;
    }

    /* The seats, in one query for the whole trip rather than one per coach. */
    const seatsByBooking: Record<string, number[]> = {};
    if (event) {
      for (const seat of await seating.tripSeats(event.id)) {
        // A seat held back belongs to no booking, so it keys nothing. It is
        // still OCCUPIED on the coach - the driver's sheet just has no line
        // to print it against, since every line here is a passenger.
        if (seating.isReserved(seat)) continue;
        (seatsByBooking[seat.registrationId] ??= []).push(seat.seat);
      }
    }
    return { index, nationalityByBooking, seatsByBooking };
  };

  /** Count the holes when the sheet opens, so they are seen before the paper is out. */
  const checkManifest = async () => {
    setManifestGaps(null);
    if (reportRows.length === 0) return;
    try {
      const extras = await loadManifestExtras();
      const gaps = bookings.manifestGaps(
        reportRows,
        extras.index,
        extras.nationalityByBooking,
        extras.seatsByBooking,
        event
      );
      const found: string[] = [];
      if (gaps.mobile) found.push(t('event.gapMobile', { count: gaps.mobile }));
      // Never asked comes FIRST and names the fix, because it is the one an
      // organiser can do nothing about by chasing a traveller.
      if (gaps.neverAsksId) found.push(t('event.gapNeverAsksId'));
      else if (gaps.iqama) found.push(t('event.gapIqama', { count: gaps.iqama }));
      if (gaps.neverAsksPermit) found.push(t('event.gapNeverAsksPermit'));
      else if (gaps.nusuk) found.push(t('event.gapNusuk', { count: gaps.nusuk }));
      if (gaps.nationality) found.push(t('event.gapNationality', { count: gaps.nationality }));
      if (gaps.seat) found.push(t('event.gapSeat', { count: gaps.seat }));
      setManifestGaps(found);
    } catch {
      // Not being able to count the holes is no reason to block the download.
      setManifestGaps(null);
    }
  };

  const exportManifest = async (onPaper: boolean) => {
    if (reportRows.length === 0) {
      toast.error(t(rows.length === 0 ? 'event.noAttendees' : 'event.noneApproved'));
      return;
    }
    try {
      const { index, nationalityByBooking, seatsByBooking } = await loadManifestExtras();
      if (onPaper) {
        await printDocument(
          safeFilename(`${event?.title ?? 'event'}-manifest`, 'html'),
          bookings.toPrintableManifest(
            reportRows,
            event,
            index,
            seatsByBooking,
            manifestLang,
            nationalityByBooking
          )
        );
        return;
      }
      await saveTextFile(
        safeFilename(`${event?.title ?? 'event'}-manifest`, 'xls'),
        bookings.toBusManifest(
          reportRows,
          event,
          index,
          seatsByBooking,
          manifestLang,
          nationalityByBooking
        ),
        'application/vnd.ms-excel;charset=utf-8;'
      );
      toast.success(t('event.exported', { count: reportRows.length }));
    } catch (err) {
      toast.error(friendlyMessage(err, t));
    }
  };

  const query = needle(search);
  /*
   * The waiting list, which is the SAME list filtered rather than a screen of
   * its own. A second screen would have the organiser deciding on a request
   * without the thing they decide against in front of them - who already
   * holds a place, and how many places are left.
   *
   * Oldest first within it: a queue that reorders itself is not a queue, and
   * the family who asked in October should not be behind the one who asked
   * this morning.
   */
  const waiting = [...rows]
    .filter((row) => row.status === 'pending')
    .sort((a, b) => (a.serial ?? Number.MAX_SAFE_INTEGER) - (b.serial ?? Number.MAX_SAFE_INTEGER));
  const base = waitingOnly ? waiting : rows;
  const shown = query.length === 0 ? base : base.filter((row) => searchable(row).includes(query));

  const pending = waiting.length;
  /** Places held by a booking that was approved — what the door expects. */
  const expected = rows.reduce(
    (total, row) =>
      row.status === 'confirmed' || row.status === 'awaitingPayment'
        ? total + (Number(row.seats) || 0)
        : total,
    0
  );
  const inside = bookings.arrivedCount(rows);

  /**
   * Places left, and what the queue wants.
   *
   * Both figures, because either alone misleads. "12 places free" invites an
   * organiser to approve the next request without noticing it is a family of
   * fourteen; "40 waiting" says nothing about whether any of them can be
   * taken. An event with no capacity set has no first figure to give, and the
   * line simply leaves it out rather than printing a limit nobody set.
   */
  const capacity = event?.registration?.capacity ?? null;
  const placesFree = capacity == null ? null : Math.max(0, capacity - expected);
  const placesWanted = waiting.reduce((total, row) => total + (Number(row.seats) || 0), 0);

  /**
   * What goes in a report: the approved bookings, and nothing else.
   *
   * The SCREEN still shows everything - a refused booking is something an
   * organiser acts on, and a report is not where that is done. But a sheet
   * taken to a caterer, a treasurer or a committee counts heads, and a head
   * that cancelled is not one. The reports filter again for themselves; this
   * is here so the empty-list guard and the "exported N" message tell the
   * truth about the file that was actually written.
   */
  const reportRows = bookings.forReports(rows);

  return (
    <>
      <FormSheet visible={visible} title={t('event.bookings')} onClose={onClose}>
        <View style={styles.header}>
          <Text style={styles.headerTitle} numberOfLines={2}>
            {event?.title}
          </Text>
          {/* The buttons on a row of their own, and a row that WRAPS.
              They used to share one line with the title, which squeezed
              an event called "Annual Gathering 2026 JDC Weekly Class"
              down to "Annual Gathern..." and pushed everything past
              Export off the edge of the sheet - where there was no way
              to reach them, because a row that does not wrap does not
              scroll either. Every button added since made it worse. */}
          <View style={styles.headerActions}>
            {/* The door, first, because on the one night this screen is
                busiest it is the only button anybody presses. Offered to
                everybody who can open this sheet: the rules already say
                that is somebody who works the door. */}
            {rows.length > 0 ? (
              <Button
                label={t('event.scanDoor')}
                icon="scan-outline"
                size="sm"
                onPress={() => setScanning(true)}
              />
            ) : null}
            {/* The other action that ADDS rather than exporting: somebody
                at the door with no account. The rest take the list away to
                a file. */}
            {isAdmin ? (
              <Button
                label={t('event.addVisitor')}
                icon="person-add-outline"
                size="sm"
                onPress={() => setAddingVisitor(true)}
              />
            ) : null}
            {/* The link itself, kept where the people who need it are. It can
                still be set on the event form, which is where it lives; this is
                for the organiser who finds out it is missing while standing in
                front of the list, and for the one whose group has been remade
                and whose invite now opens a group nobody is in. */}
            {mayEditEvent && event?.registration ? (
              <Button
                label={t('event.whatsappGroup')}
                icon="logo-whatsapp"
                size="sm"
                variant="outline"
                onPress={() => {
                  setLinkDraft(groupLink ?? '');
                  setEditingLink(true);
                }}
              />
            ) : null}
            <Button
              label={t('event.exportExcel')}
              icon="download-outline"
              size="sm"
              variant="outline"
              onPress={() => void exportSheet()}
            />
            <Button
              label={t('event.summary')}
              icon="stats-chart-outline"
              size="sm"
              variant="outline"
              onPress={() => void exportSummary()}
            />
            <Button
              label={t('event.summaryPdf')}
              icon="print-outline"
              size="sm"
              variant="outline"
              onPress={() => void exportPdf()}
            />
            {/* Only where there are coaches to make a manifest of. Two more
                buttons on a family gathering would produce a document about
                vehicles nobody is travelling on. */}
            {buses.length > 0 ? (
              <>
                {/* ONE button, opening a sheet that asks the two questions a
                    manifest has: which language, and which format.

                    It was two buttons with a language chooser beside them,
                    and the chooser was lost - three unlabelled chips in a row
                    of ten buttons, which an organiser reasonably printed
                    straight past, then found the sheet still bilingual. An
                    option nobody sees is not an option. */}
                <Button
                  label={t('event.manifest')}
                  icon="bus-outline"
                  size="sm"
                  variant="outline"
                  onPress={() => {
                    setManifestSheet(true);
                    void checkManifest();
                  }}
                />
                {/* The plan itself, where a seat is moved or held back.
                    Beside the manifests because those are what it ends up
                    on: the sheet the driver is handed is this plan printed. */}
                {mayEditEvent || isAdmin ? (
                  <Button
                    label={t('event.coachSeats')}
                    icon="grid-outline"
                    size="sm"
                    variant="outline"
                    onPress={() => setSeatPlan(true)}
                  />
                ) : null}
              </>
            ) : null}
            {/* Admin only, matching the rule the database enforces, and never
                offered on an empty list — there is nothing to delete, and a
                destructive button with nothing to destroy is just a trap. */}
            {isAdmin && rows.length > 0 ? (
              <Button
                label={t('event.deleteAll')}
                icon="trash-outline"
                size="sm"
                variant="ghost"
                onPress={() => setConfirmDeleteAll(true)}
              />
            ) : null}
          </View>
        </View>

        {pending > 0 ? (
          <Pressable onPress={() => setWaitingOnly((on) => !on)}>
            <Text style={styles.pendingBanner}>
              {placesFree == null
                ? t('event.waitingCount', { count: pending, seats: placesWanted })
                : t('event.waitingCountWithRoom', {
                    count: pending,
                    seats: placesWanted,
                    free: placesFree,
                  })}
              {'  '}
              {t(waitingOnly ? 'event.showEveryone' : 'event.showWaitingOnly')}
            </Text>
          </Pressable>
        ) : null}

        {/* Only once somebody has actually walked in. Before the night
            this is a line reading nought of two hundred, which is not a
            fact anybody needs on the screen where bookings are approved. */}
        {inside > 0 ? (
          <Text style={styles.arrivedBanner}>
            {t('event.arrivedOf', { arrived: inside, expected })}
          </Text>
        ) : null}

        {/* Only once there is enough to lose something in. On a handful of
            bookings a search box is another control to read past; at fifty
            it is the only way to answer "did Nasleem pay?" without
            scrolling. */}
        {rows.length > 8 ? (
          <TextField
            value={search}
            onChangeText={setSearch}
            placeholder={t('event.searchBookings')}
            icon="search-outline"
            autoCapitalize="none"
            containerStyle={{ marginBottom: spacing.sm }}
          />
        ) : null}

        {/* Said plainly whenever the list is standing in for the whole. An
            organiser who forgets a filter is running counts the wrong
            total, and the exports below still cover everybody - which is
            worth saying here rather than in a surprise. */}
        {query.length > 0 ? (
          <Text style={styles.searchCount}>
            {t('event.searchShowing', { shown: shown.length, total: rows.length })}
          </Text>
        ) : null}

        {loading ? (
          <SkeletonList count={2} />
        ) : error ? (
          <Text style={styles.error}>{friendlyMessage(error, t)}</Text>
        ) : rows.length === 0 ? (
          <EmptyState icon="people-outline" title={t('event.noAttendees')} />
        ) : shown.length === 0 ? (
          /* A different message from an empty event: nothing MATCHED is not
             nobody came, and an organiser shown "no attendees" over a full
             list would reasonably think something had broken. */
          <EmptyState icon="search-outline" title={t('event.searchNoMatch')} />
        ) : (
          shown.map((row) => (
            <View key={row.id} style={styles.row}>
              <View style={styles.rowTop}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.name} numberOfLines={1}>
                    {row.userName}
                  </Text>
                  <Text style={styles.meta} numberOfLines={1}>
                    {[row.userMobile, row.reference].filter(Boolean).join('  ·  ')}
                  </Text>
                </View>
                <View style={styles.codeBox}>
                  {/* The registration number above the ticket code, because
                      it is the one an organiser reads down a list: it counts,
                      it sorts, and it says who was here first. The code is for
                      the door. Absent on bookings made before numbering, and
                      shown as nothing rather than as a guess. */}
                  {row.serial ? <Text style={styles.serial}>#{row.serial}</Text> : null}
                  <Text style={styles.code}>{bookings.ticketCode(row.id)}</Text>
                </View>
              </View>

              <View style={styles.chips}>
                <Chip
                  label={t(`event.bookingStatus_${row.status}`)}
                  tone={
                    row.status === 'confirmed'
                      ? 'success'
                      : row.status === 'cancelled' || row.status === 'rejected'
                        ? 'danger'
                        : 'warning'
                  }
                />
                <Chip label={t('event.seatsCount', { count: row.seats })} tone="muted" />
                {/* The coach, in the organiser's own words - "Bus A" is what
                    they typed, so it needs no label and no translating. Shown
                    only on an event that runs coaches. */}
                {row.bus ? <Chip label={row.bus} tone="success" /> : null}
                {/* Who is actually in the room. Carries the number that
                    came rather than a tick, because a family of five who
                    arrived as three is the whole reason this is counted
                    separately from the booking. */}
                {row.arrivedAt ? (
                  <Chip
                    label={t('event.arrivedChip', {
                      count: Number(row.arrivedSeats) || Number(row.seats) || 0,
                    })}
                    tone="success"
                  />
                ) : null}
                {/* Said on the row, because a free place that leaves no mark is
                    indistinguishable from an unpaid one - and an organiser going
                    down this list chasing money must not chase a guest. */}
                {row.walkIn ? <Chip label={t('event.visitor')} tone="muted" /> : null}
                {/* The figure, only where the event has one to show.
                    On an event whose contribution is agreed with each family
                    this chip was reading a zero on every booking taken since
                    the amount was cleared, and the old price on the three
                    taken before it — so the one number on the row was wrong
                    in two different directions at once. */}
                {showAmounts ? (
                  <Chip label={`${row.amount} ${row.currency}`} tone="muted" />
                ) : null}
                {/* What has actually been received, which is no longer a yes
                    or a no: a deposit says how much and what is left, and a
                    refund says money went back out. */}
                <Chip
                  label={paymentLabel(row, t)}
                  tone={
                    bookings.paymentStateOf(row) === 'paid' ||
                    // Free is settled, not outstanding: it wears the same
                    // colour as paid because it means the same thing to
                    // anybody scanning the list for who still owes.
                    bookings.paymentStateOf(row) === 'free'
                      ? 'success'
                      : bookings.paymentStateOf(row) === 'refunded'
                        ? 'danger'
                        : bookings.paymentStateOf(row) === 'partial'
                          ? 'warning'
                          : 'muted'
                  }
                />
              </View>

              {/* Who is actually coming. An organiser confirming a booking for
                  six is agreeing to six named people, not to a number. */}
              <Text style={styles.people} numberOfLines={3}>
                {row.participants
                  ?.map((p) => `${p.name} (${t(`event.age_${p.ageGroup}`)})`)
                  .join(', ')}
              </Text>

              <View style={styles.actions}>
                {/* Approve holds the seats and asks for the money. What turns
                    an approved booking into a ticket is Mark paid, below. */}
                {row.status === 'pending' ? (
                  <Button
                    label={t('event.approveBooking')}
                    icon="checkmark-circle-outline"
                    size="sm"
                    loading={busyId === row.id}
                    onPress={() =>
                      void run(row, async () => {
                        await bookings.confirmBooking(row, user!);
                        toast.success(t(Number(row.amount) > 0 ? 'event.approved' : 'event.confirmed'));
                      })
                    }
                  />
                ) : null}

                {/* Declining is offered only for a request that is still open.
                    A confirmed booking is taken back by cancelling, which
                    releases the seat; declining it would leave the seat held. */}
                {row.status === 'pending' ? (
                  <Button
                    label={t('event.rejectBooking')}
                    icon="close-circle-outline"
                    size="sm"
                    variant="outline"
                    onPress={() => {
                      setRejectReason('');
                      setRejecting(row);
                    }}
                  />
                ) : null}

                {row.status !== 'cancelled' && row.status !== 'rejected' ? (
                  <>
                    {/*
                      "Issue ticket" used to sit here, for bookings approved
                      while already paid in full and then stranded: approve is
                      offered only on a pending booking, so there was no way
                      out of that corner. Two things closed it. Approving a
                      settled booking now confirms it outright, and Mark paid
                      settles one that is not — including on an event that
                      names no figure, where it used to do nothing at all.

                      So the button had no case left to answer, and on an event
                      whose contribution is agreed per family it appeared on
                      EVERY approved booking, since nothing outstanding is
                      true of all of them. Two buttons doing one job, on the
                      rows that least needed a second.
                    */}
                    <Button
                      label={t(row.paid ? 'event.markUnpaid' : 'event.markPaid')}
                      icon="cash-outline"
                      size="sm"
                      variant="outline"
                      onPress={() =>
                        void run(row, async () => {
                          await bookings.setPaid(row, !row.paid, user!);
                          if (!row.paid) toast.success(t('event.ticketReady'));
                        })
                      }
                    />
                    {/* Part payment, for the deposit people actually pay.
                        Offered only where there is a bill to pay part of. */}
                    {Number(row.amount) > 0 ? (
                      <Button
                        label={t('event.partPayment')}
                        icon="wallet-outline"
                        size="sm"
                        variant="outline"
                        onPress={() => {
                          setPartAmount(String(bookings.receivedOn(row) || ''));
                          setPartPaying(row);
                        }}
                      />
                    ) : null}
                    {/*
                      The way back out of an approval.

                      Approving used to be a one-way door: the only undo was
                      Cancel, which ends the booking and makes the person
                      apply again - a heavy answer to the wrong row being
                      tapped on a list of sixty. This puts the request back
                      where it was and gives the seats back, and leaves the
                      party, the number and the reference alone.

                      Not offered once money has been recorded. Taking the
                      approval back from somebody whose contribution you have
                      accepted is a refund decision, and this asks about no
                      refunds: Mark unpaid first, or cancel and refund.
                    */}
                    {/* The door by hand, for the ticket the camera will
                        not read and the phone that has no camera at all.
                        The search box above finds a booking by its ticket
                        code, so the two together are a working door with
                        nothing scanned. */}
                    {(row.status === 'confirmed' || row.status === 'awaitingPayment') &&
                    !row.arrivedAt ? (
                      <Button
                        label={t('event.markArrived')}
                        icon="log-in-outline"
                        size="sm"
                        variant="outline"
                        loading={busyId === row.id}
                        onPress={() =>
                          void run(row, async () => {
                            await bookings.markArrived(row, user!);
                            toast.success(t('event.arrivedSaved', { name: row.userName }));
                          })
                        }
                      />
                    ) : null}

                    {row.arrivedAt ? (
                      <Button
                        label={t('event.undoArrival')}
                        icon="arrow-undo-outline"
                        size="sm"
                        variant="ghost"
                        onPress={() =>
                          void run(row, async () => {
                            await bookings.undoArrival(row, user!);
                            toast.success(t('event.arrivalUndone'));
                          })
                        }
                      />
                    ) : null}

                    {(row.status === 'confirmed' || row.status === 'awaitingPayment') &&
                    !row.paid &&
                    bookings.netReceivedOn(row) === 0 ? (
                      <Button
                        label={t('event.unapprove')}
                        icon="arrow-undo-outline"
                        size="sm"
                        variant="outline"
                        onPress={() => setConfirmUnapprove(row)}
                      />
                    ) : null}

                    {/* The group link, to this booking's own number.
                        Offered on a place that is actually held - a pending
                        request has been promised nothing, and a cancelled one
                        has been told the opposite, so neither belongs in the
                        group yet. Before Cancel rather than after Delete,
                        where the empty space is: a button that opens WhatsApp
                        should not share an edge with one that removes a
                        booking. */}
                    {row.status === 'confirmed' || row.status === 'awaitingPayment' ? (
                      <Button
                        label={t('event.sendGroupLink')}
                        icon="logo-whatsapp"
                        size="sm"
                        variant="outline"
                        onPress={() => {
                          if (groupLink) {
                            sendGroupLink(row, groupLink);
                          } else if (mayEditEvent) {
                            /* Nothing to send yet. Rather than refuse, this
                               asks for the link - the organiser pressed the
                               button because they have a group in mind. It
                               does not then send: saving goes to the server
                               first, and a browser blocks a new window opened
                               after the wait. The row is ready on return. */
                            setLinkDraft('');
                            setEditingLink(true);
                          } else {
                            toast.show(t('event.whatsappNoLink'), 'info');
                          }
                        }}
                      />
                    ) : null}
                    <Button
                      label={t('event.refundOnly')}
                      icon="arrow-undo-outline"
                      size="sm"
                      variant="ghost"
                      onPress={() => {
                        setRefundOnlyAmount('');
                        setRefundOnly(row);
                      }}
                    />
                    <Button
                      label={t('event.cancelBooking')}
                      icon="close-circle-outline"
                      size="sm"
                      variant="ghost"
                      onPress={() => {
                        /* A cancellation with money in hand is a refund
                           decision, not a yes-or-no: the amount is asked for
                           in its own sheet, prefilled with everything taken.
                           With nothing received there is nothing to decide. */
                        const held = bookings.netReceivedOn(row);
                        if (held > 0) {
                          setRefundAmount(String(held));
                          setRefunding(row);
                        } else {
                          setConfirmCancel(row);
                        }
                      }}
                    />
                  </>
                ) : null}

                {/* Outside the block above on purpose: a cancelled or declined
                    booking has no other button on its row, and that was the
                    one state somebody most wants to clear away. Admin only,
                    which is what the database enforces too. */}
                {/* Correcting the booking itself — who is coming, which band
                    they are in, the reference. Not offered on a cancelled one,
                    which the database refuses to change at all. */}
                {/* Automatic allocation is right for nearly everybody. This is
                    for the cases the organiser can see and a rule cannot - a
                    grandmother who should travel with her daughter's family. */}
                {isAdmin && buses.length > 0 && row.status !== 'cancelled' ? (
                  <Button
                    label={t('event.moveToBus')}
                    icon="bus-outline"
                    size="sm"
                    variant="outline"
                    onPress={() => setMovingBus(row)}
                  />
                ) : null}

                {isAdmin && row.status !== 'cancelled' ? (
                  <Button
                    label={t('common.edit')}
                    icon="create-outline"
                    size="sm"
                    variant="outline"
                    onPress={() => void openEdit(row)}
                  />
                ) : null}

                {isAdmin ? (
                  <Button
                    label={t('common.delete')}
                    icon="trash-outline"
                    size="sm"
                    variant="ghost"
                    onPress={() => setConfirmDeleteOne(row)}
                  />
                ) : null}
              </View>
            </View>
          ))
        )}
      </FormSheet>

      {/* The manifest, and the two questions it has. */}
      <FormSheet
        visible={manifestSheet}
        title={t('event.manifest')}
        onClose={() => setManifestSheet(false)}
      >
        <Text style={styles.manifestLabel}>{t('event.manifestLanguage')}</Text>
        <ChipGroup
          options={[
            { label: t('event.manifestLangBoth'), value: 'both' },
            { label: t('event.manifestLangEn'), value: 'en' },
            { label: '\u0627\u0644\u0639\u0631\u0628\u064a\u0629', value: 'ar' },
          ]}
          value={manifestLang}
          onChange={(value) => setManifestLang(value as bookings.ManifestLang)}
        />
        <Text style={styles.manifestHint}>{t('event.manifestLangNote')}</Text>

        {/* What the sheet will have nothing to print. Here rather than after
            the download, because by then the paper is already out. */}
        {manifestGaps && manifestGaps.length > 0 ? (
          <View style={styles.manifestGaps}>
            <Text style={styles.manifestGapsTitle}>{t('event.manifestGaps')}</Text>
            {manifestGaps.map((line) => (
              <Text key={line} style={styles.manifestGapsLine}>
                {`\u2022 ${line}`}
              </Text>
            ))}
            <Text style={styles.manifestHint}>{t('event.manifestGapsNote')}</Text>
          </View>
        ) : null}

        <Text style={styles.manifestLabel}>{t('event.manifestFormat')}</Text>
        <Button
          label={t('event.manifestAsExcel')}
          icon="grid-outline"
          size="sm"
          variant="outline"
          onPress={() => {
            setManifestSheet(false);
            void exportManifest(false);
          }}
        />
        <Button
          label={t('event.manifestAsPdf')}
          icon="print-outline"
          size="sm"
          variant="outline"
          onPress={() => {
            setManifestSheet(false);
            void exportManifest(true);
          }}
        />
      </FormSheet>

      <CoachSeatManager
        event={event}
        rows={rows}
        user={user}
        visible={seatPlan}
        onClose={() => {
          setSeatPlan(false);
          // A seat moved or cleared changes nothing on this list, but a seat
          // assigned to a booking does - and the organiser's next act is
          // usually to print the manifest from it.
          void reload();
        }}
      />

      <DoorScanner
        event={event}
        rows={rows}
        visible={scanning}
        onClose={() => setScanning(false)}
        onArrived={async (row, seats) => {
          if (!user) throw new Error(t('errors.generic'));
          try {
            await bookings.markArrived(row, user, seats);
          } catch (err) {
            // Translated here rather than in the scanner, which has no
            // business knowing what an AppError is.
            throw new Error(friendlyMessage(err, t));
          }
          await reload();
        }}
      />

      <FormSheet
        visible={Boolean(rejecting)}
        title={t('event.rejectBooking')}
        onClose={() => setRejecting(null)}
        submitLabel={t('event.rejectBooking')}
        submitting={busyId === rejecting?.id}
        onSubmit={async () => {
          const row = rejecting;
          if (!row || !user) return;
          await run(row, async () => {
            await bookings.rejectBooking(row, user, rejectReason);
            toast.success(t('event.rejected'));
          });
          setRejecting(null);
        }}
      >
        {/*
          Where the places stand, in front of the person deciding.

          The reason this is here and not only on the list behind: declining is
          the one decision that cannot be softened later - the family is told no
          - and an organiser should not have to remember whether there was room
          while they are typing the sentence that says there was not.
        */}
        {placesFree != null ? (
          <Text style={styles.rejectRoom}>
            {t('event.placesFreeNow', {
              free: placesFree,
              asked: Number(rejecting?.seats) || 0,
            })}
          </Text>
        ) : null}

        {/*
          The sentence an organiser sends most often, as one tap.

          Typed out every time it would be typed differently every time, and
          "full" is the reason behind nearly every decline on a trip that has
          a coach-sized limit. It fills the box rather than sending on its own,
          so it can still be added to - a date for the next trip, most often.
        */}
        <Button
          label={t('event.rejectFullPreset')}
          icon="people-outline"
          size="sm"
          variant="outline"
          onPress={() => setRejectReason(t('event.rejectFullReason'))}
        />

        <TextField
          label={t('event.rejectReason')}
          value={rejectReason}
          onChangeText={setRejectReason}
          multiline
          hint={t('event.rejectReasonHint')}
          containerStyle={{ marginBottom: 0 }}
        />
      </FormSheet>

      {/*
        The event's WhatsApp group link, changed from here.

        One field, saved on its own rather than through the event form: the
        form asks about the date, the price, the capacity and the buses, and
        an organiser who only wants to paste a new invite should not have to
        walk past all of it - nor risk saving a stale copy of any of it.

        Emptying the box is allowed and removes the link. A group that has
        been remade leaves an invite that opens nothing, and a dead link is
        worse than no link: it is a question every attendee asks once.
      */}
      <FormSheet
        visible={editingLink}
        title={t('event.whatsappGroup')}
        onClose={() => setEditingLink(false)}
        submitLabel={t('common.save')}
        submitting={savingLink}
        submitDisabled={whatsappGroupLink(linkDraft).invalid}
        onSubmit={async () => {
          if (!event || !user) return;
          const parsed = whatsappGroupLink(linkDraft);
          if (parsed.invalid) return;
          setSavingLink(true);
          try {
            await calendar.setWhatsappLink(event, parsed.link, user);
            setSavedLink(parsed.link);
            toast.success(
              t(parsed.link ? 'event.whatsappLinkSaved' : 'event.whatsappLinkRemoved')
            );
            setEditingLink(false);
            // The ticket shows a Join button off this link, so the screen
            // behind should stop describing the event by the old one.
            onChanged();
          } catch (err) {
            toast.error(friendlyMessage(err, t));
          } finally {
            setSavingLink(false);
          }
        }}
      >
        <TextField
          label={t('event.whatsappLink')}
          value={linkDraft}
          onChangeText={setLinkDraft}
          icon="logo-whatsapp"
          autoCapitalize="none"
          keyboardType="url"
          placeholder="https://chat.whatsapp.com/..."
          hint={t('event.whatsappLinkHint')}
          error={
            whatsappGroupLink(linkDraft).invalid ? t('event.whatsappLinkInvalid') : undefined
          }
          containerStyle={{ marginBottom: 0 }}
        />
      </FormSheet>

      {/* Recording part of the money.
          The total and what is already in are both on screen, because the
          question "how much came in" is usually answered by looking at what
          is still owed. */}
      <FormSheet
        visible={Boolean(partPaying)}
        title={t('event.partPayment')}
        onClose={() => setPartPaying(null)}
        submitLabel={t('common.save')}
        submitting={busyId === partPaying?.id}
        onSubmit={async () => {
          const row = partPaying;
          if (!row || !user) return;
          const typed = Number(partAmount);
          if (!Number.isFinite(typed) || typed < 0) {
            toast.error(t('event.amountInvalid'));
            return;
          }
          await run(row, async () => {
            await bookings.setPaidAmount(row, typed, user);
            toast.success(
              typed >= Number(row.amount) ? t('event.ticketReady') : t('event.partPaymentSaved')
            );
          });
          setPartPaying(null);
        }}
      >
        <Text style={styles.sheetFact}>
          {t('event.partPaymentHelp', {
            total: `${partPaying?.amount ?? 0} ${partPaying?.currency ?? ''}`,
            received: `${partPaying ? bookings.receivedOn(partPaying) : 0} ${partPaying?.currency ?? ''}`,
          })}
        </Text>
        <TextField
          label={`${t('event.amountReceived')} (${partPaying?.currency ?? ''})`}
          value={partAmount}
          onChangeText={(v) => setPartAmount(v.replace(/[^0-9.]/g, ''))}
          keyboardType="numeric"
          icon="cash-outline"
          hint={t('event.partPaymentHint')}
          containerStyle={{ marginBottom: 0 }}
        />
      </FormSheet>

      {/* Cancelling a booking that has been paid for.
          The refund is recorded in the same action as the cancellation — the
          rules refuse to touch a cancelled booking afterwards — so this is the
          one moment the amount can be set. Typing 0 cancels and keeps the
          money, which is a legitimate answer for a late withdrawal. */}
      <FormSheet
        visible={Boolean(refunding)}
        title={t('event.refundAndCancel')}
        onClose={() => setRefunding(null)}
        submitLabel={t('event.refundAndCancel')}
        submitting={busyId === refunding?.id}
        onSubmit={async () => {
          const row = refunding;
          if (!row || !user) return;
          const typed = Number(refundAmount);
          if (!Number.isFinite(typed) || typed < 0) {
            toast.error(t('event.amountInvalid'));
            return;
          }
          await run(row, async () => {
            await bookings.cancel(row, user, typed);
            toast.success(typed > 0 ? t('event.refunded', { amount: typed }) : t('event.cancelled'));
          });
          setRefunding(null);
        }}
      >
        <Text style={styles.sheetFact}>
          {t('event.refundHelp', {
            name: refunding?.userName ?? '',
            held: `${refunding ? bookings.netReceivedOn(refunding) : 0} ${refunding?.currency ?? ''}`,
          })}
        </Text>
        <TextField
          label={`${t('event.refundAmount')} (${refunding?.currency ?? ''})`}
          value={refundAmount}
          onChangeText={(v) => setRefundAmount(v.replace(/[^0-9.]/g, ''))}
          keyboardType="numeric"
          icon="arrow-undo-outline"
          hint={t('event.refundHint')}
          containerStyle={{ marginBottom: 0 }}
        />
      </FormSheet>

      {/* Handing money back on a booking that is STILL COMING.
          The counterpart to the sheet above: that one ends a booking and
          settles up on the way out, this one corrects what was taken and
          leaves the seats exactly where they are. */}
      <FormSheet
        visible={Boolean(refundOnly)}
        title={t('event.refundOnly')}
        onClose={() => setRefundOnly(null)}
        submitLabel={t('event.refundOnly')}
        submitting={busyId === refundOnly?.id}
        onSubmit={async () => {
          const row = refundOnly;
          if (!row || !user) return;
          const typed = Number(refundOnlyAmount);
          if (!Number.isFinite(typed) || typed <= 0) {
            toast.error(t('event.amountInvalid'));
            return;
          }
          await run(row, async () => {
            await bookings.refundWithoutCancelling(row, typed, user);
            toast.success(t('event.refundedOnly', { amount: typed }));
          });
          setRefundOnly(null);
        }}
      >
        <Text style={styles.sheetFact}>
          {t('event.refundOnlyHelp', {
            name: refundOnly?.userName ?? '',
            held: `${refundOnly ? bookings.netReceivedOn(refundOnly) : 0} ${
              refundOnly?.currency ?? ''
            }`,
          })}
        </Text>
        <TextField
          label={`${t('event.refundAmount')} (${refundOnly?.currency ?? ''})`}
          value={refundOnlyAmount}
          onChangeText={(v) => setRefundOnlyAmount(v.replace(/[^0-9.]/g, ''))}
          keyboardType="numeric"
          icon="arrow-undo-outline"
          hint={t('event.refundOnlyHint')}
          containerStyle={{ marginBottom: 0 }}
        />
      </FormSheet>

      {/* The same form the booking was made on, in edit mode.
          Keyed on the booking so opening a second one starts from its own
          party rather than keeping the last one's rows on screen. */}
      {editingBooking ? (
        <BookingSheet
          key={editingBooking.id}
          event={event}
          visible
          submitting={busyId === editingBooking.id}
          onClose={() => setEditingBooking(null)}
          editing={withIdNumbers(bookings.splitParty(editingBooking), editingIds, {
            reference: editingBooking.reference ?? '',
          })}
          onConfirm={async (party, reference) => {
            const row = editingBooking;
            if (!row || !user) return;
            await run(row, async () => {
              await bookings.updateBooking(row, party, reference, user);
              toast.success(t('event.bookingUpdated'));
            });
            setEditingBooking(null);
          }}
        />
      ) : null}

      {/* The booking form again, in its third mode. A visitor is typed rather
          than read from an account, and the place costs nothing. */}
      {addingVisitor && event ? (
        <BookingSheet
          event={event}
          visible
          walkIn
          submitting={savingVisitor}
          onClose={() => setAddingVisitor(false)}
          onConfirm={async (party, reference, _promo, mobile) => {
            if (!user) return;
            setSavingVisitor(true);
            try {
              await bookings.addWalkIn(event, party, mobile, user, reference);
              toast.success(t('event.visitorAdded'));
              setAddingVisitor(false);
              await reload();
              // The card behind shows a seat count this has just moved.
              onChanged();
            } catch (err) {
              toast.error(friendlyMessage(err, t));
            } finally {
              setSavingVisitor(false);
            }
          }}
        />
      ) : null}

      {/* One coach at a time, from a list of the coaches this event actually
          runs. "None" is a real choice: it is how a family travelling in
          their own car is recorded, and it gives their places back. */}
      <FormSheet
        visible={Boolean(movingBus)}
        title={t('event.moveToBus')}
        onClose={() => setMovingBus(null)}
      >
        <View style={styles.busList}>
          {[...buses, ''].map((bus) => (
            <Button
              key={bus || 'none'}
              label={bus || t('event.noBus')}
              icon={movingBus?.bus === (bus || null) ? 'checkmark-circle' : 'bus-outline'}
              variant={movingBus?.bus === (bus || null) ? 'primary' : 'outline'}
              loading={busyId === movingBus?.id}
              onPress={() => {
                const target = movingBus;
                if (!target || !user) return;
                void run(target, async () => {
                  await bookings.moveToBus(target, bus || null, user);
                  toast.success(bus || t('event.noBus'));
                  setMovingBus(null);
                });
              }}
            />
          ))}
        </View>
      </FormSheet>

      <ConfirmDialog
        visible={Boolean(confirmDeleteOne)}
        title={t('common.delete')}
        message={t('event.deleteOneWarning', {
          name: confirmDeleteOne?.userName ?? '',
          count: confirmDeleteOne?.seats ?? 0,
        })}
        confirmLabel={t('common.delete')}
        destructive
        loading={busyId === confirmDeleteOne?.id}
        onCancel={() => setConfirmDeleteOne(null)}
        onConfirm={async () => {
          const row = confirmDeleteOne;
          if (!row || !user) return;
          await run(row, async () => {
            await bookings.deleteBooking(row, user);
            toast.success(t('event.deleteOneDone'));
          });
          setConfirmDeleteOne(null);
        }}
      />

      {/* The warning names the number and the money, because "are you sure"
          is not information. An event's accounts are built from its bookings,
          so this erases what attendees paid as well as who was coming. */}
      <ConfirmDialog
        visible={confirmDeleteAll}
        title={t('event.deleteAll')}
        message={t('event.deleteAllWarning', {
          count: rows.length,
          received: `${rows.reduce((sum, r) => sum + bookings.netReceivedOn(r), 0)} ${
            rows[0]?.currency ?? ''
          }`,
        })}
        confirmLabel={t('event.deleteAll')}
        destructive
        loading={deletingAll}
        onCancel={() => setConfirmDeleteAll(false)}
        onConfirm={async () => {
          if (!event || !user) return;
          setDeletingAll(true);
          try {
            const removed = await bookings.deleteAllForEvent(event, user);
            toast.success(t('event.deleteAllDone', { count: removed }));
            await reload();
            onChanged();
          } catch (err) {
            toast.error(friendlyMessage(err, t));
          } finally {
            setDeletingAll(false);
            setConfirmDeleteAll(false);
          }
        }}
      />

      <ConfirmDialog
        visible={Boolean(confirmUnapprove)}
        title={t('event.unapprove')}
        message={t('event.unapproveWarning', {
          name: confirmUnapprove?.userName ?? '',
          count: confirmUnapprove?.seats ?? 0,
        })}
        confirmLabel={t('event.unapprove')}
        loading={busyId === confirmUnapprove?.id}
        onCancel={() => setConfirmUnapprove(null)}
        onConfirm={async () => {
          const row = confirmUnapprove;
          if (!row || !user) return;
          await run(row, async () => {
            await bookings.unapprove(row, user);
            toast.success(t('event.unapproved'));
          });
          setConfirmUnapprove(null);
        }}
      />

      <ConfirmDialog
        visible={Boolean(confirmCancel)}
        title={t('event.cancelBooking')}
        message={t('event.cancelWarning', {
          name: confirmCancel?.userName ?? '',
          count: confirmCancel?.seats ?? 0,
        })}
        confirmLabel={t('event.cancelBooking')}
        destructive
        loading={busyId === confirmCancel?.id}
        onCancel={() => setConfirmCancel(null)}
        onConfirm={async () => {
          const row = confirmCancel;
          if (!row || !user) return;
          await run(row, async () => {
            await bookings.cancel(row, user);
            toast.success(t('event.cancelled'));
          });
          setConfirmCancel(null);
        }}
      />
    </>
  );
}

/**
 * The payment chip's wording, which is the whole state in a few characters.
 *
 * "Paid" and "Not paid" no longer cover it: a deposit has to say how much of
 * how much, or an organiser reading the list cannot tell a half-paid family
 * from an unpaid one.
 */
function paymentLabel(
  row: EventRegistration,
  t: (key: string, options?: Record<string, unknown>) => string
): string {
  const state = bookings.paymentStateOf(row);
  if (state === 'paid') return t('event.paidYes');
  // Nothing was ever asked for. Saying "Unpaid" of a free place reads as a
  // debt, and sends somebody chasing a contribution that does not exist.
  if (state === 'free') return t('event.freeOfCharge');
  if (state === 'unpaid') return t('event.paidNo');
  if (state === 'refunded') {
    return t('event.refundedChip', { amount: bookings.refundedOn(row), currency: row.currency });
  }
  return t('event.partPaidChip', {
    received: bookings.receivedOn(row),
    total: row.amount,
    currency: row.currency,
  });
}

function Chip({
  label,
  tone,
}: {
  label: string;
  tone: 'success' | 'danger' | 'warning' | 'muted';
}) {
  const palette = {
    success: { bg: colors.successSoft, fg: colors.success },
    danger: { bg: colors.dangerSoft, fg: colors.danger },
    warning: { bg: colors.warningSoft, fg: colors.warning },
    muted: { bg: colors.surfaceMuted, fg: colors.textSecondary },
  }[tone];

  return (
    <View style={[styles.chip, { backgroundColor: palette.bg }]}>
      <Text style={[styles.chipText, { color: palette.fg }]}>{label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  busList: { gap: spacing.sm },
  sheetFact: {
    fontSize: fontSize.sm,
    color: colors.textSecondary,
    lineHeight: 20,
    marginBottom: spacing.md,
  },
  header: {
    gap: spacing.sm,
    marginBottom: spacing.md,
  },
  headerTitle: {
    fontSize: fontSize.sm,
    fontWeight: fontWeight.bold,
    color: colors.primary,
  },
  headerActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: spacing.sm,
  },
  pendingBanner: {
    backgroundColor: colors.warningSoft,
    color: colors.warning,
    fontSize: fontSize.xs,
    fontWeight: fontWeight.semibold,
    borderRadius: radius.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: 6,
    marginBottom: spacing.md,
  },
  manifestLabel: {
    fontSize: fontSize.sm,
    fontWeight: fontWeight.semibold,
    color: colors.text,
    marginTop: spacing.md,
    marginBottom: spacing.xs,
  },
  manifestHint: { fontSize: fontSize.xs, color: colors.textMuted, marginTop: spacing.xs },
  manifestGaps: {
    marginTop: spacing.md,
    padding: spacing.sm,
    borderRadius: radius.md,
    backgroundColor: `${colors.warning}1A`,
    borderWidth: 1,
    borderColor: `${colors.warning}55`,
  },
  manifestGapsTitle: {
    fontSize: fontSize.sm,
    fontWeight: fontWeight.semibold,
    color: colors.text,
    marginBottom: spacing.xs,
  },
  manifestGapsLine: { fontSize: fontSize.sm, color: colors.text, marginTop: 2 },
  rejectRoom: {
    fontSize: fontSize.sm,
    color: colors.textMuted,
    marginBottom: spacing.sm,
  },
  arrivedBanner: {
    backgroundColor: colors.successSoft,
    color: colors.success,
    fontSize: fontSize.xs,
    fontWeight: fontWeight.semibold,
    borderRadius: radius.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: 6,
    marginBottom: spacing.md,
  },
  error: { fontSize: fontSize.sm, color: colors.danger, marginBottom: spacing.md },
  row: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    padding: spacing.md,
    marginBottom: spacing.md,
  },
  rowTop: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  name: { fontSize: fontSize.sm, fontWeight: fontWeight.semibold, color: colors.text },
  meta: { fontSize: fontSize.xs, color: colors.textMuted, marginTop: 1 },
  searchCount: {
    fontSize: fontSize.xs,
    color: colors.textMuted,
    marginBottom: spacing.sm,
  },
  codeBox: {
    backgroundColor: colors.surfaceMuted,
    borderRadius: radius.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: 4,
  },
  code: {
    fontSize: fontSize.sm,
    fontWeight: fontWeight.bold,
    color: colors.primary,
    letterSpacing: 2,
  },
  // Quieter than the ticket code it sits above: the code is what gets typed
  // at a door, the number is what gets counted.
  serial: {
    fontSize: 11,
    fontWeight: fontWeight.semibold,
    color: colors.textMuted,
    textAlign: 'right',
  },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: spacing.sm },
  chip: { borderRadius: radius.sm, paddingHorizontal: spacing.sm, paddingVertical: 3 },
  chipText: { fontSize: 11, fontWeight: fontWeight.semibold },
  people: {
    fontSize: fontSize.xs,
    color: colors.textSecondary,
    marginTop: spacing.sm,
    lineHeight: 17,
  },
  actions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
    marginTop: spacing.md,
  },
});
