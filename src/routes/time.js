import ExcelJS from 'exceljs';
import { Router } from 'express';
import mongoose from 'mongoose';
import { z } from 'zod';
import env from '../config/env.js';
import { validate } from '../middleware/validate.js';
import Holiday from '../models/Holiday.js';
import Leave from '../models/Leave.js';
import TimeJob from '../models/TimeJob.js';
import TimeLog from '../models/TimeLog.js';
import TimeProject from '../models/TimeProject.js';
import TimeTimer from '../models/TimeTimer.js';
import Timesheet from '../models/Timesheet.js';
import User from '../models/User.js';
import { CASE_INSENSITIVE } from '../services/departments.js';
import { notHidden } from '../services/hidden.js';
import { isWeekend } from '../services/leaveDays.js';
import { broadcastChange, notifyUsers } from '../services/notify.js';
import { canReview, departmentOf, peopleIn, rankOf, reviewersFor, scopeOf } from '../services/scope.js';
import { addDays, parseDay, toDayString, todayString } from '../utils/dates.js';
import { badRequest, conflict, forbidden, notFound } from '../utils/http.js';
import { clockOf } from '../services/attendance.js';
import { day, idParams, objectId } from '../utils/schemas.js';

// The time tracker, like Zoho People's: everyone logs the hours they spent on
// the company's projects and jobs, by hand or with a timer, then sends a
// week's logs for approval to whoever decides their leave. Assistant
// managers, managers and HR keep the projects and jobs, and see reports for
// the people they look after.

const router = Router();

const DAY_MINUTES = 24 * 60;
const MAX_RANGE_DAYS = 62;
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const id = (value) => String(value?._id ?? value ?? '');
const today = () => todayString(env.TIMEZONE);
const daysBetween = (from, to) => Math.round((parseDay(to) - parseDay(from)) / 86400000);

const canManage = async (user) => (await rankOf(user)) >= 1;

async function requireManager(req) {
  if (!(await canManage(req.user))) throw forbidden('Only an assistant manager, a manager or HR can change projects and jobs.');
}

const name = z.string().trim().min(1, 'Give it a name').max(80);
const text = (max) => z.string().trim().max(max);
const minutes = z.coerce.number().int('Use whole minutes').min(1, 'Log at least a minute').max(DAY_MINUTES, 'A day has only 24 hours');
const range = z
  .object({ from: day, to: day })
  .refine(({ from, to }) => from <= to, 'The end date is before the start date')
  .refine(({ from, to }) => daysBetween(from, to) <= MAX_RANGE_DAYS, `Pick at most ${MAX_RANGE_DAYS} days`);

// ----- Projects and jobs -----------------------------------------------------

// The jobs someone may log time to: active, in an active project, open to
// everyone or given to them, and running on the day (when it has dates).
function jobOpenTo(job, user, date = null) {
  if (!job.active) return false;
  if (job.assignees?.length && !job.assignees.some((person) => id(person) === id(user))) return false;
  if (date && job.startDate && parseDay(date) < job.startDate) return false;
  if (date && job.endDate && parseDay(date) > job.endDate) return false;
  return true;
}

// The projects and jobs the user can log to, for the log form and the timer.
router.get('/options', async (req, res) => {
  const [projects, jobs, manage] = await Promise.all([
    TimeProject.find({ active: true }).collation(CASE_INSENSITIVE).sort({ name: 1 }),
    TimeJob.find({ active: true }).collation(CASE_INSENSITIVE).sort({ name: 1 }),
    canManage(req.user),
  ]);
  const open = jobs.filter((job) => jobOpenTo(job, req.user));
  res.json({
    canManage: manage,
    projects: projects
      .map((project) => ({
        ...project.toJSON(),
        jobs: open.filter((job) => id(job.project) === project.id).map((job) => job.toJSON()),
      }))
      .filter((project) => project.jobs.length),
  });
});

// Every project with its jobs and the hours logged so far, to manage them.
router.get('/projects', async (req, res) => {
  await requireManager(req);
  const [projects, jobs, logged] = await Promise.all([
    TimeProject.find().collation(CASE_INSENSITIVE).sort({ active: -1, name: 1 }).populate('createdBy', 'name'),
    TimeJob.find().collation(CASE_INSENSITIVE).sort({ active: -1, name: 1 }).populate('assignees', 'name employeeId'),
    TimeLog.aggregate([{ $group: { _id: '$job', minutes: { $sum: '$minutes' } } }]),
  ]);
  const minutesOf = new Map(logged.map((row) => [String(row._id), row.minutes]));
  res.json({
    items: projects.map((project) => {
      const own = jobs.filter((job) => id(job.project) === project.id);
      return {
        ...project.toJSON(),
        createdBy: project.createdBy ? { id: project.createdBy.id, name: project.createdBy.name } : null,
        minutes: own.reduce((sum, job) => sum + (minutesOf.get(job.id) ?? 0), 0),
        jobs: own.map((job) => ({
          ...job.toJSON(),
          assignees: job.assignees.map((person) => ({ id: person.id, name: person.name, employeeId: person.employeeId ?? '' })),
          minutes: minutesOf.get(job.id) ?? 0,
        })),
      };
    }),
  });
});

