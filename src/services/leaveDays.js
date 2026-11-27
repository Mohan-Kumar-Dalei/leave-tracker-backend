import env from '../config/env.js';
import Holiday from '../models/Holiday.js';
import { addDays, toDayString } from '../utils/dates.js';

export function isWeekend(date) {
  return env.weekendDays.includes(date.getUTCDay());
}

// Each date from the first day to the last, with why it is off when it is:
// 'Weekend', or the public holiday's name. Working days have off: null.
export async function leaveDayList({ from, to }) {
  const holidays = await Holiday.find({ date: { $gte: from, $lte: to }, restricted: false }).select('date name');
  const named = new Map(holidays.map((holiday) => [holiday.date.getTime(), holiday.name]));
  const list = [];
  for (let cursor = from; cursor <= to; cursor = addDays(cursor, 1)) {
    list.push({ date: toDayString(cursor), off: isWeekend(cursor) ? 'Weekend' : (named.get(cursor.getTime()) ?? null) });
  }
  return list;
}

// Counts the working days a leave uses. Weekly offs and public holidays inside the
// range are free. Restricted holidays count, since they are normal working days
// for anyone who does not avail them. Each half day of a longer leave counts
// as half (they are checked to be working days before this).
export async function countLeaveDays({ from, to, session = 'full', halfDays = [] }) {
  const publicHolidays = await Holiday.find({
    date: { $gte: from, $lte: to },
    restricted: false,
  }).select('date');

  const closed = new Set(publicHolidays.map((holiday) => holiday.date.getTime()));

  let days = 0;
  for (let cursor = from; cursor <= to; cursor = addDays(cursor, 1)) {
    if (!isWeekend(cursor) && !closed.has(cursor.getTime())) days += 1;
  }

  if (days > 0 && session !== 'full') return 0.5;
  return days - halfDays.length / 2;
}
