/**
 * Work tracker: turns the notes in this Google Sheet into real comments,
 * the kind Ctrl+Alt+M makes, each on its own cell.
 *
 * The work tracker's "Export sheet" puts each day's comments on the achieved
 * cell as a plain note, each starting with who wrote it and when. When a day
 * has more than one, a line of "=" keeps them apart:
 *
 *   Mohan Kumar Dalei · 21 Nov, 11:13 pm
 *   Sourcing Error Report:- 53
 *   ----------------------------
 *   Fixed :- 46
 *   ----------------------------
 *   ==========
 *   Aswini Kumar Sahoo · 22 Nov, 9:05 am
 *   Good, keep it up
 *
 * This script makes the first one a comment and the ones after it replies to
 * it, then takes the note off the cell. Older exports started each one with
 * a "Name (21 Nov, 19:39):" line; that line is dropped.
 *
 * How a comment is tied to a cell: Google Sheets does not take "C5" as a
 * comment's place. It takes the id of a range inside the sheet, and the
 * Sheets API gives such an id for a protected range. So each cell gets a
 * "warning only" protected range (it blocks nobody; editing the cell shows a
 * "be careful" message, which can be dismissed), and the comment is made on
 * that range's id with the Drive API. Removing that protected range would
 * untie the comment from the cell, so leave the "comment-anchor" ranges be.
 *
 * Two ways to run it (see README.md):
 * - Once, as a web app: a page where you paste any sheet's link and press
 *   the button. Set up once, it works for every exported sheet.
 * - Pasted into one sheet (Extensions -> Apps Script): a "Work tracker" menu
 *   in that sheet.
 *
 * Needs the advanced services "Drive API" (v3) and "Google Sheets API" (v4),
 * see appsscript.json. Free: they run on your own Google account.
 */

const ANCHOR = 'comment-anchor';
const CHUNK = 40; // cells per Sheets API call
const MAX_MS = 5 * 60 * 1000; // Apps Script stops a run at 6 minutes
// "Name (21 Nov, 19:39):", the line each comment started with in older exports.
const HEADER = /^.+ \(\d{1,2} [A-Za-z]{3},? \d{1,2}:\d{2}\):$/;
// A line of "=" between two comments on the same day.
const BREAK = /^={5,}$/;

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('Work tracker')
    .addItem('Turn notes into comments (this tab)', 'notesToCommentsThisTab')
    .addItem('Turn notes into comments (all tabs)', 'notesToCommentsAllTabs')
    .addToUi();
}

function notesToCommentsThisTab() {
  alert_(convert_([SpreadsheetApp.getActiveSheet()]));
}

function notesToCommentsAllTabs() {
  alert_(convert_(SpreadsheetApp.getActiveSpreadsheet().getSheets()));
}

function alert_(lines) {
  const ui = SpreadsheetApp.getUi();
  ui.alert('Work tracker', lines.join('\n\n'), ui.ButtonSet.OK);
}

/* ---------- The web app: paste a sheet's link, press the button ---------- */

function doGet() {
  return HtmlService.createHtmlOutput(PAGE)
    .setTitle('Notes to comments')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

// Called by the page: every tab of the sheet the link points to.
function convertByLink(link) {
  const text = String(link || '').trim();
  const match = text.match(/\/d\/([a-zA-Z0-9_-]{20,})/);
  const id = match ? match[1] : text;
  if (!/^[a-zA-Z0-9_-]{20,}$/.test(id)) throw new Error('Paste the link of a Google Sheet (docs.google.com/spreadsheets/d/...).');
  const book = SpreadsheetApp.openById(id);
  return { name: book.getName(), lines: convert_(book.getSheets()) };
}

const PAGE = `<!doctype html>
<html><head><base target="_top"><style>
  body { font: 15px/1.5 system-ui, 'Segoe UI', Arial, sans-serif; color: #12141a; background: #f5f6f8; margin: 0; padding: 32px 16px; }
  main { max-width: 560px; margin: 0 auto; background: #fff; border: 1px solid #e6e8ec; border-radius: 14px; padding: 24px; }
  h1 { font-size: 20px; margin: 0 0 4px; } p { color: #626979; margin: 0 0 16px; }
  input { width: 100%; box-sizing: border-box; height: 42px; border: 1px solid #d5d8de; border-radius: 9px; padding: 0 12px; font: inherit; }
  button { margin-top: 12px; height: 42px; padding: 0 18px; border: 0; border-radius: 9px; background: #2f5bea; color: #fff; font: inherit; font-weight: 600; cursor: pointer; }
  button:disabled { opacity: .6; cursor: default; }
  #out { margin-top: 16px; white-space: pre-wrap; } .bad { color: #c8363b; }
</style></head><body><main>
  <h1>Notes to comments</h1>
  <p>Paste the link of a Google Sheet made from the work tracker's export. Every note in it becomes a real comment on its cell.</p>
  <input id="link" placeholder="https://docs.google.com/spreadsheets/d/..." autocomplete="off">
  <button id="go">Turn notes into comments</button>
  <div id="out" role="status"></div>
</main><script>
  const go = document.getElementById('go'), out = document.getElementById('out');
  go.onclick = () => {
    go.disabled = true; out.className = ''; out.textContent = 'Working... this can take a few minutes for a full month.';
    google.script.run
      .withSuccessHandler((r) => { go.disabled = false; out.textContent = [r.name].concat(r.lines).join(String.fromCharCode(10, 10)); })
      .withFailureHandler((e) => { go.disabled = false; out.className = 'bad'; out.textContent = e.message || String(e); })
      .convertByLink(document.getElementById('link').value);
  };
</script></body></html>`;

/* ---------- Turning notes into comments ---------- */

// Returns what it did, as lines to show.
function convert_(tabs) {
  const started = Date.now();
  let done = 0;
  let left = 0;
  const failed = [];
  for (const tab of tabs) {
    const result = convertTab_(tab, started, failed);
    done += result.done;
    left += result.left;
  }
  const lines = done ? [`${done} ${done === 1 ? 'note is' : 'notes are'} now comments.`] : [];
  if (left) lines.push(`Time ran out with ${left} left. Run it again to do the rest.`);
  if (failed.length) lines.push(`Could not do ${failed.length}, their notes are still there: ${failed.slice(0, 10).join(', ')}${failed.length > 10 ? '...' : ''}`);
  if (!done && !left && !failed.length) lines.push('There were no notes to turn into comments.');
  return lines;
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

// A note split into its comments: a new one starts after a line of "=",
// or (older exports) at a "Name (when):" line after a blank line, and that
// line is left out. A note written by hand is one comment.
function partsOf_(note) {
  const parts = [];
  let current = [];
  const close = () => {
    const text = current.join('\n').trim();
    if (text) parts.push(text);
    current = [];
  };
  const lines = String(note).replace(/\r\n/g, '\n').split('\n');
  lines.forEach((line, index) => {
    if (BREAK.test(line.trim())) return close();
    if (HEADER.test(line.trim()) && (index === 0 || lines[index - 1].trim() === '')) return close();
    current.push(line);
  });
  close();
  return parts;
}
