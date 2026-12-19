import { Router } from 'express';
import { z } from 'zod';
import env from '../config/env.js';
import { workMailLimiter } from '../middleware/security.js';
import { validate } from '../middleware/validate.js';
import Department from '../models/Department.js';
import Holiday from '../models/Holiday.js';
import Leave from '../models/Leave.js';
import User from '../models/User.js';
import WorkComment from '../models/WorkComment.js';
import WorkDayNote from '../models/WorkDayNote.js';
import WorkEntry from '../models/WorkEntry.js';
import WorkMail from '../models/WorkMail.js';
import WorkType, { workTypeNamed, workTypes } from '../models/WorkType.js';
import { cleanAddresses } from '../services/contacts.js';
import { pushToUser } from '../services/events.js';
import { newMessageId, sendMail } from '../services/mail.js';
import { broadcastChange, notifyUsers } from '../services/notify.js';
import { CASE_INSENSITIVE } from '../services/departments.js';
import { departmentOf, rankOf, reviewersFor, setsWorkVisibility } from '../services/scope.js';
import { asText, fromColumns, isDone, workDetailsMail, workTable, workMessage, workSubject } from '../services/workMail.js';
import { csvFor, departmentsFor, plainEntry, sheetFor, teamFor, workbookFor } from '../services/workSheet.js';
import { badRequest, conflict, forbidden, notFound } from '../utils/http.js';
import { addDays, parseDay, toDayString, todayString } from '../utils/dates.js';
import { day, email, idParams, objectId } from '../utils/schemas.js';

const router = Router();

// The work tracker (see services/workSheet.js). Everyone in a department sees
// its sheet, as they did in Google Sheets. A team lead sets targets for the
// team; the assistant manager also for team leads, the manager also for the
// assistant managers. Each person fills in their own achieved work, for today
// or a day gone by; whoever sets their targets can correct it.

const monthParam = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use YYYY-MM');
const count = z.coerce
  .number()
  .min(0)
  .max(100000)
  .refine((value) => Number.isInteger(value * 2), 'Use whole numbers');
const task = z.string().trim().min(1, 'Name the work').max(60);

// Where the work is done: a sheet or admin page by name, and its link.
const sourceName = z.string().trim().max(80);
const sourceUrl = z
  .string()
  .trim()
  .max(500)
  .refine((value) => value === '' || /^https?:\/\/\S+$/i.test(value), 'Use a link that starts with http:// or https://');
// What came of the work: up to 20 lines of a label and a count.
const breakdown = z.array(z.strictObject({ label: z.string().trim().min(1, 'Name it, like Fixed').max(80), count })).max(20);

// The comment a day's counts become, in the shape the team writes them: each
// piece of work (the sheet it was done on) with how many were done, then what
// came of it, a rule under every line. Work done in two places is in one
// comment.
//
//   Sourcing Error Report:- 53
//   ----------------------------
//   Fixed :- 46
//   ----------------------------
const RULE = '-'.repeat(28);
// Each piece of work is headed by its kind of work as well, unless its own
// name already says it ("Sourcing and Feedback entity" for Sourcing), so a
// piece someone named on their own ("Can't Fix" for Broken RSS) still reads
// as "Broken RSS - Can't Fix" and not as one of the counts.
const headingOf = (entry) =>
  entry.category && !entry.task.toLowerCase().includes(entry.category.toLowerCase()) ? `${entry.category} - ${entry.task}` : entry.task;
// The day's custom comment ends it, once for all the work, comma separated:
//   Comment :- Site down, Feed moved
const dayCommentText = (entries, notes = [], counts = []) =>
  [
    ...entries.flatMap((entry) => {
      const done = entry.achieved ?? entry.breakdown.reduce((sum, line) => sum + line.count, 0);
      return [`${headingOf(entry)}:- ${done}`, ...entry.breakdown.map((line) => `${line.label} :- ${line.count}`)];
    }),
    ...counts.map((line) => `${line.label} :- ${line.count}`),
    ...(notes.length ? [`Comment :- ${notes.join(', ')}`] : []),
  ]
    .map((line) => `${line}\n${RULE}`)
    .join('\n');

// Writes, rewrites or removes the comment made from a person's counts on a
// day, from all their work that day that has counts.
async function writeDayComment(user, date, author) {
  const [entries, dayNote] = await Promise.all([
    WorkEntry.find({ user, date, 'breakdown.0': { $exists: true } }).sort({ createdAt: 1, _id: 1 }),
    WorkDayNote.findOne({ user, date }),
  ]);
  const notes = dayNote?.notes ?? [];
  const counts = dayNote?.counts ?? [];
  // The older kind, one comment for each piece of work, gives way to this one.
  await WorkComment.deleteMany({ user, date, entry: { $ne: null } });
  const existing = await WorkComment.findOne({ user, date, fromCounts: true });
  if (!entries.length && !notes.length && !counts.length) {
    if (existing) await existing.deleteOne();
    return;
  }
  const text = dayCommentText(entries, notes, counts);
  if (!existing) {
    await WorkComment.create({ user, date, author, text, fromCounts: true });
  } else if (existing.text !== text) {
    existing.text = text;
    existing.editedAt = new Date();
    await existing.save();
  }
}

