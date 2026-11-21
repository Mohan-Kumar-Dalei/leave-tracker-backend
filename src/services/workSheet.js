import { randomUUID } from 'node:crypto';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import env from '../config/env.js';
import Department from '../models/Department.js';
import Holiday from '../models/Holiday.js';
import Leave from '../models/Leave.js';
import User from '../models/User.js';
import WorkComment from '../models/WorkComment.js';
import WorkEntry from '../models/WorkEntry.js';
import { workTypes } from '../models/WorkType.js';
import { monthRange, toDayString, todayString } from '../utils/dates.js';
import { memberFilter } from './departments.js';
import { departmentOf, peopleIn, scopeOf } from './scope.js';

// The work tracker: the daily target sheet the team kept in Google Sheets,
// in the app. A team lead (or the assistant manager or manager) sets each
// person's daily target; each person fills in what they achieved; the sheet
// shows the difference, plus for more and minus for less, and exports as the
// same sheet, cell for cell.

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

// The departments someone can open the sheet for: their own, or every one
// they run (a manager sees the whole company).
// Only departments with the work tracker turned on count.
export async function departmentsFor(user) {
  const on = (await Department.find({ workTracker: true }).sort({ name: 1 }).select('name')).map((department) => department.name);
  const scope = await scopeOf(user);
  if (!scope) return on;
  return on.filter((name) => scope.some((mine) => mine.toLowerCase() === name.toLowerCase()));
}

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

// Everything the sheet needs for one department and month, and what the
// viewer may do with each person: lead (set targets) and fill (enter what
// was achieved).
export async function sheetFor(viewer, { department, month }) {
  const { start, end, days } = monthDays(month);
  const rankOf = await ranker();
  const people = await User.find({ ...memberFilter, isActive: true, ...peopleIn([department]) })
    .collation({ locale: 'en', strength: 2 })
    .select('name employeeId designation role workFromHome teamLead reportsTo department');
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
    .sort((a, b) => b.rank - a.rank || Number(b.lead) - Number(a.lead) || a.person.employeeId.localeCompare(b.person.employeeId));

  const ids = people.map((person) => person._id);
  const [entries, holidays, leaves, comments] = await Promise.all([
    WorkEntry.find({ user: { $in: ids }, date: { $gte: start, $lte: end } }).sort({ date: 1, task: 1 }),
    Holiday.find({ date: { $gte: start, $lte: end }, restricted: { $ne: true } }).select('name date'),
    Leave.find({ user: { $in: ids }, status: 'approved', from: { $lte: end }, to: { $gte: start } }).select('user from to session'),
    WorkComment.find({ user: { $in: ids }, date: { $gte: start, $lte: end } })
      .sort({ createdAt: 1 })
      .populate('author', 'name'),
  ]);

  // Days someone is on approved leave (a half day is marked as half).
  const away = {};
  for (const leave of leaves) {
    for (let day = new Date(leave.from); day <= leave.to; day = new Date(day.getTime() + 86400000)) {
      if (day < start || day > end) continue;
      const key = String(leave.user);
      away[key] ??= {};
      away[key][toDayString(day)] = leave.session === 'full' ? 'full' : 'half';
    }
  }
  // The month tabs, as in the Google Sheet: from the first month with any work
  // up to this month (a new month gets its tab by itself), newest first, with
  // how many comments each has.
  const thisMonth = todayString(env.TIMEZONE).slice(0, 7);
  const [first] = await WorkEntry.find({ user: { $in: ids } }).sort({ date: 1 }).limit(1).select('date');
  const counts = await WorkComment.aggregate([
    { $match: { user: { $in: ids } } },
    { $group: { _id: { $dateToString: { format: '%Y-%m', date: '$date' } }, n: { $sum: 1 } } },
  ]);
  const commentsIn = Object.fromEntries(counts.map((item) => [item._id, item.n]));
  const months = [];
  const earliest = [first ? toDayString(first.date).slice(0, 7) : thisMonth, month].sort()[0];
  const latest = [thisMonth, month].sort().at(-1);
  for (let at = latest; at >= earliest; ) {
    months.push({ month: at, comments: commentsIn[at] ?? 0 });
    const [y, m] = at.split('-').map(Number);
    at = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
  }

  // Who set the targets, by name (a lead may be outside this department).
  const setters = [...new Set(entries.map((entry) => String(entry.targetBy ?? '')).filter(Boolean))];
  const assigners = Object.fromEntries((await User.find({ _id: { $in: setters } }).select('name')).map((person) => [person.id, person.name]));
  const holidayOn = Object.fromEntries(holidays.map((holiday) => [toDayString(holiday.date), holiday.name]));

  return {
    month,
    department,
    days: days.map((day) => ({ ...day, holiday: holidayOn[day.date] ?? null })),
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
      away: away[person.id] ?? {},
    })),
    entries,
    assigners,
    months,
    comments: comments.map((comment) => ({
      id: comment.id,
      user: String(comment.user),
      date: toDayString(comment.date),
      author: comment.author ? { id: comment.author.id, name: comment.author.name } : { id: null, name: 'Someone' },
      text: comment.text,
      createdAt: comment.createdAt,
      editedAt: comment.editedAt ?? null,
      fromBreakdown: Boolean(comment.entry),
      // Whoever wrote it may take it back.
      mine: comment.author ? comment.author.id === viewer.id : false,
    })),
    tasks: [...new Set(entries.map((entry) => entry.task))].sort(),
    types: (await workTypes()).map((type) => ({ id: type.id, name: type.name })),
    canLead: viewerIsLead,
    // Assistant managers and managers add and remove work types.
    canManageTypes: viewerRank >= 1,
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