const projectBody = z.strictObject({ name, client: text(80).optional(), description: text(500).optional() });

async function uniqueProject(value, except = null) {
  const clash = await TimeProject.findOne({ name: value, ...(except ? { _id: { $ne: except } } : {}) }).collation(CASE_INSENSITIVE);
  if (clash) throw conflict(`There is already a project called ${clash.name}.`);
}

router.post('/projects', validate({ body: projectBody }), async (req, res) => {
  await requireManager(req);
  await uniqueProject(req.valid.body.name);
  const project = await TimeProject.create({ ...req.valid.body, createdBy: req.user._id });
  res.status(201).json({ project });
});

router.patch(
  '/projects/:id',
  validate({ params: idParams, body: projectBody.partial().extend({ active: z.boolean().optional() }) }),
  async (req, res) => {
    await requireManager(req);
    const project = await TimeProject.findById(req.valid.params.id);
    if (!project) throw notFound('That project no longer exists.');
    if (req.valid.body.name) await uniqueProject(req.valid.body.name, project._id);
    Object.assign(project, req.valid.body);
    await project.save();
    res.json({ project });
  },
);

const jobFields = {
  name,
  description: text(500).optional(),
  billable: z.boolean().optional(),
  assignees: z.array(objectId).max(500).optional(),
  startDate: day.nullable().optional(),
  endDate: day.nullable().optional(),
  estimatedHours: z.coerce.number().min(0).max(100000).optional(),
};
const datesInOrder = (body) => !body.startDate || !body.endDate || body.startDate <= body.endDate;

async function checkAssignees(list = []) {
  if (!list.length) return [];
  const unique = [...new Set(list)];
  const found = await User.countDocuments({ _id: { $in: unique }, isActive: true });
  if (found !== unique.length) throw badRequest('Someone picked for this job is not an active member.');
  return unique;
}

async function uniqueJob(project, value, except = null) {
  const clash = await TimeJob.findOne({ project, name: value, ...(except ? { _id: { $ne: except } } : {}) }).collation(CASE_INSENSITIVE);
  if (clash) throw conflict(`This project already has a job called ${clash.name}.`);
}

const toDate = (value) => (value ? parseDay(value) : null);

router.post(
  '/jobs',
  validate({ body: z.strictObject({ project: objectId, ...jobFields }).refine(datesInOrder, 'The end date is before the start date') }),
  async (req, res) => {
    await requireManager(req);
    const body = req.valid.body;
    const project = await TimeProject.findById(body.project);
    if (!project) throw notFound('That project no longer exists.');
    await uniqueJob(project._id, body.name);
    const job = await TimeJob.create({
      ...body,
      assignees: await checkAssignees(body.assignees),
      startDate: toDate(body.startDate),
      endDate: toDate(body.endDate),
      createdBy: req.user._id,
    });
    res.status(201).json({ job });
  },
);

router.patch(
  '/jobs/:id',
  validate({
    params: idParams,
    body: z
      .strictObject({ ...jobFields, name: name.optional(), active: z.boolean().optional() })
      .refine(datesInOrder, 'The end date is before the start date'),
  }),
  async (req, res) => {
    await requireManager(req);
    const job = await TimeJob.findById(req.valid.params.id);
    if (!job) throw notFound('That job no longer exists.');
    const body = { ...req.valid.body };
    if (body.name) await uniqueJob(job.project, body.name, job._id);
    if (body.assignees) body.assignees = await checkAssignees(body.assignees);
    if ('startDate' in body) body.startDate = toDate(body.startDate);
    if ('endDate' in body) body.endDate = toDate(body.endDate);
    Object.assign(job, body);
    if (job.startDate && job.endDate && job.startDate > job.endDate) throw badRequest('The end date is before the start date');
    await job.save();
    res.json({ job });
  },
);

