import ExcelJS from 'exceljs';
import { Router } from 'express';
import { z } from 'zod';
import env from '../config/env.js';
import { validate } from '../middleware/validate.js';
import AttendanceDay from '../models/AttendanceDay.js';
import Regularization from '../models/Regularization.js';
import User from '../models/User.js';
import { atClock, attendanceFor, clockOf, officeToday, shift, statusOf, summaryOf } from '../services/attendance.js';
import { CASE_INSENSITIVE } from '../services/departments.js';
import { notHidden } from '../services/hidden.js';
import { isWeekend } from '../services/leaveDays.js';
import { broadcastChange, notifyUsers } from '../services/notify.js';
import { canReview, departmentOf, inScope, peopleIn, rankOf, reviewersFor, scopeOf } from '../services/scope.js';
import { addDays, monthRange, parseDay, toDayString } from '../utils/dates.js';
import { badRequest, conflict, forbidden, notFound } from '../utils/http.js';
import { day, idParams, objectId } from '../utils/schemas.js';

// Attendance, like Zoho People's: everyone checks in when they start and
// out when they leave; the day is read from those times (services/
// attendance.js). A missed check-in or check-out is put right with a
// regularization request to whoever decides the person's leave, a few times
// a month.

const router = Router();
const id = (value) => String(value?._id ?? value ?? '');
const monthParam = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use YYYY-MM');
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use a time like 10:00');
const PERSON_FIELDS = 'name employeeId designation department role joinedOn';

const canManage = async (user) => (await rankOf(user)) >= 1;

// Whose attendance the viewer may read: their own, someone whose leave they
// decide, or anyone in the departments they run.
async function personFor(viewer, userId) {
  if (!userId || userId === id(viewer)) return viewer;
  const person = await User.findById(userId).select(PERSON_FIELDS);
  if (!person) throw notFound('That person is not here.');
  if (await canReview(viewer, person)) return person;
  if ((await canManage(viewer)) && (await inScope(await scopeOf(viewer), person))) return person;
  throw forbidden('You can only see the attendance of the people you look after.');
}

const recordJson = (record) => (record ? record.toJSON() : null);

// ----- Check-in and check-out -------------------------------------------------

async function todayState(user) {
  const today = officeToday();
  const record = await AttendanceDay.findOne({ user: user._id, date: parseDay(today) });
  const sessions = record?.sessions ?? [];
  const open = sessions.length && !sessions[sessions.length - 1].out ? sessions[sessions.length - 1] : null;
  return {
    today,
    now: new Date().toISOString(),
    shift: shift(),
    checkedIn: Boolean(open),
    since: open ? open.in.toISOString() : null,
    record: recordJson(record),
    // Today so far, read as the day would be.
    ...statusOf({ date: today, weekend: isWeekend(parseDay(today)), holiday: null, leave: null, record, today, start: today }),
  };
}

router.get('/status', async (req, res) => {
  res.json(await todayState(req.user));
});

// Who is in right now, as Zoho People shows it beside each colleague on Home:
// In (checked in), Out (checked out), Yet to check in, or on leave. Only the
// word, never the times, so it is open to everyone.
const PRESENCE = {
  'checked-in': 'in',
  'checked-out': 'out',
  present: 'out',
  'half-day': 'out',
  'not-yet': 'not-yet',
  absent: 'not-yet',
  none: 'not-yet',
  leave: 'leave',
};

router.get('/presence', async (req, res) => {
  const today = officeToday();
  const people = await User.find({ ...notHidden, isActive: true, role: { $ne: 'owner' } }).select('_id joinedOn');
  const days = await attendanceFor(people, today, today);
  const presence = {};
  for (const person of people) {
    const word = PRESENCE[days.get(person.id)?.[0]?.status];
    if (word) presence[person.id] = word;
  }
  res.json({ today, presence });
});