const sheetQuery = z.object({ month: monthParam.optional(), department: z.string().trim().max(60).optional() });

async function pickDepartment(user, asked, known = null) {
  const allowed = known ?? (await departmentsFor(user));
  if (!allowed.length) throw forbidden('No department has shared its work with you. Each one keeps it private for now.');
  if (!asked) return allowed.find((name) => name.toLowerCase() === departmentOf(user).toLowerCase()) ?? allowed[0];
  const match = allowed.find((name) => name.toLowerCase() === asked.toLowerCase());
  if (!match) throw forbidden("You cannot open that department's work.");
  return match;
}

const thisMonth = () => todayString(env.TIMEZONE).slice(0, 7);

async function loadSheet(req) {
  const month = req.valid.query.month ?? thisMonth();
  const departments = await departmentsFor(req.user);
  const department = await pickDepartment(req.user, req.valid.query.department, departments);
  const [sheet, visibility] = await Promise.all([sheetFor(req.user, { department, month }), visibilityOf(req.user, department)]);
  return { ...sheet, departments, visibility };
}

// Whether a department's work is private, and whether the viewer may change it.
async function visibilityOf(user, name) {
  const department = await Department.findOne({ name }).collation(CASE_INSENSITIVE).select('name admins workPrivate');
  return { private: Boolean(department?.workPrivate), canChange: Boolean(department) && (await setsWorkVisibility(user, department)) };
}

// Makes a department's work private (only its own people see it) or shared
// (HR and the managers see it too). Its assistant manager only.
router.patch(
  '/visibility',
  validate({ body: z.strictObject({ department: z.string().trim().max(60).optional(), private: z.boolean() }) }),
  async (req, res) => {
    const name = await pickDepartment(req.user, req.valid.body.department);
    const department = await Department.findOne({ name }).collation(CASE_INSENSITIVE);
    if (!department || !(await setsWorkVisibility(req.user, department))) {
      throw forbidden('Only the assistant manager can make the work private or shared.');
    }
    department.workPrivate = req.valid.body.private;
    await department.save();
    broadcastChange();
    res.json({ visibility: { private: department.workPrivate, canChange: true } });
  },
);

// Every department whose work the viewer may open (HR, a manager, or an
// assistant manager over several): how many people each has, the month's target and what is
// done so far (days gone by, and today once filled in), as the sheet counts.
router.get('/departments', validate({ query: z.object({ month: monthParam.optional() }) }), async (req, res) => {
  const month = req.valid.query.month ?? thisMonth();
  const today = todayString(env.TIMEZONE);
  const names = await departmentsFor(req.user);
  const departments = await Department.find({ name: { $in: names } })
    .collation(CASE_INSENSITIVE)
    .sort({ name: 1 })
    .select('name');
  const items = await Promise.all(
    departments.map(async (department) => {
      const sheet = await sheetFor(req.user, { department: department.name, month });
      const counted = sheet.entries.filter((entry) => entry.date <= today);
      return {
        id: department.id,
        name: department.name,
        on: true,
        people: sheet.people.length,
        target: counted.reduce((sum, entry) => sum + (entry.target ?? 0), 0),
        achieved: counted.reduce((sum, entry) => sum + (entry.achieved ?? 0), 0),
      };
    }),
  );
  res.json({ month, items });
});

router.get('/sheet', validate({ query: sheetQuery }), async (req, res) => {
  res.json({ ...(await loadSheet(req)), today: todayString(env.TIMEZONE) });
});

router.get('/sheet.xlsx', validate({ query: sheetQuery }), async (req, res) => {
  const sheet = await loadSheet(req);
  const workbook = await workbookFor(sheet);
  const name = `Work-tracker-${sheet.department.replace(/[^A-Za-z0-9]+/g, '-')}-${sheet.month}.xlsx`;
  res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.set('Content-Disposition', `attachment; filename="${name}"`);
  res.send(Buffer.from(await workbook.xlsx.writeBuffer()));
});