// Deleting, as in Zoho: only a project or job nobody has logged time to (or
// is timing now). One with hours keeps them in timesheets and reports, so it
// is archived instead.
async function hoursOn(filter) {
  const [row] = await TimeLog.aggregate([{ $match: filter }, { $group: { _id: null, minutes: { $sum: '$minutes' } } }]);
  return row?.minutes ?? 0;
}
const inHours = (value) => `${Math.floor(value / 60)}h${value % 60 ? ` ${value % 60}m` : ''}`;

router.delete('/projects/:id', validate({ params: idParams }), async (req, res) => {
  await requireManager(req);
  const project = await TimeProject.findById(req.valid.params.id);
  if (!project) throw notFound('That project no longer exists.');
  const logged = await hoursOn({ project: project._id });
  if (logged) throw conflict(`${project.name} has ${inHours(logged)} logged, so it cannot be deleted. Archive it instead.`);
  if (await TimeTimer.exists({ project: project._id }))
    throw conflict(`Someone's timer is running on ${project.name}. Try again once it stops.`);
  await TimeJob.deleteMany({ project: project._id });
  await project.deleteOne();
  res.status(204).end();
});

router.delete('/jobs/:id', validate({ params: idParams }), async (req, res) => {
  await requireManager(req);
  const job = await TimeJob.findById(req.valid.params.id);
  if (!job) throw notFound('That job no longer exists.');
  const logged = await hoursOn({ job: job._id });
  if (logged) throw conflict(`${job.name} has ${inHours(logged)} logged, so it cannot be deleted. Archive it instead.`);
  if (await TimeTimer.exists({ job: job._id })) throw conflict(`Someone's timer is running on ${job.name}. Try again once it stops.`);
  await job.deleteOne();
  res.status(204).end();
});

// ----- Days and logs ---------------------------------------------------------

// Each day from `from` to `to` with what makes it different for someone: the
// weekly off, a public holiday, or their approved leave (full or a half).
async function dayInfo(user, from, to) {
  const start = parseDay(from);
  const end = parseDay(to);
  const [holidays, leaves] = await Promise.all([
    Holiday.find({ date: { $gte: start, $lte: end }, restricted: { $ne: true } }).select('name date'),
    Leave.find({ user: user._id ?? user.id, status: 'approved', from: { $lte: end }, to: { $gte: start } })
      .select('from to session halfDays leaveType')
      .populate('leaveType', 'name'),
  ]);
  const holidayOn = new Map(holidays.map((holiday) => [toDayString(holiday.date), holiday.name]));
  const leaveOn = new Map();
  for (const leave of leaves) {
    const halves = new Map((leave.halfDays ?? []).map((half) => [toDayString(half.date), half.session]));
    for (let cursor = new Date(leave.from); cursor <= leave.to; cursor = addDays(cursor, 1)) {
      const date = toDayString(cursor);
      const part = leave.session !== 'full' ? leave.session : (halves.get(date) ?? 'full');
      leaveOn.set(date, { part, type: leave.leaveType?.name ?? 'Leave' });
    }
  }
  const days = [];
  for (let cursor = start; cursor <= end; cursor = addDays(cursor, 1)) {
    const date = toDayString(cursor);
    const weekend = isWeekend(cursor);
    const holiday = holidayOn.get(date) ?? null;
    days.push({
      date,
      weekday: WEEKDAYS[cursor.getUTCDay()],
      weekend,
      holiday,
      // Leave only matters on a working day.
      leave: weekend || holiday ? null : (leaveOn.get(date) ?? null),
    });
  }
  return days;
}

const logJson = (log) => {
  const json = log.toJSON();
  if (log.populated?.('project')) json.project = { id: log.project.id, name: log.project.name };
  if (log.populated?.('job')) json.job = { id: log.job.id, name: log.job.name };
  return json;
};

// Whose logs the viewer may read: their own, or someone whose timesheets
// they decide.
async function personFor(viewer, userId) {
  if (!userId || userId === id(viewer)) return viewer;
  const person = await User.findById(userId).select('name role department employeeId designation');
  if (!person || !(await canReview(viewer, person))) throw forbidden('You can only see the time of people whose timesheets you approve.');
  return person;
}

// A run of days of someone's time logs (a week, by default), with the days,
// their timesheets and their running timer.
router.get('/logs', validate({ query: range.and(z.object({ user: objectId.optional() })) }), async (req, res) => {
  const { from, to, user } = req.valid.query;
  const person = await personFor(req.user, user);
  const [logs, days, sheets, timer] = await Promise.all([
    TimeLog.find({ user: person._id, date: { $gte: parseDay(from), $lte: parseDay(to) } })
      .sort({ date: 1, createdAt: 1 })
      .populate('project', 'name')
      .populate('job', 'name'),
    dayInfo(person, from, to),
    Timesheet.find({ user: person._id, from: { $lte: parseDay(to) }, to: { $gte: parseDay(from) } }).sort({ createdAt: -1 }),
    id(person) === id(req.user) ? TimeTimer.findOne({ user: person._id }).populate('project', 'name').populate('job', 'name') : null,
  ]);
  res.json({
    user: { id: id(person), name: person.name },
    from,
    to,
    today: today(),
    days,
    logs: logs.map(logJson),
    timesheets: sheets.map((sheet) => sheet.toJSON()),
    timer: timer ? timerJson(timer) : null,
  });
});

const clockTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use a time like 10:30');
const logRow = z.strictObject({
  project: objectId,
  job: objectId,
  workItem: text(200).optional(),
  billable: z.boolean().optional(),
  description: text(1000).optional(),
  minutes: minutes.optional(),
  // Or a start and end time, which give the minutes.
  startTime: clockTime.optional(),
  endTime: clockTime.optional(),
});
const minutesOfClock = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));

// A row's minutes: from its start and end time when it has them, else as given.
function withTimes(row) {
  if (row.startTime || row.endTime) {
    if (!row.startTime || !row.endTime) throw badRequest('Give both the start and the end time.');
    const spent = minutesOfClock(row.endTime) - minutesOfClock(row.startTime);
    if (spent < 1) throw badRequest('The end time must be after the start time.');
    return { ...row, minutes: spent };
  }
  if (!row.minutes) throw badRequest('Give the hours, or a start and end time.');
  return { ...row, startTime: '', endTime: '' };
}

// Checks a row's project and job can take the user's time on the date, and
// returns the job (whose billable is the row's default).
async function checkJob(user, date, row) {
  const job = await TimeJob.findById(row.job).populate('project', 'active');
  if (!job || id(job.project) !== row.project) throw badRequest('Pick a job of the project.');
  if (!job.project?.active || !jobOpenTo(job, user, date)) throw badRequest(`You cannot log time to ${job.name} on this day.`);
  return job;
}

// Logs can be for today or a day gone by, not a day to come, and not for a
// day already in a timesheet waiting for approval or approved.
async function checkDayOpen(user, date) {
  if (date > today()) throw badRequest('You can only log time for today or a day gone by.');
  const locked = await Timesheet.exists({
    user: user._id,
    status: { $in: ['pending', 'approved'] },
    from: { $lte: parseDay(date) },
    to: { $gte: parseDay(date) },
  });
  if (locked) throw conflict('This day is in a timesheet that is waiting for approval or approved. Withdraw it first to change it.');
}

async function checkDayTotal(user, date, adding, except = null) {
  const [row] = await TimeLog.aggregate([
    { $match: { user: user._id, date: parseDay(date), ...(except ? { _id: { $ne: except } } : {}) } },
    { $group: { _id: null, minutes: { $sum: '$minutes' } } },
  ]);
  if ((row?.minutes ?? 0) + adding > DAY_MINUTES) throw badRequest('That would be more than 24 hours on one day.');
}

// The day's logs, as the "Log time" form sends them: one or more rows.
router.post(
  '/logs',
  validate({ body: z.strictObject({ date: day, rows: z.array(logRow).min(1, 'Add a row').max(20, 'Add at most 20 rows') }) }),
  async (req, res) => {
    const { date } = req.valid.body;
    const rows = req.valid.body.rows.map(withTimes);
    await checkDayOpen(req.user, date);
    const jobs = [];
    for (const row of rows) jobs.push(await checkJob(req.user, date, row));
    await checkDayTotal(
      req.user,
      date,
      rows.reduce((sum, row) => sum + row.minutes, 0),
    );
    const created = await TimeLog.insertMany(
      rows.map((row, index) => ({
        ...row,
        billable: row.billable ?? jobs[index].billable,
        user: req.user._id,
        date: parseDay(date),
        source: 'manual',
      })),
    );
    res.status(201).json({ logs: created.map((log) => log.toJSON()) });
  },
);

async function ownOpenLog(req) {
  const log = await TimeLog.findById(req.valid.params.id);
  if (!log || id(log.user) !== id(req.user)) throw notFound('That time log no longer exists.');
  if (log.timesheet) throw conflict('This log is in a timesheet that is waiting for approval or approved, so it cannot change.');
  return log;
}

