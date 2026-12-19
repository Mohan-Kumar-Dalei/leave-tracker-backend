import ExcelJS from 'exceljs';
import mongoose from 'mongoose';
import env from '../config/env.js';
import Department from '../models/Department.js';
import Holiday from '../models/Holiday.js';
import Leave from '../models/Leave.js';
import User from '../models/User.js';
import WorkComment from '../models/WorkComment.js';
import WorkDayNote from '../models/WorkDayNote.js';
import WorkEntry from '../models/WorkEntry.js';
import { workTypes } from '../models/WorkType.js';
import { monthRange, toDayString, todayString } from '../utils/dates.js';
import { toCsv } from '../utils/http.js';
import { memberFilter } from './departments.js';
import { departmentOf, peopleIn, workDepartmentsFor } from './scope.js';

// The work tracker: the daily target sheet the team kept in Google Sheets,
// in the app. A team lead (or the assistant manager or manager) sets each
// person's daily target; each person fills in what they achieved; the sheet
// shows the difference, plus for more and minus for less, and exports as the
// same sheet, cell for cell.

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

// The departments someone can open the sheet for: see workDepartmentsFor
// (their own, those they run, and public ones in their care).
export const departmentsFor = workDepartmentsFor;

// How senior someone is, as scope.js counts it, but for many people at once:
// manager 2, assistant manager 1, everyone else 0.
async function ranker() {
  const departments = await Department.find({}).select('manager');
  const managers = new Set(departments.map((department) => String(department.manager ?? '')).filter(Boolean));
  return (person) => {
    if (person.role === 'owner') return 3;
    if (managers.has(String(person._id ?? person.id))) return 2;
    if (person.role === 'admin' || /assistant\s*manager/i.test(person.designation ?? '')) return 1;
    return 0;
  };
}

// The same name the old sheet used: working from home is marked.
export const sheetLabel = (person) => `${person.name}${person.workFromHome ? ' (WFH)' : ''}`;

export function monthDays(month) {
  const [year, monthNumber] = month.split('-').map(Number);
  const { start, end } = monthRange(year, monthNumber - 1);
  const days = [];
  for (let day = new Date(start); day <= end; day = new Date(day.getTime() + 86400000)) {
    days.push({ date: toDayString(day), weekday: WEEKDAYS[day.getUTCDay()], sunday: day.getUTCDay() === 0 });
  }
  return { start, end, days };
}

// Everyone in a department, in the sheet's order, and what the viewer may do
// for each: lead (set targets) and fill (enter what was achieved). Saving work
// asks only this, not the month's whole sheet.
export async function teamFor(viewer, department) {
  const [rankOf, people] = await Promise.all([
    ranker(),
    User.find({ ...memberFilter, isActive: true, ...peopleIn([department]) })
      .collation({ locale: 'en', strength: 2 })
      .select('name employeeId designation role workFromHome teamLead reportsTo department sheetOrder'),
  ]);
  const reportedTo = new Set(people.map((person) => String(person.reportsTo ?? '')).filter(Boolean));
  const isLead = (person) => Boolean(person.teamLead) || reportedTo.has(person.id);

  const viewerRank = rankOf(viewer);
  const viewerIsLead = viewerRank >= 1 || (isLead(viewer) && departmentOf(viewer).toLowerCase() === department.toLowerCase());
  // Work is given out apart from who reports to whom: a team lead may set
  // targets for any employee in the department (not themselves, and not an
  // assistant manager or manager).
  const mayLead = (person) => {
    const theirs = rankOf(person);
    if (viewerRank >= 1) return viewerRank > theirs || (viewerRank === 2 && person.id === viewer.id);
    return viewerIsLead && theirs === 0 && person.id !== viewer.id;
  };

  const ordered = people
    .map((person) => ({ person, rank: rankOf(person), lead: isLead(person) }))
    .sort(
      (a, b) =>
        // The order the assistant manager set comes first; then by rank, team
        // leads, and employee ID, as before.
        (a.person.sheetOrder ?? Infinity) - (b.person.sheetOrder ?? Infinity) ||
        b.rank - a.rank ||
        Number(b.lead) - Number(a.lead) ||
        a.person.employeeId.localeCompare(b.person.employeeId),
    );

  return {
    people: ordered.map(({ person, rank, lead }) => ({
      id: person.id,
      name: person.name,
      label: sheetLabel(person),
      employeeId: person.employeeId,
      designation: person.designation,
      workFromHome: Boolean(person.workFromHome),
      position: rank === 2 ? 'manager' : rank === 1 ? 'assistantmanager' : lead ? 'teamlead' : 'employee',
      canLead: mayLead(person),
      canFill: person.id === viewer.id || mayLead(person),
      reportsTo: person.reportsTo ? String(person.reportsTo) : null,
    })),
    canLead: viewerIsLead,
    // Assistant managers and managers add and remove work types.
    canManageTypes: viewerRank >= 1,
  };
}

