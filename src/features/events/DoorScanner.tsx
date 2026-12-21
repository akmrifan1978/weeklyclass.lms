import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Platform, StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTranslation } from 'react-i18next';
import jsQR from 'jsqr';

import { colors, fontSize, fontWeight, radius, spacing } from '@/constants/theme';
import * as bookings from '@/services/eventRegistrationService';
import type { CalendarEvent, EventRegistration } from '@/types';
import { Button, FormSheet, TextField } from '@/components/ui';

/**
 * The entrance, on a phone.
 *
 * WHY THIS EXISTS WHEN THE CAMERA APP ALREADY WORKS. A ticket's QR carries a
 * link, so any phone camera opens a page that says whether it is valid, and
 * that is enough to check one ticket. It is not enough for a door: each scan
 * loads the whole site again, nothing is written down, and at the end of the
 * evening nobody knows who actually came. This keeps the app open between
 * scans, matches the code against a list already in memory, and records the
 * arrival.
 *
 * NO READ PER SCAN. The bookings sheet that opens this already holds every
 * booking for the event, and a ticket code is a function of the booking's id,
 * so a scan is arithmetic over a list in memory. The hall's signal does not
 * get a vote on how fast the queue moves.
 *
 * TWO WAYS IN, because a camera is the thing that fails. The code is printed
 * under every QR, so there is a box to type it into, and it is not hidden
 * behind the camera failing - a cracked screen, a dead phone, a ticket on
 * paper that has been through a pocket, all end at the same six characters.
 */

/** A frame reader, picked once: the browser's own, or the fallback. */
type Reader = (video: HTMLVideoElement) => Promise<string | null>;

/**
 * Chrome on Android has a barcode reader built into the browser, and it is
 * both faster and better in poor light than anything shipped in a bundle.
 * Safari has none, which is most of the iPhones at any door in Jeddah, so the
 * library is there for them rather than as a curiosity.
 */
function makeReader(): Reader {
  const canvas = typeof document !== 'undefined' ? document.createElement('canvas') : null;
  const context = canvas ? canvas.getContext('2d', { willReadFrequently: true }) : null;

  const detector =
    typeof window !== 'undefined' && 'BarcodeDetector' in window
      ? // eslint-disable-next-line @typescript-eslint/no-explicit-any
        new (window as any).BarcodeDetector({ formats: ['qr_code'] })
      : null;

  let native = Boolean(detector);

  const byLibrary = (video: HTMLVideoElement): string | null => {
    if (!canvas || !context) return null;
    // Downscaled on purpose. A QR held up to a phone fills a good part of the
    // frame, and decoding 480 pixels across instead of 1280 is the difference
    // between a scan that keeps up with a queue and one that does not.
    const width = 480;
    const ratio = video.videoHeight && video.videoWidth ? video.videoHeight / video.videoWidth : 0.75;
    const height = Math.max(1, Math.round(width * ratio));
    canvas.width = width;
    canvas.height = height;
    context.drawImage(video, 0, 0, width, height);
    const frame = context.getImageData(0, 0, width, height);
    const found = jsQR(frame.data, width, height, { inversionAttempts: 'dontInvert' });
    return found?.data ?? null;
  };

  return async (video: HTMLVideoElement): Promise<string | null> => {
    if (native && detector) {
      try {
        const codes = await detector.detect(video);
        return codes?.[0]?.rawValue ?? null;
      } catch {
        // Present but unusable - some builds advertise the class and refuse
        // the format. Fall through to the library and stop asking.
        native = false;
      }
    }
    return byLibrary(video);
  };
}