router.patch('/logs/:id', validate({ params: idParams, body: logRow.partial().extend({ date: day.optional() }) }), async (req, res) => {
  const log = await ownOpenLog(req);
  let body = req.valid.body;
  // New times give new minutes; new hours alone drop the old times.
  if (body.startTime || body.endTime) body = withTimes(body);
  else if (body.minutes) body = { ...body, startTime: '', endTime: '' };
  const date = body.date ?? toDayString(log.date);
  await checkDayOpen(req.user, date);
  if (body.project || body.job || body.date) {
    await checkJob(req.user, date, { project: body.project ?? id(log.project), job: body.job ?? id(log.job) });
  }
  await checkDayTotal(req.user, date, body.minutes ?? log.minutes, log._id);
  Object.assign(log, { ...body, date: parseDay(date) });
  await log.save();
  res.json({ log });
});

router.delete('/logs/:id', validate({ params: idParams }), async (req, res) => {
  const log = await ownOpenLog(req);
  await log.deleteOne();
  res.status(204).end();
});

// ----- Timer -----------------------------------------------------------------

function timerJson(timer) {
  const json = timer.toJSON();
  if (timer.populated?.('project')) json.project = { id: timer.project.id, name: timer.project.name };
  if (timer.populated?.('job')) json.job = { id: timer.job.id, name: timer.job.name };
  json.startedAt = timer.startedAt.toISOString();
  json.now = new Date().toISOString();
  return json;
}

router.post('/timer/start', validate({ body: logRow.omit({ minutes: true, startTime: true, endTime: true }) }), async (req, res) => {
  if (await TimeTimer.exists({ user: req.user._id })) throw conflict('Your timer is already running. Stop it first.');
  const job = await checkJob(req.user, today(), req.valid.body);
  await TimeTimer.create({
    ...req.valid.body,
    billable: req.valid.body.billable ?? job.billable,
    user: req.user._id,
    startedAt: new Date(),
  });
  const timer = await TimeTimer.findOne({ user: req.user._id }).populate('project', 'name').populate('job', 'name');
  res.status(201).json({ timer: timerJson(timer) });
});

// Stops the timer and logs its time on the day it started (a day can hold
// 24 hours at most). The note can still be changed as it stops.
router.post('/timer/stop', validate({ body: z.strictObject({ description: text(1000).optional() }) }), async (req, res) => {
  const timer = await TimeTimer.findOne({ user: req.user._id });
  if (!timer) throw notFound('Your timer is not running.');
  const date = todayString(env.TIMEZONE, timer.startedAt);
  const spent = Math.max(1, Math.min(DAY_MINUTES, Math.round((Date.now() - timer.startedAt.getTime()) / 60000)));
  await checkDayOpen(req.user, date);
  const [row] = await TimeLog.aggregate([
    { $match: { user: req.user._id, date: parseDay(date) } },
    { $group: { _id: null, minutes: { $sum: '$minutes' } } },
  ]);
  const room = DAY_MINUTES - (row?.minutes ?? 0);
  if (room < 1) throw badRequest('This day already has 24 hours logged.');
  const log = await TimeLog.create({
    user: req.user._id,
    date: parseDay(date),
    project: timer.project,
    job: timer.job,
    workItem: timer.workItem,
    billable: timer.billable,
    description: req.valid.body.description ?? timer.description,
    minutes: Math.min(spent, room),
    // The timer's own start and stop, when the time fits in the day as is.
    ...(spent <= room && clockOf(timer.startedAt) < clockOf(new Date()) && todayString(env.TIMEZONE) === date
      ? { startTime: clockOf(timer.startedAt), endTime: clockOf(new Date()) }
      : {}),
    source: 'timer',
  });
  await timer.deleteOne();
  res.json({ log });
});

router.delete('/timer', async (req, res) => {
  await TimeTimer.deleteOne({ user: req.user._id });
  res.status(204).end();
});

// ----- Timesheets ------------------------------------------------------------

const sheetJson = (sheet) => {
  const json = sheet.toJSON();
  if (sheet.populated?.('user') && sheet.user) {
    json.user = {
      id: sheet.user.id,
      name: sheet.user.name,
      employeeId: sheet.user.employeeId ?? '',
      designation: sheet.user.designation ?? '',
      department: departmentOf(sheet.user),
    };
  }
  if (sheet.populated?.('reviewedBy') && sheet.reviewedBy) json.reviewedBy = { id: sheet.reviewedBy.id, name: sheet.reviewedBy.name };
  return json;
};

const range2 = (sheet) => (sheet.from === sheet.to ? sheet.from : `${sheet.from} to ${sheet.to}`);
const hours = (value) => {
  const h = Math.floor(value / 60);
  const m = value % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
};

