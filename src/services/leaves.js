import Holiday from '../models/Holiday.js';
import Leave, { ACTIVE_STATUSES } from '../models/Leave.js';
import LeaveType from '../models/LeaveType.js';
import { parseDay, toDayString } from '../utils/dates.js';
import { badRequest, conflict, notFound } from '../utils/http.js';
import { getBalance } from './balances.js';
import { countLeaveDays, leaveDayList } from './leaveDays.js';

const slash = (day) => `${day.slice(8, 10)}/${day.slice(5, 7)}/${day.slice(0, 4)}`;

// Shared by the live preview in the apply form and by the real submission, so
// what the employee sees is exactly what the server enforces. When an admin
// records a leave for someone, the messages name that person instead of "You".
export async function assessLeave(user, input, { forAdmin = false } = {}) {
  const who = forAdmin ? `${user.name} has` : 'You have';
  const whoAlready = forAdmin ? `${user.name} already has` : 'You already have';
  const { leaveTypeId } = input;
  let { session = 'full' } = input;
  const wanted = input.halfDays ?? [];
  const from = parseDay(input.from);
  const to = parseDay(input.to);

  if (to < from) throw badRequest('The end date cannot be before the start date.');
  if (from.getUTCFullYear() !== to.getUTCFullYear()) {
    throw badRequest('A leave cannot cross into the next year. Please send two requests.');
  }
  if (session !== 'full' && input.from !== input.to) {
    throw badRequest('Half day leave is for a single date.');
  }

  const leaveType = await LeaveType.findOne({ _id: leaveTypeId, isActive: true });
  if (!leaveType) throw notFound('That leave type is not available.');

  const year = from.getUTCFullYear();
  let holiday = null;

  if (leaveType.restrictedHolidayOnly) {
    if (input.from !== input.to || session !== 'full' || wanted.length) {
      throw badRequest('A restricted holiday is taken as one full day.');
    }
    holiday = await Holiday.findOne({ date: from, restricted: true });
    if (!holiday) throw badRequest('Pick a date that is on the restricted holiday list.');
  }

  // Days taken as a half: on a one-day leave that is its session; on a
  // longer one each must be a working day of the leave, named once.
  let halfDays = [];
  // Each working day of a longer leave and how much of it is taken, for the
  // mail's "Leave breakdown".
  let dayParts = [];
  if (wanted.length && input.from === input.to) {
    if (wanted.length > 1 || wanted[0].date !== input.from) throw badRequest("Pick the half day from the leave's own date.");
    session = wanted[0].session;
  } else if (input.from !== input.to && !leaveType.restrictedHolidayOnly) {
    const list = new Map((await leaveDayList({ from, to })).map((item) => [item.date, item.off]));
    const seen = new Set();
    for (const half of wanted) {
      if (!list.has(half.date)) throw badRequest(`${slash(half.date)} is not inside this leave.`);
      if (list.get(half.date))
        throw badRequest(`${slash(half.date)} is a ${list.get(half.date) === 'Weekend' ? 'weekend' : 'holiday'}, so it needs no leave.`);
      if (seen.has(half.date)) throw badRequest(`${slash(half.date)} is picked twice.`);
      seen.add(half.date);
    }
    halfDays = [...wanted]
      .sort((a, b) => a.date.localeCompare(b.date))
      .map((half) => ({ date: parseDay(half.date), session: half.session }));
    const parts = new Map(wanted.map((half) => [half.date, half.session]));
    dayParts = [...list].filter(([, off]) => !off).map(([date]) => ({ date, part: parts.get(date) ?? 'full' }));
  }

  const days = await countLeaveDays({ from, to, session, halfDays });
  if (days === 0) {
    throw badRequest('Those dates are a Sunday or a holiday, so no leave is needed.');
  }

  const overlap = await Leave.findOne({
    user: user.id,
    status: { $in: ACTIVE_STATUSES },
    from: { $lte: to },
    to: { $gte: from },
  }).select('from to');

  if (overlap) {
    throw conflict(`${whoAlready} leave from ${toDayString(overlap.from)} to ${toDayString(overlap.to)} in this range.`);
  }

  const balance = await getBalance(user.id, leaveType.id, year);
  if (leaveType.tracksBalance && days > balance.available) {
    throw conflict(`${who} ${balance.available} ${leaveType.name} left for ${year}, and this needs ${days}.`);
  }

  return { leaveType, holiday, from, to, days, year, session, halfDays, dayParts, balance };
}

export function halfDaysJson(halfDays = []) {
  return halfDays.map((half) => ({ date: toDayString(half.date), session: half.session }));
}