// Checks in for today (again after a check-out, as Zoho allows: the day still
// runs from the first check-in to the last check-out).
router.post('/check-in', async (req, res) => {
  const today = parseDay(officeToday());
  const record =
    (await AttendanceDay.findOne({ user: req.user._id, date: today })) ?? new AttendanceDay({ user: req.user._id, date: today });
  const last = record.sessions[record.sessions.length - 1];
  if (last && !last.out) throw conflict('You are already checked in.');
  record.sessions.push({ in: new Date(), source: 'web' });
  await record.save();
  broadcastChange();
  res.status(201).json(await todayState(req.user));
});

router.post('/check-out', async (req, res) => {
  const record = await AttendanceDay.findOne({ user: req.user._id, date: parseDay(officeToday()) });
  const last = record?.sessions[record.sessions.length - 1];
  if (!last || last.out) throw conflict('You have not checked in today.');
  last.out = new Date();
  await record.save();
  broadcastChange();
  res.json(await todayState(req.user));
});

// ----- A month of someone's days ----------------------------------------------

async function regularizationsLeft(user, month) {
  const used = await Regularization.countDocuments({ user: user._id ?? user.id, month, status: { $in: ['pending', 'approved'] } });
  return { used, limit: env.REGULARIZATION_LIMIT, left: Math.max(0, env.REGULARIZATION_LIMIT - used), days: env.REGULARIZATION_DAYS };
}

router.get('/month', validate({ query: z.object({ month: monthParam.optional(), user: objectId.optional() }) }), async (req, res) => {
  const month = req.valid.query.month ?? officeToday().slice(0, 7);
  const person = await personFor(req.user, req.valid.query.user);
  const [year, number] = month.split('-').map(Number);
  const { start, end } = monthRange(year, number - 1);
  const days = (await attendanceFor([person], toDayString(start), toDayString(end))).get(id(person));
  const requests = await Regularization.find({ user: person._id, month }).sort({ createdAt: -1 });
  res.json({
    user: { id: id(person), name: person.name },
    month,
    today: officeToday(),
    shift: shift(),
    days,
    summary: summaryOf(days.filter((item) => item.date <= officeToday())),
    regularization: { ...(await regularizationsLeft(person, month)), requests: requests.map((item) => item.toJSON()) },
  });
});

// ----- Regularization ---------------------------------------------------------

const regularizationJson = (item) => {
  const json = item.toJSON();
  if (item.populated?.('user') && item.user) {
    json.user = {
      id: item.user.id,
      name: item.user.name,
      employeeId: item.user.employeeId ?? '',
      designation: item.user.designation ?? '',
      department: departmentOf(item.user),
    };
  }
  if (item.populated?.('reviewedBy') && item.reviewedBy) json.reviewedBy = { id: item.reviewedBy.id, name: item.reviewedBy.name };
  return json;
};

const minutesOf = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));

router.post(
  '/regularizations',
  validate({
    body: z
      .strictObject({ date: day, checkIn: clock, checkOut: clock, reason: z.string().trim().min(3, 'Say what happened').max(500) })
      .refine((body) => minutesOf(body.checkOut) > minutesOf(body.checkIn), {
        message: 'Check-out must be after check-in',
        path: ['checkOut'],
      }),
  }),
  async (req, res) => {
    const { date, checkIn, checkOut, reason } = req.valid.body;
    const today = officeToday();
    // Days gone by only: today is still running on its own check-ins.
    if (date >= today) throw badRequest('Only a day gone by can be regularized.');
    if (date < toDayString(addDays(parseDay(today), -env.REGULARIZATION_DAYS))) {
      throw badRequest(`Only the last ${env.REGULARIZATION_DAYS} days can be regularized.`);
    }
    const [days] = [...(await attendanceFor([req.user], date, date)).values()];
    const shown = days[0];
    if (['weekend', 'holiday', 'leave'].includes(shown.status))
      throw badRequest(`This day is a ${shown.status === 'leave' ? 'day of leave' : shown.status}, there is nothing to regularize.`);
    if (await Regularization.exists({ user: req.user._id, date: parseDay(date), status: 'pending' })) {
      throw conflict('A regularization for this day is already waiting for approval.');
    }
    const month = date.slice(0, 7);
    const { left, limit } = await regularizationsLeft(req.user, month);
    if (left <= 0) throw conflict(`You have used all ${limit} regularizations for this month.`);
    const item = await Regularization.create({ user: req.user._id, date: parseDay(date), month, checkIn, checkOut, reason });
    const reviewers = await reviewersFor(req.user);
    await notifyUsers(req.user.hidden ? [] : reviewers.map((person) => person.id), {
      kind: 'request',
      title: `${req.user.name} asked to regularize attendance`,
      body: `${date.split('-').reverse().join('/')}, ${checkIn} to ${checkOut}: ${reason}`,
      link: '/attendance/approvals',
    });
    broadcastChange();
    res.status(201).json({
      regularization: item.toJSON(),
      reviewers: reviewers.map((person) => ({ id: person.id, name: person.name })),
      left: left - 1,
    });
  },
);

