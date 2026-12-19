import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

process.env.NODE_ENV = 'test';
process.env.JWT_ACCESS_SECRET ??= 'test-secret-test-secret-test-secret-1234';
process.env.MONGO_URI ??= 'mongodb://localhost:27017/';

const { workDetailsMail, workMessage, workTable } = await import('../src/services/workMail.js');

const sourcing = {
  category: 'Sourcing',
  task: 'Sourcing Error Report',
  sourceName: 'Sourcing_Error_Report',
  achieved: 88,
  breakdown: [
    { label: 'Fixed', count: 69 },
    { label: 'Integration Fixed', count: 6 },
    { label: 'Highlight to tech team', count: 13 },
  ],
};

describe('work details mail', () => {
  it('lays the day out like the mail people write by hand', () => {
    const table = workTable({ entries: [sourcing, { task: 'Not started', achieved: null, breakdown: [] }] });
    assert.deepEqual(table.columns, ['Sourcing - Sourcing Error Report']);
    assert.deepEqual(
      table.rows.map((row) => [row.label, ...row.values]),
      [
        ['Total Number', 88],
        ['No. of Fixed', 69],
        ['No. of Integration Fixed', 6],
        ['No. of Highlight to tech', 13],
        ['Pending', 0],
        ['Other issue', 0],
      ],
    );
  });

  it('gives each piece of work a column and anything else counted a row', () => {
    const rss = {
      task: 'Broken RSS',
      achieved: null,
      breakdown: [
        { label: 'fixed', count: 10 },
        { label: 'Webpage issue', count: 4 },
        { label: 'Pending (doubt)', count: 2 },
      ],
    };
    const table = workTable({ entries: [sourcing, rss], counts: [{ label: 'Webpage Issue', count: 3 }], notes: ['Site down'] });
    assert.deepEqual(table.columns, ['Sourcing - Sourcing Error Report', 'Broken RSS', 'Other counts']);
    const row = (label) => table.rows.find((item) => item.label === label)?.values;
    assert.deepEqual(row('Total Number'), [88, 16, '-']);
    assert.deepEqual(row('No. of Fixed'), [69, 10, 0]);
    assert.deepEqual(row('No. of Webpage issue'), [0, 4, 3]);
    assert.deepEqual(row('Pending'), [0, 2, 0]);
    assert.equal(table.note, 'Site down');
  });

  it('escapes what was typed and ends with the signature', () => {
    const mail = workDetailsMail({
      sender: { name: 'Wasim Office', email: 'wasim@example.com', designation: 'Technical Analyst' },
      day: '2026-12-17',
      entries: [{ ...sourcing, task: '<b>Sheet</b>' }],
      to: ['sir@example.com'],
      cc: [],
      subject: 'Work Details - 17/12/2026',
      message: workMessage('2026-12-17', true),
    });
    assert.match(mail.html, /Hi Sir,<br>Please find below my work details for today\./);
    assert.match(mail.html, /17\/12\/2026/);
    assert.match(mail.html, /&lt;b&gt;Sheet/);
    assert.match(mail.html, /Thanks &amp; Regards<br>Wasim Office/);
    assert.match(mail.html, /Follow us for the latest updates/);
    assert.match(mail.text, /No\. of Fixed: 69/);
    assert.match(mail.text, /Work Name: Sourcing - /);
  });

  it('sends the table the way it was changed by hand', () => {
    const mail = workDetailsMail({
      sender: { name: 'Wasim Office', email: 'wasim@example.com' },
      day: '2026-12-17',
      entries: [sourcing],
      table: { label: 'Work Name', columns: ['Error report'], rows: [{ label: 'Checked <twice>', values: ['Yes'] }], note: '' },
      to: ['sir@example.com'],
      cc: [],
      subject: 'Work',
      message: 'Hi Sir,',
    });
    assert.match(mail.html, /Checked &lt;twice&gt;/);
    assert.match(mail.text, /Work Name: Error report\nChecked <twice>: Yes/);
    assert.doesNotMatch(mail.html, /No\. of Fixed/);
  });
});
