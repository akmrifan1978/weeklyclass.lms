import React, { useMemo, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTranslation } from 'react-i18next';

import { useAuth } from '@/contexts/AuthContext';
import { brand, colors, fontSize, fontWeight, radius, spacing } from '@/constants/theme';
import { ageGroupFromDateOfBirth, ageRangeShort } from '@/utils/date';
import * as bookings from '@/services/eventRegistrationService';
import * as promoService from '@/services/promoCodeService';
import { AGE_GROUPS, type AgeGroup, type CalendarEvent, type Gender } from '@/types';
import {
  Button,
  FormSheet,
  IconButton,
  Select,
  TextField,
  type Option,
} from '@/components/ui';

/**
 * Booking a place, for a party rather than a person.
 *
 * A family books together here, and the organiser needs the names — they are
 * chartering a bus or laying tables, and a headcount cannot be turned back into
 * a list. So the booker is shown as the first participant and the rest are added
 * beneath, each with the age band that decides their price.
 *
 * The total updates as rows are added, because "what will this cost me" is the
 * question someone is actually asking while they fill it in, and answering it
 * only after they commit is answering it too late.
 */

export interface PartyMember {
  name: string;
  gender: Gender;
  ageGroup: AgeGroup;
  /**
   * An ID number for this person, where the event asks for one.
   *
   * Travels with the party through the form and is split off by the service:
   * it is never written onto the booking document, which far more people may
   * read than should hold a list of government ID numbers.
   */
  idNumber?: string;
  /**
   * A permit number for this person, where the event asks for one.
   *
   * Per person and not per booking: a family of five going for Umrah holds
   * five Nusuk permits, and one box for the family records one of them.
   */
  permitNumber?: string;
}

