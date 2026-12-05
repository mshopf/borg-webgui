// Numbers, sizes, durations and dates as the UI shows them: English labels, day-month dates, 24-hour times.

const LOCALE = 'en-GB';
const dayMonth = new Intl.DateTimeFormat (LOCALE, { day: 'numeric', month: 'short' });
const dayMonthYear = new Intl.DateTimeFormat (LOCALE, { day: 'numeric', month: 'short', year: 'numeric' });
const weekdayDayMonth = new Intl.DateTimeFormat (LOCALE, { weekday: 'short', day: 'numeric', month: 'short' });
const weekdayDayMonthYear = new Intl.DateTimeFormat (LOCALE, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
const monthYear = new Intl.DateTimeFormat (LOCALE, { month: 'short', year: 'numeric' });
const monthOnly = new Intl.DateTimeFormat (LOCALE, { month: 'short' });
const clock = new Intl.DateTimeFormat (LOCALE, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const DAY_MS = 24 * 3600000;

/** 1,214,331 */
export function count (value: number): string { return value.toLocaleString ('en-US'); }

/** Decimal units like Borg's own output: 512 B, 48 kB, 8.4 MB, 1.94 GB, 412 GB. */
export function bytes (value: number): string {
    const units = ['B', 'kB', 'MB', 'GB', 'TB', 'PB'];
    let scaled = value, unit = 0;
    while (scaled >= 999.5 && unit < units.length - 1) { scaled /= 1000; unit++; }
    const digits = unit === 0 || scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2;
    return String (Number (scaled.toFixed (digits))) + ' ' + String (units[unit]);
}

/** 9 s, 24 min, 2 h 4 min, 3 d 2 h */
export function duration (milliseconds: number): string {
    const seconds = Math.max (0, Math.round (milliseconds / 1000));
    if (seconds < 60) return String (seconds) + ' s';
    const minutes = Math.round (seconds / 60);
    if (minutes < 60) return String (minutes) + ' min';
    const hours = Math.floor (minutes / 60), restMinutes = minutes % 60;
    if (hours < 24) return String (hours) + ' h' + (restMinutes ? ' ' + String (restMinutes) + ' min' : '');
    const days = Math.floor (hours / 24), restHours = hours % 24;
    return String (days) + ' d' + (restHours ? ' ' + String (restHours) + ' h' : '');
}

/** 03:00 */
export function time (date: Date): string { return clock.format (date); }

function startOfDay (date: Date): number { return new Date (date.getFullYear (), date.getMonth (), date.getDate ()).getTime (); }
/** Whole calendar days from `date` to `now` (0: same day). */
export function daysAgo (date: Date, now: Date): number { return Math.round ((startOfDay (now) - startOfDay (date)) / DAY_MS); }

/** Today, Yesterday, Mon 30 Nov, or 30 Nov 2025 for dates more than ten months back. */
export function day (date: Date, now: Date = new Date ()): string {
    const ago = daysAgo (date, now);
    if (ago === 0) return 'Today';
    if (ago === 1) return 'Yesterday';
    if (ago === -1) return 'Tomorrow';
    return Math.abs (ago) < 300 ? spaced (weekdayDayMonth, date) : spaced (dayMonthYear, date);
}
/** Today, Yesterday, 6 days ago */
export function ago (date: Date, now: Date = new Date ()): string {
    const days = daysAgo (date, now);
    return days <= 0 ? 'Today' : days === 1 ? 'Yesterday' : String (days) + ' days ago';
}
/** Today 03:00, Yesterday 16:40, Sun 29 Nov 06:12 */
export function when (date: Date, now: Date = new Date ()): string { return day (date, now) + ' ' + time (date); }
/** Joins the parts of a date without the commas some engines put after the weekday. */
function spaced (format: Intl.DateTimeFormat, value: Date): string {
    return format.formatToParts (value).filter (part => part.type !== 'literal').map (part => part.value).join (' ');
}
/** Tue 25 Nov 2026, 03:00 */
export function dateTime (date: Date): string { return spaced (weekdayDayMonthYear, date) + ', ' + time (date); }
/** 25 Nov, or 25 Nov 2025 for dates more than ten months back. */
export function shortDay (date: Date, now: Date = new Date ()): string {
    return Math.abs (daysAgo (date, now)) < 300 ? dayMonth.format (date) : dayMonthYear.format (date);
}
/** 25 Nov 2026 */
export function date (value: Date): string { return dayMonthYear.format (value); }
/** Dec 2024 */
export function month (date: Date, withYear: boolean): string { return (withYear ? monthYear : monthOnly).format (date); }

/** Milliseconds between two ISO times, or until now while the second one is missing. */
export function elapsed (from: string | undefined, to: string | undefined, now: number = Date.now ()): number | undefined {
    if (from === undefined) return undefined;
    return (to === undefined ? now : Date.parse (to)) - Date.parse (from);
}
