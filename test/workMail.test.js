import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

process.env.NODE_ENV = 'test';
process.env.JWT_ACCESS_SECRET ??= 'test-secret-test-secret-test-secret-1234';
process.env.MONGO_URI ??= 'mongodb://localhost:27017/';

const { fromColumns, workDetailsMail, workMessage, workTable } = await import('../src/services/workMail.js');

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
    assert.equal(table.works.length, 1);
    assert.equal(table.works[0].label, 'Work Name');
    assert.equal(table.works[0].name, 'Sourcing - Sourcing Error Report');
    assert.deepEqual(
      table.works[0].rows.map((row) => [row.label, row.value]),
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

  it('puts each piece of work under the last, with only what came of it', () => {
    const rss = {
      task: 'Broken RSS',
      achieved: null,
      breakdown: [
        { label: 'Webpage issue', count: 4 },
        { label: 'webpage Issue', count: 1 },
        { label: 'fixed', count: 10 },
        { label: 'Pending (doubt)', count: 2 },
      ],
    };
    const table = workTable({ entries: [sourcing, rss], counts: [{ label: 'Unique', count: 3 }], notes: ['Site down'] });
    assert.deepEqual(
      table.works.map((work) => work.name),
      ['Sourcing - Sourcing Error Report', 'Broken RSS', 'Other counts'],
    );
    const rows = (index) => table.works[index].rows.map((row) => `${row.label} ${row.value}`);
    assert.deepEqual(rows(1), ['Total Number 17', 'No. of Fixed 10', 'No. of Webpage issue 5', 'Pending 2', 'Other issue 0']);
    assert.deepEqual(rows(2), ['No. of Unique 3', 'Pending 0', 'Other issue 0']);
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
      table: fromColumns({
        label: 'Work Name',
        columns: ['Error report', 'RSS'],
        rows: [{ label: 'Checked <twice>', values: ['Yes', 'No'] }],
        note: '',
      }),
      to: ['sir@example.com'],
      cc: [],
      subject: 'Work',
      message: 'Hi Sir,',
    });
    assert.match(mail.html, /Checked &lt;twice&gt;/);
    assert.match(mail.text, /Work Name: Error report\nChecked <twice>: Yes\n\nWork Name: RSS\nChecked <twice>: No/);
    assert.doesNotMatch(mail.html, /No\. of Fixed/);
  });
});