// A piece of work as the app reads it. The sheet reads a month of these at
// once, so they come straight from the database, not as full records.
export const plainEntry = (entry) => ({
  id: String(entry._id),
  user: String(entry.user),
  date: toDayString(entry.date),
  category: entry.category ?? '',
  task: entry.task,
  target: entry.target ?? 0,
  achieved: entry.achieved ?? null,
  overtime: entry.overtime ?? 0,
  ...(entry.targetBy ? { targetBy: String(entry.targetBy) } : {}),
  sourceName: entry.sourceName ?? '',
  sourceUrl: entry.sourceUrl ?? '',
  breakdown: entry.breakdown ?? [],
});

// Everything the sheet needs for one department and month. What does not wait
// on something else is asked for together: the database is a trip away, and
// these trips one after another were most of the wait to open the tracker.
export async function sheetFor(viewer, { department, month }) {
  const { start, end, days } = monthDays(month);
  const [team, types] = await Promise.all([teamFor(viewer, department), workTypes(department)]);

  const ids = team.people.map((person) => new mongoose.Types.ObjectId(person.id));
  const inMonth = { user: { $in: ids }, date: { $gte: start, $lte: end } };
  const [found, holidays, leaves, comments, dayNotes, first, counts] = await Promise.all([
    WorkEntry.find(inMonth).sort({ date: 1, task: 1 }).lean(),
    Holiday.find({ date: { $gte: start, $lte: end }, restricted: { $ne: true } })
      .select('name date')
      .lean(),
    Leave.find({ user: { $in: ids }, status: 'approved', from: { $lte: end }, to: { $gte: start } })
      .select('user from to session halfDays')
      .lean(),
    WorkComment.find(inMonth).sort({ createdAt: 1 }).populate('author', 'name').lean(),
    WorkDayNote.find(inMonth).select('user date text notes counts').lean(),
    WorkEntry.findOne({ user: { $in: ids } })
      .sort({ date: 1 })
      .select('date')
      .lean(),
    WorkComment.aggregate([
      { $match: { user: { $in: ids } } },
      { $group: { _id: { $dateToString: { format: '%Y-%m', date: '$date' } }, n: { $sum: 1 } } },
    ]),
  ]);
  const entries = found.map(plainEntry);

  // Working days someone is on approved leave: full, or which half (first or
  // second); Sundays and holidays are off anyway.
  const closed = new Set(holidays.map((holiday) => toDayString(holiday.date)));
  const away = {};
  for (const leave of leaves) {
    const halves = new Map((leave.halfDays ?? []).map((half) => [toDayString(half.date), half.session]));
    for (let day = new Date(leave.from); day <= leave.to; day = new Date(day.getTime() + 86400000)) {
      if (day < start || day > end || day.getUTCDay() === 0 || closed.has(toDayString(day))) continue;
      const key = String(leave.user);
      away[key] ??= {};
      // 'full', or which half: 'first' (10 AM to 2 PM) or 'second' (2 PM to 6 PM).
      away[key][toDayString(day)] = leave.session !== 'full' ? leave.session : (halves.get(toDayString(day)) ?? 'full');
    }
  }
  // A full day of leave counts as nothing to do and nothing done: 0 for the
  // day's work, as the sheet shows it (what is stored stays as it is, so a
  // cancelled leave brings it back). Work filled in anyway keeps its number.
  // A public holiday is off like a Sunday: no target (a target set before the
  // day became a holiday does not count), and nothing filled in for it.
  for (const entry of entries) {
    const day = entry.date;
    if (closed.has(day)) {
      entry.target = 0;
      continue;
    }
    if (away[entry.user]?.[day] !== 'full') continue;
    entry.target = 0;
    entry.achieved ??= 0;
  }
  // Each day of leave has a comment saying so, the first of the day's.
  const leaveComments = [];
  for (const [user, days] of Object.entries(away)) {
    for (const [date, kind] of Object.entries(days)) {
      leaveComments.push({
        id: `leave-${user}-${date}`,
        user,
        date,
        author: { id: null, name: 'Leave Tracker' },
        text: { full: 'Leave', first: 'First Half Leave', second: 'Second Half Leave' }[kind] ?? 'Leave',
        createdAt: new Date(`${date}T00:00:00.000Z`),
        editedAt: null,
        fromBreakdown: false,
        fromLeave: true,
        mine: false,
      });
    }
  }
  // The month tabs, as in the Google Sheet: from the first month with any work
  // up to this month (a new month gets its tab by itself), newest first, with
  // how many comments each has.
  const thisMonth = todayString(env.TIMEZONE).slice(0, 7);
  const commentsIn = Object.fromEntries(counts.map((item) => [item._id, item.n]));
  const months = [];
  const earliest = [first ? toDayString(first.date).slice(0, 7) : thisMonth, month].sort()[0];
  const latest = [thisMonth, month].sort().at(-1);
  for (let at = latest; at >= earliest;) {
    months.push({ month: at, comments: commentsIn[at] ?? 0 });
    const [y, m] = at.split('-').map(Number);
    at = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
  }

  // Who set the targets, by name (a lead may be outside this department).
  const nameOf = new Map(team.people.map((person) => [person.id, person.name]));
  const setters = [...new Set(entries.map((entry) => entry.targetBy).filter(Boolean))];
  const outside = setters.filter((id) => !nameOf.has(id));
  if (outside.length) {
    for (const person of await User.find({ _id: { $in: outside } }).select('name')) nameOf.set(person.id, person.name);
  }
  const assigners = Object.fromEntries(setters.filter((id) => nameOf.has(id)).map((id) => [id, nameOf.get(id)]));
  const holidayOn = Object.fromEntries(holidays.map((holiday) => [toDayString(holiday.date), holiday.name]));

  return {
    month,
    department,
    // A day the office is closed (a Sunday or a public holiday) is off: grey
    // on the sheet, 0 for everyone, nothing to set or fill. Holidays come
    // from the holiday list, so a year's holidays added there apply here too.
    days: days.map((day) => ({ ...day, holiday: holidayOn[day.date] ?? null, off: day.sunday || Boolean(holidayOn[day.date]) })),
    people: team.people.map((person) => ({ ...person, away: away[person.id] ?? {} })),
    entries,
    assigners,
    months,
    comments: [
      ...leaveComments,
      ...comments.map((comment) => ({
        id: String(comment._id),
        user: String(comment.user),
        date: toDayString(comment.date),
        author: comment.author ? { id: String(comment.author._id), name: comment.author.name } : { id: null, name: 'Someone' },
        text: comment.text,
        createdAt: comment.createdAt,
        editedAt: comment.editedAt ?? null,
        fromBreakdown: Boolean(comment.entry) || Boolean(comment.fromCounts),
        // Whoever wrote it may take it back.
        mine: comment.author ? String(comment.author._id) === viewer.id : false,
      })),
    ],
    // Each person's custom comment per day: as written, and its notes.
    dayNotes: dayNotes.map((note) => ({
      user: String(note.user),
      date: toDayString(note.date),
      text: note.text ?? '',
      notes: note.notes ?? [],
      counts: (note.counts ?? []).map((line) => ({ label: line.label, count: line.count })),
    })),
    tasks: [...new Set(entries.map((entry) => entry.task))].sort(),
    types: types.map((type) => ({ id: type.id, name: type.name, outcomes: type.outcomes ?? [] })),
    canLead: team.canLead,
    canManageTypes: team.canManageTypes,
  };
}

