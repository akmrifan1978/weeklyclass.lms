import React, { useCallback, useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { useAuth } from '@/contexts/AuthContext';
import * as translateService from '@/services/translateService';
import { DangerZone } from '@/features/settings/DangerZone';
import { ListEditor } from '@/features/settings/ListEditor';
import { useToast } from '@/contexts/ToastContext';
import { DEFAULT_SETTINGS, ISLAMIC_FEATURES } from '@/constants/app';
import { colors, fontSize, fontWeight, radius, spacing } from '@/constants/theme';
import { useAsync } from '@/hooks/useAsync';
import { friendlyMessage } from '@/utils/errors';
import { isUnusableSocial } from '@/utils/socialLinks';
import { getSettings, updateSettings } from '@/services/settingsService';
import {
  askEveryoneToEnableNotifications,
  notificationReach,
} from '@/services/notificationService';
import { PermissionGuard } from '@/components/shared/RoleGuard';
import { ImageField } from '@/components/shared/ImageField';
import { BannerManager } from '@/features/settings/BannerManager';
import { LogoShapePicker } from '@/features/settings/LogoShapePicker';
import { ScholarListEditor } from '@/features/settings/ScholarListEditor';
import { scholarsFrom } from '@/utils/branding';
import { hijriIsApproximate } from '@/utils/hijri';
import type { AppSettings, CalendarSystem, IslamicFeature, LanguageCode } from '@/types';
import {
  AsyncBoundary,
  Button,
  ConfirmDialog,
  Card,
  Divider,
  Screen,
  SectionHeader,
  Select,
  SkeletonList,
  Spacer,
  TextField,
  ToggleRow,
} from '@/components/ui';

/**
 * Platform settings.
 *
 * The values here drive the splash screen, registration flow and contact
 * details, so admins can rebrand and open/close signups without a release.
 */
/** Toggle labels reuse the same keys the dashboards use for the tiles. */
const ISLAMIC_FEATURE_LABELS: Record<IslamicFeature, string> = {
  prayer: 'nav.prayer',
  names: 'names.title',
  khutbah: 'khutbah.title',
  quran: 'nav.quran',
  readingPlan: 'quran.dailyReading',
  tajweed: 'nav.tajweed',
  zakat: 'nav.zakat',
  hadith: 'nav.hadith',
  dua: 'nav.duas',
};

function SettingsScreen() {
  const { t } = useTranslation();
  const { user } = useAuth();
  const toast = useToast();

  const [form, setForm] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  /** Asking everybody to turn notifications on: confirmed first, then sent. */
  const [confirmAsk, setConfirmAsk] = useState(false);
  const [asking, setAsking] = useState(false);

  const load = useCallback(() => getSettings(true), []);
  const { data, loading, error, reload } = useAsync(load, []);

  // How many people a notification reaches on their phone. Two aggregate
  // counts, reloaded after the ask so the figure is the one it just changed.
  const loadReach = useCallback(() => notificationReach(), []);
  const { data: reach, reload: reloadReach } = useAsync(loadReach, []);

  const askEveryone = async () => {
    if (!user) return;
    setConfirmAsk(false);
    setAsking(true);
    try {
      await askEveryoneToEnableNotifications(user);
      toast.success(t('push.askAllDone'));
      await reloadReach();
    } catch (err) {
      toast.error(friendlyMessage(err, t));
    } finally {
      setAsking(false);
    }
  };

  useEffect(() => {
    if (data) {
      setForm(data);
      setDirty(false);
    }
  }, [data]);

  const set = <K extends keyof AppSettings>(key: K, value: AppSettings[K]) => {
    setForm((previous) => ({ ...previous, [key]: value }));
    setDirty(true);
  };

  const setSocial = (key: keyof AppSettings['social'], value: string) => {
    setForm((previous) => ({ ...previous, social: { ...previous.social, [key]: value } }));
    setDirty(true);
  };

  /**
   * Closing the app happens the moment the switch moves, not at Save.
   *
   * It sat with twenty other preferences behind the Save button at the foot of
   * the page, and the first time it was used the switch moved, the page was
   * left, and nothing was written - the app stayed open while the organiser
   * believed it was shut. A switch whose effect is immediate and visible has
   * to behave that way, and it matters far more in the other direction: the
   * moment somebody wants the app BACK, they must not have to find a button.
   *
   * The write is confirmed before the toast, and the switch goes back where it
   * was if it fails, so it never shows a state the database does not hold.
   * `form` is kept in step so a later Save cannot undo it.
   */
  const toggleMaintenance = async (value: boolean) => {
    if (!user) return;
    setForm((previous) => ({ ...previous, maintenanceMode: value }));
    setBusy(true);
    try {
      await updateSettings({ maintenanceMode: value }, user);
      toast.success(t(value ? 'settings.maintenanceOn' : 'settings.maintenanceOff'));
    } catch (err) {
      setForm((previous) => ({ ...previous, maintenanceMode: !value }));
      toast.error(friendlyMessage(err, t));
    } finally {
      setBusy(false);
    }
  };

  const handleSave = async () => {
    if (!user) return;
    setBusy(true);
    try {
      await updateSettings(form, user);
      // The translator holds the address in memory; drop it so the next
      // translation picks up what was just saved.
      translateService.clearContactAddress();
      toast.success(t('settings.settingsSaved'));
      setDirty(false);
    } catch (err) {
      toast.error(friendlyMessage(err, t));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen edges={['bottom']}>
      <Text style={styles.title} accessibilityRole="header">
        {t('settings.title')}
      </Text>

      <Spacer />

      <AsyncBoundary loading={loading} error={error} onRetry={reload} skeleton={<SkeletonList count={4} />}>
        <SectionHeader title={t('settings.appIdentity')} icon="pricetag-outline" />
        <Card>
          <TextField
            label={t('settings.appName')}
            value={form.appName}
            onChangeText={(v) => set('appName', v)}
            icon="book-outline"
          />
          <TextField
            label={t('settings.tagline')}
            value={form.tagline}
            onChangeText={(v) => set('tagline', v)}
            multiline
          />
          <TextField
            label={t('settings.greeting')}
            value={form.greeting ?? ''}
            onChangeText={(v) => set('greeting', v)}
            icon="hand-left-outline"
            hint={t('settings.greetingHint')}
          />
          <TextField
            label={t('settings.venueLabel')}
            value={form.venue ?? ''}
            onChangeText={(v) => set('venue', v)}
            icon="business-outline"
            hint={t('settings.venueHint')}
          />
        </Card>

        <Spacer />

        <SectionHeader title={t('settings.branding')} icon="images-outline" />
        <Card>
          <Text style={styles.brandingNote}>{t('settings.brandingNote')}</Text>

          {/* Says where a new logo lands and where it does not.
              Inside the app and on the browser tab it is immediate; the icon
              on somebody's home screen is copied by their phone when the app
              was installed, and only a new release replaces it. Leaving that
              unsaid is how an admin concludes the upload silently failed. */}
          <ImageField
            label={t('settings.logo')}
            value={form.logoUrl ?? ''}
            onChange={(url) => set('logoUrl', url || null)}
            aspectRatio={1}
            hint={t('settings.logoHint')}
          />
          <LogoShapePicker
            value={form.logoShape}
            logoUrl={form.logoUrl ?? null}
            onChange={(shape) => set('logoShape', shape)}
          />
          <ImageField
            label={t('settings.banner')}
            value={form.bannerUrl ?? ''}
            onChange={(url) => set('bannerUrl', url || null)}
            aspectRatio={3}
          />
          <ImageField
            label={t('settings.defaultThumbnail')}
            value={form.thumbnailUrl ?? ''}
            onChange={(url) => set('thumbnailUrl', url || null)}
            hint={t('settings.defaultThumbnailHint')}
            aspectRatio={16 / 9}
          />
          <ImageField
            label={t('settings.favicon')}
            value={form.faviconUrl ?? ''}
            onChange={(url) => set('faviconUrl', url || null)}
            aspectRatio={1}
          />
        </Card>

        <Spacer />

        <SectionHeader title={t('settings.appBanner')} icon="albums-outline" />
        <Card>
          <BannerManager
            items={form.bannerItems ?? []}
            onChange={(items) => set('bannerItems', items)}
          />
        </Card>

        <Spacer />

        <SectionHeader title={t('settings.colours')} icon="color-palette-outline" />
        <Card>
          <View style={styles.colorRow}>
            <View style={[styles.swatch, { backgroundColor: form.primaryColor }]} />
            <TextField
              label={t('settings.primaryColor')}
              value={form.primaryColor}
              onChangeText={(v) => set('primaryColor', v)}
              autoCapitalize="none"
              containerStyle={{ flex: 1, marginBottom: 0 }}
            />
          </View>
          <Spacer size={spacing.md} />
          <View style={styles.colorRow}>
            <View style={[styles.swatch, { backgroundColor: form.secondaryColor }]} />
            <TextField
              label={t('settings.secondaryColor')}
              value={form.secondaryColor}
              onChangeText={(v) => set('secondaryColor', v)}
              autoCapitalize="none"
              containerStyle={{ flex: 1, marginBottom: 0 }}
            />
          </View>
        </Card>

        <Spacer />

        <SectionHeader title={t('settings.contact')} icon="call-outline" />
        <Card>
          <TextField
            label={t('settings.supportEmail')}
            value={form.supportEmail}
            onChangeText={(v) => set('supportEmail', v)}
            icon="mail-outline"
            keyboardType="email-address"
            autoCapitalize="none"
          />
          <TextField
            label={t('settings.contactPhone')}
            value={form.contactPhone}
            onChangeText={(v) => set('contactPhone', v)}
            icon="call-outline"
            keyboardType="phone-pad"
            containerStyle={{ marginBottom: 0 }}
          />
        </Card>

        <Spacer />

        <SectionHeader title={t('settings.socialLinks')} icon="share-social-outline" />
        <Card>
          <TextField
            label="Website"
            value={form.social.website ?? ''}
            onChangeText={(v) => setSocial('website', v)}
            icon="globe-outline"
            autoCapitalize="none"
          />
          <TextField
            label="YouTube"
            value={form.social.youtube ?? ''}
            onChangeText={(v) => setSocial('youtube', v)}
            icon="logo-youtube"
            autoCapitalize="none"
            hint={t('settings.socialHint')}
            error={
              isUnusableSocial('youtube', form.social.youtube) ? 'settings.socialNotALink' : undefined
            }
          />
          <TextField
            label="Facebook"
            value={form.social.facebook ?? ''}
            onChangeText={(v) => setSocial('facebook', v)}
            icon="logo-facebook"
            autoCapitalize="none"
            hint={t('settings.socialHint')}
            error={
              isUnusableSocial('facebook', form.social.facebook) ? 'settings.socialNotALink' : undefined
            }
          />
          <TextField
            label="Instagram"
            value={form.social.instagram ?? ''}
            onChangeText={(v) => setSocial('instagram', v)}
            icon="logo-instagram"
            autoCapitalize="none"
            hint={t('settings.socialHint')}
            error={
              isUnusableSocial('instagram', form.social.instagram) ? 'settings.socialNotALink' : undefined
            }
          />
          <TextField
            label="WhatsApp"
            value={form.social.whatsapp ?? ''}
            onChangeText={(v) => setSocial('whatsapp', v)}
            icon="logo-whatsapp"
            autoCapitalize="none"
            containerStyle={{ marginBottom: 0 }}
          />
        </Card>

        <Spacer />

        <SectionHeader title={t('settings.localisation')} icon="language-outline" />
        <Card>
          <Select<LanguageCode>
            label={t('settings.defaultLanguage')}
            value={form.defaultLanguage}
            options={[
              { value: 'en', label: 'English' },
              { value: 'ta', label: 'தமிழ்' },
              { value: 'si', label: 'සිංහල' },
              { value: 'ar', label: 'العربية' },
            ]}
            onChange={(v) => set('defaultLanguage', v)}
            containerStyle={{ marginBottom: 0 }}
          />
        </Card>

        <Spacer />

        {/* Closing the app is not a preference among preferences, so it gets
            its own heading rather than a row inside another card. The warning
            is part of the control: an organiser needs to know, at the moment
            they reach for it, that tickets stop opening too. */}
        <SectionHeader title={t('settings.maintenance')} icon="construct-outline" />
        <Card>
          <ToggleRow
            label={t('settings.maintenanceMode')}
            description={t('settings.maintenanceModeHelp')}
            value={form.maintenanceMode === true}
            onValueChange={(v) => void toggleMaintenance(v)}
          />
          {form.maintenanceMode === true ? (
            <Text style={styles.maintenanceWarning}>{t('settings.maintenanceWarning')}</Text>
          ) : null}
        </Card>

        <Spacer />

        <SectionHeader title={t('settings.registration')} icon="person-add-outline" />
        <Card>
          <ToggleRow
            label={t('settings.registrationEnabled')}
            value={form.registrationEnabled}
            onValueChange={(v) => set('registrationEnabled', v)}
          />
          <Divider />
          {/* Asked the way the centre thinks about it - "approve automatically?"
              - while the stored setting keeps its meaning, so everything that
              already reads `requireApproval`, the security rules included,
              is unchanged. ON here is requireApproval false. */}
          <ToggleRow
            label={t('settings.autoApproveRegistrations')}
            description={t('settings.autoApproveHelp')}
            value={!form.requireApproval}
            onValueChange={(v) => set('requireApproval', !v)}
          />
          <Divider />
          <ToggleRow
            label={t('settings.requireClassId')}
            description={t('settings.requireClassIdHelp')}
            value={form.requireClassId === true}
            onValueChange={(v) => set('requireClassId', v)}
          />
          <Divider />
          {/* Event bookings, which are a separate question from accounts.
              The setting has existed since bookings did - the security rules
              read it on every booking - but nothing in the app could switch
              it on, so an organiser who wanted to vet each request had no way
              to say so and every booking with room confirmed itself. Asked in
              the centre's own words: ON means each one waits for you. */}
          <ToggleRow
            label={t('settings.requireBookingApproval')}
            description={t('settings.requireBookingApprovalHelp')}
            value={form.requireBookingApproval === true}
            onValueChange={(v) => set('requireBookingApproval', v)}
          />
        </Card>

        <Spacer />

        {/*
          Notifications, and the one thing an administrator can honestly do
          about them for everybody at once.
        */}
        <SectionHeader title={t('nav.notifications')} icon="notifications-outline" />
        <Card>
          <Text style={styles.reach}>
            {reach
              ? t('push.reachCount', { on: reach.on, total: reach.total })
              : t('common.loading')}
          </Text>
          <Text style={styles.reachHint}>{t('push.reachHint')}</Text>
          <Divider />
          <Button
            label={t('push.askAll')}
            icon="notifications-outline"
            variant="outline"
            size="sm"
            loading={asking}
            onPress={() => setConfirmAsk(true)}
          />
        </Card>

        <Spacer />

        {/* The one setting that reaches every screen in the app, so it is worth
            its own section rather than a line in a list of switches. */}
        <SectionHeader title={t('settings.ticker')} icon="megaphone-outline" />
        <Card>
          <ToggleRow
            label={t('settings.tickerEnabled')}
            value={form.tickerEnabled === true}
            onValueChange={(v) => set('tickerEnabled', v)}
          />
          <Divider />
          <TextField
            label={t('settings.tickerText')}
            value={form.tickerText ?? ''}
            onChangeText={(v) => set('tickerText', v)}
            multiline
            icon="text-outline"
            hint={t('settings.tickerHint')}
            containerStyle={{ marginBottom: 0 }}
          />
        </Card>

        <Spacer />

        <SectionHeader title={t('settings.calendar')} icon="calendar-outline" />
        <Card>
          <Select<CalendarSystem>
            label={t('settings.calendarSystem')}
            value={form.calendarSystem ?? 'gregorian'}
            options={[
              {
                value: 'gregorian',
                label: t('settings.calendar_gregorian'),
                description: t('settings.calendar_gregorianHint'),
              },
              {
                value: 'both',
                label: t('settings.calendar_both'),
                description: t('settings.calendar_bothHint'),
              },
              {
                value: 'hijri',
                label: t('settings.calendar_hijri'),
                description: t('settings.calendar_hijriHint'),
              },
            ]}
            onChange={(v) => set('calendarSystem', v)}
            containerStyle={{ marginBottom: spacing.sm }}
          />
          <Text style={styles.sectionHint}>
            {t('settings.calendarNote')}
            {hijriIsApproximate() ? ` ${t('settings.calendarApproximate')}` : ''}
          </Text>
        </Card>

        <Spacer />

        <SectionHeader title={t('settings.liveQa')} icon="chatbubbles-outline" />
        <Card>
          <ScholarListEditor
            scholars={scholarsFrom(form)}
            onChange={(next) => {
              set('qaScholars', next);
              // Kept in step for anything still reading the single name.
              set('qaScholarName', next.length === 1 ? next[0].name : '');
            }}
          />
        </Card>

        <Spacer />

        <SectionHeader title={t('settings.classGroups')} icon="people-circle-outline" />
        <Card>
          <Text style={styles.sectionHint}>{t('settings.classGroupsHint')}</Text>
          <ListEditor
            values={form.classGroups ?? []}
            placeholder={t('settings.classGroupsPlaceholder')}
            emptyLabel={t('settings.noClassGroups')}
            onChange={(next) => set('classGroups', next)}
          />
        </Card>

        <Spacer />

        <SectionHeader title={t('settings.eventNames')} icon="pricetags-outline" />
        <Card>
          <Text style={styles.sectionHint}>{t('settings.eventNamesHint')}</Text>
          <ListEditor
            values={form.eventNames ?? []}
            placeholder={t('settings.eventNamesPlaceholder')}
            emptyLabel={t('settings.noEventNames')}
            onChange={(next) => set('eventNames', next)}
          />
        </Card>

        <Spacer />

        {/* Kept apart from student registration above, because they approve
            different things: that one decides who may join the platform at all,
            this one only who gets into a particular event. */}
        <SectionHeader title={t('settings.eventRegistration')} icon="ticket-outline" />
        <Card>
          <ToggleRow
            label={t('settings.requireBookingApproval')}
            description={t('settings.requireBookingApprovalHelp')}
            value={form.requireBookingApproval === true}
            onValueChange={(v) => set('requireBookingApproval', v)}
          />
        </Card>

        <Spacer />

        <SectionHeader title={t('settings.translation')} icon="language-outline" />
        <Card>
          <TextField
            label={t('settings.translationEmail')}
            value={form.translationContactEmail ?? ''}
            onChangeText={(v) => set('translationContactEmail', v)}
            keyboardType="email-address"
            autoCapitalize="none"
            icon="mail-outline"
            hint={t('settings.translationEmailHint')}
            containerStyle={{ marginBottom: 0 }}
          />
        </Card>

        <Spacer />

        <SectionHeader title={t('settings.security')} icon="lock-closed-outline" />
        <Card>
          <TextField
            label={t('settings.sessionTimeout')}
            value={String(form.sessionTimeoutMinutes ?? 0)}
            onChangeText={(v) => {
              // Digits only, and an empty box means zero rather than NaN — a
              // half-typed number must not read as "log everyone out now".
              const minutes = Number.parseInt(v.replace(/[^0-9]/g, ''), 10);
              set('sessionTimeoutMinutes', Number.isFinite(minutes) ? minutes : 0);
            }}
            keyboardType="number-pad"
            icon="time-outline"
            hint={t('settings.sessionTimeoutHint')}
            containerStyle={{ marginBottom: 0 }}
          />
        </Card>

        <Spacer />

        {/*
          One switch per section, platform-wide. These are offered to students,
          teachers and admins alike — they are for the person, not tools tied to
          a role — so there is nothing per-role to configure here.
        */}
        <SectionHeader title={t('settings.islamicSections')} icon="moon-outline" />
        <Card>
          <Text style={styles.sectionHint}>{t('settings.islamicSectionsHint')}</Text>
          {ISLAMIC_FEATURES.map((feature, index) => (
            <React.Fragment key={feature}>
              {index > 0 ? <Divider /> : null}
              <ToggleRow
                label={t(ISLAMIC_FEATURE_LABELS[feature])}
                value={form.islamicFeatures?.[feature] !== false}
                onValueChange={(value) =>
                  set('islamicFeatures', {
                    ...(form.islamicFeatures ?? {}),
                    [feature]: value,
                  })
                }
              />
            </React.Fragment>
          ))}
        </Card>

        <Spacer />

        <Button
          label={t('common.save')}
          icon="save-outline"
          fullWidth
          size="lg"
          loading={busy}
          disabled={!dirty}
          onPress={handleSave}
        />

        <Spacer size={spacing.xxxl} />

        {/* Last, and after the save button: nothing here is a setting, and it
            should not sit anywhere a thumb travels on the way to Save. */}
        <DangerZone />

        <Spacer size={spacing.xxxl} />
      </AsyncBoundary>

      {/* Asked about first: it notifies everybody, and that is not something to
          do by brushing a button on the way past. */}
      <ConfirmDialog
        visible={confirmAsk}
        title={t('push.askAllConfirmTitle')}
        message={t('push.askAllConfirm')}
        confirmLabel={t('push.askAll')}
        onCancel={() => setConfirmAsk(false)}
        onConfirm={askEveryone}
      />
    </Screen>
  );
}

export default function AdminSettings() {
  return (
    <PermissionGuard permission="MANAGE_SETTINGS">
      <SettingsScreen />
    </PermissionGuard>
  );
}

const styles = StyleSheet.create({
  maintenanceWarning: {
    fontSize: 13,
    lineHeight: 19,
    color: colors.warning,
    marginTop: 10,
  },
  reach: { fontSize: 13, fontWeight: '600', color: '#111A2E' },
  reachHint: { fontSize: 11, color: '#4B5A75', lineHeight: 16, marginTop: 4, marginBottom: 12 },
  sectionHint: {
    fontSize: fontSize.xs,
    color: colors.textMuted,
    lineHeight: 17,
    marginBottom: spacing.md,
  },
  title: {
    fontSize: fontSize.xxl,
    fontWeight: fontWeight.bold,
    color: colors.text,
    paddingTop: spacing.sm,
  },
  brandingNote: {
    fontSize: fontSize.xs,
    color: colors.textSecondary,
    lineHeight: 18,
    marginBottom: spacing.lg,
  },
  colorRow: { flexDirection: 'row', alignItems: 'flex-end', gap: spacing.md },
  swatch: {
    width: 44,
    height: 44,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
  },
});
