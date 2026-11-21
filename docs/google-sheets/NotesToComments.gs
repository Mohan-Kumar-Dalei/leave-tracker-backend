/**
 * Work tracker: turns the notes in this Google Sheet into real comments,
 * the kind Ctrl+Alt+M makes, each on its own cell.
 *
 * The work tracker's "Export sheet" puts each day's comments on the achieved
 * cell as a plain note:
 *
 *   Mohan Kumar Dalei (21 Nov, 19:39):
 *   Task Sourcing
 *   Fixed 60
 *
 *   Aswini Kumar Sahoo (21 Nov, 20:05):
 *   Good, keep it up
 *
 * This script makes the first one a comment and the ones after it replies to
 * it, then takes the note off the cell. Comments carry the name of whoever
 * runs the script, so each keeps its "Name (when):" line.
 *
 * How a comment is tied to a cell: Google Sheets does not take "C5" as a
 * comment's place. It takes the id of a range inside the sheet, and the
 * Sheets API gives such an id for a protected range. So each cell gets a
 * "warning only" protected range (it blocks nobody; editing the cell shows a
 * "be careful" message, which can be dismissed), and the comment is made on
 * that range's id with the Drive API. Removing that protected range would
 * untie the comment from the cell, so leave the "comment-anchor" ranges be.
 *
 * Needs the advanced services "Drive API" (v3) and "Google Sheets API" (v4),
 * see appsscript.json. Free: they run on your own Google account.
 */

const ANCHOR = 'comment-anchor';
const CHUNK = 40; // cells per Sheets API call
const MAX_MS = 5 * 60 * 1000; // Apps Script stops a run at 6 minutes
// "Name (21 Nov, 19:39):", the line each comment in a note starts with.
const HEADER = /^.+ \(\d{1,2} [A-Za-z]{3},? \d{1,2}:\d{2}\):$/;

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('Work tracker')
    .addItem('Turn notes into comments (this tab)', 'notesToCommentsThisTab')
    .addItem('Turn notes into comments (all tabs)', 'notesToCommentsAllTabs')
    .addToUi();
}

function notesToCommentsThisTab() {
  run_([SpreadsheetApp.getActiveSheet()]);
}

function notesToCommentsAllTabs() {
  run_(SpreadsheetApp.getActiveSpreadsheet().getSheets());
}

function run_(tabs) {
  const ui = SpreadsheetApp.getUi();
  const started = Date.now();
  let done = 0;
  let left = 0;
  const failed = [];
  for (const tab of tabs) {
    const result = convertTab_(tab, started, failed);
    done += result.done;
    left += result.left;
  }
  const lines = [`${done} ${done === 1 ? 'note is' : 'notes are'} now comments.`];
  if (left) lines.push(`Time ran out with ${left} left. Run it again to do the rest.`);
  if (failed.length) lines.push(`Could not do ${failed.length}, their notes are still there: ${failed.slice(0, 10).join(', ')}${failed.length > 10 ? '...' : ''}`);
  if (!done && !left && !failed.length) lines.push('There were no notes to turn into comments.');
  ui.alert('Work tracker', lines.join('\n\n'), ui.ButtonSet.OK);
}

// The notes of one tab, a chunk of cells at a time.
function convertTab_(tab, started, failed) {
  const fileId = tab.getParent().getId();
  const range = tab.getDataRange();
  const notes = range.getNotes();
  const cells = [];
  notes.forEach((row, r) =>
    row.forEach((note, c) => {
      if (note && note.trim()) cells.push({ row: range.getRow() + r, col: range.getColumn() + c, note });
    }),
  );

  let done = 0;
  for (let i = 0; i < cells.length; i += CHUNK) {
    if (Date.now() - started > MAX_MS) return { done, left: cells.length - i };
    const chunk = cells.slice(i, i + CHUNK);
    const made = Sheets.Spreadsheets.batchUpdate(
      {
        requests: chunk.map((cell) => ({
          addProtectedRange: {
            protectedRange: {
              range: {
                sheetId: tab.getSheetId(),
                startRowIndex: cell.row - 1,
                endRowIndex: cell.row,
                startColumnIndex: cell.col - 1,
                endColumnIndex: cell.col,
              },
              description: ANCHOR,
              warningOnly: true,
            },
          },
        })),
      },
      fileId,
    );
    chunk.forEach((cell, k) => {
      const anchorId = made.replies[k].addProtectedRange.protectedRange.protectedRangeId;
      const place = `${tab.getName()}!${tab.getRange(cell.row, cell.col).getA1Notation()}`;
      try {
        const [first, ...answers] = partsOf_(cell.note);
        const comment = Drive.Comments.create(
          { content: first, anchor: JSON.stringify({ type: 'workbook-range', uid: 0, range: String(anchorId) }) },
          fileId,
          { fields: 'id' },
        );
        for (const answer of answers) Drive.Replies.create({ content: answer }, fileId, comment.id, { fields: 'id' });
        tab.getRange(cell.row, cell.col).clearNote();
        done += 1;
      } catch (error) {
        // The note stays; its unused anchor goes, so the cell is as it was.
        failed.push(place);
        console.error(`${place}: ${error.message}`);
        try {
          Sheets.Spreadsheets.batchUpdate({ requests: [{ deleteProtectedRange: { protectedRangeId: anchorId } }] }, fileId);
        } catch (ignored) {
          // Left over: it only shows a warning when the cell is edited.
        }
      }
    });
  }
  return { done, left: 0 };
}

// A note split into its comments: a new one starts at each "Name (when):"
// line that follows a blank line. A note written by hand is one comment.
function partsOf_(note) {
  const parts = [];
  let current = [];
  const lines = String(note).replace(/\r\n/g, '\n').split('\n');
  lines.forEach((line, index) => {
    const starts = HEADER.test(line.trim()) && (index === 0 || lines[index - 1].trim() === '');
    if (starts && current.length) {
      parts.push(current.join('\n').trim());
      current = [];
    }
    current.push(line);
  });
  if (current.length) parts.push(current.join('\n').trim());
  return parts.filter(Boolean);
}
