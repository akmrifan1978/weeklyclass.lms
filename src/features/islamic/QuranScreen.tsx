import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';

import { useLanguageScope } from '@/hooks/useLanguageScope';
import { useToast } from '@/contexts/ToastContext';
import { useAsync } from '@/hooks/useAsync';
import { brand, colors, fontSize, fontWeight, radius, spacing } from '@/constants/theme';
import { matchesSearch } from '@/utils/format';
import * as quranService from '@/services/quranService';
import { LanguageMenu } from '@/components/shared/LanguageMenu';
import {
  AppHeader,
  Button,
  Card,
  EmptyState,
  ErrorState,
  Screen,
  SearchField,
  SkeletonList,
} from '@/components/ui';

/**
 * The 114 surahs.
 *
 * The Qur'an dashboard keeps its own language, independent of the rest of the
 * app: the Arabic is always shown, and the language chosen here decides which
 * translation sits beside it. Choosing Arabic shows the Arabic alone.
 */
/** The number of surahs, which has not changed and will not. */
const TOTAL_SURAHS = 114;

export function QuranScreen({
  basePath,
  headerTint,
}: {
  /** Route prefix of the dashboard this is mounted in, e.g. `/(student)`. */
  basePath: string;
  headerTint?: string;
}) {
  const { t } = useTranslation();
  const router = useRouter();
  const toast = useToast();
  const { language, setLanguage } = useLanguageScope('quran');
  const [search, setSearch] = useState('');

  const load = useCallback(() => quranService.listSurahs(), []);
  const { data, loading, refreshing, error, reload, refresh } = useAsync(load, [load]);

  /**
   * Putting the whole Qur'an on the device.
   *
   * A surah has always been kept once it is read, which leaves the Qur'an
   * available offline only in the parts somebody happened to open while they
   * had a signal. Nobody opens a hundred and fourteen surahs to prepare for a
   * journey, so this does it for them.
   *
   * `held` is counted whenever the language changes, because the stored copy
   * is per translation: switching from Tamil to Arabic is a different set of
   * surahs on the device, and saying "114 saved" after that switch would be
   * untrue.
   */
  const [held, setHeld] = useState(0);
  const [downloading, setDownloading] = useState(false);
  const [progress, setProgress] = useState<quranService.DownloadProgress | null>(null);
  const stopped = useRef(false);

  useEffect(() => {
    let alive = true;
    void quranService.downloadedCount(language).then((count) => {
      if (alive) setHeld(count);
    });
    return () => {
      alive = false;
    };
  }, [language, downloading]);

  const startDownload = async () => {
    stopped.current = false;
    setDownloading(true);
    try {
      const result = await quranService.downloadAll(
        language,
        setProgress,
        () => stopped.current
      );
      // Said plainly either way. A download that fetched a hundred and lost
      // fourteen has still changed what this device can do without a signal.
      if (result.failed > 0) {
        toast.show(
          t('quran.savedPartly', { done: result.stored, total: result.total }),
          'info'
        );
      } else {
        toast.success(t('quran.savedAll', { count: result.stored }));
      }
    } catch {
      toast.error(t('errors.networkUnavailable'));
    } finally {
      setDownloading(false);
      setProgress(null);
    }
  };

  const surahs = useMemo(
    () =>
      (data ?? []).filter((surah) =>
        matchesSearch(
          search,
          surah.englishName,
          surah.name,
          surah.englishNameTranslation,
          String(surah.number)
        )
      ),
    [data, search]
  );

  return (
    <>
      <AppHeader
        title={t('nav.quran')}
        showBack
        right={<LanguageMenu value={language} onChange={setLanguage} tint={headerTint} />}
      />
      <Screen refreshing={refreshing} onRefresh={refresh}>
        <SearchField
          value={search}
          onChangeText={setSearch}
          placeholder={t('quran.searchSurah')}
        />

        {/* Reading with no connection.
            Shown until the whole Qur'an is on the device, and then replaced
            by a line saying so — a button offering to do what has already
            been done invites somebody to wonder whether it worked. */}
        <Card style={styles.offline}>
          <View style={styles.offlineRow}>
            <Ionicons
              name={held >= TOTAL_SURAHS ? 'cloud-done-outline' : 'cloud-download-outline'}
              size={20}
              color={held >= TOTAL_SURAHS ? colors.success : colors.textSecondary}
            />
            <View style={{ flex: 1 }}>
              <Text style={styles.offlineTitle}>
                {held >= TOTAL_SURAHS ? t('quran.offlineReady') : t('quran.offlineTitle')}
              </Text>
              <Text style={styles.offlineHint}>
                {downloading && progress
                  ? t('quran.saving', {
                      done: progress.done,
                      total: progress.total,
                      surah: progress.surah,
                    })
                  : held >= TOTAL_SURAHS
                    ? t('quran.offlineReadyHint')
                    : t('quran.offlineHint', { held, total: TOTAL_SURAHS })}
              </Text>
            </View>
            {downloading ? (
              <Button
                label={t('common.cancel')}
                size="sm"
                variant="ghost"
                onPress={() => {
                  // Stops after the surah in flight, so nothing is half
                  // written and what is already saved stays saved.
                  stopped.current = true;
                }}
              />
            ) : held >= TOTAL_SURAHS ? null : (
              <Button
                label={t('quran.saveOffline')}
                icon="download-outline"
                size="sm"
                onPress={() => void startDownload()}
              />
            )}
          </View>
        </Card>

        {loading ? (
          <SkeletonList count={8} />
        ) : error ? (
          <ErrorState error={error} onRetry={reload} />
        ) : surahs.length === 0 ? (
          <EmptyState icon="search-outline" title={t('empty.noResults')} />
        ) : (
          <Card style={styles.list}>
            {surahs.map((surah) => (
              <Pressable
                key={surah.number}
                onPress={() => router.push(`${basePath}/quran/${surah.number}`)}
                accessibilityRole="button"
                accessibilityLabel={`${surah.number}. ${surah.englishName}`}
                style={({ pressed }) => [styles.row, pressed ? styles.rowPressed : null]}
              >
                <View style={styles.number}>
                  <Text style={styles.numberText}>{surah.number}</Text>
                </View>
                <View style={styles.rowText}>
                  <Text style={styles.rowTitle} numberOfLines={1}>
                    {surah.englishName}
                  </Text>
                  <Text style={styles.rowMeta} numberOfLines={1}>
                    {surah.englishNameTranslation} ·{' '}
                    {t('quran.ayahCount', { count: surah.numberOfAyahs })}
                  </Text>
                </View>
                <Text style={styles.arabicName} numberOfLines={1}>
                  {surah.name}
                </Text>
              </Pressable>
            ))}
          </Card>
        )}
      </Screen>
    </>
  );
}

