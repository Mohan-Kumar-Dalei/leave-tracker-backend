import env from '../config/env.js';
import AttendanceDay from '../models/AttendanceDay.js';
import Holiday from '../models/Holiday.js';
import Leave from '../models/Leave.js';
import { addDays, parseDay, toDayString, todayString } from '../utils/dates.js';
import { isWeekend } from './leaveDays.js';

// How a day of attendance is read, the way Zoho People does it in strict
// mode with "first check-in and last check-out":
//   - the hours run from the first check-in to the last check-out;
//   - a check-in up to the grace minutes after the shift starts counts from
//     the start, and a check-out up to the grace minutes before it ends
//     counts to the end (10:07 to 17:55 is a full 10:00 to 18:00);
//   - a full day's hours (8, on the 10:00 to 18:00 shift) make it Present;
//     checked in and out with fewer hours makes it a Half day; with half a
//     day of leave, half a day's hours make it Present (fewer, Absent);
//   - a day gone by whose last check-out is missing is Absent until a
//     regularization puts it right (an approved one makes the day Present);
//   - weekly offs, public holidays and full days of leave are what they are.

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const id = (value) => String(value?._id ?? value ?? '');

// The parts of a moment as a clock in the office's time zone shows them.
function zonedParts(date, timeZone = env.TIMEZONE) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
      .formatToParts(date)
      .map((part) => [part.type, part.value]),
  );
  return parts;
}

// "HH:mm" on the office clock.
export function clockOf(date, timeZone = env.TIMEZONE) {
  const parts = zonedParts(date, timeZone);
  return `${parts.hour}:${parts.minute}`;
}

// The moment a day ("YYYY-MM-DD") shows "HH:mm" on the office clock.
export function atClock(day, hhmm, timeZone = env.TIMEZONE) {
  const [year, month, date] = day.split('-').map(Number);
  const [hour, minute] = hhmm.split(':').map(Number);
  const guess = Date.UTC(year, month - 1, date, hour, minute);
  const parts = zonedParts(new Date(guess), timeZone);
  const shown = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return new Date(guess - (shown - guess));
}

export const officeToday = () => todayString(env.TIMEZONE);

export const shift = () => ({
  start: env.SHIFT_START,
  end: env.SHIFT_END,
  fullDayMinutes: env.FULL_DAY_MINUTES,
  halfDayMinutes: env.HALF_DAY_MINUTES,
  graceMinutes: env.ATTENDANCE_GRACE_MINUTES,
});

// The first day attendance counts from: ATTENDANCE_START, or the day anyone
// first checked in. Days before it show nothing rather than Absent.
export async function attendanceStart() {
  if (env.ATTENDANCE_START) return env.ATTENDANCE_START;
  const first = await AttendanceDay.findOne().sort({ date: 1 }).select('date');
  return first ? toDayString(first.date) : null;
}

// Minutes worked on a day from its sessions, with the grace at either end,
// and whether the last check-out is missing.
export function workedOf(record, day) {
  const sessions = record?.sessions ?? [];
  if (!sessions.length) return { minutes: 0, firstIn: null, lastOut: null, open: false };
  const firstIn = sessions.reduce((min, session) => (session.in < min ? session.in : min), sessions[0].in);
  const last = sessions[sessions.length - 1];
  const open = !last.out;
  const lastOut = sessions.reduce((max, session) => (session.out && (!max || session.out > max) ? session.out : max), null);
  if (open || !lastOut) return { minutes: 0, firstIn, lastOut, open };
  const grace = env.ATTENDANCE_GRACE_MINUTES * 60000;
  const start = atClock(day, env.SHIFT_START);
  const end = atClock(day, env.SHIFT_END);
  const from = firstIn > start && firstIn - start <= grace ? start : firstIn;
  const to = lastOut < end && end - lastOut <= grace ? end : lastOut;
  return { minutes: Math.max(0, Math.round((to - from) / 60000)), firstIn, lastOut, open };
}