// Sends the user's logs from `from` to `to` that are not yet in a timesheet.
router.post('/timesheets', validate({ body: range }), async (req, res) => {
  const { from, to } = req.valid.body;
  if (from > today()) throw badRequest('A timesheet cannot start on a day to come.');
  const start = parseDay(from);
  const end = parseDay(to);
  const overlap = await Timesheet.exists({
    user: req.user._id,
    status: { $in: ['pending', 'approved'] },
    from: { $lte: end },
    to: { $gte: start },
  });
  if (overlap) throw conflict('Some of these days are already in a timesheet that is waiting or approved.');
  const logs = await TimeLog.find({ user: req.user._id, timesheet: null, date: { $gte: start, $lte: end } });
  if (!logs.length) throw badRequest('There is no time logged on these days to send.');
  const sheet = await Timesheet.create({
    user: req.user._id,
    from: start,
    to: end,
    minutes: logs.reduce((sum, log) => sum + log.minutes, 0),
    billableMinutes: logs.filter((log) => log.billable).reduce((sum, log) => sum + log.minutes, 0),
    logCount: logs.length,
  });
  await TimeLog.updateMany({ _id: { $in: logs.map((log) => log._id) } }, { timesheet: sheet._id });
  const reviewers = await reviewersFor(req.user);
  await notifyUsers(req.user.hidden ? [] : reviewers.map((person) => person.id), {
    kind: 'request',
    title: `${req.user.name} sent a timesheet for approval`,
    body: `${hours(sheet.minutes)}, ${range2(sheet.toJSON())}`,
    link: '/time/approvals',
  });
  broadcastChange();
  res.status(201).json({ timesheet: sheet.toJSON(), reviewers: reviewers.map((person) => ({ id: person.id, name: person.name })) });
});

// Takes back a timesheet still waiting, so its logs can change again.
router.post('/timesheets/:id/withdraw', validate({ params: idParams }), async (req, res) => {
  const sheet = await Timesheet.findById(req.valid.params.id);
  if (!sheet || id(sheet.user) !== id(req.user)) throw notFound('That timesheet no longer exists.');
  if (sheet.status !== 'pending') throw conflict('Only a timesheet waiting for approval can be withdrawn.');
  await TimeLog.updateMany({ timesheet: sheet._id }, { timesheet: null });
  await sheet.deleteOne();
  broadcastChange();
  res.status(204).end();
});

// The viewer's own timesheets, or (scope=review) the ones they decide.
router.get(
  '/timesheets',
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
      const sheets = await Timesheet.find({ ...filter, user: req.user._id })
        .sort({ from: -1 })
        .limit(100)
        .populate('reviewedBy', 'name');
      return res.json({ items: sheets.map(sheetJson) });
    }
    if (!(await canManage(req.user)) && req.user.role !== 'owner') return res.json({ items: [] });
    const sheets = await Timesheet.find({ ...filter, user: { $ne: req.user._id } })
      .sort({ from: -1 })
      .limit(500)
      .populate('user', 'name employeeId designation department role')
      .populate('reviewedBy', 'name');
    const items = [];
    for (const sheet of sheets) {
      if (sheet.user && (await canReview(req.user, sheet.user))) items.push(sheetJson(sheet));
    }
    // Waiting ones first, then the newest.
    items.sort((a, b) => Number(b.status === 'pending') - Number(a.status === 'pending') || (a.from < b.from ? 1 : -1));
    return res.json({ items });
  },
);

async function sheetFor(req) {
  const sheet = await Timesheet.findById(req.valid.params.id)
    .populate('user', 'name employeeId designation department role')
    .populate('reviewedBy', 'name');
  if (!sheet || !sheet.user) throw notFound('That timesheet no longer exists.');
  const mine = id(sheet.user) === id(req.user);
  if (!mine && !(await canReview(req.user, sheet.user))) throw forbidden('You cannot see this timesheet.');
  return { sheet, mine };
}

// A timesheet with its logs and days, to look at before deciding.
router.get('/timesheets/:id', validate({ params: idParams }), async (req, res) => {
  const { sheet, mine } = await sheetFor(req);
  const from = toDayString(sheet.from);
  const to = toDayString(sheet.to);
  const logs = await TimeLog.find(
    sheet.status === 'rejected' ? { user: sheet.user._id, date: { $gte: sheet.from, $lte: sheet.to } } : { timesheet: sheet._id },
  )
    .sort({ date: 1, createdAt: 1 })
    .populate('project', 'name')
    .populate('job', 'name');
  res.json({
    timesheet: sheetJson(sheet),
    canDecide: !mine && sheet.status === 'pending',
    days: await dayInfo(sheet.user, from, to),
    logs: logs.map(logJson),
  });
});

