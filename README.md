# TeamDesk API

*Every leave, every target, one desk.*

The backend of **TeamDesk**, the internal HR and work app for Contify. It is a REST API built with Node.js, Express and MongoDB. It covers four modules:

| Module | What it does |
| --- | --- |
| **Leave Tracker** | Leave requests, balances, holidays, approvals, leave mails in the team's own format, team calendar |
| **Work Tracker** | Daily targets and achieved work for Content Integration, with comments, reports and an Excel export that matches the team's Google Sheet |
| **Time Tracker** | Projects and jobs, daily time logs with a timer, weekly timesheets sent for approval, reports and Excel export |
| **Attendance** | Check-in and check-out, the day read as Present, Half day or Absent, regularization requests, the team's board and a monthly Excel |

Around them sit the organisation (departments, managers, assistant managers, team leads, invites and join links), notifications with live updates, profile photos and the dashboard weather.

The React frontend lives in [leave-tracker-frontend](https://github.com/Mohan-Kumar-Dalei/leave-tracker-frontend).

## Architecture

![System architecture](docs/diagrams/architecture.png)

- The browser loads the React app from **AWS Amplify** (CloudFront). Amplify rewrites every `/api/*` call to this API, so the app and the API share one origin and the session can live in httpOnly cookies.
- The API runs on an **AWS EC2** server (t3.micro, Mumbai) behind **nginx**, which ends TLS (Let's Encrypt) and forwards to Node on `127.0.0.1:5000`. **PM2** keeps the process running and restarts it on failure.
- Data lives in **MongoDB Atlas**, reached through **Mongoose** models.
- Open browser tabs keep one **server-sent events** stream each, so approvals, new requests and check-ins show up without a refresh.
- Outside services: **Gmail SMTP** (leave mails sent from the person's own Gmail with an App Password), **ImageKit** (profile photos, uploaded straight from the browser with a signature from this API) and **Open-Meteo** (weather on the dashboard, fetched by the server).

## Tech stack

### Runtime and framework

| Tool | Version | Used for |
| --- | --- | --- |
| Node.js | 24 (needs 20 or newer) | Runtime, ES modules, built-in `node:test` runner and `crypto` |
| Express | 5 | HTTP server and routing. Express 5 passes errors from async handlers to the error middleware by itself |
| MongoDB Atlas | managed | Database |
| Mongoose | 9 | Schemas, indexes (unique and case-insensitive), validation and `toJSON` shaping of every model |
| PM2 | process manager | Keeps the API alive on the server (`ecosystem.config.cjs`, one process because live streams are held in memory) |
| nginx | web server | TLS, reverse proxy and an extra rate limit in front of Node |

### Libraries

| Package | Used for |
| --- | --- |
| `zod` 4 | A strict schema for the params, query and body of every route; unknown fields are rejected |
| `jsonwebtoken` | Short-lived access tokens (15 minutes) |
| `bcryptjs` | Password hashing, cost 12 |
| `cookie-parser` | Reads the session cookies |
| `cors` | Allows only the listed frontend origins, with credentials |
| `helmet` | Security headers, a strict Content Security Policy and HSTS |
| `express-rate-limit` | Separate limits for the API, sign-in, sign-up, password mails, leave requests and App Passwords |
| `compression` | gzip for responses (not for the live stream) |
| `morgan` | Request logs |
| `nodemailer` | Sends leave mails and system mails over SMTP |
| `sanitize-html` | Cleans the HTML of mail signatures before it is stored or sent |
| `exceljs` | Excel exports: the work sheet with colours, formulas and comment notes, time reports, the attendance month |
| `dotenv` | Reads `.env` once at start-up |
| `supertest` (dev) | Drives the API in tests |

### Integrations

| Service | How it is used |
| --- | --- |
| Gmail SMTP + App Passwords | Each person can link their Gmail with a 16 letter App Password. Leave applications and replies then go from their own address, in one thread. The App Password is stored encrypted (AES-256-GCM) |
| ImageKit | Profile photos. The API hands out a one-time upload signature; the browser uploads directly; the API then checks with ImageKit that the file is an image in our folder before saving it |
| Open-Meteo | Current weather for the dashboard's sky banner. Free, no key, cached for 10 minutes per place |

## How the work is organised

![Work structure](docs/diagrams/work-structure.png)

Roles, from the top: **HR / Owner** (the whole company), **Manager** (one or more departments), **Assistant Manager** (the department's admin), **Team Lead** (gives work targets) and **Employee**. Who sees and approves what is decided in one place, `src/services/scope.js`:

- `scopeOf(user)` returns the departments a person looks after (`null` means the whole company).
- `reviewersFor(person)` finds who decides a request: the assistant manager the manager chose for that person, else the assistant manager above them in the tree, else the department's manager. An assistant manager's request goes to the manager, a manager's to HR.
- `canReview(reviewer, person)` is checked again on every decision: never your own, and only inside your departments.

The same chain is used for leave, timesheets and attendance regularizations.

### How a request moves

![Request flow](docs/diagrams/request-flow.png)

## Module rules

### Leave

- The working week is Monday to Saturday. Sundays (`WEEKEND_DAYS`) and public holidays inside a leave are not counted. Restricted holidays are.
- A leave can be a full day, a half day (first half 10:00 to 14:00, second half 14:00 to 18:00), or several days with some of them as half days.
- Available is entitled minus earlier usage, approved and pending days, so pending requests hold their days. Balances are calculated from leave records, never stored as a counter.
- Requests cannot overlap, cross a year end or exceed the balance. Leave Without Pay has no limit.
- Restricted holiday leave must be on a restricted holiday, once per holiday.
- The application and the reply are mailed in the team's format, from the person's own Gmail when linked, with the usual CC list.

### Work Tracker

- Every department has it. A department's own people and assistant managers see its work; HR and the managers see it too unless its assistant manager makes it private. Other departments never see it.
- Team leads and assistant managers set daily targets; each person fills in what they achieved and what came of it (counts per outcome). The counts are written as the day's comment in the team's format.
- Sundays, public holidays and full days of leave count as zero. The Excel export keeps the sheet's colours, formulas and comment notes.

### Time Tracker

- Assistant managers, managers and HR keep the projects and jobs. Projects are company-wide. A job can be for everyone or for chosen people, with dates and an estimate.
- People log time per day (project, job, work item, billable or not, description, hours) or with a timer. A day holds at most 24 hours, and days to come cannot be logged.
- A week is sent as a timesheet to the leave approver. While it waits, or once approved, its logs are locked. A rejected timesheet (a reason is required) frees its logs to be fixed and sent again.
- Reports group the hours by project, job, person, billing or date, for the people the viewer looks after, with an Excel export.

### Attendance

Read the way Zoho People does it, in strict mode with "first check-in and last check-out":

- The day's hours run from the first check-in to the last check-out. People can check in and out several times.
- With the shift 10:00 to 18:00 and 10 grace minutes, 10:07 to 17:55 counts as a full day.
- Everyone's shift is 10:00 to 18:00. 8 hours make **Present**; checked in and out with fewer hours is a **Half day**; no check-in (or no check-out) is **Absent**. With half a day of leave, 4 hours make Present.
- A day gone by whose last check-out is missing is **Absent** until it is regularized.
- **Regularization:** up to 3 requests a month (waiting and approved ones count; withdrawn and rejected ones give the turn back), for days in the last 30 days, never today. Approved, the day takes the asked times and counts as Present.
- Days before attendance started (`ATTENDANCE_START`, or the first check-in) and before someone joined are never shown as Absent, for anyone, even if someone checked in to try it then.

All of these numbers are settings (see `.env.example`).

## Security

![Security in layers](docs/diagrams/security-layers.png)

What is in place, how it works, and what it protects against:

| Control | How it works | Protects against |
| --- | --- | --- |
| HTTPS everywhere | Let's Encrypt TLS on nginx, CloudFront TLS on the frontend, HSTS once `COOKIE_SECURE=true` | Eavesdropping on passwords and cookies, downgrade to plain HTTP |
| Private API port | Node listens on `127.0.0.1:5000`; only nginx is reachable, and the EC2 firewall opens only 22, 80 and 443 | Direct attacks on the Node process |
| Security headers | `helmet` with a strict CSP (`default-src 'none'`, `frame-ancestors 'none'`), `nosniff`, no `x-powered-by` | Cross-site scripting, clickjacking, MIME sniffing, server fingerprinting |
| Session cookies | Access JWT (15 minutes) and refresh token (7 days) in httpOnly, Secure, SameSite=Strict cookies; JavaScript never sees a token | Token theft through XSS, session hijacking |
| Refresh token rotation | Each refresh token is used once and stored only as a SHA-256 hash; reusing an old one revokes the whole family | Replay of a stolen refresh token |
| Password storage | bcrypt with cost 12; only the hash is stored; a password needs 10+ characters with a letter and a number | Password leaks from a database copy, weak passwords |
| Sign-in protection | Lock for 15 minutes after 5 failed attempts; the same error and timing for unknown emails (a dummy hash is compared) | Brute force, credential stuffing, finding which emails have accounts |
| Rate limits | API 600 per 15 minutes, sign-in 20 per 15 minutes, password mails 5 per hour, sign-ups 10 per hour, leave requests 60 per hour, App Passwords 10 per 15 minutes, plus nginx | Brute force, mail spam, abuse that slows the server |
| CSRF defence | SameSite=Strict cookies and an Origin allowlist on every write (`originCheck`), CORS limited to the app's origins | Cross-site request forgery |
| Input validation | A strict Zod schema on every route; keys starting with `$` or holding `.`, `__proto__` and `constructor` are stripped; 32 KB body limit; search text is regex-escaped | NoSQL operator injection, prototype pollution, mass assignment (for example setting your own role), oversized payloads, regex denial of service |
| Access control | The user is reloaded on every request; every route checks role and department scope; nobody approves their own request | Seeing or changing other departments' data (IDOR), privilege escalation, deactivated users keeping access |
| HTML cleaning | Mail signatures pass through `sanitize-html`; mail text is escaped | Stored XSS and HTML injection through mails |
| Secrets at rest | Gmail App Passwords are encrypted with AES-256-GCM; the key exists only in the server's `.env` | A database copy being used to send mail as staff |
| Photo uploads | One-time signed upload, then a server check that the file is an image in our folder, 2 MB at most; the ImageKit private key never leaves the server | Malicious files, key leakage, someone else's file on a profile |
| Spreadsheet exports | Cells starting with `=`, `+`, `-` or `@` get a leading apostrophe; numbers stay numbers | CSV and formula injection when exports are opened in Excel |
| Error handling | No stack traces in production; generic messages | Leaking internals to attackers |
| Privacy | A shared location is rounded to about 10 km before use; the weather is fetched by the server, not the browser | Tracking people's exact location |
| Secrets and personal data out of Git | `.env`, `.env.passwords` and `data/` (the real roster) are ignored; the repositories are public | Leaking keys or employee data through GitHub |

## Project structure

```
src/
  app.js            Express app: security middleware, routes, error handler
  server.js         Connects to MongoDB and starts the server
  config/           env.js (every setting, checked with Zod), db.js
  middleware/       auth (JWT cookie), validate (Zod), security (limits, origin, key stripping), errors
  models/           Mongoose models (see below)
  routes/           One file per area: auth, me, leaves, admin, team, catalog, notifications,
                    org, departments, join, work, time, attendance
  services/         Rules and helpers: scope (who sees and approves), balances, leaveDays,
                    leaveMail, mail, appPassword, secretBox, signature, notify, events (SSE),
                    workSheet, attendance, imagekit, weather, tokens
  utils/            dates (calendar days in UTC), http (errors, CSV), schemas (shared Zod rules)
test/               api, leave mail, Gmail, photo and weather tests
deploy/nginx.conf   The server's nginx site
docs/               AWS deploy guide, Google Sheets helper, diagrams
```

### Data model

| Collection | Holds |
| --- | --- |
| `User`, `RefreshToken` | People, roles, department, reporting line; refresh tokens as hashes |
| `Department`, `OrgInvite`, `JoinRequest` | Departments with their manager and admins, invitations and join requests |
| `Leave`, `LeaveType`, `Holiday`, `BalanceAdjustment`, `ImportedUsage` | Leave requests, types and quotas, holidays, manual balance changes, usage imported from the old sheet |
| `WorkEntry`, `WorkType`, `WorkComment` | Work Tracker targets and achieved work, kinds of work, day comments |
| `TimeProject`, `TimeJob`, `TimeLog`, `TimeTimer`, `Timesheet` | Time Tracker projects, jobs, logs, running timers and timesheets |
| `AttendanceDay`, `Regularization` | Check-in and check-out sessions per day, regularization requests |
| `Notification`, `AppPasswordLink` | Bell notifications, encrypted Gmail App Passwords |

## API overview

Everything is under `/api` and needs a session, except sign-in, password reset and the join pages.

| Area | Routes |
| --- | --- |
| Session | `POST /auth/login`, `/auth/logout`, `/auth/refresh`, `/auth/forgot-password`, `/auth/reset-password`, `/auth/change-password`, `GET /auth/me` |
| Me | `GET /me/summary`, `/me/leaves`, `/me/compose`, `/me/gmail`, `/me/photo/upload-auth`; profile, Gmail App Password and photo changes |
| Leave | `POST /leaves/preview`, `POST /leaves`, `PATCH /leaves/:id/cancel`, `GET /team-calendar`, `GET /leave-types`, `GET /holidays` |
| Admin | `GET /admin/overview`, `/admin/schedule`, `/admin/leaves`, `PATCH /admin/leaves/:id/review`, `/admin/employees` and balance adjustments |
| Organisation | `/org`, `/departments`, `/departments/mine`, `/join/*` (invites and join links), `/team`, `/team/totals` |
| Work Tracker | `GET /work/sheet`, `/work/sheet.xlsx`, `/work/sheet.csv`, `/work/departments`, `/work/types`; targets, entries and comments |
| Time Tracker | `GET /time/options`, `/time/projects`, `POST /time/projects`, `/time/jobs`, `GET/POST /time/logs`, `/time/timer/start`, `/time/timer/stop`, `/time/timesheets`, `/time/timesheets/:id/review`, `GET /time/reports`, `/time/reports.xlsx` |
| Attendance | `GET /attendance/status`, `POST /attendance/check-in`, `/attendance/check-out`, `GET /attendance/month`, `/attendance/regularizations`, `POST /attendance/regularizations/:id/review`, `GET /attendance/team`, `/attendance/team-month`, `/attendance/team.xlsx` |
| Live | `GET /notifications`, `GET /notifications/stream` (server-sent events) |
| Health | `GET /health` |

## Run it locally

You need Node 20 or newer and MongoDB on `localhost:27017`.

```bash
npm install
cp .env.example .env
```

Fill in `JWT_ACCESS_SECRET`, `SEED_ADMIN_EMAIL`, `SEED_ADMIN_PASSWORD_HASH` and `SEED_EMPLOYEE_PASSWORD_HASH`, then:

```bash
npm run seed:demo
npm run dev
```

`npm run seed` creates only the leave types, holidays and the first admin. `seed:demo` also adds sample employees and leaves, and refuses to run in production.

The API runs on `http://localhost:5000`. Without SMTP settings, mails are saved as HTML files in `.mail-outbox/`.

### Tests

```bash
npm test
```

The tests use `node:test` and `supertest` against a separate `leave_tracker_test` database (set `MONGO_URI` to point at a local MongoDB). They cover sign-in and sessions, leave rules and mails, the organisation, the Work Tracker, the Time Tracker and Attendance.

### Importing the real team

Real names, emails and leave numbers stay out of Git. They live in `data/roster.local.json`, and the `data/` folder is ignored. Starting passwords are bcrypt hashes in `.env.passwords`, which is also ignored. Both formats are described at the top of `src/importRoster.js`.

```bash
npm run seed
npm run import:roster -- data/roster.local.json
```

## Build and deploy

![Build and deploy](docs/diagrams/deploy-flow.png)

Work happens on the `work-tracker` branch. After it is checked locally and approved, `main` is fast-forwarded and pushed. On the server:

```bash
cd /var/www/leave-tracker/api
git pull --ff-only
npm ci --omit=dev
pm2 restart leave-tracker-api --update-env && pm2 save
curl https://leavetracker.duckdns.org/api/health
```

The first-time server setup is in [docs/AWS_DEPLOY.md](docs/AWS_DEPLOY.md).