router.get(
  '/regularizations',
  validate({
    query: z.object({
      scope: z.enum(['mine', 'review']).default('mine'),
      status: z.enum(['pending', 'approved', 'rejected', 'all']).default('all'),
    }),
  }),
  async (req, res) => {
    const { scope, status } = req.valid.query;
    const filter = status === 'all' ? {} : { status };
    if (scope === 'mine') {
      const items = await Regularization.find({ ...filter, user: req.user._id })
        .sort({ date: -1 })
        .limit(100)
        .populate('reviewedBy', 'name');
      return res.json({ items: items.map(regularizationJson) });
    }
    if (!(await canManage(req.user))) return res.json({ items: [] });
    const items = await Regularization.find({ ...filter, user: { $ne: req.user._id } })
      .sort({ date: -1 })
      .limit(500)
      .populate('user', PERSON_FIELDS)
      .populate('reviewedBy', 'name');
    const mine = [];
    for (const item of items) if (item.user && (await canReview(req.user, item.user))) mine.push(regularizationJson(item));
    mine.sort((a, b) => Number(b.status === 'pending') - Number(a.status === 'pending') || (a.date < b.date ? 1 : -1));
    return res.json({ items: mine });
  },
);

router.post('/regularizations/:id/withdraw', validate({ params: idParams }), async (req, res) => {
  const item = await Regularization.findById(req.valid.params.id);
  if (!item || id(item.user) !== id(req.user)) throw notFound('That request no longer exists.');
  if (item.status !== 'pending') throw conflict('Only a request still waiting can be withdrawn.');
  await item.deleteOne();
  broadcastChange();
  res.status(204).end();
});

// Approving puts the day right: it takes the asked check-in and check-out.
router.post(
  '/regularizations/:id/review',
  validate({
    params: idParams,
    body: z
      .strictObject({ decision: z.enum(['approved', 'rejected']), note: z.string().trim().max(500).optional() })
      .refine((body) => body.decision === 'approved' || body.note, { message: 'Say why it is rejected', path: ['note'] }),
  }),
  async (req, res) => {
    const item = await Regularization.findById(req.valid.params.id).populate('user', PERSON_FIELDS);
    if (!item || !item.user) throw notFound('That request no longer exists.');
    if (id(item.user) === id(req.user)) throw forbidden('You cannot approve your own regularization.');
    if (!(await canReview(req.user, item.user))) throw forbidden('You cannot decide this request.');
    if (item.status !== 'pending') throw conflict('This request was already decided.');
    item.status = req.valid.body.decision;
    item.note = req.valid.body.note ?? '';
    item.reviewedBy = req.user._id;
    item.reviewedAt = new Date();
    await item.save();
    const date = toDayString(item.date);
    if (item.status === 'approved') {
      await AttendanceDay.findOneAndUpdate(
        { user: item.user._id, date: item.date },
        {
          sessions: [{ in: atClock(date, item.checkIn), out: atClock(date, item.checkOut), source: 'regularization' }],
          regularized: true,
        },
        { upsert: true, setDefaultsOnInsert: true },
      );
    }
    await notifyUsers([item.user.id], {
      kind: 'decision',
      title: `${req.user.name} ${item.status} your attendance regularization`,
      body: `${date.split('-').reverse().join('/')}, ${item.checkIn} to ${item.checkOut}${item.note ? ` - ${item.note}` : ''}`,
      link: '/attendance/regularizations',
    });
    broadcastChange();
    res.json({ regularization: { ...regularizationJson(item), reviewedBy: { id: id(req.user), name: req.user.name } } });
  },
);

