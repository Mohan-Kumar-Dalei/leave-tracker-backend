import { Router } from 'express';
import { z } from 'zod';
import env from '../config/env.js';
import { requireAdmin, requireOrganiser } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import Department from '../models/Department.js';
import Holiday from '../models/Holiday.js';
import Leave, { ACTIVE_STATUSES } from '../models/Leave.js';
import LeaveType from '../models/LeaveType.js';
import { monthRange, parseDay, todayString, yearRange } from '../utils/dates.js';
import { departmentOf, isStaff, leaveOwnersIn, scopeOf } from '../services/scope.js';
import { currentWeather } from '../services/weather.js';
import { conflict, forbidden, notFound } from '../utils/http.js';
import { day, idParams, year } from '../utils/schemas.js';

const router = Router();

// Leave types and the holiday list are the same for the whole company:
// everyone reads them, any admin (a manager or an assistant manager) and HR
// can add to them, and only managers and HR change or remove what is there.

const leaveTypeBody = {
  name: z.string().trim().min(2).max(60),
  code: z
    .string()
    .trim()
    .min(2)
    .max(10)
    .regex(/^[A-Za-z0-9]+$/, 'Use letters and numbers only'),
  description: z.string().trim().max(240).optional(),
  annualQuota: z.coerce.number().min(0).max(365),
  tracksBalance: z.boolean().optional(),
  restrictedHolidayOnly: z.boolean().optional(),
  order: z.coerce.number().int().min(0).max(1000).optional(),
  isActive: z.boolean().optional(),
};

router.get('/leave-types', async (req, res) => {
  const filter = isStaff(req.user) ? {} : { isActive: true };
  const items = await LeaveType.find(filter).sort({ order: 1, name: 1 });
  res.json({ items });
});

router.post('/leave-types', requireAdmin, validate({ body: z.strictObject(leaveTypeBody) }), async (req, res) => {
  const fields = { ...req.valid.body, code: req.valid.body.code.toUpperCase() };
  if (await LeaveType.exists({ code: fields.code })) {
    throw conflict('A leave type with that code already exists.');
  }
  // A new type goes after the ones already listed.
  if (fields.order === undefined) {
    const last = await LeaveType.findOne().sort({ order: -1 }).select('order');
    fields.order = (last?.order ?? 0) + 1;
  }
  const leaveType = await LeaveType.create(fields);
  res.status(201).json({ leaveType });
});

router.patch(
  '/leave-types/:id',
  requireOrganiser,
  validate({ params: idParams, body: z.strictObject(leaveTypeBody).partial() }),
  async (req, res) => {
    const leaveType = await LeaveType.findByIdAndUpdate(req.valid.params.id, req.valid.body, {
      returnDocument: 'after',
      runValidators: true,
    });
    if (!leaveType) throw notFound('That leave type was not found.');
    res.json({ leaveType });
  },
);

const holidayBody = {
  name: z.string().trim().min(2).max(80),
  date: day,
  restricted: z.boolean().optional(),
  note: z.string().trim().max(200).optional(),
};

router.get('/holidays', validate({ query: z.object({ year: year.optional() }) }), async (req, res) => {
  const selectedYear = req.valid.query.year ?? Number(todayString(env.TIMEZONE).slice(0, 4));
  const { start, end } = yearRange(selectedYear);
  const items = await Holiday.find({ date: { $gte: start, $lte: end } }).sort({ date: 1 });
  res.json({ items, year: selectedYear });
});

router.post('/holidays', requireAdmin, validate({ body: z.strictObject(holidayBody) }), async (req, res) => {
  const { date, ...rest } = req.valid.body;
  const holiday = await Holiday.create({ ...rest, date: parseDay(date) });
  res.status(201).json({ holiday });
});