// Sums of a person's entries per day: { 'YYYY-MM-DD': { target, achieved, overtime, filled } }.
export function dailyTotals(entries) {
  const totals = {};
  for (const entry of entries) {
    const key = `${entry.user}|${toDayString(entry.date)}`;
    totals[key] ??= { target: 0, achieved: 0, overtime: 0, filled: false };
    totals[key].target += entry.target ?? 0;
    totals[key].overtime += entry.overtime ?? 0;
    if (entry.achieved !== null && entry.achieved !== undefined) {
      totals[key].achieved += entry.achieved;
      totals[key].filled = true;
    }
  }
  return totals;
}

// Each day's comments as one note. Each starts with who wrote it and when,
// in 12-hour time ("Mohan Kumar Dalei · 21 Nov, 11:13 pm"), then the text:
// once the Apps Script in docs/google-sheets turns the notes into comments,
// they carry the name of whoever ran it, so this line keeps the writer's.
// When a day has more than one (a lead's answer, say), a line of "=" keeps
// them apart and the script makes the later ones replies. The app's own
// Leave comment is just "Leave".
export const NOTE_BREAK = '='.repeat(10);
export const writtenAt = (value) =>
  new Date(value).toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
    timeZone: env.TIMEZONE,
  });
export function notesOf(comments) {
  const notes = {};
  for (const comment of comments) {
    const key = `${comment.user}|${comment.date}`;
    const part = comment.fromLeave
      ? comment.text
      : `${comment.author?.name ?? 'Someone'} · ${writtenAt(comment.createdAt)}\n${comment.text}`;
    notes[key] = notes[key] ? `${notes[key]}\n${NOTE_BREAK}\n${part}` : part;
  }
  return notes;
}