// The same sheet as CSV, which opens anywhere (Excel, Google Sheets...).
router.get('/sheet.csv', validate({ query: sheetQuery }), async (req, res) => {
  const sheet = await loadSheet(req);
  const name = `Work-tracker-${sheet.department.replace(/[^A-Za-z0-9]+/g, '-')}-${sheet.month}.csv`;
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="${name}"`);
  res.send(await csvFor(sheet));
});

// The kinds of work, each department its own. Anyone in it reads them; its
// assistant manager or a manager adds and removes them (work already given
// keeps its kind's name). `department` picks one for someone over several.
const departmentQuery = z.object({ department: z.string().trim().max(60).optional() });

router.get('/types', validate({ query: departmentQuery }), async (req, res) => {
  const department = await pickDepartment(req.user, req.valid.query.department);
  res.json({ department, items: await workTypes(department) });
});

async function assertManagesTypes(user) {
  if ((await rankOf(user)) < 1) throw forbidden('Only an assistant manager or manager changes the work types.');
}

router.post(
  '/types',
  validate({
    body: z.strictObject({ name: z.string().trim().min(2, 'Name the work').max(60), department: z.string().trim().max(60).optional() }),
  }),
  async (req, res) => {
    await assertManagesTypes(req.user);
    const department = await pickDepartment(req.user, req.valid.body.department);
    if (await workTypeNamed(department, req.valid.body.name)) throw conflict('That work type is already there.');
    const [last] = await WorkType.find({ department }).collation({ locale: 'en', strength: 2 }).sort({ order: -1 }).limit(1);
    const type = await WorkType.create({ department, name: req.valid.body.name, order: (last?.order ?? 0) + 1, createdBy: req.user._id });
    res.status(201).json({ type });
    broadcastChange();
  },
);

router.delete('/types/:id', validate({ params: idParams }), async (req, res) => {
  await assertManagesTypes(req.user);
  const type = await WorkType.findById(req.valid.params.id);
  if (!type) throw notFound('That work type was not found.');
  // Only a department one runs (pickDepartment says no otherwise).
  await pickDepartment(req.user, type.department);
  await type.deleteOne();
  res.status(204).end();
  broadcastChange();
});

// What can come of a kind of work (Fixed, Working fine...): a team lead,
// assistant manager or manager of its department keeps the list.
router.patch(
  '/types/:id',
  validate({
    params: idParams,
    body: z.strictObject({ outcomes: z.array(z.string().trim().min(1, 'Name it, like Fixed').max(40)).max(40) }),
  }),
  async (req, res) => {
    const type = await WorkType.findById(req.valid.params.id);
    if (!type) throw notFound('That work type was not found.');
    const department = await pickDepartment(req.user, type.department);
    if (!(await teamFor(req.user, department)).canLead)
      throw forbidden('Only a team lead, assistant manager or manager changes what can come of the work.');
    // Each once, in the order given, whatever the case.
    const seen = new Set();
    type.outcomes = req.valid.body.outcomes.filter((name) => {
      const key = name.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    await type.save();
    res.json({ type });
    broadcastChange();
  },
);

// The order of the people on the team sheet, set by the department's
// assistant manager or a manager: everyone in it, top to bottom.
router.put(
  '/order',
  validate({ body: z.strictObject({ department: z.string().trim().max(60).optional(), ids: z.array(objectId).min(1).max(500) }) }),
  async (req, res) => {
    await assertManagesTypes(req.user);
    const department = await pickDepartment(req.user, req.valid.body.department);
    const members = new Set((await teamFor(req.user, department)).people.map((person) => person.id));
    const ids = [...new Set(req.valid.body.ids)];
    if (ids.some((id) => !members.has(id))) throw badRequest('Everyone in the order must be in this department.');
    await User.bulkWrite(ids.map((id, index) => ({ updateOne: { filter: { _id: id }, update: { $set: { sheetOrder: index + 1 } } } })));
    res.json({ saved: ids.length });
    broadcastChange();
  },
);

// The work type a name stands for in a department, as it is written there.
async function typeNamed(name, department) {
  if (!name) return null;
  const type = await workTypeNamed(department, name);
  if (!type) throw badRequest(`"${name}" is not one of ${department}'s work types. An assistant manager can add it.`);
  return type.name;
}

// What the viewer may do for one person, worked out the same way the sheet does.
// `teams` keeps each department's people for the rest of one request, so
// setting work for many people loads them once, not once for each person.
async function rightsOver(viewer, personId, teams = new Map()) {
  const [record, allowed] = await Promise.all([User.findById(personId).select('department'), departmentsFor(viewer)]);
  const department = record && allowed.find((name) => name.toLowerCase() === departmentOf(record).toLowerCase());
  if (!department) throw notFound('That person was not found.');
  const key = department.toLowerCase();
  if (!teams.has(key)) teams.set(key, teamFor(viewer, department));
  const person = (await teams.get(key)).people.find((item) => item.id === personId);
  if (!person) throw notFound('That person was not found.');
  return { ...person, department };
}

// Work someone added for themselves: no target from anyone else.
const isOwn = (entry, id) => !entry.targetBy || String(entry.targetBy) === id;

const isSunday = (date) => parseDay(date).getUTCDay() === 0;

// What can be said about one piece of work on a day. `addBreakdown` is counts
// to add to what came of it so far (each save adds more).
const entryFields = {
  category: z.string().trim().max(60).optional(),
  task,
  target: count.optional(),
  achieved: count.nullable().optional(),
  overtime: count.optional(),
  sourceName: sourceName.optional(),
  sourceUrl: sourceUrl.optional(),
  breakdown: breakdown.optional(),
  addBreakdown: breakdown.optional(),
};

// Whose day it is and what the viewer may do there; not on a day off.
async function openDay(viewer, user, date) {
  if (isSunday(date)) throw badRequest('Sunday is off: there is no target to set or fill.');
  const [holiday, person] = await Promise.all([
    Holiday.findOne({ date: parseDay(date), restricted: { $ne: true } }).select('name'),
    rightsOver(viewer, user),
  ]);
  if (holiday) throw badRequest(`${holiday.name} is a holiday, the office is closed: there is no target to set or fill.`);
  return person;
}

// One piece of one person's work on one day, changed but not yet saved. A lead
// sets the target (and may correct the rest); the person fills in achieved, OT
// and what came of it, and may add work of their own.
async function changeEntry(viewer, person, date, fields) {
  const { task: work, target, achieved, overtime, addBreakdown: more, sourceName: where, sourceUrl: link } = fields;
  const user = person.id;
  let counts = fields.breakdown;
  const settingTarget = target !== undefined;
  const filling = achieved !== undefined || overtime !== undefined || counts !== undefined || more !== undefined;
  if (filling && !person.canFill) throw forbidden('You can only fill in your own work.');
  if (filling && date > todayString(env.TIMEZONE)) throw badRequest('Fill in what you achieved on the day or after it, not before.');
  if (more !== undefined && (await WorkDayNote.exists({ user, date: parseDay(date) }))) {
    throw conflict('The counts for this day come from your custom comment. Change them there.');
  }

  const kind = await typeNamed(fields.category, person.department);
  let entry = await WorkEntry.findOne({ user, date: parseDay(date), task: work });
  // Work with no target yet still counts (a target of 0 until a lead sets one).
  if (!entry) entry = new WorkEntry({ user, date: parseDay(date), task: work, category: kind ?? '' });
  // Added counts join what is there, label by label.
  if (more !== undefined) {
    const totals = new Map((entry.breakdown ?? []).map((line) => [line.label.toLowerCase(), { label: line.label, count: line.count }]));
    for (const line of more) {
      const key = line.label.trim().toLowerCase();
      const was = totals.get(key);
      totals.set(key, { label: was?.label ?? line.label.trim(), count: (was?.count ?? 0) + line.count });
    }
    counts = [...totals.values()];
  }
  // A lead sets targets. Someone may also add work of their own with their
  // own target; work a lead assigned stays as the lead set it.
  const ownWork = user === viewer.id && isOwn(entry, viewer.id);
  if (settingTarget && !person.canLead && !ownWork) {
    throw forbidden('Only a team lead or someone above this person sets their target.');
  }
  if (person.canLead || ownWork) {
    entry.task = work;
    if (kind) entry.category = kind;
  }
  if (settingTarget) {
    entry.target = target;
    entry.targetBy = viewer._id;
  }
  // Where to do it is the lead's to say (or the person's, for their own work).
  if ((where !== undefined || link !== undefined) && !person.canLead && !ownWork) {
    throw forbidden('Only a team lead or someone above this person says where the work is done.');
  }
  if (where !== undefined) entry.sourceName = where;
  if (link !== undefined) entry.sourceUrl = link;
  if (achieved !== undefined) entry.achieved = achieved;
  if (overtime !== undefined) entry.overtime = overtime;
  if (counts !== undefined) entry.breakdown = counts.filter((line) => line.count > 0 || line.label);
  if (filling) entry.filledBy = viewer._id;
  // The day's counts become (or rewrite) the comment on the day.
  return { entry, recount: counts !== undefined || achieved !== undefined };
}

// Sets one piece of one person's work on one day.
router.put('/entries', validate({ body: z.strictObject({ user: objectId, date: day, ...entryFields }) }), async (req, res) => {
  const { user, date, ...fields } = req.valid.body;
  const person = await openDay(req.user, user, date);
  const { entry, recount } = await changeEntry(req.user, person, date, fields);
  await entry.save();
  if (recount) await writeDayComment(user, parseDay(date), req.user._id);
  res.json({ entry });
  broadcastChange();
});

const rowName = z.string().trim().min(1, 'Give every row a name').max(80);
const mailSheet = z.strictObject({
  works: z
    .array(
      z.strictObject({
        label: rowName,
        name: z.string().trim().min(1, 'Give every piece of work a name').max(120),
        rows: z.array(z.strictObject({ label: rowName, value: z.string().trim().max(300) })).max(40, 'Keep each piece of work to 40 rows'),
      }),
    )
    .min(1, 'Keep at least one piece of work in the table')
    .max(40),
  note: z.string().trim().max(2000).default(''),
});

// The same from a page opened before the works were put one under the other.
const mailTable = z
  .strictObject({
    label: z.string().trim().min(1, 'Give every row a name').max(80),
    columns: z.array(z.string().trim().min(1, 'Give every column a name').max(120)).min(1).max(12, 'Keep the table to 12 columns'),
    rows: z
      .array(
        z.strictObject({
          label: z.string().trim().min(1, 'Give every row a name').max(80),
          values: z.array(z.string().trim().max(300)).max(12),
        }),
      )
      .max(40, 'Keep the table to 40 rows'),
    note: z.string().trim().max(2000).default(''),
  })
  .refine((table) => table.rows.every((row) => row.values.length === table.columns.length), 'Every row needs a value for each column');

// The whole day in one save: every piece of work that changed, and, if asked,
// the "work details" mail made from the day as it is after the save. Nothing
// is saved unless all of it can be. The mail goes after the answer, so the app
// never waits on Gmail; a mail that fails is told in the bell and in the Mail tab.
router.put(
  '/day',
  workMailLimiter,
  validate({
    body: z.strictObject({
      user: objectId,
      date: day,
      entries: z.array(z.strictObject(entryFields)).max(40).default([]),
      mail: z
        .strictObject({
          to: z.array(email).min(1, 'Add at least one person in To').max(10, 'Send to at most 10 people'),
          cc: z.array(email).max(15, 'Copy at most 15 people').default([]),
          subject: z
            .string()
            .trim()
            .min(3, 'Write a subject')
            .max(150, 'Keep the subject under 150 characters')
            .regex(/^[^\r\n]+$/, 'Keep the subject on one line'),
          message: z.string().trim().min(2, 'Write a line for the mail').max(2000, 'Keep the mail under 2000 characters'),
          // The table as the person changed it for the mail. It changes the
          // mail only, never the work that is saved.
          sheet: mailSheet.optional(),
          table: mailTable.optional(),
        })
        .optional(),
    }),
  }),
  async (req, res) => {
    const { user, date, entries: changes, mail } = req.valid.body;
    const sheet = mail?.sheet ?? (mail?.table && fromColumns(mail.table));
    if (!changes.length && !mail) throw badRequest('There is nothing to save.');
    const on = { user, date: parseDay(date) };
    if (mail && user !== req.user.id) throw forbidden('You can only mail your own work.');
    if (mail && date > todayString(env.TIMEZONE)) throw badRequest('Mail the work on the day or after it, not before.');
    if (new Set(changes.map((one) => one.task.toLowerCase())).size !== changes.length) throw badRequest('Name each piece of work once.');

    const person = await openDay(req.user, user, date);
    const changed = await Promise.all(changes.map((fields) => changeEntry(req.user, person, date, fields)));

    const to = mail ? cleanAddresses(mail.to) : [];
    const cc = mail ? cleanAddresses(mail.cc, to) : [];
    let work = [];
    if (mail) {
      const now = new Map(changed.map(({ entry }) => [entry.id, entry]));
      // In the order the page shows them, the new ones last.
      const before = await WorkEntry.find(on).sort({ task: 1 });
      work = [...before.map((entry) => now.get(entry.id) ?? entry), ...changed.map(({ entry }) => entry).filter((entry) => entry.isNew)];
      if (!work.some(isDone)) throw badRequest('Fill in what you achieved first, then mail it.');
    }

    await Promise.all(changed.map(({ entry }) => entry.validate()));
    for (const { entry } of changed) await entry.save();
    if (changed.some(({ recount }) => recount)) await writeDayComment(user, on.date, req.user._id);

    let record = null;
    let earlier = null;
    let counted = {};
    if (mail) {
      const note = await WorkDayNote.findOne(on);
      counted = { entries: work, counts: note?.counts ?? [], notes: note?.notes ?? [] };
      earlier = await WorkMail.findOne({ ...on, status: 'sent' }).sort({ createdAt: 1 });
      const subject = earlier && !/^re:/i.test(mail.subject) ? `Re: ${mail.subject}` : mail.subject;
      record = await WorkMail.create({
        ...on,
        to,
        cc,
        subject,
        message: mail.message,
        sheet,
        made: asText(workTable(counted)),
        messageId: await newMessageId(req.user),
      });
    }
    res.json({ entries: changed.map(({ entry }) => plainEntry(entry)), mail: record });
    broadcastChange();
    if (!record) return;

    try {
      const sent = await sendMail({
        ...workDetailsMail({
          sender: req.user,
          day: date,
          ...counted,
          table: sheet,
          to,
          cc,
          subject: record.subject,
          message: record.message,
          inReplyTo: earlier?.messageId,
        }),
        messageId: record.messageId,
        // Told below, with the way back to the Mail tab.
        quiet: true,
      });
      record.status = sent ? 'sent' : 'failed';
    } catch (error) {
      console.error(`[mail] work details of ${date} could not be sent: ${error.message}`);
      record.status = 'failed';
    }
    await record.save().catch((error) => console.error(`[mail] could not note the work mail: ${error.message}`));
    if (record.status === 'failed') {
      await notifyUsers([req.user.id], {
        kind: 'gmail',
        title: 'Your work details mail did not go',
        body: 'Your work is saved. Open the Mail tab in the Work tracker and send it again.',
        link: '/work?tab=mail',
      }).catch(() => {});
    }
    pushToUser(req.user.id, 'leave-changed', {});
  },
);

// What the Mail tab starts from: the people the last mail went to
// (else whoever decides this person's leave), the usual words, and the mail
// already sent for this day, if any.
const SENDING_FOR = 5 * 60 * 1000;
router.get('/mail', validate({ query: z.object({ date: day }) }), async (req, res) => {
  const { date } = req.valid.query;
  const [last, sent] = await Promise.all([
    WorkMail.findOne({ user: req.user._id }).sort({ createdAt: -1 }),
    WorkMail.findOne({ user: req.user._id, date: parseDay(date) }).sort({ createdAt: -1 }),
  ]);
  const to = last?.to ?? (await reviewersFor(req.user)).map((person) => person.email);
  const greeting = last?.message
    ?.split('\n')[0]
    .trim()
    .match(/^(hi|hello|dear|respected|good)\b.{0,60}$/i)?.[0];
  // A restart in the middle of sending leaves it unsure: say it did not go.
  const stuck = sent?.status === 'sending' && Date.now() - sent.createdAt.getTime() > SENDING_FOR;
  res.json({
    to,
    cc: last?.cc ?? [],
    subject: workSubject(date),
    message: workMessage(date, date === todayString(env.TIMEZONE), greeting),
    sent: sent ? { ...sent.toJSON(), status: stuck ? 'failed' : sent.status } : null,
  });
});

// Removes many pieces of work at once (a person's month, or a whole piece
// of work for everyone), for a team lead, assistant manager or manager. Each
// must be work they may lead; the comments written from them go too.
router.post('/entries/remove', validate({ body: z.strictObject({ ids: z.array(objectId).min(1).max(3000) }) }), async (req, res) => {
  const entries = await WorkEntry.find({ _id: { $in: req.valid.body.ids } }).select('user date task');
  const rights = new Map();
  const teams = new Map();
  for (const entry of entries) {
    const key = String(entry.user);
    if (!rights.has(key)) rights.set(key, await rightsOver(req.user, key, teams));
    if (!rights.get(key).canLead) throw forbidden(`You cannot remove ${rights.get(key).name}'s work.`);
  }
  const ids = entries.map((entry) => entry._id);
  await WorkEntry.deleteMany({ _id: { $in: ids } });
  await WorkComment.deleteMany({ entry: { $in: ids } });
  // Each day touched gets its counts comment written again without them.
  const days = new Map(entries.map((entry) => [`${entry.user}|${entry.date.toISOString()}`, entry]));
  for (const entry of days.values()) await writeDayComment(entry.user, entry.date, req.user._id);
  res.json({ removed: ids.length });
  broadcastChange();
});

// Work a lead assigned is removed only by a lead (or someone above); work
// someone added for themselves, they may remove themselves.
router.delete('/entries/:id', validate({ params: idParams }), async (req, res) => {
  const entry = await WorkEntry.findById(req.valid.params.id);
  if (!entry) throw notFound('That work was not found.');
  const person = await rightsOver(req.user, String(entry.user));
  const ownWork = String(entry.user) === req.user.id && isOwn(entry, req.user.id);
  if (!person.canLead && !ownWork) throw forbidden('Work your team lead assigned can only be removed by them or your assistant manager.');
  await entry.deleteOne();
  await WorkComment.deleteMany({ entry: entry._id });
  await writeDayComment(entry.user, entry.date, req.user._id);
  res.status(204).end();
  broadcastChange();
});

// Comments on a day, like the ones people left on a cell in the Google Sheet
// (Ctrl+Alt+M): the person writes what they did, their team lead (or anyone
// above them) can answer. Whoever wrote a comment may remove it.
router.post(
  '/comments',
  validate({ body: z.strictObject({ user: objectId, date: day, text: z.string().trim().min(1, 'Write the comment.').max(4000) }) }),
  async (req, res) => {
    const { user, date, text } = req.valid.body;
    const person = await rightsOver(req.user, user);
    if (!person.canFill) throw forbidden('You can comment on your own work, or on the work of people you set targets for.');
    const comment = await WorkComment.create({ user, date: parseDay(date), author: req.user._id, text });
    res.status(201).json({ comment });
    broadcastChange();
  },
);

// The day's custom comment, for all of a person's work that day, in either
// of the team's two ways (line by line, or with commas):
//   Sourcing Error Report:- 50          a piece of work and what was achieved,
//   Fixed :- 38                         then its counts under it;
// or a name and its count at the end, comma separated:
//   Sourcing_Error_Report_Nov & Dec_2026 5, Highlighted Sourcing Issues 22
// Each "name number" is a count for the report. It counts under the piece
// of work it names (by its name or its sheet), else under the one named
// last; before any is named, under the day itself (All work in the report).
// Any other text is kept as notes. Empty takes it away (the counts stay).
const squash = (value) => value.toLowerCase().replace(/[^a-z0-9]+/g, '');
function readCustomComment(text, entries) {
  const pieces = new Map();
  const notes = [];
  const dayCounts = new Map();
  // A "name number" item names a piece of work when either holds the other
  // (by its name or its sheet's): "Sourcing_Error_Report_Nov & Dec_2026".
  const workIn = (name) => {
    const wanted = squash(name);
    if (wanted.length < 6) return null;
    return (
      entries.find((entry) =>
        [entry.task, headingOf(entry), entry.sourceName]
          .filter(Boolean)
          .map(squash)
          .some((one) => one.length >= 6 && (wanted.includes(one) || one.includes(wanted))),
      ) ?? null
    );
  };
  const add = (lines, label, value) => {
    if (label.length > 80) throw badRequest(`Keep "${label.slice(0, 20)}…" under 80 characters.`);
    const key = label.toLowerCase();
    lines.set(key, { label: lines.get(key)?.label ?? label, count: (lines.get(key)?.count ?? 0) + value });
  };
  const workNamed = (name) => {
    const wanted = squash(name);
    if (!wanted) return null;
    return (
      entries.find((entry) => [entry.task, headingOf(entry), `${entry.category} ${entry.task}`].some((one) => squash(one) === wanted)) ??
      entries.find((entry) => squash(entry.task).length >= 6 && wanted.endsWith(squash(entry.task))) ??
      null
    );
  };
  const pieceOf = (entry) => {
    if (!pieces.has(entry.id)) pieces.set(entry.id, { entry, achieved: undefined, lines: new Map() });
    return pieces.get(entry.id);
  };
  // With one piece of work that day, counts may come without its name.
  let current = entries.length === 1 ? entries[0] : null;
  for (const row of text.split(/\r?\n/)) {
    for (const part of row.split(',')) {
      let line = part.trim();
      if (!line || /^[-=_~.\s]+$/.test(line)) continue;
      const counted = line.match(/^(.+?)\s*:-?\s*(\d+(?:\.\d+)?)$/);
      const named = !counted && line.match(/^(.+?)\s+(\d+(?:\.\d+)?)$/);
      if (named) {
        const label = named[1].trim();
        const value = Number(named[2]);
        if (!Number.isInteger(value * 2) || value > 100000) throw badRequest(`Use a whole number for ${label}.`);
        const work = workIn(label);
        if (work) current = work;
        add(current ? pieceOf(current).lines : dayCounts, label, value);
        continue;
      }
      if (!counted) {
        line = line.replace(/^comment\s*:-?\s*/i, '').trim();
        if (!line) continue;
        if (line.length > 120) throw badRequest('Keep each note under 120 characters.');
        if (!notes.some((was) => was.toLowerCase() === line.toLowerCase())) notes.push(line);
        continue;
      }
      const label = counted[1].trim();
      const value = Number(counted[2]);
      if (!Number.isInteger(value * 2) || value > 100000) throw badRequest(`Use a whole number for ${label}.`);
      const work = workNamed(label);
      if (work) {
        current = work;
        pieceOf(work).achieved = value;
        continue;
      }
      if (!entries.length) throw badRequest('There is no work on this day to count.');
      if (!current)
        throw badRequest(`Start with the name of your work and what you did, like "${headingOf(entries[0])}:- 50", then its counts.`);
      add(pieceOf(current).lines, label, value);
    }
  }
  if (notes.length > 30) throw badRequest('Keep it to 30 notes.');
  if (dayCounts.size > 30) throw badRequest('Keep it to 30 counts.');
  return { pieces, notes, counts: [...dayCounts.values()] };
}

// How a custom comment would be read, without saving it: the counts under
// each piece of work, the day's own counts and the notes, for the popup to
// show as it is typed.
router.post(
  '/day-note/preview',
  validate({ body: z.strictObject({ user: objectId, date: day, text: z.string().trim().max(4000, 'Keep it under 4000 characters') }) }),
  async (req, res) => {
    const { user, date, text } = req.valid.body;
    const person = await rightsOver(req.user, user);
    if (!person.canFill) throw forbidden('You can comment on your own work, or on the work of people you set targets for.');
    const entries = await WorkEntry.find({ user, date: parseDay(date) }).sort({ createdAt: 1, _id: 1 });
    const { pieces, notes, counts } = readCustomComment(text, entries);
    res.json({
      pieces: [...pieces.values()].map(({ entry, achieved, lines }) => ({
        task: entry.task,
        heading: headingOf(entry),
        achieved: achieved ?? null,
        lines: [...lines.values()],
      })),
      counts,
      notes,
    });
  },
);

router.put(
  '/day-note',
  validate({ body: z.strictObject({ user: objectId, date: day, text: z.string().trim().max(4000, 'Keep it under 4000 characters') }) }),
  async (req, res) => {
    const { user, date, text } = req.valid.body;
    if (date > todayString(env.TIMEZONE)) throw badRequest('Write it on the day or after it, not before.');
    const person = await rightsOver(req.user, user);
    if (!person.canFill) throw forbidden('You can comment on your own work, or on the work of people you set targets for.');
    const entries = await WorkEntry.find({ user, date: parseDay(date) }).sort({ createdAt: 1, _id: 1 });
    const { pieces, notes, counts } = readCustomComment(text, entries);
    // Its counts become the work's counts (and the heading's number what was
    // achieved), so the report charts them under their kind of work.
    for (const { entry, achieved, lines } of pieces.values()) {
      entry.breakdown = [...lines.values()];
      if (achieved !== undefined) entry.achieved = achieved;
      entry.filledBy = req.user._id;
      await entry.save();
    }
    // A changed custom comment holds all the day's counts: work it no longer
    // names loses the counts it gave before.
    if (text && (await WorkDayNote.exists({ user, date: parseDay(date) }))) {
      for (const entry of entries) {
        if (pieces.has(entry.id) || !entry.breakdown?.length) continue;
        entry.breakdown = [];
        await entry.save();
      }
    }
    if (text) {
      await WorkDayNote.findOneAndUpdate(
        { user, date: parseDay(date) },
        { text, notes, counts, updatedBy: req.user._id },
        { upsert: true },
      );
    } else {
      await WorkDayNote.deleteOne({ user, date: parseDay(date) });
    }
    await writeDayComment(user, parseDay(date), req.user._id);
    res.json({ notes, counts, counted: [...pieces.values()].map(({ entry }) => entry.task) });
    broadcastChange();
  },
);

// Whoever wrote a comment may change it.
router.patch(
  '/comments/:id',
  validate({ params: idParams, body: z.strictObject({ text: z.string().trim().min(1, 'Write the comment.').max(4000) }) }),
  async (req, res) => {
    const comment = await WorkComment.findById(req.valid.params.id);
    if (!comment) throw notFound('That comment was not found.');
    if (String(comment.author) !== req.user.id) throw forbidden('Only whoever wrote a comment changes it.');
    comment.text = req.valid.body.text;
    comment.editedAt = new Date();
    await comment.save();
    res.json({ comment });
    broadcastChange();
  },
);

router.delete('/comments/:id', validate({ params: idParams }), async (req, res) => {
  const comment = await WorkComment.findById(req.valid.params.id);
  if (!comment) throw notFound('That comment was not found.');
  if (String(comment.author) !== req.user.id) throw forbidden('Only whoever wrote a comment removes it.');
  await comment.deleteOne();
  res.status(204).end();
  broadcastChange();
});

// Sets a target for several people over several days at once, the way a lead
// fills a row across the month. Sundays, public holidays and days someone is
// on full-day leave are left out.
router.post(
  '/targets',
  validate({
    body: z.strictObject({
      users: z.array(objectId).min(1).max(200),
      from: day,
      to: day,
      category: z.string().trim().max(60).optional(),
      // The pieces of the work, each with its target; or one task and target.
      // Each piece may carry the link of the sheet or page it is done on.
      lines: z
        .array(z.strictObject({ task: task.optional().or(z.literal('')), target: count, sourceUrl: sourceUrl.optional() }))
        .min(1)
        .max(20)
        .optional(),
      task: task.optional(),
      target: count.optional(),
      sourceName: sourceName.optional(),
      sourceUrl: sourceUrl.optional(),
    }),
  }),
  async (req, res) => {
    const { users, from, to } = req.valid.body;
    if (to < from) throw badRequest('The last day comes before the first.');
    if (from.slice(0, 7) !== to.slice(0, 7)) throw badRequest('Set one month at a time.');
    const start = parseDay(from);
    const end = parseDay(to);
    const teams = new Map();
    const rights = await Promise.all(users.map((id) => rightsOver(req.user, id, teams)));
    const refused = rights.filter((person) => !person.canLead);
    if (refused.length) throw forbidden(`You cannot set targets for ${refused.map((person) => person.name).join(', ')}.`);
    // Work types are each department's own, so one department at a time.
    if (new Set(rights.map((person) => person.department.toLowerCase())).size > 1) {
      throw badRequest('Set targets for one department at a time.');
    }
    const kind = await typeNamed(req.valid.body.category, rights[0].department);
    const given =
      req.valid.body.lines ??
      (req.valid.body.task && req.valid.body.target !== undefined ? [{ task: req.valid.body.task, target: req.valid.body.target }] : []);
    if (!given.length) throw badRequest('Give the work and its target.');
    // A piece without a name is the kind of work itself.
    const lines = given.map((line) => ({ task: line.task?.trim() || kind, target: line.target, sourceUrl: line.sourceUrl ?? '' }));
    if (lines.some((line) => !line.task)) throw badRequest('Name the work.');
    if (new Set(lines.map((line) => line.task.toLowerCase())).size !== lines.length) throw badRequest('Each piece of work once.');
    const place = { sourceName: req.valid.body.sourceName ?? '', sourceUrl: req.valid.body.sourceUrl ?? '' };

    const holidays = new Set(
      (await Holiday.find({ date: { $gte: start, $lte: end }, restricted: { $ne: true } }).select('date')).map((holiday) =>
        toDayString(holiday.date),
      ),
    );
    const leaves = await Leave.find({
      user: { $in: users },
      status: 'approved',
      session: 'full',
      from: { $lte: end },
      to: { $gte: start },
    }).select('user from to');
    const onLeave = (id, date) => leaves.some((leave) => String(leave.user) === id && leave.from <= date && leave.to >= date);

    let set = 0;
    for (const person of rights) {
      for (let date = start; date <= end; date = addDays(date, 1)) {
        const key = toDayString(date);
        if (date.getUTCDay() === 0 || holidays.has(key) || onLeave(person.id, date)) continue;
        for (const line of lines) {
          await WorkEntry.updateOne(
            { user: person.id, date, task: line.task },
            {
              $set: {
                task: line.task,
                category: kind ?? '',
                target: line.target,
                targetBy: req.user._id,
                ...place,
                ...(line.sourceUrl ? { sourceUrl: line.sourceUrl } : {}),
              },
              $setOnInsert: { achieved: null, overtime: 0 },
            },
            { upsert: true },
          );
        }
        set += 1;
      }
    }
    res.json({ set });
    broadcastChange();
  },
);

export default router;