const styles = StyleSheet.create({
  offline: { marginBottom: spacing.md },
  offlineRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  offlineTitle: { fontSize: fontSize.sm, fontWeight: fontWeight.semibold, color: colors.text },
  offlineHint: { fontSize: fontSize.xs, color: colors.textMuted, marginTop: 2, lineHeight: 16 },
  list: { paddingVertical: spacing.xs, marginTop: spacing.md },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingVertical: spacing.md,
    paddingHorizontal: spacing.sm,
    borderRadius: radius.md,
  },
  rowPressed: { backgroundColor: colors.surfaceMuted },
  number: {
    width: 34,
    height: 34,
    borderRadius: radius.pill,
    backgroundColor: colors.accentSoft,
    alignItems: 'center',
    justifyContent: 'center',
  },
  numberText: { fontSize: fontSize.xs, fontWeight: fontWeight.bold, color: brand.orange },
  rowText: { flex: 1 },
  rowTitle: { fontSize: fontSize.md, color: colors.text, fontWeight: fontWeight.medium },
  rowMeta: { fontSize: fontSize.xs, color: colors.textMuted, marginTop: 1 },
  // Deliberately larger: Arabic script at body size is hard to read, and this is
  // the name most readers of this screen will recognise first.
  arabicName: {
    fontSize: fontSize.lg,
    color: colors.text,
    writingDirection: 'rtl',
    maxWidth: 130,
  },
});