// Each day's comments as one note: who wrote it and when, then the text.
export function notesOf(comments) {
  const notes = {};
  for (const comment of comments) {
    const key = `${comment.user}|${comment.date}`;
    const when = new Date(comment.createdAt).toLocaleString('en-GB', {
      day: 'numeric',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
      timeZone: env.TIMEZONE,
    });
    const part = `${comment.author.name} (${when}):\n${comment.text}`;
    notes[key] = notes[key] ? `${notes[key]}\n\n${part}` : part;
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
  const threads = [];
  workbook.threads = threads;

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
    paint(cell, day.sunday ? FILL.sunday : signFill(achieved - target), { align: 'center' });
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
      if (day.sunday) {
        target.value = 0;
        paint(target, FILL.sunday, { align: 'center' });
      } else if (total && total.target > 0) {
        target.value = total.target;
        paint(target, FILL.set, { align: 'center' });
      } else {
        paint(target, FILL.target, { align: 'center' });
      }
      const achieved = ws.getCell(top + 1, first + i);
      if (total?.filled) achieved.value = total.achieved;
      // Comments on the day go on this cell (see threadedComments below).
      const said = notes[`${person.id}|${day.date}`];
      if (said) {
        achieved.note = said;
        threads.push({ ref: achieved.address, comments: (sheet.comments ?? []).filter((item) => item.user === person.id && item.date === day.date) });
      }
      paint(achieved, FILL.achieved, { align: 'center' });
      const overtime = ws.getCell(top + 2, first + i);
      if (total?.overtime) overtime.value = total.overtime;
      paint(overtime, FILL.overtime, { align: 'center' });
      const difference = (total?.filled ? total.achieved : 0) - (day.sunday ? 0 : (total?.target ?? 0));
      const cell = ws.getCell(top + 3, first + i);
      cell.value = { formula: `${col}${top + 1}-${col}${top}`, result: difference };
      paint(cell, day.sunday ? FILL.sunday : signFill(difference), { align: 'center' });
      sums.target += day.sunday ? 0 : (total?.target ?? 0);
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

// Comments as Excel's threaded comments (the kind Excel 365 makes), added to
// the file exceljs wrote. Google Sheets turns these into its own comments when
// the file is imported (the ones Ctrl+Alt+M makes, marked "From imported
// document"), with each person's name; older Excel shows them as notes.
const xml = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const guid = () => `{${randomUUID().toUpperCase()}}`;
const stamp = (value) => new Date(value).toISOString().replace('Z', '').replace(/\.(\d{2})\d$/, '.$1');

export async function withThreadedComments(buffer, threads) {
  if (!threads.length) return buffer;
  const zip = await JSZip.loadAsync(buffer);
  const ns = 'xmlns="http://schemas.microsoft.com/office/spreadsheetml/2018/threadedcomments" xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';

  const people = new Map();
  const personOf = (name) => {
    if (!people.has(name)) people.set(name, guid());
    return people.get(name);
  };
  const threaded = [];
  const legacy = [];
  for (const thread of threads) {
    let parent = null;
    for (const comment of thread.comments) {
      const id = guid();
      threaded.push(
        `<threadedComment ref="${thread.ref}" dT="${stamp(comment.createdAt)}" personId="${personOf(comment.author.name)}" id="${id}"${
          parent ? ` parentId="${parent}"` : ''
        }><text>${xml(comment.text)}</text></threadedComment>`,
      );
      parent ??= id;
    }
    const text = thread.comments.map((comment, index) => `${index ? 'Reply:' : 'Comment:'}\n    ${comment.text}`).join('\n');
    legacy.push({ ref: thread.ref, author: `tc=${parent}`, text: `[Threaded comment]\n\nYour version of Excel allows you to read this threaded comment; however, any edits to it will get removed if the file is opened in a newer version of Excel. Learn more: https://go.microsoft.com/fwlink/?linkid=870924\n\n${text}` });
  }

  zip.file('xl/threadedComments/threadedComment1.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<ThreadedComments ${ns}>${threaded.join('')}</ThreadedComments>`);
  zip.file(
    'xl/persons/person.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<personList ${ns}>${[...people]
      .map(([name, id]) => `<person displayName="${xml(name)}" id="${id}" userId="${xml(name)}" providerId="None"/>`)
      .join('')}</personList>`,
  );

  // The plain notes exceljs wrote become the placeholders Excel pairs with
  // threaded comments (author "tc={id}").
  const legacyPath = Object.keys(zip.files).find((name) => /^xl\/comments\d*\.xml$/.test(name));
  if (legacyPath) {
    const authors = legacy.map((item) => `<author>${xml(item.author)}</author>`).join('');
    const list = legacy
      .map((item, index) => `<comment ref="${item.ref}" authorId="${index}"><text><r><t xml:space="preserve">${xml(item.text)}</t></r></text></comment>`)
      .join('');
    zip.file(
      legacyPath,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<comments xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><authors>${authors}</authors><commentList>${list}</commentList></comments>`,
    );
  }

  const types = await zip.file('[Content_Types].xml').async('string');
  zip.file(
    '[Content_Types].xml',
    types.replace(
      '</Types>',
      '<Override PartName="/xl/threadedComments/threadedComment1.xml" ContentType="application/vnd.ms-excel.threadedcomments+xml"/>' +
        '<Override PartName="/xl/persons/person.xml" ContentType="application/vnd.ms-excel.person+xml"/></Types>',
    ),
  );
  const bookRels = await zip.file('xl/_rels/workbook.xml.rels').async('string');
  zip.file(
    'xl/_rels/workbook.xml.rels',
    bookRels.replace(
      '</Relationships>',
      '<Relationship Id="rIdPersons1" Type="http://schemas.microsoft.com/office/2017/10/relationships/person" Target="persons/person.xml"/></Relationships>',
    ),
  );
  const sheetRelsPath = 'xl/worksheets/_rels/sheet1.xml.rels';
  const sheetRels = (await zip.file(sheetRelsPath)?.async('string')) ??
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>';
  zip.file(
    sheetRelsPath,
    sheetRels.replace(
      '</Relationships>',
      '<Relationship Id="rIdThreaded1" Type="http://schemas.microsoft.com/office/2017/10/relationships/threadedComment" Target="../threadedComments/threadedComment1.xml"/></Relationships>',
    ),
  );
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}