// The colours of the old sheet.
const FILL = {
  header: 'FFFFFF00',
  weekday: 'FFF6B26B',
  target: 'FFCCCCCC',
  set: 'FFB7E1CD',
  achieved: 'FFF9CB9C',
  overtime: 'FF9FC5E8',
  differenceLabel: 'FF93C47D',
  sunday: 'FF999999',
  more: 'FFB7E1CD',
  less: 'FFF4C7C3',
  even: 'FF999999',
};

const column = (index) => {
  let name = '';
  for (let n = index; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  return name;
};

const signFill = (value) => (value > 0 ? FILL.more : value < 0 ? FILL.less : FILL.even);

// The sheet as an Excel workbook, laid out exactly like the Google Sheet:
// a yellow date row, an orange weekday row, the team's totals, then four
// rows for each person (target, daily achieved, OT, difference), with the
// same formulas, so it keeps working when someone edits it.
export async function workbookFor(sheet) {
  const workbook = new ExcelJS.Workbook();
  const [year, monthNumber] = sheet.month.split('-').map(Number);
  const title = new Date(Date.UTC(year, monthNumber - 1, 1)).toLocaleString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const ws = workbook.addWorksheet(title);
  const font = { name: 'Arial', size: 10 };
  const first = 3; // column C is the first day
  const last = first + sheet.days.length - 1;
  const lastCol = column(last);
  const totals = dailyTotals(sheet.entries);
  const notes = notesOf(sheet.comments ?? []);

  ws.getColumn(1).width = 19.13;
  ws.getColumn(2).width = 9.13;
  for (let c = first; c <= last; c += 1) ws.getColumn(c).width = 9.25;

  const paint = (cell, fill, { bold = false, align } = {}) => {
    cell.font = { ...font, bold };
    if (fill) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fill } };
    if (align) cell.alignment = { horizontal: align };
  };

  // Rows 1 and 2: dates and weekdays.
  paint(ws.getCell(1, 1), FILL.header);
  ws.getCell(1, 2).value = 'Target';
  paint(ws.getCell(1, 2), FILL.header, { bold: true, align: 'center' });
  paint(ws.getCell(2, 1), FILL.weekday);
  paint(ws.getCell(2, 2), FILL.weekday);
  sheet.days.forEach((day, i) => {
    const date = ws.getCell(1, first + i);
    date.value = new Date(`${day.date}T00:00:00.000Z`);
    date.numFmt = 'd-mmmm';
    paint(date, FILL.header, { bold: true, align: 'right' });
    const weekday = ws.getCell(2, first + i);
    weekday.value = day.weekday;
    paint(weekday, FILL.weekday, { align: 'center' });
  });

  const personRow = (index) => 8 + index * 5;
  const rowsOf = (offset) => sheet.people.map((_, index) => personRow(index) + offset);

  // Rows 3 to 6: the team's totals.
  const teamRows = [
    ['Total Daily Target', FILL.target, 0, 'target'],
    ['Total Achieved', FILL.achieved, 1, 'achieved'],
    ['Additional (OT)', FILL.overtime, 2, 'overtime'],
  ];
  const teamSums = { target: 0, achieved: 0, overtime: 0 };
  teamRows.forEach(([label, fill, offset, field], r) => {
    const row = 3 + r;
    ws.getCell(row, 1).value = label;
    paint(ws.getCell(row, 1), fill, { bold: true });
    let rowSum = 0;
    sheet.days.forEach((day, i) => {
      const col = column(first + i);
      const value = sheet.people.reduce((sum, person) => sum + (totals[`${person.id}|${day.date}`]?.[field] ?? 0), 0);
      rowSum += value;
      const cell = ws.getCell(row, first + i);
      const parts = rowsOf(offset).map((n) => `${col}${n}`);
      cell.value = { formula: parts.length ? `SUM(${parts.join(',')})` : '0', result: value };
      paint(cell, fill, { align: 'center' });
    });
    teamSums[field] = rowSum;
    const total = ws.getCell(row, 2);
    total.value = { formula: `SUM(C${row}:${lastCol}${row})`, result: rowSum };
    paint(total, fill, { bold: true, align: 'center' });
  });
  ws.getCell(6, 1).value = 'Difference (Daily Target-Achieved)';
  paint(ws.getCell(6, 1), FILL.differenceLabel);
  const teamDifference = teamSums.achieved - teamSums.target;
  ws.getCell(6, 2).value = { formula: 'B4-B3', result: teamDifference };
  paint(ws.getCell(6, 2), signFill(teamDifference), { bold: true, align: 'center' });
  sheet.days.forEach((day, i) => {
    const col = column(first + i);
    const target = sheet.people.reduce((sum, person) => sum + (totals[`${person.id}|${day.date}`]?.target ?? 0), 0);
    const achieved = sheet.people.reduce((sum, person) => sum + (totals[`${person.id}|${day.date}`]?.achieved ?? 0), 0);
    const cell = ws.getCell(6, first + i);
    cell.value = { formula: `${col}4-${col}3`, result: achieved - target };
    paint(cell, day.off ? FILL.sunday : signFill(achieved - target), { align: 'center' });
  });

  // Four rows for each person, then a blank one.
  sheet.people.forEach((person, index) => {
    const top = personRow(index);
    const labels = [
      [sheetLabel(person), FILL.target],
      ['Daily Achieved', FILL.achieved],
      ['Additional (OT)', FILL.overtime],
      ['Difference (Target-Daily Achieved)', FILL.differenceLabel],
    ];
    labels.forEach(([label, fill], r) => {
      ws.getCell(top + r, 1).value = label;
      paint(ws.getCell(top + r, 1), fill);
    });
    const sums = { target: 0, achieved: 0, overtime: 0 };
    sheet.days.forEach((day, i) => {
      const col = column(first + i);
      const total = totals[`${person.id}|${day.date}`];
      const target = ws.getCell(top, first + i);
      // A full day of leave: 0 in each row, and "Leave" in the note. A
      // holiday is off like a Sunday: grey, with 0 for the target.
      const onLeave = !day.off && person.away?.[day.date] === 'full';
      if (day.off) {
        target.value = 0;
        paint(target, FILL.sunday, { align: 'center' });
      } else if (total && total.target > 0) {
        target.value = total.target;
        paint(target, FILL.set, { align: 'center' });
      } else if (onLeave) {
        target.value = 0;
        paint(target, FILL.target, { align: 'center' });
      } else {
        paint(target, FILL.target, { align: 'center' });
      }
      const achieved = ws.getCell(top + 1, first + i);
      if (total?.filled) achieved.value = total.achieved;
      else if (onLeave) achieved.value = 0;
      // Comments on the day go on this cell as a plain note: who wrote it and
      // when, then the text. In Google Sheets the Apps Script in
      // docs/google-sheets turns these notes into real comments.
      const said = notes[`${person.id}|${day.date}`];
      if (said) achieved.note = said;
      paint(achieved, day.off ? FILL.sunday : FILL.achieved, { align: 'center' });
      const overtime = ws.getCell(top + 2, first + i);
      if (total?.overtime) overtime.value = total.overtime;
      else if (onLeave) overtime.value = 0;
      paint(overtime, day.off ? FILL.sunday : FILL.overtime, { align: 'center' });
      const difference = (total?.filled ? total.achieved : 0) - (day.off ? 0 : (total?.target ?? 0));
      const cell = ws.getCell(top + 3, first + i);
      cell.value = { formula: `${col}${top + 1}-${col}${top}`, result: difference };
      paint(cell, day.off ? FILL.sunday : signFill(difference), { align: 'center' });
      sums.target += day.off ? 0 : (total?.target ?? 0);
      sums.achieved += total?.filled ? total.achieved : 0;
      sums.overtime += total?.overtime ?? 0;
    });
    [
      [top, sums.target, FILL.target],
      [top + 1, sums.achieved, FILL.achieved],
      [top + 2, sums.overtime, FILL.overtime],
    ].forEach(([row, result, fill]) => {
      const cell = ws.getCell(row, 2);
      cell.value = { formula: `SUM(C${row}:${lastCol}${row})`, result };
      paint(cell, fill, { bold: true, align: 'center' });
    });
    const difference = sums.achieved - sums.target;
    const cell = ws.getCell(top + 3, 2);
    cell.value = { formula: `B${top + 1}-B${top}`, result: difference };
    paint(cell, signFill(difference), { bold: true, align: 'center' });
  });

  return workbook;
}

