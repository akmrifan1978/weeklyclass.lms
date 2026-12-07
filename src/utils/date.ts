import type { AgeGroup } from '@/types';
import { Timestamp } from 'firebase/firestore';
import type { CalendarSystem, FireDate } from '@/types';
import { formatHijri } from './hijri';

/** Normalises anything Firestore might hand back into a JS `Date`. */
export function toDate(value: FireDate | undefined | string | number): Date | null {
  if (!value) return null;
  if (value instanceof Date) return value;
  if (value instanceof Timestamp) return value.toDate();
  if (typeof value === 'string' || typeof value === 'number') {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  // Plain object shape `{ seconds, nanoseconds }` from cached/serialised docs.
  if (typeof value === 'object' && 'seconds' in value) {
    const seconds = (value as { seconds: number }).seconds;
    return new Date(seconds * 1000);
  }
  return null;
}

/** `YYYY-MM-DD` in local time (not UTC — avoids off-by-one-day bugs). */
export function toISODate(date: Date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** `YYYY-MM` — used to make monthly attendance reports a single query. */
export function toISOMonth(date: Date = new Date()): string {
  return toISODate(date).slice(0, 7);
}

/**
 * Combines an ISO date and `HH:mm` time into a real instant in the device
 * timezone. Calendar events store both the display strings and this value.
 */
export function combineDateTime(isoDate: string, time: string): Date {
  const [y, m, d] = isoDate.split('-').map(Number);
  const [hh, mm] = time.split(':').map(Number);
  return new Date(y ?? 1970, (m ?? 1) - 1, d ?? 1, hh ?? 0, mm ?? 0, 0, 0);
}

/**
 * Which calendar the whole app prints dates in.
 *
 * Held in a module rather than passed down, because `formatDate` is called from
 * roughly a hundred places that have no business knowing about a setting, and
 * threading it through all of them would be a worse change than this one.
 *
 * Kept in step with the admin setting by `useCalendarSystem`, mounted once in
 * the root layout. Gregorian until told otherwise, so a first paint before the
 * settings arrive shows the same thing it always did.
 */
let calendarSystem: CalendarSystem = 'gregorian';

export function setCalendarSystem(next: CalendarSystem): void {
  calendarSystem = next;
}

export function getCalendarSystem(): CalendarSystem {
  return calendarSystem;
}

/**
 * Adds the Hijri date to a formatted Gregorian one, per the setting.
 *
 * In `both` the Gregorian date leads and the Hijri follows in brackets. That
 * order is deliberate: the phone, the bus timetable and the school term are all
 * Gregorian, so the date somebody acts on comes first and the date that places
 * it in the year comes second.
 */
function withHijri(date: Date, gregorian: string, locale: string, short: boolean): string {
  if (calendarSystem === 'gregorian') return gregorian;
  const hijri = formatHijri(date, locale, short);
  return calendarSystem === 'hijri' ? hijri : `${gregorian}  (${hijri})`;
}

export function formatDate(value: FireDate | string | undefined, locale = 'en'): string {
  const date = toDate(value ?? null);
  if (!date) return '—';
  return withHijri(
    date,
    date.toLocaleDateString(locale, { day: '2-digit', month: 'long', year: 'numeric' }),
    locale,
    false
  );
}

export function formatShortDate(value: FireDate | string | undefined, locale = 'en'): string {
  const date = toDate(value ?? null);
  if (!date) return '—';
  return withHijri(
    date,
    date.toLocaleDateString(locale, { day: '2-digit', month: 'short', year: 'numeric' }),
    locale,
    true
  );
}

export function formatDateTime(value: FireDate | string | undefined, locale = 'en'): string {
  const date = toDate(value ?? null);
  if (!date) return '—';
  const time = date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
  const day = withHijri(
    date,
    date.toLocaleDateString(locale, { day: '2-digit', month: 'short', year: 'numeric' }),
    locale,
    true
  );
  return `${day} · ${time}`;
}

/** Converts `HH:mm` (24h) to a localised 12h/24h label. */
export function formatTime(time: string, locale = 'en'): string {
  const [hh, mm] = time.split(':').map(Number);
  if (hh === undefined || mm === undefined) return time;
  const date = new Date();
  date.setHours(hh, mm, 0, 0);
  return date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
}

export function formatTimeRange(start: string, end: string, locale = 'en'): string {
  return `${formatTime(start, locale)} - ${formatTime(end, locale)}`;
}

/** Human "in 2 hours" / "3 days ago". Returns an i18n-friendly tuple. */
export function relativeTime(
  value: FireDate | string | undefined,
  locale = 'en'
): string {
  const date = toDate(value ?? null);
  if (!date) return '—';
  const diffMs = date.getTime() - Date.now();
  const abs = Math.abs(diffMs);
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;

  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
  if (abs < minute) return rtf.format(Math.round(diffMs / 1000), 'second');
  if (abs < hour) return rtf.format(Math.round(diffMs / minute), 'minute');
  if (abs < day) return rtf.format(Math.round(diffMs / hour), 'hour');
  if (abs < 30 * day) return rtf.format(Math.round(diffMs / day), 'day');
  if (abs < 365 * day) return rtf.format(Math.round(diffMs / (30 * day)), 'month');
  return rtf.format(Math.round(diffMs / (365 * day)), 'year');
}

export function isSameDay(a: Date, b: Date): boolean {
  return toISODate(a) === toISODate(b);
}

export function isFuture(value: FireDate | string | undefined): boolean {
  const date = toDate(value ?? null);
  return date ? date.getTime() > Date.now() : false;
}

export function startOfToday(): Date {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
}

export function addDays(date: Date, days: number): Date {
  const d = new Date(date);
  d.setDate(d.getDate() + days);
  return d;
}

/** Minutes -> "1h 25m". */
export function formatDuration(minutes?: number): string {
  if (!minutes || minutes <= 0) return '—';
  const h = Math.floor(minutes / 60);
  const m = Math.round(minutes % 60);
  if (h === 0) return `${m}m`;
  if (m === 0) return `${h}h`;
  return `${h}h ${m}m`;
}

/** Seconds -> "MM:SS" for quiz countdown timers. */
export function formatCountdown(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const m = String(Math.floor(safe / 60)).padStart(2, '0');
  const s = String(safe % 60).padStart(2, '0');
  return `${m}:${s}`;
}

export function monthLabel(isoMonth: string, locale = 'en'): string {
  const [y, m] = isoMonth.split('-').map(Number);
  if (!y || !m) return isoMonth;
  return new Date(y, m - 1, 1).toLocaleDateString(locale, { month: 'long', year: 'numeric' });
}

/**
 * Where each age band begins and ends, in whole years.
 *
 * One table, used both to work a band out from a date of birth and to tell a
 * participant which ages a band covers. Two copies of these numbers would
 * drift apart, and the drift would show up as a price nobody can explain.
 *
 * `to: null` means the band has no upper edge.
 */
export const AGE_GROUP_YEARS: Record<AgeGroup, { from: number; to: number | null }> = {
  infant: { from: 0, to: 4 },
  child: { from: 5, to: 13 },
  teenage: { from: 14, to: 22 },
  adult: { from: 23, to: null },
};

/**
 * A band's age range, short enough to sit beside its name in a form.
 *
 * Numerals only, deliberately: it reads the same in all four languages, so
 * there is no wording here to translate and none to get wrong.
 */
export function ageRangeShort(group: AgeGroup): string {
  const span = AGE_GROUP_YEARS[group];
  return span.to === null ? `${span.from}+` : `${span.from}–${span.to}`;
}

/**
 * The age band somebody falls into, from their date of birth.
 *
 * The boundaries come from AGE_GROUP_YEARS rather than being written out a
 * second time, so changing a band in one place changes it everywhere it is
 * shown and everywhere it is charged.
 *
 * Null when there is no usable date — the caller decides what to do about it,
 * and defaulting silently to `adult` would quietly charge a four-year-old the
 * full price.
 */
export function ageGroupFromDateOfBirth(dateOfBirth?: string | null): AgeGroup | null {
  if (!dateOfBirth) return null;
  const born = new Date(dateOfBirth);
  if (Number.isNaN(born.getTime())) return null;

  const now = new Date();
  let years = now.getFullYear() - born.getFullYear();
  // Their birthday has not come round yet this year.
  const monthDiff = now.getMonth() - born.getMonth();
  if (monthDiff < 0 || (monthDiff === 0 && now.getDate() < born.getDate())) years -= 1;

  if (years < 0) return null;
  if (years <= AGE_GROUP_YEARS.infant.to!) return 'infant';
  if (years <= AGE_GROUP_YEARS.child.to!) return 'child';
  if (years <= AGE_GROUP_YEARS.teenage.to!) return 'teenage';
  return 'adult';
}