router.patch(
  '/holidays/:id',
  requireOrganiser,
  validate({ params: idParams, body: z.strictObject(holidayBody).partial() }),
  async (req, res) => {
    const { date, ...rest } = req.valid.body;
    const update = date ? { ...rest, date: parseDay(date) } : rest;
    const holiday = await Holiday.findByIdAndUpdate(req.valid.params.id, update, {
      returnDocument: 'after',
      runValidators: true,
    });
    if (!holiday) throw notFound('That holiday was not found.');
    res.json({ holiday });
  },
);

router.delete('/holidays/:id', requireOrganiser, validate({ params: idParams }), async (req, res) => {
  const linked = await Leave.exists({ holiday: req.valid.params.id, status: { $in: ACTIVE_STATUSES } });
  if (linked) throw conflict('Someone has availed this holiday. Cancel that leave first.');

  const holiday = await Holiday.findByIdAndDelete(req.valid.params.id);
  if (!holiday) throw notFound('That holiday was not found.');
  res.status(204).end();
});

// The departments someone may pick on the team calendar: every department for
// a manager over the whole company (or HR), the ones they run for anyone
// running more than one, and none to pick from for everyone else.
async function calendarDepartments(scope) {
  if (scope) return scope.length > 1 ? [...scope].sort((a, b) => a.localeCompare(b)) : [];
  const names = (await Department.find({}).select('name')).map((department) => department.name);
  const all = new Map([...names, env.DEFAULT_DEPARTMENT].filter(Boolean).map((name) => [name.toLowerCase(), name]));
  return [...all.values()].sort((a, b) => a.localeCompare(b));
}

// Open to everyone so people can check who is away before applying. Only the
// fields listed here leave the server: colleagues see a name and dates, never a
// reason, and only an admin sees the leave type. Someone over several
// departments (a manager) may look at one of them with `department`.
router.get(
  '/team-calendar',
  validate({
    query: z.object({
      month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
      department: z.string().trim().max(60).optional(),
    }),
  }),
  async (req, res) => {
    const [yearPart, monthPart] = req.valid.query.month.split('-').map(Number);
    const { start, end } = monthRange(yearPart, monthPart - 1);
    const isAdmin = isStaff(req.user);
    // Each department sees its own people's leave; HR sees everyone's.
    const scope = await scopeOf(req.user);
    const departments = await calendarDepartments(scope);
    let shown = scope;
    if (req.valid.query.department) {
      const picked = departments.find((name) => name.toLowerCase() === req.valid.query.department.toLowerCase());
      if (!picked) throw forbidden('You can only see the calendar of a department you run.');
      shown = [picked];
    }
    const owners = await leaveOwnersIn(shown);

    const [leaves, holidays] = await Promise.all([
      Leave.find({ status: { $in: ACTIVE_STATUSES }, user: owners, from: { $lte: end }, to: { $gte: start } })
        .populate('user', 'name department')
        .populate('leaveType', 'name')
        .sort({ from: 1 }),
      Holiday.find({ date: { $gte: start, $lte: end } }),
    ]);

    res.json({
      today: todayString(env.TIMEZONE),
      weekendDays: env.weekendDays,
      holidays,
      departments,
      leaves: leaves.map((leave) => {
        const { id, from, to, session, halfDays, days, status } = leave.toJSON();
        return {
          id,
          name: leave.user?.name,
          from,
          to,
          session,
          // The half days inside a longer leave, so each day says which half.
          ...(halfDays?.length ? { halfDays } : {}),
          days,
          status,
          ...(isAdmin ? { leaveType: leave.leaveType?.name } : {}),
          // Whose department, for someone looking at more than one.
          ...(departments.length ? { department: departmentOf(leave.user) } : {}),
        };
      }),
    });
  },
);

// The weather for the sky on the dashboard: at the office, or where the
// person is when they chose to share their location.
router.get(
  '/weather',
  validate({
    query: z.object({ lat: z.coerce.number().min(-90).max(90).optional(), lon: z.coerce.number().min(-180).max(180).optional() }),
  }),
  async (req, res) => {
    const { lat, lon } = req.valid.query;
    res.json(await currentWeather({ latitude: lat, longitude: lon }));
  },
);

export default router;