const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// The sheet as CSV: the same rows and numbers as the workbook (each formula
// as its value, dates as 1-Nov), then the comments on each day under it,
// since a CSV cell cannot carry a note.
export async function csvFor(sheet) {
  const ws = (await workbookFor(sheet)).worksheets[0];
  const shown = (value) => {
    if (value === null || value === undefined) return '';
    if (value instanceof Date) return `${value.getUTCDate()}-${MONTH_SHORT[value.getUTCMonth()]}`;
    // Every formula here is given its result, but a 0 result reads back as
    // missing, so it is written as 0 (the day's total, a difference...).
    if (typeof value === 'object') return 'formula' in value ? (value.result ?? 0) : '';
    return value;
  };
  const rows = [];
  for (let r = 1; r <= ws.rowCount; r += 1) {
    const row = [];
    for (let c = 1; c <= ws.columnCount; c += 1) row.push(shown(ws.getCell(r, c).value));
    rows.push(row);
  }
  const notes = notesOf(sheet.comments ?? []);
  const said = [];
  for (const person of sheet.people) {
    for (const day of sheet.days) {
      const text = notes[`${person.id}|${day.date}`];
      if (text) said.push([sheetLabel(person), shown(new Date(`${day.date}T00:00:00.000Z`)), text]);
    }
  }
  if (said.length) rows.push([], ['Comments'], ['Name', 'Date', 'Comment'], ...said);
  const [header, ...rest] = rows;
  // The byte order mark makes Excel read it as UTF-8.
  return `﻿${toCsv(header, rest)}`;
}
