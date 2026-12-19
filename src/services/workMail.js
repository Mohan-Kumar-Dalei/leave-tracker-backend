import { escapeHtml, signatureHtml, signatureText, slash } from './leaveMail.js';

// The "work details" mail people send at the end of the day, the way they
// wrote it by hand: a line or two, a table of the day's work (one column for
// each piece of work), then thanks and the signature.

// The rows every mail carries, 0 when nothing was counted. Anything else that
// was counted gets a row of its own after the first three.
const FIRST = [
  ['No. of Fixed', /^fixed$/i],
  ['No. of Integration Fixed', /^integration fixed$/i],
  ['No. of Highlight to tech', /^highlight(ed)? to tech\b/i],
];
const LAST = [
  ['Pending', /^pending\b/i],
  ['Other issue', /^other issues?$/i],
];
const USUAL = [...FIRST, ...LAST];
const rowOf = (label) => USUAL.find(([, words]) => words.test(label.trim()))?.[0] ?? `No. of ${label.trim()}`;

export const isDone = (entry) => (entry.achieved ?? null) !== null || (entry.breakdown ?? []).some((line) => line.count > 0);

// The work's name as it was picked, with its piece when it has one.
const nameOf = (entry) =>
  entry.category && entry.category.toLowerCase() !== entry.task.toLowerCase() ? `${entry.category} - ${entry.task}` : entry.task;

// The table: its columns (the work done), and its rows with a number for
// each column. The app draws the same one before the mail goes (see
// lib/workMail.js there); keep the two alike.
export function workTable({ entries, counts = [], notes = [] }) {
  const columns = entries.filter(isDone).map((entry) => ({
    name: nameOf(entry),
    total: entry.achieved ?? entry.breakdown.reduce((sum, line) => sum + line.count, 0),
    lines: entry.breakdown ?? [],
  }));
  // Counts for the day that name no piece of work.
  if (counts.length) columns.push({ name: 'Other counts', total: null, lines: counts });

  const numbers = columns.map(({ lines }) => {
    const byRow = new Map();
    for (const line of lines) {
      const key = rowOf(line.label).toLowerCase();
      byRow.set(key, (byRow.get(key) ?? 0) + line.count);
    }
    return byRow;
  });
  const extra = new Map();
  for (const line of columns.flatMap((column) => column.lines)) {
    const label = rowOf(line.label);
    if (USUAL.some(([usual]) => usual === label) || extra.has(label.toLowerCase())) continue;
    extra.set(label.toLowerCase(), label);
  }
  const labels = [...FIRST.map(([label]) => label), ...extra.values(), ...LAST.map(([label]) => label)];
  return {
    label: 'Work Name',
    columns: columns.map((column) => column.name),
    rows: [
      { label: 'Total Number', values: columns.map((column) => column.total ?? '-') },
      ...labels.map((label) => ({ label, values: numbers.map((byRow) => byRow.get(label.toLowerCase()) ?? 0) })),
    ],
    note: notes.join(', '),
  };
}

const EDGE = 'border:1px solid #000000;padding:4px 6px';

function tableHtml(day, { label, columns, rows, note }) {
  const name = (text) => `<td style="${EDGE};font-weight:bold;text-align:left">${escapeHtml(text)}</td>`;
  const cell = (text, span = 1) => `<td${span > 1 ? ` colspan="${span}"` : ''} style="${EDGE};text-align:center">${escapeHtml(text)}</td>`;
  const body = [
    { label, cells: columns.map((column) => cell(column)).join('') },
    ...rows.map((row) => ({ label: row.label, cells: row.values.map((value) => cell(value)).join('') })),
    ...(note ? [{ label: 'Comment', cells: cell(note, columns.length) }] : []),
  ];
  const head = `${EDGE};background:#1155cc;color:#ffffff;font-weight:bold;text-align:center`;
  return `<table cellspacing="0" cellpadding="0" style="border-collapse:collapse;width:100%;max-width:${columns.length > 1 ? 760 : 608}px;font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#000000">
<tr><td style="${head}">Date</td><td${columns.length > 1 ? ` colspan="${columns.length}"` : ''} style="${head}">${slash(day)}</td></tr>
${body.map((row, index) => `<tr style="background:${index % 2 ? '#f3f3f3' : '#ffffff'}">${name(row.label)}${row.cells}</tr>`).join('\n')}
</table>`;
}

const tableText = (day, { label, columns, rows, note }) =>
  [
    `Date: ${slash(day)}`,
    `${label}: ${columns.join(' | ')}`,
    ...rows.map((row) => `${row.label}: ${row.values.join(' | ')}`),
    ...(note ? [`Comment: ${note}`] : []),
  ].join('\n');

export const workSubject = (day) => `Work Details - ${slash(day)}`;
export const workMessage = (day, isToday, greeting = 'Hi Sir,') =>
  `${greeting}\nPlease find below my work details for ${isToday ? 'today' : slash(day)}.`;

// `table` is the one the person changed by hand before sending, if they did;
// otherwise it is made from the day's work.
export function workDetailsMail({ sender, day, entries, counts, notes, table: edited, to, cc, subject, message, inReplyTo }) {
  const table = edited ?? workTable({ entries, counts, notes });
  const lines = message.replace(/\r\n/g, '\n').trim();
  return {
    to,
    cc,
    sender,
    subject,
    inReplyTo,
    html: `<!doctype html>
<html><body style="margin:0;padding:0;background:#ffffff">
<div style="font-family:Arial,Helvetica,sans-serif;font-size:13px;line-height:1.5;color:#202124">
<p style="margin:0 0 16px">${escapeHtml(lines).replace(/\n/g, '<br>')}</p>
${tableHtml(day, table)}
<p style="margin:16px 0 24px">Thanks &amp; Regards<br>${escapeHtml(sender.name)}</p>
${signatureHtml(sender)}
</div>
</body></html>`,
    text: `${lines}\n\n${tableText(day, table)}\n\nThanks & Regards\n${sender.name}\n\n--\n${signatureText(sender)}\n`,
  };
}
