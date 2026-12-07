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
}

export function BookingSheet({
  event,
  visible,
  submitting,
  onClose,
  onConfirm,
  editing = null,
}: {
  event: CalendarEvent | null;
  visible: boolean;
  submitting: boolean;
  onClose: () => void;
  onConfirm: (party: PartyMember[], reference: string, promoCode: string) => void;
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
   * The booker's NAME still cannot be typed over. Their age band can, because
   * that decides the price and getting it wrong is the commonest thing an
   * organiser needs to put right.
   */
  editing?: { party: PartyMember[]; reference: string; bookerName: string } | null;
}) {
  const { t } = useTranslation();
  const { user } = useAuth();

  const [family, setFamily] = useState<PartyMember[]>(() =>
    editing ? editing.party.slice(1) : []
  );
  const [reference, setReference] = useState(editing?.reference ?? '');
  const [editedSelfAge, setEditedSelfAge] = useState<AgeGroup>(
    editing?.party[0]?.ageGroup ?? 'adult'
  );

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
  const selfGender: Gender = editing
    ? (editing.party[0]?.gender ?? 'male')
    : ((user?.gender as Gender) ?? 'male');
  const derivedAge = ageGroupFromDateOfBirth(user?.dateOfBirth);
  // No date of birth on file — teachers and admins have none — so the adult
  // band stands in. It charges rather than admits free, which is the safe
  // direction for a value nobody supplied.
  const selfAge: AgeGroup = editing ? editedSelfAge : (derivedAge ?? 'adult');
  const selfName = editing ? editing.bookerName : (user?.fullName ?? '');

  // The booker is always the first participant; the family rows follow.
  const party: PartyMember[] = [
    { name: selfName, gender: selfGender, ageGroup: selfAge },
    ...family,
  ];
  const named = party.filter((p) => p.name.trim().length > 0);
  const total = settings ? bookings.quote(settings, named) : 0;

  const priceLabel = (group: AgeGroup) =>
    settings ? `${bookings.priceFor(settings, group)} ${settings.currency}` : '';

  return (
    <FormSheet
      visible={visible}
      title={editing ? t('event.editBooking') : t('event.registration')}
      onClose={onClose}
      onSubmit={() => onConfirm(party, reference, promoState.ok ? promoCode : '')}
      submitting={submitting}
      submitLabel={editing ? t('common.save') : t('event.confirmBooking')}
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

      <Text style={styles.label}>{t('event.mainParticipant')}</Text>
      <View style={styles.selfRow}>
        <Text style={styles.selfName} numberOfLines={1}>
          {selfName}
        </Text>
        {editing ? (
          // Editing: the band is a real choice, because correcting it is the
          // commonest fix an organiser needs and it decides the price.
          <Select<AgeGroup>
            value={selfAge}
            options={ageOptions}
            onChange={(v) => setEditedSelfAge(v ?? 'adult')}
            containerStyle={{ flex: 1, marginBottom: 0 }}
          />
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
      </View>
      {derivedAge || editing ? null : (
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
        <View key={index} style={styles.memberRow}>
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

      <View style={styles.totalRow}>
        <Text style={styles.totalLabel}>{t('event.totalSeats')}</Text>
        <Text style={styles.totalSeats}>{named.length}</Text>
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
    marginBottom: spacing.lg,
  },
  selfName: { flex: 2, fontSize: fontSize.sm, color: colors.text, fontWeight: fontWeight.medium },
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
    marginBottom: spacing.md,
  },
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
  totalFee: { fontSize: fontSize.md, fontWeight: fontWeight.bold, color: colors.success },
  payNote: {
    fontSize: fontSize.xs,
    color: colors.textMuted,
    lineHeight: 16,
    marginTop: spacing.md,
  },
});