// What a day was for someone. `leave` is 'full', 'first', 'second' or null.
export function statusOf({ date, weekend, holiday, leave, record, today, start, joined = null }) {
  const worked = workedOf(record, date);
  const base = {
    minutes: worked.minutes,
    firstIn: worked.firstIn ? worked.firstIn.toISOString() : null,
    lastOut: worked.lastOut ? worked.lastOut.toISOString() : null,
    open: worked.open,
    regularized: Boolean(record?.regularized),
  };
  if (date > today) return { ...base, status: 'upcoming' };
  if (weekend) return { ...base, status: 'weekend' };
  if (holiday) return { ...base, status: 'holiday' };
  if (leave === 'full') return { ...base, status: 'leave' };
  // Nothing before someone joined, nor before attendance started, for anyone:
  // a test check-in from before then does not make the day Absent for one
  // person while everyone else's is blank. A regularization the approver
  // accepted still counts. Today everyone who has joined is either in or yet
  // to check in.
  const early = (joined && date < joined) || (date !== today && (!start || date < start));
  if (early && !record?.regularized && !(date === today && record?.sessions?.length)) {
    return { ...base, minutes: 0, firstIn: null, lastOut: null, open: false, status: 'none' };
  }
  const needed = leave ? env.HALF_DAY_MINUTES : env.FULL_DAY_MINUTES;
  if (date === today) {
    if (!record?.sessions?.length) return { ...base, status: 'not-yet' };
    if (worked.open) return { ...base, status: 'checked-in' };
    // Checked out short of the hours: a half day (until they check in again).
    return { ...base, status: worked.minutes >= needed ? 'present' : leave ? 'checked-out' : 'half-day' };
  }
  if (worked.open) return { ...base, status: 'absent', missingCheckout: true };
  // A regularization the approver accepted makes the day Present.
  if (record?.regularized) return { ...base, status: 'present' };
  if (worked.minutes >= needed) return { ...base, status: 'present' };
  // Checked in and out, but short of a full day's hours.
  if (!leave && worked.minutes > 0) return { ...base, status: 'half-day' };
  return { ...base, status: 'absent' };
}

// Each day from `from` to `to`, for each person, with its attendance.
export async function attendanceFor(people, from, to) {
  const start = parseDay(from);
  const end = parseDay(to);
  const ids = people.map((person) => person._id ?? person.id);
  const [records, holidays, leaves, first] = await Promise.all([
    AttendanceDay.find({ user: { $in: ids }, date: { $gte: start, $lte: end } }),
    Holiday.find({ date: { $gte: start, $lte: end }, restricted: { $ne: true } }).select('name date'),
    Leave.find({ user: { $in: ids }, status: 'approved', from: { $lte: end }, to: { $gte: start } })
      .select('user from to session halfDays leaveType')
      .populate('leaveType', 'name'),
    attendanceStart(),
  ]);
  const today = officeToday();
  const holidayOn = new Map(holidays.map((holiday) => [toDayString(holiday.date), holiday.name]));
  const recordOf = new Map(records.map((record) => [`${id(record.user)}|${toDayString(record.date)}`, record]));
  const leaveOf = new Map();
  for (const leave of leaves) {
    const halves = new Map((leave.halfDays ?? []).map((half) => [toDayString(half.date), half.session]));
    for (let cursor = new Date(leave.from); cursor <= leave.to; cursor = addDays(cursor, 1)) {
      const day = toDayString(cursor);
      leaveOf.set(`${id(leave.user)}|${day}`, {
        part: leave.session !== 'full' ? leave.session : (halves.get(day) ?? 'full'),
        type: leave.leaveType?.name ?? 'Leave',
      });
    }
  }
  const result = new Map();
  for (const person of people) {
    const days = [];
    // Nobody is absent before they joined.
    const joined = person.joinedOn ? toDayString(person.joinedOn) : null;
    const from0 = [first, joined].filter(Boolean).sort().at(-1) ?? null;
    for (let cursor = start; cursor <= end; cursor = addDays(cursor, 1)) {
      const date = toDayString(cursor);
      const weekend = isWeekend(cursor);
      const holiday = holidayOn.get(date) ?? null;
      const leave = weekend || holiday ? null : (leaveOf.get(`${id(person)}|${date}`) ?? null);
      const record = recordOf.get(`${id(person)}|${date}`);
      days.push({
        date,
        weekday: WEEKDAYS[cursor.getUTCDay()],
        holiday,
        leave,
        sessions: record ? record.toJSON().sessions : [],
        ...statusOf({ date, weekend, holiday, leave: leave?.part ?? null, record, today, start: from0, joined }),
      });
    }
    result.set(id(person), days);
  }
  return result;
}

// Counts for a run of days: present (a half day counts half), absent,
// leave and the hours worked.
export function summaryOf(days) {
  const count = (status) => days.filter((day) => day.status === status).length;
  return {
    present: count('present') + count('half-day') / 2,
    halfDays: count('half-day'),
    absent: count('absent') + count('half-day') / 2,
    missingCheckout: days.filter((day) => day.missingCheckout).length,
    leave: count('leave') + days.filter((day) => day.leave && day.leave.part !== 'full').length / 2,
    holidays: count('holiday'),
    weekends: count('weekend'),
    minutes: days.reduce((sum, day) => sum + day.minutes, 0),
  };
}