router.post(
  '/timesheets/:id/review',
  validate({
    params: idParams,
    body: z
      .strictObject({ decision: z.enum(['approved', 'rejected']), note: text(500).optional() })
      .refine((body) => body.decision === 'approved' || body.note, { message: 'Say why it is rejected', path: ['note'] }),
  }),
  async (req, res) => {
    const { sheet, mine } = await sheetFor(req);
    if (mine) throw forbidden('You cannot approve your own timesheet.');
    if (sheet.status !== 'pending') throw conflict('This timesheet was already decided.');
    sheet.status = req.valid.body.decision;
    sheet.note = req.valid.body.note ?? '';
    sheet.reviewedBy = req.user._id;
    sheet.reviewedAt = new Date();
    await sheet.save();
    // A rejected timesheet lets its logs go, to be fixed and sent again.
    if (sheet.status === 'rejected') await TimeLog.updateMany({ timesheet: sheet._id }, { timesheet: null });
    const json = sheetJson(sheet);
    await notifyUsers([sheet.user.id], {
      kind: 'decision',
      title: `${req.user.name} ${sheet.status} your timesheet`,
      body: `${hours(sheet.minutes)}, ${range2(json)}${sheet.note ? ` - ${sheet.note}` : ''}`,
      link: '/time/timesheets',
    });
    broadcastChange();
    res.json({ timesheet: { ...json, reviewedBy: { id: id(req.user), name: req.user.name } } });
  },
);

// ----- Reports ---------------------------------------------------------------

const reportQuery = range.and(
  z.object({
    groupBy: z.enum(['project', 'job', 'person', 'billable', 'date']).default('project'),
    project: objectId.optional(),
    user: objectId.optional(),
    status: z.enum(['all', 'approved']).default('all'),
  }),
);

// The people a report may cover: everyone the viewer looks after (a manager
// or HR the whole company, an assistant manager their departments), or just
// themselves.
async function reportPeople(viewer) {
  if (!(await canManage(viewer))) return [viewer._id];
  const scope = await scopeOf(viewer);
  const people = await User.find({ ...notHidden, ...peopleIn(scope) })
    .collation(CASE_INSENSITIVE)
    .select('_id');
  return [...new Set([...people.map((person) => id(person)), id(viewer)])].map((value) => new mongoose.Types.ObjectId(value));
}

async function reportLogs(req) {
  const { from, to, project, user, status } = req.valid.query;
  const people = await reportPeople(req.user);
  if (user && !people.some((person) => id(person) === user)) throw forbidden('That person is not in your report.');
  const filter = {
    user: user ? new mongoose.Types.ObjectId(user) : { $in: people },
    date: { $gte: parseDay(from), $lte: parseDay(to) },
    ...(project ? { project: new mongoose.Types.ObjectId(project) } : {}),
  };
  if (status === 'approved') {
    const approved = await Timesheet.find({
      status: 'approved',
      user: filter.user,
      from: { $lte: parseDay(to) },
      to: { $gte: parseDay(from) },
    }).select('_id');
    filter.timesheet = { $in: approved.map((sheet) => sheet._id) };
  }
  const logs = await TimeLog.find(filter)
    .sort({ date: 1, createdAt: 1 })
    .populate('project', 'name client')
    .populate('job', 'name estimatedHours')
    .populate('user', 'name employeeId department')
    .populate('timesheet', 'status');
  return logs;
}

function groupLogs(logs, groupBy) {
  const keyOf = {
    project: (log) => [id(log.project), log.project?.name ?? 'Removed project'],
    job: (log) => [id(log.job), `${log.job?.name ?? 'Removed job'}`, log.project?.name ?? ''],
    person: (log) => [id(log.user), log.user?.name ?? 'Former member', log.user?.employeeId ?? ''],
    billable: (log) => [log.billable ? 'billable' : 'non-billable', log.billable ? 'Billable' : 'Non-billable'],
    date: (log) => [toDayString(log.date), toDayString(log.date)],
  }[groupBy];
  const groups = new Map();
  for (const log of logs) {
    const [key, label, sub = ''] = keyOf(log);
    const group = groups.get(key) ?? { key, label, sub, minutes: 0, billableMinutes: 0, logs: 0, people: new Set(), estimatedHours: 0 };
    group.minutes += log.minutes;
    if (log.billable) group.billableMinutes += log.minutes;
    group.logs += 1;
    group.people.add(id(log.user));
    if (groupBy === 'job') group.estimatedHours = log.job?.estimatedHours ?? 0;
    groups.set(key, group);
  }
  return [...groups.values()]
    .map((group) => ({ ...group, people: group.people.size }))
    .sort((a, b) => (groupBy === 'date' ? (a.key < b.key ? -1 : 1) : b.minutes - a.minutes || a.label.localeCompare(b.label)));
}