export function BookingSheet({
  event,
  visible,
  submitting,
  onClose,
  onConfirm,
  editing = null,
  walkIn = false,
}: {
  event: CalendarEvent | null;
  visible: boolean;
  submitting: boolean;
  onClose: () => void;
  onConfirm: (
    party: PartyMember[],
    reference: string,
    promoCode: string,
    mobile: string
  ) => void;
  /**
   * An admin putting a VISITOR on the list: somebody at the door with no
   * account, or a guest the centre invited.
   *
   * The same form again, for the third time, because the questions are
   * identical - who is coming, in which band, with which papers - and three
   * copies of a party editor would drift apart within a month. What differs
   * is only where the first person comes from. Booking: the signed-in
   * person, read from their profile. Editing: the booking being corrected.
   * A visitor: typed, because nobody in the system is them.
   *
   * The mobile is typed here too, and nowhere else. An ordinary booking takes
   * it from the profile; a visitor has no profile, and a name with no way to
   * reach them is most of the value of the list gone.
   */
  walkIn?: boolean;
  /**
   * An existing booking being corrected, rather than a new one being made.
   *
   * The same form either way, because the questions are the same and two
   * copies would drift apart. What changes is where the first participant
   * comes from: when booking, it is the signed-in person, taken from their
   * profile and not typed. When an admin edits somebody else's booking, the
   * signed-in person is the admin — seeding from them would quietly rewrite
   * whose booking it is. So in edit mode the party comes from the booking.
   *
   * The booker's NAME still cannot be typed over. Their age band and gender
   * can, because the band decides the price and getting it wrong is the
   * commonest thing an organiser needs to put right - and because a booker
   * whose place was taken off and later put back has no stored gender left
   * to read, so without a control here it would silently become male.
   *
   * THE PARTY ARRIVES SPLIT, the booker's own place apart from everybody
   * else's. It used to arrive as one list whose first entry was taken to be
   * the booker - true until his place could be dropped, after which the
   * first entry is his wife and slicing it off loses her. Which place is
   * his is a question only the caller holding the booking can answer, so it
   * is answered there.
   */
  editing?: {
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
  } | null;
}) {
  const { t } = useTranslation();
  const { user } = useAuth();

  const [family, setFamily] = useState<PartyMember[]>(() => editing?.family ?? []);
  const [reference, setReference] = useState(editing?.reference ?? '');
  const [editedSelfAge, setEditedSelfAge] = useState<AgeGroup>(
    editing?.booker.ageGroup ?? 'adult'
  );
  const [editedSelfGender, setEditedSelfGender] = useState<Gender>(
    editing?.booker.gender ?? 'male'
  );
  /**
   * Whether the booker is taking one of the places.
   *
   * Usually yes, and it was once ALWAYS yes - the booker was the first
   * participant and nothing could remove them. That is wrong twice over: a
   * father registering his wife and children while he works that evening was
   * counted anyway, and when one of the fifty-two families already booked
   * said the father could no longer come, there was no way to say so without
   * deleting somebody else's name instead. A place that cannot be given up
   * is a meal cooked for nobody.
   */
  const [selfAttending, setSelfAttending] = useState(editing?.booker.attending ?? true);
  const [selfId, setSelfId] = useState(editing?.booker.idNumber ?? '');
  const [selfPermit, setSelfPermit] = useState(editing?.booker.permitNumber ?? '');
  const [visitorName, setVisitorName] = useState('');
  const [visitorMobile, setVisitorMobile] = useState('');

  /**
   * The promo code, checked while it is being typed rather than on submit.
   *
   * Somebody given a code wants to know it works BEFORE they commit to a
   * booking, and an organiser reading out a code over the phone wants to hear
   * "it says free" straight away. Checking costs one read of one document, and
   * only when the person presses Apply — not on every keystroke.
   */
  const [promoCode, setPromoCode] = useState('');
  const [promoState, setPromoState] = useState<{
    ok: boolean;
    checking: boolean;
    message: string | null;
  }>({ ok: false, checking: false, message: null });

  const applyPromo = async () => {
    const typed = promoService.normaliseCode(promoCode);
    setPromoCode(typed);
    if (!event || !typed) {
      setPromoState({ ok: false, checking: false, message: null });
      return;
    }
    setPromoState({ ok: false, checking: true, message: null });
    try {
      const verdict = await promoService.verify(typed, event);
      setPromoState({
        ok: verdict.ok,
        checking: false,
        message: verdict.ok ? t('promo.applied') : t(verdict.reason ?? 'promo.notFound'),
      });
    } catch {
      setPromoState({ ok: false, checking: false, message: t('promo.notFound') });
    }
  };

  const settings = event?.registration;
  /**
   * Whether this event's prices are kept off the participant's screen.
   *
   * Read from the event, so it is one organiser's decision about one event
   * rather than a setting somebody has to remember everywhere.
   */
  const hideAmount = settings ? bookings.hidesAmount(settings) : false;
  /**
   * The ID this event asks of each participant, in the organiser's words.
   *
   * Empty means the event asks for none and not one field appears. The label
   * is theirs rather than ours so an Umrah package can ask for an Iqama and a
   * coach to Bahrain can ask for a passport, with no code between them.
   */
  const idLabel = settings?.participantIdLabel?.trim() ?? '';
  /** A second number asked of each person - a Nusuk permit on a package. */
  const permitLabel = settings?.participantPermitLabel?.trim() ?? '';
  const asksPapers = Boolean(idLabel || permitLabel);

  /*
    The band name is the label and the ages it covers are the description, so
    the open list reads "Child / 5-13 years" while the closed field still shows
    just "Child" and fits the narrow column it sits in. Nobody choosing a band
    for a thirteen-year-old should have to guess where the boundary falls.
  */
  const ageOptions = useMemo<Option<AgeGroup>[]>(
    () =>
      AGE_GROUPS.map((g) => ({
        value: g,
        label: t(`event.age_${g}`),
        description: t(`event.ageRange_${g}`),
      })),
    [t]
  );
  const genderOptions = useMemo<Option<Gender>[]>(
    () => [
      { value: 'male', label: t('auth.male') },
      { value: 'female', label: t('auth.female') },
    ],
    [t]
  );

  /**
   * Both of the booker's own details come from their profile, and neither is
   * asked for again here.
   *
   * The gender is not shown at all: it changes nothing about the price or the
   * seat, and putting a field on the form invites somebody to wonder whether
   * they should change it. It still travels with the booking, because an
   * organiser seating a hall needs it.
   *
   * The age band is shown but fixed, because it DOES change the price — so the
   * booker should see which band they are being charged in — and it is derived
   * from their date of birth rather than chosen, which removes the only way
   * that price could be got wrong on purpose.
   */
  const selfGender: Gender = editing || walkIn ? editedSelfGender : ((user?.gender as Gender) ?? 'male');
  const derivedAge = ageGroupFromDateOfBirth(user?.dateOfBirth);
  // No date of birth on file — teachers and admins have none — so the adult
  // band stands in. It charges rather than admits free, which is the safe
  // direction for a value nobody supplied.
  const selfAge: AgeGroup = editing || walkIn ? editedSelfAge : (derivedAge ?? 'adult');
  const selfName = walkIn ? visitorName : editing ? editing.booker.name : (user?.fullName ?? '');

  // The booker leads the party when they are in it, and the family rows
  // follow. With their place given up the list is the family alone, so the
  // first name on the booking becomes whoever is actually bringing it to the
  // door - which is the name the report and the door list then show.
  const party: PartyMember[] = [
    ...(selfAttending
      ? [
          {
            name: selfName,
            gender: selfGender,
            ageGroup: selfAge,
            idNumber: selfId,
            permitNumber: selfPermit,
          },
        ]
      : []),
    ...family,
  ];
  const named = party.filter((p) => p.name.trim().length > 0);
  /**
   * Nobody left on the booking.
   *
   * Reachable only now that the booker's place can be given up: a party of
   * one who takes their own place off has emptied the booking. The service
   * and the security rules both refuse it, but refusing it after the button
   * is pressed means telling somebody their work is gone; the button simply
   * does not offer itself instead.
   */
  const empty = named.length === 0;
  const total = settings ? bookings.quote(settings, named) : 0;

  const priceLabel = (group: AgeGroup) =>
    settings ? `${bookings.priceFor(settings, group)} ${settings.currency}` : '';

  return (
    <FormSheet
      visible={visible}
      title={
        walkIn ? t('event.addVisitor') : editing ? t('event.editBooking') : t('event.registration')
      }
      onClose={onClose}
      onSubmit={() =>
        onConfirm(party, reference, promoState.ok ? promoCode : '', visitorMobile)
      }
      submitting={submitting}
      submitDisabled={empty}
      submitLabel={
        walkIn ? t('event.addVisitor') : editing ? t('common.save') : t('event.confirmBooking')
      }
    >
      {event ? (
        <View style={styles.summary}>
          <Text style={styles.summaryTitle}>{event.title}</Text>
          <View style={styles.summaryRow}>
            <Ionicons name="calendar-outline" size={12} color={colors.textSecondary} />
            <Text style={styles.summaryFact}>{event.date}</Text>
            <Ionicons name="time-outline" size={12} color={colors.textSecondary} />
            <Text style={styles.summaryFact}>{event.startTime}</Text>
          </View>
          {event.venue || event.location ? (
            <View style={styles.summaryRow}>
              <Ionicons name="location-outline" size={12} color={colors.textSecondary} />
              <Text style={styles.summaryFact}>
                {[event.venue, event.location].filter(Boolean).join(', ')}
              </Text>
            </View>
          ) : null}
        </View>
      ) : null}

      {/* The booker. Their name comes from their profile and is not editable
          here — a booking is made by an account, and letting the name be typed
          over would let one person book under another's. */}
      {/* Said before the form rather than after the button. Somebody filling in
          six names deserves to know at the top that this is a request. */}
      {event && bookings.isFull(event) ? (
        <Text style={styles.waitlist}>{t('event.waitlistNotice')}</Text>
      ) : null}

      <Text style={styles.label}>
        {walkIn ? t('event.visitor') : t('event.mainParticipant')}
      </Text>
      {/* Each person is ONE enclosed card rather than a run of full-width
          boxes down the page. With two numbers asked of everybody, a party
          of five was fifteen stacked fields with nothing on screen saying
          which belonged to whom - the organiser had to count boxes. The
          card does that work: a person's name and their papers share a
          border, so the answer is where the question is. */}
      <View style={styles.person}>
      <View style={styles.selfRow}>
        {/* Struck through rather than hidden when the place is given up. The
            name is still whose booking this is - the person to telephone, and
            the one the ticket is issued to - so taking it off the list must
            not take it off the screen. A row that vanished would read as a
            form that had lost it. */}
        {walkIn ? (
          <TextField
            value={visitorName}
            onChangeText={setVisitorName}
            placeholder={t('auth.fullName')}
            containerStyle={{ flex: 2, marginBottom: 0 }}
          />
        ) : (
          <Text
            style={[styles.selfName, selfAttending ? null : styles.selfNameOff]}
            numberOfLines={1}
          >
            {selfName}
          </Text>
        )}
        {!selfAttending ? null : editing ? (
          // Editing: the band is a real choice, because correcting it is the
          // commonest fix an organiser needs and it decides the price. The
          // gender is a choice here too and nowhere else - see the prop.
          <>
            <Select<Gender>
              value={selfGender}
              options={genderOptions}
              onChange={(v) => setEditedSelfGender(v ?? 'male')}
              containerStyle={{ flex: 1, marginBottom: 0 }}
            />
            <Select<AgeGroup>
              value={selfAge}
              options={ageOptions}
              onChange={(v) => setEditedSelfAge(v ?? 'adult')}
              containerStyle={{ flex: 1, marginBottom: 0 }}
            />
          </>
        ) : (
          /* A chip rather than a disabled dropdown: a control that looks like it
             opens and does not is worse than something that never claimed to. */
          <View style={styles.ageChip}>
            <Text style={styles.ageText}>{t(`event.age_${selfAge}`)}</Text>
            {/* The band still shows — it says who the place is for — but not
                what that band costs. The ages come with it: this band was
                worked out from a date of birth rather than chosen, and a
                figure somebody cannot account for is one he will query. */}
            <Text style={styles.agePrice}>
              {[ageRangeShort(selfAge), hideAmount ? '' : priceLabel(selfAge)]
                .filter(Boolean)
                .join(' · ')}
            </Text>
          </View>
        )}
        {/* The same control the family rows carry, on the row that could not
            use it. Nothing is said in words about why somebody would press
            it: the seat count below drops by one as they watch, which is the
            whole of the explanation and needs no translating. */}
        {/* Not offered to a visitor. Their place is the whole booking - there
            is no account underneath it to leave behind, so taking it off
            would leave a record of nobody. */}
        {walkIn ? null : (
          <IconButton
            icon={selfAttending ? 'close-outline' : 'add'}
            label={selfAttending ? t('common.remove') : t('common.add')}
            size={34}
            color={selfAttending ? colors.danger : brand.navy}
            background={selfAttending ? colors.dangerSoft : colors.surfaceMuted}
            onPress={() => setSelfAttending((on) => !on)}
          />
        )}
      </View>
      {/* Asked of the booker too, which is the whole of "including main
          participant": a trip manifest with every name but the person who
          organised it is a manifest that fails at the airport. Not asked when
          they are not travelling. */}
      {walkIn ? (
        <TextField
          label={t('auth.mobile')}
          value={visitorMobile}
          onChangeText={setVisitorMobile}
          keyboardType="phone-pad"
          icon="call-outline"
          containerStyle={{ marginTop: spacing.sm, marginBottom: 0 }}
        />
      ) : null}

      {asksPapers && selfAttending ? (
        <View style={styles.papers}>
          {idLabel ? (
            <TextField
              label={idLabel}
              value={selfId}
              onChangeText={setSelfId}
              icon="id-card-outline"
              autoCapitalize="characters"
              containerStyle={styles.paper}
            />
          ) : null}
          {permitLabel ? (
            <TextField
              label={permitLabel}
              value={selfPermit}
              onChangeText={setSelfPermit}
              icon="document-text-outline"
              autoCapitalize="characters"
              containerStyle={styles.paper}
            />
          ) : null}
        </View>
      ) : null}
      </View>

      {/* Not said to somebody who is not taking a place: which band they would
          have been charged in is no longer a question about them. */}
      {derivedAge || editing || !selfAttending ? null : (
        <Text style={styles.ageNote}>{t('event.ageAssumed')}</Text>
      )}

      {settings?.referenceLabel ? (
        <TextField
          label={settings.referenceLabel}
          value={reference}
          onChangeText={setReference}
          icon="card-outline"
          hint={t('event.referenceOptional')}
        />
      ) : null}

      {/* Only where there is something to waive. A code box on a free event
          asks a question with no answer. Hidden while editing too: an admin
          correcting a booking is not redeeming a code. */}
      {/* The code box stays even when the amount is hidden. A guest given a
          code still has to be able to use it, and "Free" tells them the code
          worked without telling them what it saved. */}
      {!editing && total > 0 ? (
        <View style={styles.promoRow}>
          <TextField
            label={t('promo.code')}
            value={promoCode}
            onChangeText={(v) => {
              setPromoCode(promoService.normaliseCode(v));
              // A changed code is an unchecked code: the old verdict must not
              // linger and suggest a free place that was never granted.
              setPromoState({ ok: false, checking: false, message: null });
            }}
            icon="pricetag-outline"
            autoCapitalize="characters"
            hint={promoState.message ?? t('promo.codeOptional')}
            containerStyle={{ flex: 1, marginBottom: 0 }}
          />
          <Button
            label={t('promo.apply')}
            size="sm"
            variant="outline"
            loading={promoState.checking}
            onPress={() => void applyPromo()}
          />
        </View>
      ) : null}

      <View style={styles.familyHeader}>
        <Text style={styles.label}>{t('event.familyMembers')}</Text>
        <Button
          label={t('common.add')}
          icon="add"
          size="sm"
          onPress={() =>
            setFamily((rows) => [...rows, { name: '', gender: 'male', ageGroup: 'adult' }])
          }
        />
      </View>

      {family.length === 0 ? (
        <Text style={styles.familyHint}>{t('event.familyHint')}</Text>
      ) : null}

      {family.map((member, index) => (
        <View key={index} style={styles.person}>
        <View style={styles.memberRow}>
          {/* Numbered because an unfilled card has no name to go by, and
              somebody adding a sixth needs to see at a glance that five
              are already there. */}
          <Text style={styles.personNo}>{index + 1}</Text>
          <TextField
            value={member.name}
            onChangeText={(v) =>
              setFamily((rows) =>
                rows.map((r, i) => (i === index ? { ...r, name: v } : r))
              )
            }
            placeholder={t('auth.fullName')}
            containerStyle={{ flex: 2, marginBottom: 0 }}
          />
          <Select<Gender>
            value={member.gender}
            options={genderOptions}
            onChange={(v) =>
              setFamily((rows) =>
                rows.map((r, i) => (i === index ? { ...r, gender: v } : r))
              )
            }
            containerStyle={{ flex: 1, marginBottom: 0 }}
          />
          <Select<AgeGroup>
            value={member.ageGroup}
            options={ageOptions}
            onChange={(v) =>
              setFamily((rows) =>
                rows.map((r, i) => (i === index ? { ...r, ageGroup: v } : r))
              )
            }
            containerStyle={{ flex: 1, marginBottom: 0 }}
          />
          <IconButton
            icon="trash-outline"
            label={t('common.delete')}
            size={34}
            color={colors.danger}
            background={colors.dangerSoft}
            onPress={() => setFamily((rows) => rows.filter((_, i) => i !== index))}
          />
        </View>
        {/* On its own line rather than a fifth control squeezed into the row
            above: an Iqama number is ten digits and a field that shows four
            of them at a time is a field people mistype. */}
        {asksPapers ? (
          <View style={styles.papers}>
            {idLabel ? (
              <TextField
                label={idLabel}
                value={member.idNumber ?? ''}
                onChangeText={(v) =>
                  setFamily((rows) =>
                    rows.map((r, i) => (i === index ? { ...r, idNumber: v } : r))
                  )
                }
                icon="id-card-outline"
                autoCapitalize="characters"
                containerStyle={styles.paper}
              />
            ) : null}
            {/* Each person's own, for the same reason their ID is their own:
                a permit admits one named human being. */}
            {permitLabel ? (
              <TextField
                label={permitLabel}
                value={member.permitNumber ?? ''}
                onChangeText={(v) =>
                  setFamily((rows) =>
                    rows.map((r, i) => (i === index ? { ...r, permitNumber: v } : r))
                  )
                }
                icon="document-text-outline"
                autoCapitalize="characters"
                containerStyle={styles.paper}
              />
            ) : null}
          </View>
        ) : null}
        </View>
      ))}

      {/* What each band costs, shown only when they actually differ — an event
          with one price for everyone does not need a price table. */}
      {settings && !hideAmount && hasBandedPrices(settings) ? (
        <View style={styles.priceTable}>
          {AGE_GROUPS.map((group) => (
            <View key={group} style={styles.priceLine}>
              <Text style={styles.priceGroup}>
                {t(`event.age_${group}`)} <Text style={styles.priceAges}>{ageRangeShort(group)}</Text>
              </Text>
              <Text style={styles.priceValue}>{priceLabel(group)}</Text>
            </View>
          ))}
        </View>
      ) : null}

      {/* Said where the count is, because the count is what says it: a party
          reading zero is the thing being complained about. */}
      {empty ? <Text style={styles.emptyNote}>{t('event.nobodyNamed')}</Text> : null}

      <View style={styles.totalRow}>
        <Text style={styles.totalLabel}>{t('event.totalSeats')}</Text>
        <Text style={[styles.totalSeats, empty ? styles.totalSeatsEmpty : null]}>
          {named.length}
        </Text>
      </View>
      {hideAmount ? (
        promoState.ok ? (
          /* A code was accepted, so there is good news to give — and it can
             be given without a figure. The struck-through price below would
             have shown exactly the number this event is hiding. */
          <View style={styles.totalRow}>
            <Text style={styles.totalLabel}>{t('event.totalFee')}</Text>
            <Text style={styles.totalFee}>{t('promo.free')}</Text>
          </View>
        ) : (
          /* No figure at all, and a line saying who to ask instead. Leaving
             the row blank would read as free. */
          <Text style={styles.payNote}>{t('event.contributionNote')}</Text>
        )
      ) : (
      <View style={styles.totalRow}>
        <Text style={styles.totalLabel}>{t('event.totalFee')}</Text>
        {/* A redeemed code shows the price struck through beside the zero, so
            the person can see what the code is worth and the organiser taking
            the booking over the phone can read both numbers back. */}
        {promoState.ok ? (
          <Text style={styles.totalFee}>
            <Text style={styles.struck}>
              {total} {settings?.currency ?? ''}
            </Text>
            {'  '}
            {t('promo.free')}
          </Text>
        ) : (
          <Text style={styles.totalFee}>
            {total} {settings?.currency ?? ''}
          </Text>
        )}
      </View>

      )}

      {hideAmount ? null : (
        <Text style={styles.payNote}>{t(promoState.ok ? 'promo.payNote' : 'event.payNote')}</Text>
      )}
    </FormSheet>
  );
}

