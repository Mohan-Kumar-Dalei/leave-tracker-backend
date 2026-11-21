# Notes to comments in Google Sheets

The work tracker's **Export sheet** puts each day's comments on the achieved
cell as a plain note. `NotesToComments.gs` turns those notes into real Google
Sheets comments (the Ctrl+Alt+M kind), on the same cells, with the lead's
answers as replies.

## Set it up once, in the Google Sheet

1. Open the exported file in Google Sheets (File → Import, or open it from
   Drive and save it as a Google Sheet).
2. Extensions → Apps Script.
3. Paste `NotesToComments.gs` over the code that is there.
4. Project Settings (gear) → tick **Show "appsscript.json" manifest file in
   editor**. Open `appsscript.json` and paste this folder's `appsscript.json`
   over it. (Or: Services + → add **Drive API**, version v3, and
   **Google Sheets API**.)
5. Save, then reload the sheet. A **Work tracker** menu shows up.

## Each time

Work tracker → **Turn notes into comments (this tab)**, or **(all tabs)**.
The first time, Google asks you to allow the script on your account.

- Comments carry the name of whoever runs it; each keeps its
  "Name (when):" line, so it is clear who said what.
- Each cell with a comment gets a "warning only" protected range named
  `comment-anchor`. It blocks nobody: editing that cell shows a warning that
  can be dismissed. Do not remove these ranges, or the comments come off
  their cells.
- A run stops before Apps Script's 6 minute limit. If it says some are left,
  run it again: it only picks up notes that are still there.
