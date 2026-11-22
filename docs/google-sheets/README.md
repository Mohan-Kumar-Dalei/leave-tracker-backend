# Notes to comments in Google Sheets

The work tracker's **Export sheet** puts each day's comments on the achieved
cell as a plain note. `NotesToComments.gs` turns those notes into real Google
Sheets comments (the Ctrl+Alt+M kind), on the same cells, with the lead's
answers as replies.

Every exported file opened in Google Sheets is a new file, and a script pasted
into one file does not come with the next. So set it up **once**, one of these
two ways, and nothing needs pasting again.

## Way 1 (best): a web app, set up once

1. Go to [script.google.com](https://script.google.com) → **New project**. Name
   it "Notes to comments".
2. Paste `NotesToComments.gs` over the code that is there.
3. Project Settings (gear) → tick **Show "appsscript.json" manifest file in
   editor**. Open `appsscript.json` and paste this folder's `appsscript.json`
   over it.
4. **Deploy → New deployment** → type **Web app** → Deploy. Google asks you
   to allow the script on your account once.
5. Copy the web app link and bookmark it.

Each time: open the exported file in Google Sheets, copy its link, open the
bookmarked page, paste the link, press **Turn notes into comments**.

The page is only for you ("Who has access: Only myself"). To let your team
leads use it too, change the deployment's access to your organisation; each
of them then runs it as themselves.

## Way 2: one Google Sheet that keeps the script

1. Make one Google Sheet, for example "Work tracker".
2. In it: Extensions → Apps Script, paste `NotesToComments.gs` and the
   `appsscript.json` as in steps 2 and 3 above. Save, reload the sheet.
3. Each time: in that same sheet, **File → Import → Upload** the exported
   file and choose **Replace spreadsheet** (or **Insert new sheet(s)** to
   keep the old months). The file stays the same, so the script stays.
4. **Work tracker** menu → **Turn notes into comments**.

## Good to know

- Google gives each comment the name of whoever runs the script, and the
  time it ran. So each comment's first line keeps who wrote it and when
  ("Mohan Kumar Dalei · 21 Nov, 11:13 pm"); when a day has two, the second
  becomes a reply.
- Each cell with a comment gets a "warning only" protected range named
  `comment-anchor`. It blocks nobody: editing that cell shows a warning that
  can be dismissed. Do not remove these ranges, or the comments come off
  their cells.
- A run stops before Apps Script's 6 minute limit. If it says some are left,
  run it again: it only picks up notes that are still there.
- Free: it runs on your own Google account with the Drive and Sheets APIs.