/** True when the organiser has set a price that differs between bands. */
function hasBandedPrices(settings: NonNullable<CalendarEvent['registration']>): boolean {
  const prices = AGE_GROUPS.map((g) => bookings.priceFor(settings, g));
  return new Set(prices).size > 1;
}

const styles = StyleSheet.create({
  ageChip: {
    alignItems: 'flex-end',
    backgroundColor: colors.surfaceMuted,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    paddingVertical: 6,
  },
  ageText: { fontSize: fontSize.sm, fontWeight: fontWeight.semibold, color: colors.text },
  agePrice: { fontSize: 11, color: colors.textSecondary },
  ageNote: {
    fontSize: 11,
    color: colors.textMuted,
    marginTop: 4,
    marginBottom: spacing.sm,
    lineHeight: 15,
  },
  waitlist: {
    fontSize: fontSize.xs,
    color: colors.warning,
    backgroundColor: colors.warningSoft,
    borderRadius: radius.md,
    padding: spacing.sm,
    lineHeight: 17,
    marginBottom: spacing.md,
  },
  summary: {
    backgroundColor: colors.surfaceMuted,
    borderRadius: radius.md,
    padding: spacing.md,
    marginBottom: spacing.lg,
  },
  summaryTitle: { fontSize: fontSize.sm, fontWeight: fontWeight.bold, color: colors.primary },
  summaryRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    marginTop: spacing.xs,
    flexWrap: 'wrap',
  },
  summaryFact: { fontSize: fontSize.xs, color: colors.textSecondary, marginRight: spacing.sm },
  label: {
    fontSize: fontSize.sm,
    fontWeight: fontWeight.semibold,
    color: colors.textSecondary,
    marginBottom: spacing.sm,
  },
  selfRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
  },
  selfName: { flex: 2, fontSize: fontSize.sm, color: colors.text, fontWeight: fontWeight.medium },
  // Given up: still legible, plainly not counted. Grey alone would read as
  // a field that is merely disabled.
  selfNameOff: { textDecorationLine: 'line-through', color: colors.textMuted },
  familyHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: spacing.sm,
  },
  familyHint: {
    fontSize: fontSize.xs,
    color: colors.textMuted,
    marginBottom: spacing.md,
    lineHeight: 16,
  },
  memberRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  /** One person, fields and all. */
  person: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    padding: spacing.md,
    marginBottom: spacing.md,
    backgroundColor: colors.surface,
  },
  personNo: {
    fontSize: fontSize.xs,
    fontWeight: fontWeight.bold,
    color: colors.textMuted,
    minWidth: 14,
  },
  /**
   * The two numbers side by side where there is room for them, stacked
   * where there is not.
   *
   * Wrapping rather than measuring the window: the rule wanted is "fit if
   * you fit", which is what flexWrap and a minimum width already say. A
   * breakpoint read off the screen would be a second place to be wrong,
   * and wrong first on the phones most of these are typed on.
   */
  papers: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
    marginTop: spacing.sm,
  },
  paper: { flex: 1, minWidth: 190, marginBottom: 0 },
  priceTable: {
    backgroundColor: colors.surfaceMuted,
    borderRadius: radius.md,
    padding: spacing.md,
    marginTop: spacing.sm,
    marginBottom: spacing.md,
  },
  priceLine: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 2 },
  priceGroup: { fontSize: fontSize.xs, color: colors.textSecondary },
  priceAges: { color: colors.textMuted },
  priceValue: { fontSize: fontSize.xs, color: colors.text, fontWeight: fontWeight.semibold },
  totalRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: colors.surfaceMuted,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
    marginTop: spacing.sm,
  },
  totalLabel: { fontSize: fontSize.sm, color: colors.textSecondary },
  promoRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.sm,
    marginBottom: spacing.md,
  },
  struck: { textDecorationLine: 'line-through', color: colors.textMuted },
  totalSeats: { fontSize: fontSize.md, fontWeight: fontWeight.bold, color: colors.primary },
  totalSeatsEmpty: { color: colors.danger },
  emptyNote: {
    fontSize: fontSize.xs,
    color: colors.danger,
    marginBottom: spacing.sm,
  },
  totalFee: { fontSize: fontSize.md, fontWeight: fontWeight.bold, color: colors.success },
  payNote: {
    fontSize: fontSize.xs,
    color: colors.textMuted,
    lineHeight: 16,
    marginTop: spacing.md,
  },
});