// ----- The team ---------------------------------------------------------------

async function teamOf(viewer) {
  if (!(await canManage(viewer))) throw forbidden('Only an assistant manager, a manager or HR sees the team attendance.');
  const scope = await scopeOf(viewer);
  return User.find({ ...notHidden, isActive: true, role: { $ne: 'owner' }, ...peopleIn(scope) })
    .collation(CASE_INSENSITIVE)
    .sort({ name: 1 })
    .select(PERSON_FIELDS);
}

// The people on the team calendar's Attendance tab: the viewer's team for
// whoever runs a department, and for everyone else (team leads too) the
// people of their own department, the same people the Leave tab shows them.
async function calendarPeopleOf(viewer) {
  if (await canManage(viewer)) return { people: await teamOf(viewer), full: true };
  const people = await User.find({ ...notHidden, isActive: true, role: { $ne: 'owner' }, ...peopleIn(await scopeOf(viewer)) })
    .collation(CASE_INSENSITIVE)
    .sort({ name: 1 })
    .select(PERSON_FIELDS);
  return { people, full: false };
}

const personJson = (person) => ({
  id: person.id,
  name: person.name,
  employeeId: person.employeeId ?? '',
  designation: person.designation ?? '',
  department: departmentOf(person),
});

// The viewer's people on a day: who is in, who left, who is away or absent.
router.get('/team', validate({ query: z.object({ date: day.optional() }) }), async (req, res) => {
  const date = req.valid.query.date ?? officeToday();
  const people = await teamOf(req.user);
  const days = await attendanceFor(people, date, date);
  const items = people.map((person) => ({ ...personJson(person), ...days.get(person.id)[0] }));
  const count = (...statuses) => items.filter((item) => statuses.includes(item.status)).length;
  res.json({
    date,
    today: officeToday(),
    shift: shift(),
    totals: {
      people: items.length,
      in: count('checked-in'),
      present: count('present', 'checked-out', 'half-day'),
      notYet: count('not-yet'),
      absent: count('absent'),
      leave: count('leave') + items.filter((item) => item.leave && item.leave.part !== 'full').length,
    },
    items,
  });
});

// The month for the team calendar's Attendance tab: each person and each day
// (present, absent, half day, leave, holiday, weekly off), optionally one
// department of the viewer's. Colleagues (not whoever runs the department)
// see only whether someone was present, absent or away, never their times.
router.get(
  '/team-month',
  validate({ query: z.object({ month: monthParam.optional(), department: z.string().trim().max(60).optional() }) }),
  async (req, res) => {
    const month = req.valid.query.month ?? officeToday().slice(0, 7);
    const wanted = req.valid.query.department?.toLowerCase();
    const { people: everyone, full } = await calendarPeopleOf(req.user);
    const people = everyone.filter((person) => !wanted || departmentOf(person).toLowerCase() === wanted);
    const [year, number] = month.split('-').map(Number);
    const { start, end } = monthRange(year, number - 1);
    const all = await attendanceFor(people, toDayString(start), toDayString(end));
    const today = officeToday();
    res.json({
      month,
      today,
      shift: shift(),
      full,
      departments: full ? [...new Set(everyone.map((person) => departmentOf(person)))].sort() : [],
      people: people.map((person) => {
        const days = all.get(person.id);
        const summary = summaryOf(days.filter((item) => item.date <= today));
        return {
          ...personJson(person),
          summary: full ? summary : { ...summary, minutes: 0 },
          days: days.map((item) => ({
            date: item.date,
            weekday: item.weekday,
            status: item.status,
            // Like the Leave tab, colleagues see that someone is away, not why.
            leave: full || !item.leave ? item.leave : { part: item.leave.part },
            holiday: item.holiday,
            ...(full
              ? {
                  firstIn: item.firstIn,
                  lastOut: item.open ? null : item.lastOut,
                  minutes: item.minutes,
                  missingCheckout: Boolean(item.missingCheckout),
                  regularized: item.regularized,
                }
              : {}),
          })),
        };
      }),
    });
  },
);

