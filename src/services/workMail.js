import { escapeHtml, signatureHtml, signatureText, slash } from './leaveMail.js';

// The "work details" mail people send at the end of the day, the way they
// wrote it by hand: a line or two, a table of the day's work (each piece of
// work under the last), then thanks and the signature.

// The order the rows come in: these first, then anything else that was
// counted, then the last two, which are always there (0 when nothing was).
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

// One piece of work in the table: its name, how many in all, then what came of
// it, the way the day's comment tells it.
function workRows({ name, total, lines }) {
  const numbers = new Map();
  for (const line of lines) {
    const label = rowOf(line.label);
    const key = label.toLowerCase();
    numbers.set(key, { label: numbers.get(key)?.label ?? label, value: (numbers.get(key)?.value ?? 0) + line.count });
  }
  const take = (label) => {
    const found = numbers.get(label.toLowerCase());
    numbers.delete(label.toLowerCase());
    return found;
  };
  const first = FIRST.map(([label]) => take(label)).filter(Boolean);
  const last = LAST.map(([label]) => take(label) ?? { label, value: 0 });
  return {
    label: 'Work Name',
    name,
    rows: [...(total === null ? [] : [{ label: 'Total Number', value: total }]), ...first, ...numbers.values(), ...last],
  };
}

// The table: the day's work one under the other. The app draws the same one
// before the mail goes (see lib/workMail.js there); keep the two alike.
export function workTable({ entries, counts = [], notes = [] }) {
  const works = entries.filter(isDone).map((entry) =>
    workRows({
      name: nameOf(entry),
      total: entry.achieved ?? entry.breakdown.reduce((sum, line) => sum + line.count, 0),
      lines: entry.breakdown ?? [],
    }),
  );
  // Counts for the day that name no piece of work.
  if (counts.length) works.push(workRows({ name: 'Other counts', total: null, lines: counts }));
  return { works, note: notes.join(', ') };
}

// The same with every value as text, the way the app holds it.
export const asText = (table) => ({
  ...table,
  works: table.works.map((work) => ({ ...work, rows: work.rows.map((row) => ({ label: row.label, value: String(row.value) })) })),
});

// A table changed by hand in a page opened before the works were put one under
// the other: a column for each became a piece of work.
export const fromColumns = ({ label, columns, rows, note }) => ({
  works: columns.map((name, index) => ({ label, name, rows: rows.map((row) => ({ label: row.label, value: row.values[index] })) })),
  note,
});

const EDGE = 'border:1px solid #000000;padding:4px 6px';

function tableHtml(day, { works, note }) {
  // Two equal halves, with the names on the left kept on one line.
  const line = (label, value, background, bold = false) =>
    `<tr style="background:${background}"><td style="${EDGE};font-weight:bold;text-align:left;white-space:nowrap;width:50%">${escapeHtml(label)}</td><td style="${EDGE};text-align:center;width:50%${bold ? ';font-weight:bold' : ''}">${escapeHtml(value)}</td></tr>`;
  const head = `${EDGE};background:#1155cc;color:#ffffff;font-weight:bold;text-align:center;width:50%`;
  // With more than one, a tint on each name shows where its work begins.
  const many = works.length > 1;
  const body = works.flatMap((work) => [
    line(work.label, work.name, many ? '#dce6f9' : '#ffffff', many),
    ...work.rows.map((row, index) => line(row.label, row.value, index % 2 ? '#ffffff' : '#f3f3f3')),
  ]);
  if (note) body.push(line('Comment', note, '#ffffff'));
  return `<table cellspacing="0" cellpadding="0" style="border-collapse:collapse;width:100%;max-width:608px;font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#000000">
<tr><td style="${head}">Date</td><td style="${head}">${slash(day)}</td></tr>
${body.join('\n')}
</table>`;
}

const tableText = (day, { works, note }) =>
  [
    `Date: ${slash(day)}`,
    ...works.map((work) => [`${work.label}: ${work.name}`, ...work.rows.map((row) => `${row.label}: ${row.value}`)].join('\n')),
    ...(note ? [`Comment: ${note}`] : []),
  ].join('\n\n');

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