const statusOf = (log) => log.timesheet?.status ?? 'not sent';

router.get('/reports', validate({ query: reportQuery }), async (req, res) => {
  const logs = await reportLogs(req);
  const total = logs.reduce((sum, log) => sum + log.minutes, 0);
  const billable = logs.filter((log) => log.billable).reduce((sum, log) => sum + log.minutes, 0);
  const people = new Set(logs.map((log) => id(log.user))).size;
  res.json({
    canSeeOthers: await canManage(req.user),
    totals: { minutes: total, billableMinutes: billable, nonBillableMinutes: total - billable, logs: logs.length, people },
    groups: groupLogs(logs, req.valid.query.groupBy),
  });
});

// The people the viewer can pick in a report.
router.get('/reports/people', async (req, res) => {
  if (!(await canManage(req.user))) return res.json({ items: [{ id: id(req.user), name: req.user.name }] });
  const scope = await scopeOf(req.user);
  const people = await User.find({ ...notHidden, isActive: true, ...peopleIn(scope) })
    .collation(CASE_INSENSITIVE)
    .sort({ name: 1 })
    .select('name employeeId department');
  return res.json({
    items: people.map((person) => ({
      id: person.id,
      name: person.name,
      employeeId: person.employeeId ?? '',
      department: departmentOf(person),
    })),
  });
});

const decimalHours = (value) => Math.round((value / 60) * 100) / 100;

router.get('/reports.xlsx', validate({ query: reportQuery }), async (req, res) => {
  const { from, to, groupBy } = req.valid.query;
  const logs = await reportLogs(req);
  const workbook = new ExcelJS.Workbook();
  const font = { name: 'Arial', size: 10 };
  const header = (ws, titles, widths) => {
    ws.addRow(titles);
    titles.forEach((_title, index) => {
      ws.getColumn(index + 1).width = widths[index];
      const cell = ws.getCell(1, index + 1);
      cell.font = { ...font, bold: true };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9EAD3' } };
    });
    ws.views = [{ state: 'frozen', ySplit: 1 }];
  };

  const summary = workbook.addWorksheet('Summary');
  const label = { project: 'Project', job: 'Job', person: 'Employee', billable: 'Billing', date: 'Date' }[groupBy];
  header(
    summary,
    [
      label,
      groupBy === 'job' ? 'Project' : groupBy === 'person' ? 'Employee ID' : '',
      'Hours',
      'Billable hours',
      'Non-billable hours',
      'Logs',
      'People',
    ],
    [32, 18, 10, 14, 18, 8, 8],
  );
  for (const group of groupLogs(logs, groupBy)) {
    summary.addRow([
      group.label,
      group.sub,
      decimalHours(group.minutes),
      decimalHours(group.billableMinutes),
      decimalHours(group.minutes - group.billableMinutes),
      group.logs,
      group.people,
    ]);
  }
  const total = logs.reduce((sum, log) => sum + log.minutes, 0);
  const billable = logs.filter((log) => log.billable).reduce((sum, log) => sum + log.minutes, 0);
  const totalRow = summary.addRow([
    'Total',
    '',
    decimalHours(total),
    decimalHours(billable),
    decimalHours(total - billable),
    logs.length,
    new Set(logs.map((log) => id(log.user))).size,
  ]);
  totalRow.font = { ...font, bold: true };

  const detail = workbook.addWorksheet('Time logs');
  header(
    detail,
    ['Date', 'Employee', 'Employee ID', 'Department', 'Project', 'Job', 'Work item', 'Description', 'Billable', 'Hours', 'Timesheet'],
    [12, 22, 12, 22, 24, 24, 24, 40, 10, 8, 12],
  );
  for (const log of logs) {
    detail.addRow([
      toDayString(log.date),
      log.user?.name ?? '',
      log.user?.employeeId ?? '',
      log.user ? departmentOf(log.user) : '',
      log.project?.name ?? '',
      log.job?.name ?? '',
      log.workItem,
      log.description,
      log.billable ? 'Billable' : 'Non-billable',
      decimalHours(log.minutes),
      statusOf(log),
    ]);
  }
  for (const ws of [summary, detail]) {
    ws.eachRow((row, number) => {
      if (number > 1) row.eachCell((cell) => (cell.font = { ...font, bold: cell.font?.bold }));
    });
  }
  res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.set('Content-Disposition', `attachment; filename="Time-report-${from}-to-${to}.xlsx"`);
  res.send(Buffer.from(await workbook.xlsx.writeBuffer()));
});

export default router;