const CODES = {
  present: ['P', 'FFC6EFCE'],
  'half-day': ['HD', 'FFFFEB9C'],
  absent: ['A', 'FFFFC7CE'],
  leave: ['L', 'FFDDEBF7'],
  holiday: ['H', 'FFE4DFEC'],
  weekend: ['WO', 'FFEDEDED'],
  'checked-in': ['IN', 'FFC6EFCE'],
  'checked-out': ['P', 'FFC6EFCE'],
  'not-yet': ['', null],
  upcoming: ['', null],
  none: ['', null],
};

// A month of the team as a sheet: a row a person, a column a day (P, HD, A,
// L, H, WO), then the totals; and every check-in and check-out on a second
// sheet.
router.get('/team.xlsx', validate({ query: z.object({ month: monthParam.optional() }) }), async (req, res) => {
  const month = req.valid.query.month ?? officeToday().slice(0, 7);
  const people = await teamOf(req.user);
  const [year, number] = month.split('-').map(Number);
  const { start, end } = monthRange(year, number - 1);
  const all = await attendanceFor(people, toDayString(start), toDayString(end));
  const today = officeToday();
  const workbook = new ExcelJS.Workbook();
  const font = { name: 'Arial', size: 10 };
  const sheet = workbook.addWorksheet(`Attendance ${month}`);
  const first = all.values().next().value ?? [];
  sheet.addRow([
    'Employee',
    'ID',
    ...first.map((item) => `${Number(item.date.slice(8))} ${item.weekday}`),
    'Present',
    'Absent',
    'Leave',
    'Hours',
  ]);
  sheet.getRow(1).font = { ...font, bold: true };
  sheet.getColumn(1).width = 24;
  sheet.getColumn(2).width = 10;
  for (let column = 3; column < 3 + first.length; column += 1) sheet.getColumn(column).width = 7;
  for (const person of people) {
    const days = all.get(person.id);
    const summary = summaryOf(days.filter((item) => item.date <= today));
    const row = sheet.addRow([
      person.name,
      person.employeeId ?? '',
      ...days.map((item) =>
        item.leave && item.leave.part !== 'full' && item.status !== 'leave' ? `${CODES[item.status][0]}/½L` : CODES[item.status][0],
      ),
      summary.present,
      summary.absent,
      summary.leave,
      Math.round((summary.minutes / 60) * 100) / 100,
    ]);
    row.font = font;
    days.forEach((item, index) => {
      const fill = CODES[item.status][1];
      const cell = row.getCell(3 + index);
      cell.alignment = { horizontal: 'center' };
      if (fill) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fill } };
    });
  }
  sheet.views = [{ state: 'frozen', xSplit: 2, ySplit: 1 }];

  const log = workbook.addWorksheet('Check-ins');
  log.addRow(['Date', 'Employee', 'ID', 'Department', 'First in', 'Last out', 'Hours', 'Status', 'Regularized']);
  log.getRow(1).font = { ...font, bold: true };
  [12, 24, 10, 22, 10, 10, 8, 14, 12].forEach((width, index) => (log.getColumn(index + 1).width = width));
  for (const person of people) {
    for (const item of all.get(person.id)) {
      if (!item.sessions.length) continue;
      log.addRow([
        item.date,
        person.name,
        person.employeeId ?? '',
        departmentOf(person),
        item.firstIn ? clockOf(new Date(item.firstIn)) : '',
        item.lastOut ? clockOf(new Date(item.lastOut)) : 'Missing',
        Math.round((item.minutes / 60) * 100) / 100,
        item.status,
        item.regularized ? 'Yes' : '',
      ]).font = font;
    }
  }
  res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.set('Content-Disposition', `attachment; filename="Attendance-${month}.xlsx"`);
  res.send(Buffer.from(await workbook.xlsx.writeBuffer()));
});

export default router;