export function DoorScanner({
  event,
  rows,
  visible,
  onClose,
  onArrived,
}: {
  event: CalendarEvent | null;
  rows: EventRegistration[];
  visible: boolean;
  onClose: () => void;
  /** Writes the arrival and reloads the list. Throws with a message to show. */
  onArrived: (row: EventRegistration, seats: number) => Promise<void>;
}) {
  const { t } = useTranslation();

  const hostRef = useRef<View | null>(null);
  const rowsRef = useRef<EventRegistration[]>(rows);
  rowsRef.current = rows;

  /** Stops the decode loop while a verdict is being read. */
  const pausedRef = useRef(false);
  /** The last code seen, so a ticket still held up is not read twice. */
  const lastRef = useRef<{ code: string; at: number }>({ code: '', at: 0 });

  const [ready, setReady] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [found, setFound] = useState<EventRegistration | null>(null);
  const [unknown, setUnknown] = useState<string | null>(null);
  const [seats, setSeats] = useState(1);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [lastIn, setLastIn] = useState<string | null>(null);
  const [typed, setTyped] = useState('');

  const expected = rows.reduce(
    (total, row) =>
      row.status === 'confirmed' || row.status === 'awaitingPayment'
        ? total + (Number(row.seats) || 0)
        : total,
    0
  );
  const inside = bookings.arrivedCount(rows);

  const resume = useCallback(() => {
    setFound(null);
    setUnknown(null);
    setFailed(null);
    pausedRef.current = false;
  }, []);

  /** A decoded string, from the camera or from the box. */
  const take = useCallback(
    (text: string, fromCamera: boolean): void => {
      const code = bookings.codeFromScan(text);
      if (!code) {
        // A camera pointed at a poster reads all sorts of things; saying so
        // every time would bury the one message that matters. A code typed in
        // by hand is different - somebody meant that, and deserves an answer.
        if (!fromCamera) setFailed(t('event.scanNotFound'));
        return;
      }

      const now = Date.now();
      if (fromCamera && lastRef.current.code === code && now - lastRef.current.at < 4000) return;
      lastRef.current = { code, at: now };

      pausedRef.current = true;
      setFailed(null);
      setLastIn(null);

      const row = bookings.bookingForCode(rowsRef.current, code);
      if (!row) {
        setFound(null);
        setUnknown(code);
        return;
      }
      setUnknown(null);
      setFound(row);
      setSeats(Math.max(1, Number(row.seats) || 1));

      // A short buzz, where the phone has one. A door is loud and the person
      // holding the phone is looking at the next family, not at the screen.
      try {
        if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
          navigator.vibrate(60);
        }
      } catch {
        // A phone that will not buzz is not a problem worth a message.
      }
    },
    [t]
  );

  /*
   * The camera, started when the sheet opens and stopped when it closes.
   *
   * The video element is made by hand rather than rendered, because this
   * screen is React Native and there is no <video> in that vocabulary. The
   * host View below is a real div on the web, which is the one place this
   * runs: a door is a phone browser or it is nothing.
   */
  useEffect(() => {
    if (!visible) return undefined;

    if (Platform.OS !== 'web') {
      setCameraError('event.scanNoCamera');
      return undefined;
    }

    const host = hostRef.current as unknown as HTMLElement | null;
    const mediaDevices =
      typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;

    if (!host || !mediaDevices?.getUserMedia || typeof document === 'undefined') {
      setCameraError('event.scanNoCamera');
      return undefined;
    }

    let cancelled = false;
    let stream: MediaStream | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const video = document.createElement('video');
    video.setAttribute('playsinline', 'true');
    video.setAttribute('muted', 'true');
    video.muted = true;
    video.style.width = '100%';
    video.style.height = '100%';
    video.style.objectFit = 'cover';
    video.style.display = 'block';
    host.appendChild(video);

    const read = makeReader();

    const tick = async (): Promise<void> => {
      if (cancelled) return;
      if (!pausedRef.current && video.readyState >= 2) {
        try {
          const text = await read(video);
          if (text && !cancelled) take(text, true);
        } catch {
          // One unreadable frame is not worth a message; the next one is
          // 150ms away.
        }
      }
      if (!cancelled) timer = setTimeout(() => void tick(), 150);
    };

    void (async () => {
      try {
        stream = await mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' } },
          audio: false,
        });
        if (cancelled) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        video.srcObject = stream;
        await video.play();
        setReady(true);
        setCameraError(null);
        void tick();
      } catch (error) {
        const name = (error as { name?: string })?.name ?? '';
        setCameraError(
          name === 'NotAllowedError' || name === 'SecurityError'
            ? 'event.scanDenied'
            : 'event.scanNoCamera'
        );
      }
    })();

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      if (stream) stream.getTracks().forEach((track) => track.stop());
      video.srcObject = null;
      video.remove();
      setReady(false);
      pausedRef.current = false;
      lastRef.current = { code: '', at: 0 };
    };
  }, [visible, take]);

  const blocked = found ? bookings.arrivalBlockedReason(found) : null;
  const already = Boolean(found?.arrivedAt);

  const admit = async (): Promise<void> => {
    if (!found) return;
    setSaving(true);
    try {
      await onArrived(found, seats);
      setLastIn(found.userName);
      resume();
    } catch (error) {
      setFailed((error as { message?: string })?.message ?? t('errors.generic'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <FormSheet
      visible={visible}
      title={t('event.scanDoor')}
      onClose={() => {
        resume();
        onClose();
      }}
    >
      <Text style={styles.counter}>
        {t('event.arrivedOf', { arrived: inside, expected })}
      </Text>
      <Text style={styles.eventLine} numberOfLines={1}>
        {event?.title}
      </Text>

      <View style={styles.cameraFrame}>
        <View ref={hostRef} style={styles.camera} />
        {cameraError ? (
          <View style={styles.cameraMessage}>
            <Ionicons name="videocam-off-outline" size={28} color={colors.textInverse} />
            <Text style={styles.cameraMessageText}>{t(cameraError)}</Text>
            <Text style={styles.cameraMessageHint}>{t('event.scanTypeInstead')}</Text>
          </View>
        ) : !ready ? (
          <View style={styles.cameraMessage}>
            <Text style={styles.cameraMessageText}>{t('event.scanStarting')}</Text>
          </View>
        ) : (
          <View pointerEvents="none" style={styles.reticle} />
        )}
      </View>

      {lastIn ? (
        <View style={styles.lastIn}>
          <Ionicons name="checkmark-circle" size={18} color={colors.success} />
          <Text style={styles.lastInText} numberOfLines={1}>
            {t('event.arrivedJustNow', { name: lastIn })}
          </Text>
        </View>
      ) : null}

      {found ? (
        <View
          style={[
            styles.verdict,
            blocked ? styles.verdictBad : already ? styles.verdictWarn : styles.verdictGood,
          ]}
        >
          <Text style={styles.verdictName} numberOfLines={1}>
            {found.userName}
          </Text>
          <Text style={styles.verdictMeta}>
            {[
              found.serial ? `#${found.serial}` : null,
              bookings.ticketCode(found.id),
              found.bus,
            ]
              .filter(Boolean)
              .join('  ·  ')}
          </Text>

          <Text style={styles.verdictStatus}>
            {blocked
              ? t(`event.bookingStatus_${found.status}`)
              : found.status === 'awaitingPayment'
                ? t('event.scanAwaitingPayment')
                : t('event.scanValid')}
          </Text>

          {already ? (
            <Text style={styles.verdictNote}>
              {t('event.alreadyArrivedNote', {
                count: Number(found.arrivedSeats) || Number(found.seats) || 0,
              })}
            </Text>
          ) : blocked ? (
            <Text style={styles.verdictNote}>{t('event.scanNotApproved')}</Text>
          ) : (
            <View style={styles.seatRow}>
              <Text style={styles.seatLabel}>{t('event.howManyCame')}</Text>
              <View style={styles.stepper}>
                <Button
                  label="−"
                  size="sm"
                  variant="outline"
                  onPress={() => setSeats((n) => Math.max(1, n - 1))}
                />
                <Text style={styles.seatCount}>{seats}</Text>
                <Button
                  label="+"
                  size="sm"
                  variant="outline"
                  onPress={() =>
                    setSeats((n) => Math.min(Number(found.seats) || 1, n + 1))
                  }
                />
                <Text style={styles.seatOf}>
                  {t('event.ofBooked', { count: Number(found.seats) || 0 })}
                </Text>
              </View>
            </View>
          )}

          {failed ? <Text style={styles.failed}>{failed}</Text> : null}

          <View style={styles.verdictActions}>
            {!blocked && !already ? (
              <Button
                label={t('event.markArrived')}
                icon="log-in-outline"
                loading={saving}
                onPress={() => void admit()}
              />
            ) : null}
            <Button
              label={t('event.scanNext')}
              icon="scan-outline"
              variant="outline"
              onPress={resume}
            />
          </View>
        </View>
      ) : unknown ? (
        <View style={[styles.verdict, styles.verdictBad]}>
          <Text style={styles.verdictName}>{unknown}</Text>
          <Text style={styles.verdictNote}>{t('event.scanWrongEvent')}</Text>
          <View style={styles.verdictActions}>
            <Button
              label={t('event.scanNext')}
              icon="scan-outline"
              variant="outline"
              onPress={resume}
            />
          </View>
        </View>
      ) : null}

      {/* Always here, not only once the camera has failed. A code read aloud
          from a paper ticket is sometimes simply quicker than holding a phone
          still in front of it. */}
      <View style={styles.typeRow}>
        <TextField
          label={t('event.scanTypeCode')}
          value={typed}
          onChangeText={(value) => setTyped(value.toUpperCase().slice(0, 12))}
          autoCapitalize="characters"
          icon="keypad-outline"
          containerStyle={{ flex: 1, marginBottom: 0 }}
        />
        <Button
          label={t('promo.apply')}
          size="sm"
          variant="outline"
          onPress={() => {
            take(typed, false);
            setTyped('');
          }}
        />
      </View>

      {!found && !unknown && failed ? <Text style={styles.failed}>{failed}</Text> : null}
    </FormSheet>
  );
}

const styles = StyleSheet.create({
  counter: {
    fontSize: fontSize.xl,
    fontWeight: fontWeight.bold,
    color: colors.text,
  },
  eventLine: {
    fontSize: fontSize.sm,
    color: colors.textMuted,
    marginBottom: spacing.md,
  },
  cameraFrame: {
    width: '100%',
    aspectRatio: 1,
    maxHeight: 320,
    borderRadius: radius.lg,
    overflow: 'hidden',
    backgroundColor: colors.surfaceInverse,
    alignSelf: 'center',
  },
  camera: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
  },
  cameraMessage: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    alignItems: 'center',
    justifyContent: 'center',
    padding: spacing.lg,
    gap: spacing.sm,
  },
  cameraMessageText: {
    fontSize: fontSize.md,
    fontWeight: fontWeight.semibold,
    color: colors.textInverse,
    textAlign: 'center',
  },
  cameraMessageHint: {
    fontSize: fontSize.sm,
    color: colors.textInverse,
    opacity: 0.8,
    textAlign: 'center',
  },
  reticle: {
    position: 'absolute',
    top: '18%',
    left: '18%',
    right: '18%',
    bottom: '18%',
    borderWidth: 2,
    borderColor: colors.textInverse,
    borderRadius: radius.md,
    opacity: 0.7,
  },
  lastIn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    marginTop: spacing.sm,
  },
  lastInText: {
    flex: 1,
    fontSize: fontSize.sm,
    fontWeight: fontWeight.semibold,
    color: colors.success,
  },
  verdict: {
    marginTop: spacing.md,
    padding: spacing.lg,
    borderRadius: radius.lg,
    borderWidth: 1,
  },
  verdictGood: {
    backgroundColor: colors.successSoft,
    borderColor: colors.success,
  },
  verdictWarn: {
    backgroundColor: colors.warningSoft,
    borderColor: colors.warning,
  },
  verdictBad: {
    backgroundColor: colors.dangerSoft,
    borderColor: colors.danger,
  },
  verdictName: {
    fontSize: fontSize.lg,
    fontWeight: fontWeight.bold,
    color: colors.text,
  },
  verdictMeta: {
    fontSize: fontSize.sm,
    color: colors.textSecondary,
    marginTop: spacing.xxs,
  },
  verdictStatus: {
    fontSize: fontSize.md,
    fontWeight: fontWeight.semibold,
    color: colors.text,
    marginTop: spacing.sm,
  },
  verdictNote: {
    fontSize: fontSize.sm,
    color: colors.textSecondary,
    marginTop: spacing.xs,
  },
  seatRow: {
    marginTop: spacing.md,
  },
  seatLabel: {
    fontSize: fontSize.sm,
    color: colors.textSecondary,
    marginBottom: spacing.xs,
  },
  stepper: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    flexWrap: 'wrap',
  },
  seatCount: {
    fontSize: fontSize.xl,
    fontWeight: fontWeight.bold,
    color: colors.text,
    minWidth: 32,
    textAlign: 'center',
  },
  seatOf: {
    fontSize: fontSize.sm,
    color: colors.textMuted,
  },
  verdictActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
    marginTop: spacing.md,
  },
  failed: {
    fontSize: fontSize.sm,
    color: colors.danger,
    marginTop: spacing.sm,
  },
  typeRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: spacing.sm,
    marginTop: spacing.lg,
  },
});
