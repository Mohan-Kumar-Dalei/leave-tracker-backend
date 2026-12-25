import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { gzipSync } from 'node:zlib';

process.env.NODE_ENV = 'test';
process.env.MONGO_DB_NAME = 'leave_tracker_test';
process.env.JWT_ACCESS_SECRET ??= 'test-secret-test-secret-test-secret-1234';
process.env.MONGO_URI ??= 'mongodb://localhost:27017/';
process.env.CLIENT_ORIGINS = 'http://localhost:5173';
process.env.WEEKEND_DAYS = '0';

const { default: bcrypt } = await import('bcryptjs');
const { default: mongoose } = await import('mongoose');
const { default: request } = await import('supertest');
const { createApp } = await import('../src/app.js');
const { connectDb } = await import('../src/config/db.js');
const { default: BalanceAdjustment } = await import('../src/models/BalanceAdjustment.js');
const { default: Department } = await import('../src/models/Department.js');
const { default: Holiday } = await import('../src/models/Holiday.js');
const { default: ImportedUsage } = await import('../src/models/ImportedUsage.js');
const { default: Leave } = await import('../src/models/Leave.js');
const { default: JoinRequest } = await import('../src/models/JoinRequest.js');
const { default: LeaveType } = await import('../src/models/LeaveType.js');
const { default: User } = await import('../src/models/User.js');
const { parseDay } = await import('../src/utils/dates.js');
const { countLeaveDays } = await import('../src/services/leaveDays.js');
const { toCsv } = await import('../src/utils/http.js');

const PASSWORD = 'correct-horse-42';
const YEAR = 2031; // Far from today so nothing depends on the real calendar.
let passwordHash;
let app;
let casual;
let rh;
let lwp;

async function makeUser(overrides = {}) {
  const suffix = new mongoose.Types.ObjectId().toString().slice(-8);
  return User.create({
    name: 'Test Person',
    email: `person-${suffix}@example.com`,
    employeeId: `T-${suffix}`,
    passwordHash,
    ...overrides,
  });
}

async function signIn(user) {
  const agent = request.agent(app);
  await agent.post('/api/auth/login').send({ email: user.email, password: PASSWORD }).expect(200);
  return agent;
}

// HR is turned off for now; a manager organises the departments they run.
async function organiser() {
  const user = await makeUser({ role: 'admin', name: 'Org Manager', department: 'Head Office', designation: 'Manager' });
  await Department.create({ name: 'Head Office', manager: user._id });
  return signIn(user);
}

const apply = (agent, body) =>
  agent.post('/api/leaves').send({
    leaveTypeId: casual.id,
    reason: 'Family function',
    ...body,
  });

before(async () => {
  passwordHash = await bcrypt.hash(PASSWORD, 4);
  await connectDb();
  await mongoose.connection.dropDatabase();
  await User.init();
  await Leave.init();
  await Holiday.init();
  await LeaveType.init();
  app = createApp();
});

after(async () => {
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

beforeEach(async () => {
  await Promise.all([User.deleteMany({}), Leave.deleteMany({}), Holiday.deleteMany({}), LeaveType.deleteMany({})]);
  [casual, rh, lwp] = await LeaveType.create([
    { name: 'Casual', code: 'CL', annualQuota: 3 },
    { name: 'Restricted', code: 'RH', annualQuota: 1, restrictedHolidayOnly: true },
    { name: 'Unpaid', code: 'LWP', tracksBalance: false },
  ]);
});

describe('day counting', () => {
  it('skips Sundays and public holidays but not restricted holidays', async () => {
    await Holiday.create([
      { name: 'Public', date: parseDay('2031-03-05') },
      { name: 'Optional', date: parseDay('2031-03-06'), restricted: true },
    ]);
    // Mon 3 Mar to Sun 9 Mar 2031: 6 working days, minus 1 public holiday.
    const days = await countLeaveDays({ from: parseDay('2031-03-03'), to: parseDay('2031-03-09') });
    assert.equal(days, 5);
  });

  it('counts half a day for a half day session', async () => {
    const day = parseDay('2031-03-03');
    assert.equal(await countLeaveDays({ from: day, to: day, session: 'first' }), 0.5);
  });
});

describe('auth', () => {
  it('sets httpOnly strict cookies and never returns the password hash', async () => {
    const user = await makeUser();
    const res = await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD }).expect(200);

    const cookies = res.headers['set-cookie'].join(';');
    assert.match(cookies, /HttpOnly/);
    assert.match(cookies, /SameSite=Strict/);
    assert.equal(res.body.user.passwordHash, undefined);
  });

  it('gives the same error for a wrong password and an unknown email', async () => {
    const user = await makeUser();
    const wrong = await request(app).post('/api/auth/login').send({ email: user.email, password: 'nope' });
    const missing = await request(app).post('/api/auth/login').send({ email: 'x@example.com', password: 'nope' });
    assert.equal(wrong.status, 401);
    assert.equal(missing.status, 401);
    assert.equal(wrong.body.message, missing.body.message);
  });

  it('locks the account after five failed attempts', async () => {
    const user = await makeUser();
    for (let i = 0; i < 5; i += 1) {
      await request(app).post('/api/auth/login').send({ email: user.email, password: 'nope' }).expect(401);
    }
    const res = await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD });
    assert.equal(res.status, 401);
    assert.match(res.body.message, /Too many attempts/);
  });

  it('rejects NoSQL operators in the login body', async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .send({ email: { $gt: '' }, password: { $gt: '' } });
    assert.equal(res.status, 400);
  });

  it('rotates refresh tokens and kills the login when an old one comes back later', async () => {
    const user = await makeUser();
    const login = await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD });
    const oldCookie = login.headers['set-cookie'].find((cookie) => cookie.startsWith('lt_refresh'));

    await request(app).post('/api/auth/refresh').set('Cookie', oldCookie).expect(200);

    const { default: RefreshToken } = await import('../src/models/RefreshToken.js');
    await RefreshToken.updateMany({}, { $set: { revokedAt: new Date(Date.now() - 60000) } });

    await request(app).post('/api/auth/refresh').set('Cookie', oldCookie).expect(401);
  });

  it('lets an employee change their own password', async () => {
    const user = await makeUser();
    const agent = await signIn(user);
    const other = await signIn(user);
    const url = '/api/auth/change-password';

    await agent.post(url).send({ currentPassword: 'wrong-one-123', newPassword: 'brand-new-pass-1' }).expect(400);
    await agent.post(url).send({ currentPassword: PASSWORD, newPassword: 'short1' }).expect(400);
    await agent.post(url).send({ currentPassword: PASSWORD, newPassword: 'brand-new-pass-1' }).expect(200);

    await agent.get('/api/auth/me').expect(200);
    await other.get('/api/auth/me').expect(401);
    await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD }).expect(401);
    await request(app).post('/api/auth/login').send({ email: user.email, password: 'brand-new-pass-1' }).expect(200);
  });

  it('ends access at once when a user is deactivated', async () => {
    const user = await makeUser();
    const agent = await signIn(user);
    await agent.get('/api/auth/me').expect(200);
    await User.updateOne({ _id: user._id }, { isActive: false });
    await agent.get('/api/auth/me').expect(401);
  });
});

describe('access control', () => {
  it('blocks anonymous and employee access to admin routes', async () => {
    await request(app).get('/api/admin/overview').expect(401);
    const agent = await signIn(await makeUser());
    await agent.get('/api/admin/overview').expect(403);
    await agent.get('/api/admin/employees').expect(403);
  });

  it("does not let an employee cancel someone else's leave", async () => {
    const owner = await signIn(await makeUser());
    const other = await signIn(await makeUser());
    const { body } = await apply(owner, { from: '2031-03-03', to: '2031-03-03' }).expect(201);
    await other.patch(`/api/leaves/${body.leave.id}/cancel`).expect(403);
  });

  it('lets an employee take back a waiting request, not an approved one', async () => {
    const boss = await signIn(await makeUser({ role: 'admin', name: 'The Admin' }));
    const owner = await signIn(await makeUser());
    const waiting = (await apply(owner, { from: '2031-03-03', to: '2031-03-03' }).expect(201)).body.leave;
    await owner.patch(`/api/leaves/${waiting.id}/cancel`).expect(200);

    // A future leave, approved: the employee cannot cancel it, the admin can.
    const approved = (await apply(owner, { from: '2031-03-10', to: '2031-03-10' }).expect(201)).body.leave;
    await boss.patch(`/api/admin/leaves/${approved.id}/review`).send({ decision: 'approved' }).expect(200);
    const refused = await owner.patch(`/api/leaves/${approved.id}/cancel`).expect(409);
    assert.match(refused.body.message, /already approved/);
    await boss.patch(`/api/leaves/${approved.id}/cancel`).expect(200);
  });

  it('rejects writes from an origin that is not allowed', async () => {
    const user = await makeUser();
    await request(app)
      .post('/api/auth/login')
      .set('Origin', 'https://evil.example')
      .send({ email: user.email, password: PASSWORD })
      .expect(403);
  });

  it('never serves env or source files', async () => {
    const paths = ['/.env', '/.env.passwords', '/api/.env', '/api/env', '/package.json', '/src/config/env.js', '/data/roster.local.json'];
    const agent = await signIn(await makeUser());

    for (const path of paths) {
      assert.ok([401, 404].includes((await request(app).get(path)).status), path);
      const signedIn = await agent.get(path);
      assert.equal(signedIn.status, 404, path);
      assert.equal(signedIn.text.includes(process.env.JWT_ACCESS_SECRET), false, path);
    }

    const health = await request(app).get('/api/health');
    assert.equal(JSON.stringify(health.body).includes(process.env.JWT_ACCESS_SECRET), false);
    assert.deepEqual(Object.keys(health.body).sort(), ['database', 'status']);
  });

  it('sends security headers', async () => {
    const res = await request(app).get('/api/health');
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.headers['x-powered-by'], undefined);
    assert.ok(res.headers['content-security-policy']);
  });
});

describe('applying for leave', () => {
  it('books days against the balance and rejects more than is available', async () => {
    const agent = await signIn(await makeUser());
    await apply(agent, { from: '2031-03-03', to: '2031-03-04' }).expect(201);

    const res = await apply(agent, { from: '2031-03-10', to: '2031-03-11' });
    assert.equal(res.status, 409);
    assert.match(res.body.message, /You have 1 Casual left/);
  });

  it('rejects overlapping leave', async () => {
    const agent = await signIn(await makeUser());
    await apply(agent, { from: '2031-03-03', to: '2031-03-04' }).expect(201);
    await apply(agent, { from: '2031-03-04', to: '2031-03-04' }).expect(409);
  });

  it('rejects leave on a Sunday or a public holiday only', async () => {
    await Holiday.create({ name: 'Public', date: parseDay('2031-03-05') });
    const agent = await signIn(await makeUser());

    const sunday = await apply(agent, { from: '2031-03-09', to: '2031-03-09' });
    assert.equal(sunday.status, 400);
    assert.match(sunday.body.message, /Sunday or a holiday/);

    await apply(agent, { from: '2031-03-05', to: '2031-03-05' }).expect(400);
    const preview = await agent.post('/api/leaves/preview').send({ leaveTypeId: casual.id, from: '2031-03-09', to: '2031-03-09' });
    assert.equal(preview.status, 400);
  });

  it('takes chosen days of a longer leave as half days', async () => {
    const agent = await signIn(await makeUser());
    // Fri 7 to Mon 10 Mar 2031: Fri, Sat and Mon are working days, Sunday is off.
    const days = (await agent.get('/api/leaves/days?from=2031-03-07&to=2031-03-10').expect(200)).body.items;
    assert.deepEqual(
      days.map((item) => [item.date, item.off]),
      [
        ['2031-03-07', null],
        ['2031-03-08', null],
        ['2031-03-09', 'Weekend'],
        ['2031-03-10', null],
      ],
    );
    const halves = [
      { date: '2031-03-10', session: 'first' },
      { date: '2031-03-07', session: 'second' },
    ];
    const preview = await agent
      .post('/api/leaves/preview')
      .send({ leaveTypeId: casual.id, from: '2031-03-07', to: '2031-03-10', halfDays: halves })
      .expect(200);
    assert.equal(preview.body.days, 2);
    assert.equal(preview.body.available, 3);
    assert.equal(preview.body.availableAfter, 1);
    // The mail: the days in figures, then each working day on its own line.
    assert.equal(preview.body.sentence, 'I would like to request 2 days of Casual from 07/03/2031 to 10/03/2031');
    assert.equal(
      preview.body.breakdown,
      [
        'Leave breakdown:',
        '• 07/03/2031 (Friday): Second half',
        '• 08/03/2031 (Saturday): Full day',
        '• 10/03/2031 (Monday): First half',
      ].join('\n'),
    );
    assert.match(
      preview.body.draft,
      /from 07\/03\/2031 to 10\/03\/2031 due to \[reason\]\.\n\nLeave breakdown:\n• 07\/03\/2031 \(Friday\): Second half\n[\s\S]*\n\nPlease let me know if any handover details are needed\. Kindly consider and approve my request\.\n\nThanks & Regards,/,
    );
    // A longer leave of full days is broken down too; one day reads as before.
    const plain = (
      await agent.post('/api/leaves/preview').send({ leaveTypeId: casual.id, from: '2031-03-07', to: '2031-03-08' }).expect(200)
    ).body;
    assert.equal(plain.breakdown, 'Leave breakdown:\n• 07/03/2031 (Friday): Full day\n• 08/03/2031 (Saturday): Full day');
    const single = (
      await agent.post('/api/leaves/preview').send({ leaveTypeId: casual.id, from: '2031-03-07', to: '2031-03-07' }).expect(200)
    ).body;
    assert.equal(single.breakdown, '');
    assert.match(single.sentence, /one day of leave \(Casual\) on \(07\/03\/2031\)/);

    // A weekend, a date outside the leave, or the same date twice is refused.
    for (const halfDays of [
      [{ date: '2031-03-09', session: 'first' }],
      [{ date: '2031-03-11', session: 'first' }],
      [
        { date: '2031-03-07', session: 'first' },
        { date: '2031-03-07', session: 'second' },
      ],
    ]) {
      await apply(agent, { from: '2031-03-07', to: '2031-03-10', halfDays }).expect(400);
    }

    const leave = (await apply(agent, { from: '2031-03-07', to: '2031-03-10', halfDays: halves }).expect(201)).body.leave;
    assert.equal(leave.days, 2);
    assert.deepEqual(leave.halfDays, [
      { date: '2031-03-07', session: 'second' },
      { date: '2031-03-10', session: 'first' },
    ]);

    // On a one-day leave the half is its session.
    const one = (
      await apply(agent, { from: '2031-03-12', to: '2031-03-12', halfDays: [{ date: '2031-03-12', session: 'second' }] }).expect(201)
    ).body.leave;
    assert.equal(one.days, 0.5);
    assert.equal(one.session, 'second');
    assert.equal(one.halfDays, undefined);
  });

  it('counts Saturday as a working day', async () => {
    const agent = await signIn(await makeUser());
    const saturday = await apply(agent, { from: '2031-03-08', to: '2031-03-08' }).expect(201);
    assert.equal(saturday.body.leave.days, 1);

    const preview = await agent.post('/api/leaves/preview').send({ leaveTypeId: lwp.id, from: '2031-03-14', to: '2031-03-17' }).expect(200);
    assert.equal(preview.body.days, 3);
  });

  it('rejects reversed dates, fake dates and year crossing', async () => {
    const agent = await signIn(await makeUser());
    await apply(agent, { from: '2031-03-04', to: '2031-03-03' }).expect(400);
    await apply(agent, { from: '2031-02-30', to: '2031-03-03' }).expect(400);
    await apply(agent, { from: '2031-12-31', to: '2032-01-02' }).expect(400);
  });

  it('rejects extra fields such as a self approved status', async () => {
    const agent = await signIn(await makeUser());
    await apply(agent, { from: '2031-03-03', to: '2031-03-03', status: 'approved' }).expect(400);
  });

  it('lets unpaid leave go beyond any balance', async () => {
    const agent = await signIn(await makeUser());
    await apply(agent, { leaveTypeId: lwp.id, from: '2031-03-03', to: '2031-03-14' }).expect(201);
  });

  it('only allows restricted leave on a restricted holiday, once', async () => {
    await Holiday.create({ name: 'Optional', date: parseDay('2031-03-06'), restricted: true });
    const agent = await signIn(await makeUser());
    await apply(agent, { leaveTypeId: rh.id, from: '2031-03-05', to: '2031-03-05' }).expect(400);
    await apply(agent, { leaveTypeId: rh.id, from: '2031-03-06', to: '2031-03-06' }).expect(201);
    await apply(agent, { leaveTypeId: rh.id, from: '2031-03-06', to: '2031-03-06' }).expect(409);
  });
});

describe('leave from the old sheet', () => {
  it('counts against the balance and shows by month', async () => {
    const user = await makeUser();
    await ImportedUsage.deleteMany({});
    await ImportedUsage.create({ user: user._id, leaveType: casual._id, year: YEAR, month: 2, days: 2.5 });
    const agent = await signIn(user);

    const { body } = await agent.get(`/api/me/summary?year=${YEAR}`).expect(200);
    const row = body.balances.find((balance) => balance.leaveType.code === 'CL');
    assert.equal(row.booked, 2.5);
    assert.equal(row.available, 0.5);
    assert.equal(body.bookedThisYear, 2.5);
    assert.equal(body.monthly[1], 2.5);

    await apply(agent, { from: '2031-03-03', to: '2031-03-03' }).expect(409);
    await apply(agent, { from: '2031-03-03', to: '2031-03-03', session: 'first' }).expect(201);
  });
});

describe('review flow', () => {
  it('moves a request through approval and updates the summary', async () => {
    const employee = await signIn(await makeUser());
    const admin = await signIn(await makeUser({ role: 'admin' }));

    const { body } = await apply(employee, { from: '2031-03-03', to: '2031-03-04' }).expect(201);
    assert.equal(body.leave.status, 'pending');

    const reviewed = await admin.patch(`/api/admin/leaves/${body.leave.id}/review`).send({ decision: 'approved' }).expect(200);
    assert.equal(reviewed.body.leave.status, 'approved');

    const summary = await employee.get(`/api/me/summary?year=${YEAR}`).expect(200);
    const row = summary.body.balances.find((balance) => balance.leaveType.code === 'CL');
    assert.equal(row.approved, 2);
    assert.equal(row.available, 1);
  });

  it('stops the same request being decided twice', async () => {
    const employee = await signIn(await makeUser());
    const admin = await signIn(await makeUser({ role: 'admin' }));
    const { body } = await apply(employee, { from: '2031-03-03', to: '2031-03-03' }).expect(201);
    const url = `/api/admin/leaves/${body.leave.id}/review`;
    await admin.patch(url).send({ decision: 'approved' }).expect(200);
    await admin.patch(url).send({ decision: 'rejected', note: 'Changed my mind' }).expect(409);
  });

  it('needs a note to reject, and rejected days return to the balance', async () => {
    const employee = await signIn(await makeUser());
    const admin = await signIn(await makeUser({ role: 'admin' }));
    const { body } = await apply(employee, { from: '2031-03-03', to: '2031-03-05' }).expect(201);
    const url = `/api/admin/leaves/${body.leave.id}/review`;

    await admin.patch(url).send({ decision: 'rejected' }).expect(400);
    await admin.patch(url).send({ decision: 'rejected', note: 'Release week' }).expect(200);

    const summary = await employee.get(`/api/me/summary?year=${YEAR}`);
    const row = summary.body.balances.find((balance) => balance.leaveType.code === 'CL');
    assert.equal(row.available, 3);
  });

  it('blocks reviewing your own request when another admin exists', async () => {
    const first = await makeUser({ role: 'admin' });
    await makeUser({ role: 'admin' });
    const agent = await signIn(first);
    const { body } = await apply(agent, { from: '2031-03-03', to: '2031-03-03' }).expect(201);
    await agent.patch(`/api/admin/leaves/${body.leave.id}/review`).send({ decision: 'approved' }).expect(403);
  });

  it('creates a bell notification for the admin and the employee', async () => {
    const employee = await signIn(await makeUser());
    const admin = await signIn(await makeUser({ role: 'admin' }));
    const { body } = await apply(employee, { from: '2031-03-03', to: '2031-03-03' }).expect(201);

    const waitForUnread = async (agent) => {
      for (let i = 0; i < 20; i += 1) {
        const res = await agent.get('/api/notifications');
        if (res.body.unread > 0) return res.body;
        await new Promise((resolve) => {
          setTimeout(resolve, 25);
        });
      }
      return { unread: 0 };
    };

    assert.equal((await waitForUnread(admin)).unread, 1);
    await admin.patch(`/api/admin/leaves/${body.leave.id}/review`).send({ decision: 'approved' }).expect(200);
    assert.equal((await waitForUnread(employee)).unread, 1);
  });

  it('lets an admin set the password of a new employee', async () => {
    const agent = await signIn(await makeUser({ role: 'admin' }));
    const person = { name: 'New Joiner', email: 'new.joiner@example.com', employeeId: 'NEW-1' };

    await agent
      .post('/api/admin/employees')
      .send({ ...person, password: 'short1' })
      .expect(400);

    const { body } = await agent
      .post('/api/admin/employees')
      .send({ ...person, password: 'Joiner@2026' })
      .expect(201);
    assert.equal(body.user.passwordHash, undefined);
    assert.equal(JSON.stringify(body).includes('Joiner@2026'), false);

    await request(app).post('/api/auth/login').send({ email: person.email, password: 'Joiner@2026' }).expect(200);
  });

  it('needs a password to add an employee', async () => {
    const agent = await signIn(await makeUser({ role: 'admin' }));
    const person = { name: 'No Password', email: 'nopass@example.com', employeeId: 'NEW-2' };

    await agent.post('/api/admin/employees').send(person).expect(400);
    assert.equal(await User.countDocuments({ email: person.email }), 0);
  });

  it('has no password link route any more', async () => {
    const agent = await signIn(await makeUser({ role: 'admin' }));
    const person = await makeUser();
    await agent.post(`/api/admin/employees/${person.id}/invite`).expect(404);
  });

  it('lists the admin too, so they can open and correct their own balance', async () => {
    const admin = await makeUser({ role: 'admin', name: 'Head Admin' });
    await makeUser({ name: 'Regular Person' });
    const agent = await signIn(admin);

    const { body } = await agent.get('/api/admin/employees?status=all').expect(200);
    assert.deepEqual(body.items.map((user) => user.name).sort(), ['Head Admin', 'Regular Person']);
    assert.equal(body.total, 2);
    // Their own balance, like anyone's.
    await agent
      .post(`/api/admin/employees/${admin.id}/adjustments`)
      .send({ leaveTypeId: casual.id, year: new Date().getFullYear(), days: 1, reason: 'Carried over' })
      .expect(201);
  });

  it('keeps one active admin', async () => {
    const onlyAdmin = await makeUser({ role: 'admin' });
    const agent = await signIn(onlyAdmin);
    await agent.patch(`/api/admin/employees/${onlyAdmin.id}`).send({ isActive: false }).expect(409);
  });
});

describe('balance changes', () => {
  async function setup() {
    const person = await makeUser();
    const employee = await signIn(person);
    const admin = await signIn(await makeUser({ role: 'admin' }));
    const base = `/api/admin/employees/${person.id}/adjustments`;
    await BalanceAdjustment.deleteMany({});
    const { body } = await admin.post(base).send({ leaveTypeId: casual.id, year: YEAR, days: 2, reason: 'Worked on Sunday' }).expect(201);
    return { employee, admin, url: `${base}/${body.adjustment.id}` };
  }

  const casualRow = (summary) => summary.balances.find((balance) => balance.leaveType.code === 'CL');
  const getSummary = async (agent) => (await agent.get(`/api/me/summary?year=${YEAR}`).expect(200)).body;

  it('adds an adjustment to what is available, not to the total', async () => {
    const { employee } = await setup();
    await apply(employee, { from: '2031-03-03', to: '2031-03-03' }).expect(201);
    const row = casualRow(await getSummary(employee));
    // Casual has a quota of 3; the admin added 2; one day is pending.
    assert.deepEqual([row.total, row.adjusted, row.booked, row.available], [3, 2, 1, 4]);
  });

  it('shows a banner until the employee closes it, and again after an edit', async () => {
    const { employee, admin, url } = await setup();

    let summary = await getSummary(employee);
    assert.equal(summary.adjustments.length, 1);
    assert.equal(summary.adjustments[0].reason, 'Worked on Sunday');
    assert.equal(casualRow(summary).available, 5);

    await employee.patch(`/api/me/adjustments/${summary.adjustments[0].id}/dismiss`).expect(204);
    summary = await getSummary(employee);
    assert.equal(summary.adjustments.length, 0);
    assert.equal(casualRow(summary).available, 5);

    await admin.patch(url).send({ days: 1, reason: 'Half of that was a mistake' }).expect(200);
    summary = await getSummary(employee);
    assert.equal(summary.adjustments.length, 1);
    assert.equal(summary.adjustments[0].days, 1);
    assert.equal(casualRow(summary).available, 4);
  });

  it('lets an admin remove a change', async () => {
    const { employee, admin, url } = await setup();
    await admin.delete(url).expect(204);

    const summary = await getSummary(employee);
    assert.equal(summary.adjustments.length, 0);
    assert.equal(casualRow(summary).available, 3);
    await admin.delete(url).expect(404);
  });

  it('will not remove days the employee has already booked', async () => {
    const { employee, admin, url } = await setup();
    await apply(employee, { from: '2031-03-03', to: '2031-03-07' }).expect(201);

    const blocked = await admin.delete(url);
    assert.equal(blocked.status, 409);
    assert.match(blocked.body.message, /already booked/);
    await admin.patch(url).send({ days: 1, reason: 'Trying to reduce' }).expect(409);
  });

  it("stays closed to employees, and an employee cannot close someone else's banner", async () => {
    const { employee, admin, url } = await setup();
    await employee.patch(url).send({ days: 9, reason: 'Giving myself days' }).expect(403);
    await employee.delete(url).expect(403);

    const other = await signIn(await makeUser());
    const { adjustments } = await getSummary(employee);
    await other.patch(`/api/me/adjustments/${adjustments[0].id}/dismiss`).expect(204);
    assert.equal((await getSummary(employee)).adjustments.length, 1);
    await admin.delete(url).expect(204);
  });
});

describe('notifications', () => {
  it('is empty after mark all read', async () => {
    const employee = await signIn(await makeUser());
    const admin = await signIn(await makeUser({ role: 'admin' }));
    await apply(employee, { from: '2031-03-03', to: '2031-03-03' }).expect(201);

    let body = {};
    for (let i = 0; i < 20 && !body.unread; i += 1) {
      ({ body } = await admin.get('/api/notifications'));
      await new Promise((resolve) => {
        setTimeout(resolve, 25);
      });
    }
    assert.equal(body.items.length, 1);

    await admin.patch('/api/notifications/read-all').expect(204);
    ({ body } = await admin.get('/api/notifications').expect(200));
    assert.equal(body.items.length, 0);
    assert.equal(body.unread, 0);
  });

  it('clears read notifications an hour after reading and keeps unread ones', async () => {
    const { default: Notification, READ_KEEP_SECONDS } = await import('../src/models/Notification.js');
    await Notification.syncIndexes();
    const indexes = await Notification.collection.indexes();
    const onRead = indexes.find((index) => index.key.readAt === 1);
    assert.equal(READ_KEEP_SECONDS, 3600);
    assert.equal(onRead?.expireAfterSeconds, 3600, 'MongoDB removes them an hour after readAt');
    // An index on readAt skips documents without it, so unread ones are never touched.
    const onCreated = indexes.find((index) => index.key.createdAt === 1 && index.expireAfterSeconds);
    assert.equal(onCreated?.expireAfterSeconds, 60 * 60 * 24 * 180, 'unread ones still go after 180 days');
  });
});

describe('admin schedule', () => {
  it('lists the team and holidays, for admins only', async () => {
    await Holiday.create({ name: 'Spring Day', date: parseDay('2031-03-20') });
    const employee = await signIn(await makeUser({ name: 'Asha Rao' }));
    const admin = await signIn(await makeUser({ role: 'admin' }));
    await apply(employee, { from: '2031-03-03', to: '2031-03-03' }).expect(201);

    await employee.get('/api/admin/schedule').expect(403);
    const { body } = await admin.get(`/api/admin/schedule?year=${YEAR}`).expect(200);
    assert.deepEqual(
      body.upcoming.map((entry) => entry.title),
      ['Asha Rao', 'Spring Day'],
    );
    assert.match(body.upcoming[0].detail, /Casual, 1 day\. Family function/);
  });
});

describe('team calendar', () => {
  const month = '2031-03';

  it('shows colleagues leave to employees without private details', async () => {
    const owner = await signIn(await makeUser({ name: 'Asha Rao' }));
    const colleague = await signIn(await makeUser());
    await apply(owner, { from: '2031-03-03', to: '2031-03-04', reason: 'Private family matter' }).expect(201);

    const { body } = await colleague.get(`/api/team-calendar?month=${month}`).expect(200);
    assert.equal(body.leaves.length, 1);
    assert.equal(body.leaves[0].name, 'Asha Rao');
    assert.equal(body.leaves[0].from, '2031-03-03');
    assert.equal(body.leaves[0].status, 'pending');
    assert.equal(body.leaves[0].reason, undefined);
    assert.equal(body.leaves[0].leaveType, undefined);
    assert.equal(JSON.stringify(body).includes('Private family matter'), false);
    assert.equal(JSON.stringify(body).includes('@example.com'), false);
  });

  it('adds the leave type for an admin', async () => {
    const owner = await signIn(await makeUser());
    const admin = await signIn(await makeUser({ role: 'admin' }));
    await apply(owner, { from: '2031-03-03', to: '2031-03-03' }).expect(201);

    const { body } = await admin.get(`/api/team-calendar?month=${month}`).expect(200);
    assert.equal(body.leaves[0].leaveType, 'Casual');
  });

  it('gives the half days of a longer leave, so each day says which half', async () => {
    const owner = await signIn(await makeUser());
    const colleague = await signIn(await makeUser());
    await apply(owner, { from: '2031-03-03', to: '2031-03-04', halfDays: [{ date: '2031-03-03', session: 'second' }] }).expect(201);
    const { body } = await colleague.get(`/api/team-calendar?month=${month}`).expect(200);
    assert.deepEqual(body.leaves[0].halfDays, [{ date: '2031-03-03', session: 'second' }]);
    assert.equal(body.leaves[0].session, 'full');
  });

  it('leaves out rejected and cancelled requests', async () => {
    const owner = await signIn(await makeUser());
    const admin = await signIn(await makeUser({ role: 'admin' }));
    const rejected = await apply(owner, { from: '2031-03-03', to: '2031-03-03' }).expect(201);
    const cancelled = await apply(owner, { from: '2031-03-05', to: '2031-03-05' }).expect(201);

    await admin.patch(`/api/admin/leaves/${rejected.body.leave.id}/review`).send({ decision: 'rejected', note: 'Busy week' }).expect(200);
    await owner.patch(`/api/leaves/${cancelled.body.leave.id}/cancel`).expect(200);

    const { body } = await owner.get(`/api/team-calendar?month=${month}`).expect(200);
    assert.equal(body.leaves.length, 0);
  });

  it('lets a manager over every department look at one at a time', async () => {
    await Department.init();
    await Department.deleteMany({});
    const boss = await makeUser({ role: 'admin', name: 'Big Boss', department: 'Ops', designation: 'Manager' });
    await Department.create({ name: 'Ops', manager: boss._id });
    await Department.create({ name: 'Sales' });
    const ops = await signIn(await makeUser({ name: 'Ops Person', department: 'Ops' }));
    const sales = await signIn(await makeUser({ name: 'Sales Person', department: 'Sales' }));
    await apply(ops, { from: '2031-03-03', to: '2031-03-03' }).expect(201);
    await apply(sales, { from: '2031-03-05', to: '2031-03-05' }).expect(201);
    const manager = await signIn(boss);

    let { body } = await manager.get(`/api/team-calendar?month=${month}`).expect(200);
    assert.ok(['Ops', 'Sales'].every((name) => body.departments.includes(name)));
    assert.deepEqual(body.leaves.map((leave) => leave.name).sort(), ['Ops Person', 'Sales Person']);

    ({ body } = await manager.get(`/api/team-calendar?month=${month}&department=sales`).expect(200));
    assert.deepEqual(
      body.leaves.map((leave) => [leave.name, leave.department]),
      [['Sales Person', 'Sales']],
    );

    // Everyone else has their own department only, and no other.
    ({ body } = await sales.get(`/api/team-calendar?month=${month}`).expect(200));
    assert.deepEqual(body.departments, []);
    assert.equal(body.leaves[0].department, undefined);
    await sales.get(`/api/team-calendar?month=${month}&department=Ops`).expect(403);
    await Department.deleteMany({});
  });

  it('needs a session and a valid month', async () => {
    await request(app).get(`/api/team-calendar?month=${month}`).expect(401);
    const agent = await signIn(await makeUser());
    await agent.get('/api/team-calendar?month=2031-13').expect(400);
  });
});

describe('csv export', () => {
  it('neutralises spreadsheet formulas in typed text', () => {
    const csv = toCsv(['Reason'], [['=HYPERLINK("http://evil")']]);
    assert.match(csv, /"'=HYPERLINK/);
  });

  it("adds the leave type's total, applied and available days to both exports", async () => {
    const person = await makeUser();
    const employee = await signIn(person);
    const admin = await signIn(await makeUser({ role: 'admin' }));
    // Casual has 3 days a year; this asks for 2, leaving 1.
    await apply(employee, { from: '2031-03-03', to: '2031-03-04' }).expect(201);

    // Every cell is quoted; drop the quotes to compare.
    const lines = (text) => text.replace(/^﻿/, '').replaceAll('"', '').split('\r\n');

    const adminCsv = lines((await admin.get(`/api/admin/leaves.csv?user=${person.id}`).expect(200)).text);
    assert.match(adminCsv[0], /,Year,Total leave,Applied,Available$/);
    assert.equal(adminCsv.length, 2);
    assert.match(adminCsv[1], /,2031,3,2,1$/);

    const ownCsv = lines((await employee.get('/api/me/leaves.csv?year=2031').expect(200)).text);
    assert.match(ownCsv[0], /,Total leave,Applied,Available$/);
    assert.match(ownCsv[1], /,3,2,1$/);
  });
});

describe('mail signature details', () => {
  it('lets people edit their own name, phone and designation only', async () => {
    const person = await makeUser({ department: 'Content Integration' });
    const employee = await signIn(person);
    const { body } = await employee
      .patch('/api/me/profile')
      .send({ name: 'New Name', phone: '+91 98765 43210', designation: 'Senior Analyst' })
      .expect(200);
    assert.deepEqual(
      [body.user.name, body.user.phone, body.user.designation, body.user.department],
      ['New Name', '+91 98765 43210', 'Senior Analyst', 'Content Integration'],
    );
    // Their department is changed by the people above them, and a manager's
    // title comes with the role.
    await employee.patch('/api/me/profile').send({ department: 'Data' }).expect(400);
    await employee.patch('/api/me/profile').send({ designation: 'Assistant Manager' }).expect(403);
    assert.ok(body.user.createdAt, 'the joined date comes with the profile');

    await employee.patch('/api/me/profile').send({ phone: '<b>1</b>' }).expect(400);
    await employee.patch('/api/me/profile').send({ name: 'x' }).expect(400);
    await employee.patch('/api/me/profile').send({ email: 'other@example.com' }).expect(400);
    await employee.patch('/api/me/profile').send({ role: 'admin' }).expect(400);
    await employee.patch('/api/me/profile').send({ employeeId: 'CON-999' }).expect(400);

    const fresh = await User.findById(person._id);
    assert.deepEqual([fresh.email, fresh.role, fresh.employeeId], [person.email, 'employee', person.employeeId]);
  });

  it('keeps the mail thread id out of API answers', async () => {
    const agent = await signIn(await makeUser());
    const { body } = await apply(agent, { from: '2031-04-01', to: '2031-04-01' }).expect(201);
    assert.equal('mailMessageId' in body.leave, false);
    const stored = await Leave.findById(body.leave.id).select('+mailMessageId');
    assert.match(stored.mailMessageId, /^<[0-9a-f-]{36}@.+>$/);
  });
});

describe('leave mail text and CC', () => {
  it('gives the apply form a draft that follows the dates', async () => {
    const agent = await signIn(await makeUser());
    const { body } = await agent
      .post('/api/leaves/preview')
      .send({ leaveTypeId: casual.id, from: '2031-04-07', to: '2031-04-08' })
      .expect(200);
    assert.equal(body.sentence, 'I would like to request 2 days of Casual from 07/04/2031 to 08/04/2031');
    assert.match(body.draft, /due to \[reason\]\./);
  });

  it('saves the mail, To and CC, and refuses bad input', async () => {
    await makeUser({ role: 'admin' });
    const me = await makeUser();
    const agent = await signIn(me);
    const message = 'Hi Sir,\n\nI would like to request one day of leave due to a family function.\n\nThanks & Regards,\nMe';
    const day = { reason: undefined, from: '2031-04-14', to: '2031-04-14', message };

    await apply(agent, { ...day, cc: ['not-an-address'] }).expect(400);
    await apply(agent, { ...day, mailTo: [] }).expect(400);
    await apply(agent, { ...day, mailTo: [me.email] }).expect(400);
    await apply(agent, { ...day, message: message.replace('a family function', '[reason]') }).expect(400);
    await apply(agent, { ...day, subject: 'Leave\r\nBcc: x@y.z' }).expect(400);

    const { body } = await apply(agent, {
      ...day,
      subject: 'Leave for a family function',
      mailTo: ['Lead@Example.com'],
      cc: ['lead@example.com', 'typed.by.hand@example.org', me.email],
    }).expect(201);
    assert.equal(body.leave.to, '2031-04-14', 'the end date is untouched');
    assert.equal(body.leave.subject, 'Leave for a family function');
    assert.deepEqual(body.leave.mailTo, ['lead@example.com']);
    assert.deepEqual(body.leave.cc, ['typed.by.hand@example.org']);
    assert.equal(body.leave.message, message);
    assert.equal(body.leave.reason, 'a family function');
  });

  it('saves a pasted signature without anything unsafe', async () => {
    const agent = await signIn(await makeUser());
    const pasted =
      '<div style="color:#333;position:fixed"><b>Ravi</b><br><img src="https://example.com/logo.png" onerror="alert(1)">' +
      '<img src="http://example.com/x.png"><img src="https://mail.google.com/mail/u/0?ui=2&attid=0.1">' +
      '<img src="https://ci3.googleusercontent.com/meips/logo.png"><a href="javascript:alert(1)">bad</a> <a href="https://example.com">site</a>' +
      '<script>alert(1)</script><form action="https://evil.test"><input name="p"></form></div>';
    const { body } = await agent.patch('/api/me/profile').send({ signatureHtml: pasted }).expect(200);
    const saved = body.user.signatureHtml;
    assert.match(saved, /<b>Ravi<\/b>/);
    assert.match(saved, /<img src="https:\/\/example.com\/logo.png" \/>/);
    assert.match(saved, /href="https:\/\/example.com" target="_blank" rel="noopener noreferrer"/);
    assert.match(saved, /<img src="https:\/\/ci3.googleusercontent.com\/meips\/logo.png" \/>/);
    assert.equal((saved.match(/<img/g) ?? []).length, 2, 'pictures without a usable https link are dropped');
    for (const unsafe of [
      'onerror',
      'script',
      'javascript:',
      'http://example.com/x.png',
      'mail.google.com',
      '<form',
      '<input',
      'position',
    ]) {
      assert.equal(saved.includes(unsafe), false, unsafe);
    }

    const { body: compose } = await agent.get('/api/me/compose').expect(200);
    assert.equal(compose.signature.customHtml, saved);

    // The app sends it gzipped, which the hosting firewall lets through.
    const packed = gzipSync(Buffer.from(pasted)).toString('base64');
    const { body: unpacked } = await agent.patch('/api/me/profile').send({ signatureGzip: packed }).expect(200);
    assert.equal(unpacked.user.signatureHtml, saved);
    await agent.patch('/api/me/profile').send({ signatureGzip: 'bm90IGd6aXA=' }).expect(400);
    await agent.patch('/api/me/profile').send({ signatureGzip: '<b>x</b>' }).expect(400);
    const bomb = gzipSync(Buffer.alloc(5_000_000, 'a')).toString('base64');
    await agent.patch('/api/me/profile').send({ signatureGzip: bomb }).expect(400);
    const { body: reset } = await agent.patch('/api/me/profile').send({ signatureHtml: '' }).expect(200);
    assert.equal(reset.user.signatureHtml, '');
  });

  it('trims blank lines and extra space from a pasted signature, even a long one', async () => {
    const agent = await signIn(await makeUser());
    const blank = '<div><br></div><div>&nbsp;</div><p> </p>\n\n';
    // Gmail repeats a long style on every piece, and leaves empty tags behind.
    const style = 'font-family:Arial,Helvetica,sans-serif;font-size:13px;color:rgb(34,34,34);line-height:18px;margin:0px;padding:0px';
    const lines = Array.from(
      { length: 120 },
      (_, i) => `<div style="${style}"><span style="${style}">Line   ${i}</span><span style="${style}"></span><font>  </font></div>`,
    ).join('\n');
    const pasted = `${blank.repeat(5)}${lines}${blank.repeat(5)}`;
    assert.ok(pasted.length > 20000, 'longer than the old limit');

    const packed = gzipSync(Buffer.from(pasted)).toString('base64');
    const { body } = await agent.patch('/api/me/profile').send({ signatureGzip: packed }).expect(200);
    const saved = body.user.signatureHtml;
    assert.match(saved, /^<div style="[^"]+"><span style="[^"]+">Line 0<\/span><\/div>/, 'no blank lines at the start');
    assert.match(saved, /Line 119<\/span><\/div>$/, 'no blank lines at the end');
    assert.equal(saved.includes('<font>'), false, 'empty tags are gone');
    assert.equal(/\s{2,}/.test(saved), false, 'no runs of spaces');

    const middle = (
      await agent
        .patch('/api/me/profile')
        .send({ signatureHtml: `<b>A</b>${blank.repeat(4)}<b>B</b>` })
        .expect(200)
    ).body;
    assert.equal(middle.user.signatureHtml, '<b>A</b><br><br><b>B</b>', 'many blank lines become one');
  });

  it('stores the admin reply and uses it as the rejection reason', async () => {
    const employee = await signIn(await makeUser());
    const admin = await signIn(await makeUser({ role: 'admin' }));
    const { body } = await apply(employee, { from: '2031-04-21', to: '2031-04-21' }).expect(201);
    const reply = 'Hi there,\n\nNot this week, the release is on.\n\nThanks,\nBoss';
    const { body: reviewed } = await admin
      .patch(`/api/admin/leaves/${body.leave.id}/review`)
      .send({ decision: 'rejected', reply })
      .expect(200);
    assert.equal(reviewed.leave.reply, reply);
    assert.equal(reviewed.leave.reviewNote, 'Not this week, the release is on.');
  });

  it('accepts Reply all, which quotes the employee mail under the reply', async () => {
    const employee = await signIn(await makeUser());
    const admin = await signIn(await makeUser({ role: 'admin' }));
    const { body } = await apply(employee, { from: '2031-04-22', to: '2031-04-22' }).expect(201);
    await admin
      .patch(`/api/admin/leaves/${body.leave.id}/review`)
      .send({ decision: 'approved', reply: 'Hi there,\n\nApproved.\n\nThanks', quoteOriginal: 'yes' })
      .expect(400);
    const { body: reviewed } = await admin
      .patch(`/api/admin/leaves/${body.leave.id}/review`)
      .send({ decision: 'approved', reply: 'Hi there,\n\nApproved.\n\nThanks', quoteOriginal: true })
      .expect(200);
    assert.equal(reviewed.leave.status, 'approved');
  });

  it('tells the compose box who the mail goes to and the signature', async () => {
    await makeUser({ role: 'admin', name: 'Compose Admin' });
    const agent = await signIn(await makeUser({ phone: '+91 90000 11111' }));
    const { body } = await agent.get('/api/me/compose').expect(200);
    assert.ok(body.to.some((person) => person.name === 'Compose Admin'));
    assert.equal(body.signature.phone, '+91 90000 11111');
    assert.equal(body.signature.designation, 'Analyst');
    assert.ok(Array.isArray(body.contacts));
  });
});

describe('hidden test accounts', () => {
  it('can use the app but nobody else sees them or their leave', async () => {
    const admin = await signIn(await makeUser({ role: 'admin' }));
    const colleague = await signIn(await makeUser({ name: 'Visible Person' }));
    const tester = await makeUser({ name: 'Hidden Tester', hidden: true });
    const testerAgent = await signIn(tester);

    const { body } = await apply(testerAgent, { from: '2031-05-05', to: '2031-05-05' }).expect(201);
    await apply(colleague, { from: '2031-05-06', to: '2031-05-06' }).expect(201);

    const employees = await admin.get('/api/admin/employees').expect(200);
    assert.equal(
      employees.body.items.some((person) => person.name === 'Hidden Tester'),
      false,
    );
    assert.ok(employees.body.items.some((person) => person.name === 'Visible Person'));

    const requests = await admin.get('/api/admin/leaves?status=pending').expect(200);
    assert.equal(
      requests.body.items.some((leave) => leave.id === body.leave.id),
      false,
    );
    assert.equal(requests.body.total, 1);
    const search = await admin.get('/api/admin/leaves?q=Hidden').expect(200);
    assert.equal(search.body.total, 0);

    const overview = await admin.get('/api/admin/overview').expect(200);
    assert.equal(overview.body.pendingCount, 1);

    const calendar = await colleague.get('/api/team-calendar?month=2031-05').expect(200);
    assert.equal(
      calendar.body.leaves.some((leave) => leave.name === 'Hidden Tester'),
      false,
    );
    assert.equal(calendar.body.leaves.length, 1);

    const compose = await colleague.get('/api/me/compose').expect(200);
    assert.equal(
      compose.body.contacts.some((contact) => contact.email === tester.email),
      false,
    );

    const notes = await admin.get('/api/notifications').expect(200);
    assert.equal(
      notes.body.items.some((note) => note.title.includes('Hidden Tester')),
      false,
    );
    assert.ok(notes.body.items.some((note) => note.title.includes('Visible Person')));

    const own = await testerAgent.get('/api/me/leaves').expect(200);
    assert.equal(own.body.items.length, 1, 'the tester still sees their own leave');
  });
});

describe('admin records a leave someone took', () => {
  it('saves it as approved on that day and takes it off what is available', async () => {
    const person = await makeUser({ name: 'Missed Applier' });
    const employee = await signIn(person);
    const admin = await signIn(await makeUser({ role: 'admin' }));
    const url = `/api/admin/employees/${person.id}/leaves`;

    const { body } = await admin
      .post(url)
      .send({ leaveTypeId: casual.id, from: '2031-03-03', to: '2031-03-03', session: 'first', note: 'Forgot to apply' })
      .expect(201);
    assert.deepEqual(
      [body.leave.status, body.leave.days, body.leave.from, body.leave.session, body.leave.reason],
      ['approved', 0.5, '2031-03-03', 'first', 'Forgot to apply'],
    );
    assert.ok(body.leave.recordedBy);

    const summary = (await employee.get(`/api/me/summary?year=${YEAR}`).expect(200)).body;
    const row = summary.balances.find((balance) => balance.leaveType.code === 'CL');
    assert.deepEqual([row.approved, row.available], [0.5, 2.5]);

    const notes = (await employee.get('/api/notifications').expect(200)).body;
    assert.ok(notes.items.some((note) => note.title.includes('recorded')));

    // On the employee page it shows under the year's leave and the balance changes.
    const page = (await admin.get(`/api/admin/employees/${person.id}?year=${YEAR}`).expect(200)).body;
    assert.deepEqual(
      page.recent.map((leave) => leave.id),
      [body.leave.id],
    );
    assert.deepEqual(
      page.recorded.map((leave) => leave.id),
      [body.leave.id],
    );
    assert.ok(page.recorded[0].recordedBy.name);
  });

  it('lists only approved leave for the year, and can take back a recorded one', async () => {
    const person = await makeUser({ name: 'Mixed Leave' });
    const employee = await signIn(person);
    const admin = await signIn(await makeUser({ role: 'admin' }));
    const applied = (
      await employee
        .post('/api/leaves')
        .send({ leaveTypeId: casual.id, from: '2031-04-01', to: '2031-04-01', reason: 'Family function' })
        .expect(201)
    ).body.leave;
    const recorded = (
      await admin
        .post(`/api/admin/employees/${person.id}/leaves`)
        .send({ leaveTypeId: casual.id, from: '2031-04-02', to: '2031-04-02' })
        .expect(201)
    ).body.leave;

    let page = (await admin.get(`/api/admin/employees/${person.id}?year=${YEAR}`).expect(200)).body;
    assert.deepEqual(
      page.recent.map((leave) => leave.id),
      [recorded.id],
      'the pending one is not listed yet',
    );

    // Only recorded leave can be taken back here, and only by an admin.
    await admin.delete(`/api/admin/employees/${person.id}/leaves/${applied.id}`).expect(404);
    await employee.delete(`/api/admin/employees/${person.id}/leaves/${recorded.id}`).expect(403);
    await admin.delete(`/api/admin/employees/${person.id}/leaves/${recorded.id}`).expect(204);
    await admin.delete(`/api/admin/employees/${person.id}/leaves/${recorded.id}`).expect(404);

    page = (await admin.get(`/api/admin/employees/${person.id}?year=${YEAR}`).expect(200)).body;
    assert.deepEqual([page.recent.length, page.recorded.length], [0, 0]);
    const row = page.balances.find((balance) => balance.leaveType.code === 'CL');
    assert.equal(row.approved, 0, 'the day is back in the balance');
  });

  it('keeps the usual checks and names the person in the message', async () => {
    const person = await makeUser({ name: 'Missed Applier' });
    const employee = await signIn(person);
    const admin = await signIn(await makeUser({ role: 'admin' }));
    const url = `/api/admin/employees/${person.id}/leaves`;

    await admin.post(url).send({ leaveTypeId: casual.id, from: '2031-03-02', to: '2031-03-02' }).expect(400); // a Sunday
    await admin.post(url).send({ leaveTypeId: casual.id, from: '2031-03-04', to: '2031-03-04' }).expect(201);
    const overlap = await admin.post(url).send({ leaveTypeId: casual.id, from: '2031-03-04', to: '2031-03-04' }).expect(409);
    assert.match(overlap.body.message, /^Missed Applier already has leave/);

    await admin.post(url).send({ leaveTypeId: casual.id, from: '2031-03-05', to: '2031-03-05' }).expect(201);
    await admin.post(url).send({ leaveTypeId: casual.id, from: '2031-03-06', to: '2031-03-06' }).expect(201);
    const tooMany = await admin.post(url).send({ leaveTypeId: casual.id, from: '2031-03-07', to: '2031-03-07' }).expect(409);
    assert.match(tooMany.body.message, /^Missed Applier has 0 Casual left/);

    await employee.post(url).send({ leaveTypeId: casual.id, from: '2031-03-10', to: '2031-03-10' }).expect(403);
  });
});

describe('admin records several days of leave', () => {
  it('counts working days only, shows them first, and takes them off', async () => {
    const person = await makeUser({ name: 'Range Person' });
    const employee = await signIn(person);
    const admin = await signIn(await makeUser({ role: 'admin' }));
    const url = `/api/admin/employees/${person.id}/leaves`;

    // Saturday 8 March to Monday 10 March 2031: Sunday is not counted.
    const preview = await admin.post(`${url}/preview`).send({ leaveTypeId: casual.id, from: '2031-03-08', to: '2031-03-10' }).expect(200);
    assert.deepEqual([preview.body.days, preview.body.availableAfter], [2, 1]);

    const { body } = await admin.post(url).send({ leaveTypeId: casual.id, from: '2031-03-08', to: '2031-03-10' }).expect(201);
    assert.deepEqual([body.leave.from, body.leave.to, body.leave.days], ['2031-03-08', '2031-03-10', 2]);

    await admin.post(url).send({ leaveTypeId: casual.id, from: '2031-03-11', to: '2031-03-12', session: 'first' }).expect(400);
    await admin.post(`${url}/preview`).send({ leaveTypeId: casual.id, from: '2031-03-11', to: '2031-03-12' }).expect(409);
    const lwp_ = await admin.post(url).send({ leaveTypeId: lwp.id, from: '2031-03-11', to: '2031-03-12' }).expect(201);
    assert.equal(lwp_.body.leave.days, 2, 'leave without pay has no limit');

    const row = (await employee.get(`/api/me/summary?year=${YEAR}`).expect(200)).body.balances.find((b) => b.leaveType.code === 'CL');
    assert.equal(row.available, 1);
  });
});

describe('team page', () => {
  it("lists active people with today's leave, and leaves out hidden and inactive ones", async () => {
    const { todayString } = await import('../src/utils/dates.js');
    const today = parseDay(todayString('Asia/Kolkata'));
    const viewer = await makeUser({ name: 'Team Viewer', designation: 'Senior Analyst', phone: '+91 90000 00009' });
    const away = await makeUser({ name: 'Away Person' });
    const unpaid = await makeUser({ name: 'Unpaid Person', department: 'Research' });
    await makeUser({ name: 'Boss', role: 'admin' });
    await makeUser({ name: 'Hidden Tester', hidden: true });
    await makeUser({ name: 'Gone Person', isActive: false });

    await Leave.create([
      {
        user: away._id,
        leaveType: casual._id,
        from: today,
        to: today,
        days: 1,
        year: today.getUTCFullYear(),
        reason: 'x',
        status: 'approved',
      },
      {
        user: unpaid._id,
        leaveType: lwp._id,
        from: today,
        to: today,
        days: 1,
        year: today.getUTCFullYear(),
        reason: 'x',
        status: 'approved',
      },
    ]);

    const agent = await signIn(viewer);
    const { body } = await agent.get('/api/team').expect(200);
    const byName = Object.fromEntries(body.members.map((member) => [member.name, member]));

    assert.deepEqual(Object.keys(byName).sort(), ['Away Person', 'Boss', 'Team Viewer', 'Unpaid Person']);
    assert.equal(body.location, 'Bhubaneswar');
    assert.equal(body.weekend, new Date(`${body.today}T00:00:00Z`).getUTCDay() === 0);

    // An office holiday today is named; a restricted one is not a day off.
    assert.equal(body.holiday, null);
    const holiday = await Holiday.create({ name: 'Christmas', date: today, restricted: true });
    assert.equal((await agent.get('/api/team').expect(200)).body.holiday, null);
    await Holiday.updateOne({ _id: holiday._id }, { restricted: false });
    assert.equal((await agent.get('/api/team').expect(200)).body.holiday, 'Christmas');
    await Holiday.deleteOne({ _id: holiday._id });
    assert.deepEqual(body.departments, ['Content Integration', 'Research']);
    assert.deepEqual(
      [byName['Team Viewer'].designation, byName['Team Viewer'].phone, byName['Away Person'].designation, byName['Away Person'].department],
      ['Senior Analyst', '+91 90000 00009', 'Analyst', 'Content Integration'],
    );
    assert.equal(byName['Team Viewer'].leave, null);
    assert.deepEqual([byName['Away Person'].leave.type, byName['Away Person'].leave.unpaid], ['Casual', false]);
    assert.equal(byName['Unpaid Person'].leave.unpaid, true);
    assert.equal('passwordHash' in byName['Boss'], false);

    await request(app).get('/api/team').expect(401);
  });

  it('keeps who reports to whom, set by an admin, without loops', async () => {
    const boss = await makeUser({ name: 'Tree Boss', role: 'admin' });
    const lead = await makeUser({ name: 'Tree Lead' });
    const member = await makeUser({ name: 'Tree Member' });
    const admin = await signIn(boss);
    const url = (person) => `/api/admin/employees/${person.id}`;

    await admin.patch(url(lead)).send({ reportsTo: boss.id }).expect(200);
    await admin.patch(url(member)).send({ reportsTo: lead.id, workFromHome: true }).expect(200);
    const self = await admin.patch(url(member)).send({ reportsTo: member.id }).expect(400);
    assert.match(self.body.message, /themselves/);
    const loop = await admin.patch(url(boss)).send({ reportsTo: member.id }).expect(400);
    assert.match(loop.body.message, /loop/);

    const employee = await signIn(member);
    await employee.patch(url(member)).send({ reportsTo: boss.id }).expect(403);
    const { body } = await employee.get('/api/team').expect(200);
    const byName = Object.fromEntries(body.members.map((m) => [m.name, m]));
    assert.equal(byName['Tree Member'].reportsTo, lead.id);
    assert.equal(byName['Tree Member'].workFromHome, true);
    assert.equal(byName['Tree Lead'].reportsTo, boss.id);
    assert.equal(byName['Tree Boss'].reportsTo, null);

    // Nobody: back to the top of the department.
    await admin.patch(url(member)).send({ reportsTo: null }).expect(200);
  });
});

describe('organisation', () => {
  beforeEach(async () => {
    await Department.init();
    await Department.deleteMany({});
  });

  it('is for managers only', async () => {
    const employee = await signIn(await makeUser());
    const admin = await signIn(await makeUser({ role: 'admin' }));
    await employee.get('/api/org').expect(403);
    await admin.get('/api/org').expect(403);
    await request(app).get('/api/org').expect(401);
    const manager = await organiser();
    await manager.get('/api/org').expect(200);
  });

  it('keeps HR accounts turned off: no sign-in and not in the team', async () => {
    const hr = await makeUser({ role: 'owner', name: 'Old HR' });
    await request(app).post('/api/auth/login').send({ email: hr.email, password: PASSWORD }).expect(401);
    const someone = await signIn(await makeUser());
    const team = (await someone.get('/api/team').expect(200)).body;
    assert.ok(!team.members.some((member) => member.name === 'Old HR'));
    assert.ok(!team.departments.includes('HR'));
  });

  it('adds, renames and removes departments', async () => {
    const owner = await organiser();
    const { body } = await owner.post('/api/org/departments').send({ name: 'Sales', location: 'Delhi' }).expect(201);
    await owner.post('/api/org/departments').send({ name: 'sales' }).expect(409);

    const person = await makeUser({ department: 'Sales' });
    await owner.patch(`/api/org/departments/${body.department.id}`).send({ name: 'Inside Sales' }).expect(200);
    assert.equal((await User.findById(person.id)).department, 'Inside Sales');

    await owner.delete(`/api/org/departments/${body.department.id}`).expect(409);
    await User.updateOne({ _id: person.id }, { department: 'Elsewhere' });
    await owner.delete(`/api/org/departments/${body.department.id}`).expect(204);
  });

  it('sets one department lead and moves employees between departments', async () => {
    const owner = await organiser();
    const sales = (await owner.post('/api/org/departments').send({ name: 'Sales' }).expect(201)).body.department;
    const lead = await makeUser({ department: 'Sales' });
    await owner.patch(`/api/org/departments/${sales.id}`).send({ lead: lead.id }).expect(200);
    const hr = (await owner.post('/api/org/departments').send({ name: 'HR' }).expect(201)).body.department;

    let org = (await owner.get('/api/org').expect(200)).body;
    assert.equal(org.departments.find((d) => d.name === 'Sales').lead.id, lead.id);

    await owner.patch(`/api/org/departments/${sales.id}`).send({ lead: null }).expect(200);
    await owner.patch(`/api/org/departments/${sales.id}`).send({ lead: new mongoose.Types.ObjectId().toString() }).expect(400);
    org = (await owner.get('/api/org').expect(200)).body;
    assert.equal(org.departments.find((d) => d.name === 'Sales').lead, null);

    const seller = await makeUser({ department: 'Sales' });
    await owner.patch(`/api/org/people/${seller.id}`).send({ department: hr.id }).expect(200);
    assert.equal((await User.findById(seller.id)).department, 'HR');
  });

  it('adds an employee with the first-name@year starting password', async () => {
    const owner = await organiser();
    const sales = (await owner.post('/api/org/departments').send({ name: 'Sales' }).expect(201)).body.department;
    const person = { name: 'Asha Rani Das', email: 'asha.das@example.com', designation: 'Assistant Manager' };

    const { body } = await owner
      .post('/api/org/people')
      .send({ ...person, department: sales.id })
      .expect(201);
    const year = new Date().getFullYear();
    assert.equal(body.startingPassword, `Asha@${year}`);
    assert.equal(body.person.department, 'Sales');
    assert.equal(body.person.role, 'employee');

    await request(app)
      .post('/api/auth/login')
      .send({ email: person.email, password: `Asha@${year}` })
      .expect(200);
    await owner
      .post('/api/org/people')
      .send({ ...person, department: sales.id })
      .expect(409);

    // They can now be the department lead.
    await owner.patch(`/api/org/departments/${sales.id}`).send({ lead: body.person.id }).expect(200);
  });

  it('invites the assistant manager, who brings in and approves the team', async () => {
    const owner = await organiser();
    const created = await owner
      .post('/api/org/departments')
      .send({ name: '3PP', managerName: 'Ravi Kumar', assistantName: 'Sita Das', assistantEmail: 'sita@example.com' })
      .expect(201);
    const dept = created.body.department;
    assert.equal(dept.managerName, 'Org Manager'); // the manager who added it runs it
    assert.equal(created.body.invites.length, 1);
    const inviteToken = created.body.invites[0].link.split('/join/invite/')[1];

    // The assistant manager accepts the invitation and creates their account.
    const invite = (await request(app).get(`/api/join/invite/${inviteToken}`).expect(200)).body;
    assert.equal(invite.role, 'assistant');
    assert.equal(invite.email, 'sita@example.com');
    const sitaPassword = 'sita-pass-123';
    await request(app).post(`/api/join/invite/${inviteToken}`).send({ name: 'Sita Das', password: sitaPassword }).expect(201);
    await request(app).post(`/api/join/invite/${inviteToken}`).send({ name: 'Sita Das', password: sitaPassword }).expect(409);

    const sita = request.agent(app);
    await sita.post('/api/auth/login').send({ email: 'sita@example.com', password: sitaPassword }).expect(200);
    const mine = (await sita.get('/api/departments/mine').expect(200)).body.items;
    assert.deepEqual(
      mine.map((item) => item.name),
      ['3PP'],
    );
    const sitaId = String((await Department.findById(dept.id)).admins[0]);

    // Someone opens the join link and asks to join.
    const page = (await sita.get(`/api/departments/${dept.id}`).expect(200)).body;
    const code = page.joinLink.split('/join/')[1];
    assert.equal((await request(app).get(`/api/join/${code}`).expect(200)).body.department, '3PP');
    const amit = { name: 'Amit Rout', email: 'amit@example.com', designation: 'Analyst', password: 'amit-pass-123' };
    await request(app).post(`/api/join/${code}`).send(amit).expect(201);
    await request(app).post(`/api/join/${code}`).send(amit).expect(409);
    // In the users collection at once, with their email, waiting for approval.
    const waitingUser = await User.findOne({ email: amit.email });
    assert.deepEqual([waitingUser.approval, waitingUser.isActive, waitingUser.department], ['pending', false, '3PP']);
    assert.match(waitingUser.employeeId, /^REQ-/);
    // Not an account until approved.
    await request(app).post('/api/auth/login').send({ email: amit.email, password: amit.password }).expect(401);

    // Someone outside the department cannot see or approve it.
    const outsider = await signIn(await makeUser());
    await outsider.get(`/api/departments/${dept.id}`).expect(403);

    const waiting = (await sita.get(`/api/departments/${dept.id}`).expect(200)).body.requests;
    assert.equal(waiting.length, 1);
    const approved = await sita.post(`/api/departments/${dept.id}/requests/${waiting[0].id}/approve`).expect(200);
    await request(app).post('/api/auth/login').send({ email: amit.email, password: amit.password }).expect(200);
    // The same user, now approved with a CON employee ID.
    assert.equal(approved.body.person.id, waitingUser.id);
    const nowUser = await User.findById(waitingUser.id);
    assert.deepEqual([nowUser.approval, nowUser.isActive], ['approved', true]);
    assert.match(nowUser.employeeId, /^CON-\d+$/);

    // The team reports to the assistant manager, as in Content Integration.
    assert.equal(String((await User.findById(approved.body.person.id)).reportsTo), sitaId);
    // Only the manager changes the assistant manager.
    await sita.put(`/api/departments/${dept.id}/assistant`).send({ user: approved.body.person.id }).expect(403);

    // The manager and the assistant manager both pick team leads and who
    // reports to them.
    const amitId = approved.body.person.id;
    const bina = await makeUser({ name: 'Bina Roy', department: '3PP', reportsTo: sitaId });
    await owner.patch(`/api/departments/${dept.id}/members/${bina.id}`).send({ reportsTo: amitId }).expect(400); // not a lead yet
    await sita.patch(`/api/departments/${dept.id}/members/${amitId}`).send({ teamLead: true }).expect(200);
    // The manager and each assistant manager set who their people report to.
    await sita.patch(`/api/departments/${dept.id}/members/${bina.id}`).send({ reportsTo: amitId }).expect(200);
    assert.equal(String((await User.findById(bina.id)).reportsTo), amitId);
    await owner.patch(`/api/departments/${dept.id}/members/${bina.id}`).send({ reportsTo: amitId }).expect(200);
    const members = (await sita.get(`/api/departments/${dept.id}`).expect(200)).body.members;
    assert.equal(members.find((person) => person.id === amitId).teamLead, true);
    await sita.patch(`/api/departments/${dept.id}/members/${sitaId}`).send({ teamLead: true }).expect(400);
    await outsider.patch(`/api/departments/${dept.id}/members/${amitId}`).send({ teamLead: false }).expect(403);
    // A team lead with a team stays one, and the tree does not change.
    await sita.patch(`/api/departments/${dept.id}/members/${amitId}`).send({ teamLead: false }).expect(409);
    await owner.patch(`/api/departments/${dept.id}/members/${amitId}`).send({ teamLead: false }).expect(409);
    assert.equal(String((await User.findById(bina.id)).reportsTo), amitId);

    // A manager's My department lists every department; the AM's only theirs.
    const other = await Department.create({ name: 'Other Team' });
    const managerMine = (await owner.get('/api/departments/mine').expect(200)).body.items.map((item) => item.name);
    assert.ok(managerMine.includes('Other Team') && managerMine.includes('3PP'));
    await owner.get(`/api/departments/${other.id}`).expect(200);
    assert.deepEqual(
      (await sita.get('/api/departments/mine').expect(200)).body.items.map((item) => item.name),
      ['3PP'],
    );
    await sita.get(`/api/departments/${other.id}`).expect(403);

    // The manager adds a second assistant manager: Sita stays, both sit under
    // the manager side by side, and the second one opens their own panel.
    await owner.put(`/api/departments/${dept.id}/assistant`).send({ user: amitId }).expect(200);
    const admins = (await Department.findById(dept.id)).admins.map(String);
    assert.deepEqual(admins, [sitaId, amitId]);
    assert.equal((await User.findById(sitaId)).role, 'admin');
    assert.equal((await User.findById(amitId)).role, 'admin');
    const team = (await owner.get('/api/team').expect(200)).body.members;
    const managerId = String((await Department.findById(dept.id)).manager);
    assert.equal(team.find((member) => member.id === amitId).reportsTo, managerId);
    assert.equal(team.find((member) => member.id === sitaId).reportsTo, managerId);
    // Someone added as an employee with the Assistant Manager designation, and
    // saved under another AM, still shows beside them under the manager.
    const third = await makeUser({ name: 'Third AM', department: '3PP', designation: 'Assistant Manager', reportsTo: sitaId });
    const again = (await owner.get('/api/team').expect(200)).body.members;
    assert.equal(again.find((member) => member.id === third.id).reportsTo, managerId);
    // Bina reports to Amit, so her leave goes to Amit, not the first AM.
    await User.updateOne({ _id: bina.id }, { $set: { passwordHash: (await User.findById(sitaId).select('+passwordHash')).passwordHash } });
    const binaAgent = request.agent(app);
    await binaAgent.post('/api/auth/login').send({ email: bina.email, password: sitaPassword }).expect(200);
    const to = (await binaAgent.get('/api/me/compose').expect(200)).body.to.map((item) => item.name);
    assert.deepEqual(to, [approved.body.person.name]);
  });
});

describe('leave inside the organisation', () => {
  beforeEach(async () => {
    await Department.init();
    await Department.deleteMany({});
  });

  async function acceptInvite(link, employeeId, password) {
    const token = link.split('/join/invite/')[1];
    const { body } = await request(app).get(`/api/join/invite/${token}`).expect(200);
    await request(app).post(`/api/join/invite/${token}`).send({ name: body.name, password }).expect(201);
    const agent = request.agent(app);
    await agent.post('/api/auth/login').send({ email: body.email, password }).expect(200);
    return agent;
  }

  it('sends each request to the right person and keeps each admin to their department', async () => {
    // Content Integration as it is today: one admin and an employee.
    const oldAdmin = await signIn(await makeUser({ role: 'admin', name: 'Old Admin' }));
    const ciEmployee = await makeUser({ name: 'CI Person' });

    // Ravi registers as the manager of Sales and invites Sita as the AM.
    await request(app)
      .post('/api/join/manager')
      .send({ name: 'Ravi Kumar', email: 'ravi@example.com', department: 'Sales', password: 'ravi-pass-12345' })
      .expect(201);
    const ravi = request.agent(app);
    await ravi.post('/api/auth/login').send({ email: 'ravi@example.com', password: 'ravi-pass-12345' }).expect(200);
    const salesDept = await Department.findOne({ name: 'Sales' });
    const invited = await ravi
      .post(`/api/departments/${salesDept.id}/assistant-invite`)
      .send({ name: 'Sita Das', email: 'sita@example.com' })
      .expect(201);
    const sita = await acceptInvite(invited.body.invite.link, 'S-001', 'sita-pass-123');
    const hr = ravi; // the manager sees the whole department
    const created = { body: { department: { id: salesDept.id } } };
    assert.equal((await User.findOne({ email: 'sita@example.com' })).role, 'admin');
    assert.equal((await User.findOne({ email: 'ravi@example.com' })).role, 'admin');

    const added = await hr
      .post('/api/org/people')
      .send({ name: 'Amit Rout', email: 'amit@example.com', department: created.body.department.id })
      .expect(201);
    const amit = request.agent(app);
    await amit.post('/api/auth/login').send({ email: 'amit@example.com', password: added.body.startingPassword }).expect(200);

    // Who each person's request goes to.
    const toOf = async (agent) => (await agent.get('/api/me/compose').expect(200)).body.to.map((person) => person.email);
    assert.deepEqual(await toOf(amit), ['sita@example.com']);
    assert.deepEqual(await toOf(sita), ['ravi@example.com']);
    assert.equal((await toOf(ravi)).length, 0); // nobody above a manager while HR is off

    // The employee's request is Sita's to decide, not the other department's admin.
    const amitLeave = (await apply(amit, { from: '2031-03-03', to: '2031-03-03' }).expect(201)).body.leave;
    const pendingFor = async (agent) => (await agent.get('/api/admin/leaves?status=pending').expect(200)).body.items.map((item) => item.id);
    assert.deepEqual(await pendingFor(sita), [amitLeave.id]);
    assert.deepEqual(await pendingFor(oldAdmin), []);
    assert.deepEqual(await pendingFor(hr), [amitLeave.id]);
    // HR sees where it came from and who it went to, and can pick the department.
    const hrView = (await hr.get('/api/admin/leaves?status=pending&department=Sales').expect(200)).body;
    assert.equal(hrView.items[0].department, 'Sales');
    assert.deepEqual(hrView.items[0].reportedTo, ['Sita Das']);
    assert.ok(hrView.departments.includes('Sales'));
    assert.equal((await hr.get('/api/admin/leaves?status=pending&department=Other').expect(200)).body.items.length, 0);
    await oldAdmin.patch(`/api/admin/leaves/${amitLeave.id}/review`).send({ decision: 'approved' }).expect(404);
    await sita.patch(`/api/admin/leaves/${amitLeave.id}/review`).send({ decision: 'approved' }).expect(200);

    // Sita's own leave is the manager's to decide.
    const sitaLeave = (await apply(sita, { from: '2031-03-04', to: '2031-03-04' }).expect(201)).body.leave;
    await sita.patch(`/api/admin/leaves/${sitaLeave.id}/review`).send({ decision: 'approved' }).expect(403);
    await ravi.patch(`/api/admin/leaves/${sitaLeave.id}/review`).send({ decision: 'approved' }).expect(200);
    const raviLeave = (await apply(ravi, { from: '2031-03-05', to: '2031-03-05' }).expect(201)).body.leave;
    await sita.patch(`/api/admin/leaves/${raviLeave.id}/review`).send({ decision: 'approved' }).expect(403);
    // With HR off there is nobody above the manager, so they decide their own.
    await ravi.patch(`/api/admin/leaves/${raviLeave.id}/review`).send({ decision: 'approved' }).expect(200);

    // Employees and their pages stay within the department.
    const names = async (agent) => (await agent.get('/api/admin/employees').expect(200)).body.items.map((item) => item.name);
    assert.deepEqual((await names(sita)).sort(), ['Amit Rout', 'Ravi Kumar', 'Sita Das']);
    assert.ok(!(await names(oldAdmin)).includes('Amit Rout'));
    assert.ok((await names(oldAdmin)).includes('CI Person'));
    await oldAdmin.get(`/api/admin/employees/${added.body.person.id}`).expect(404);
    await sita.get(`/api/admin/employees/${ciEmployee.id}`).expect(404);

    // Only HR decides who is an admin.
    await sita
      .post('/api/admin/employees')
      .send({ name: 'New One', email: 'new.one@example.com', role: 'admin', password: 'new-pass-1234' })
      .expect(403);
  });
});

describe('registering on your own', () => {
  beforeEach(async () => {
    await Department.init();
    await Department.deleteMany({});
  });

  it('lets a manager register and organise their own departments, with HR sign-up closed', async () => {
    // HR cannot register for now.
    await request(app).post('/api/join/owner').send({ name: 'Neha HR', email: 'hr@example.com', password: 'hr-pass-12345' }).expect(403);
    assert.equal(await User.exists({ email: 'hr@example.com' }), null);

    // A manager registers with a new department and can sign in at once.
    const manager = { name: 'Ravi Kumar', email: 'ravi@example.com', department: 'Research', password: 'ravi-pass-12345' };
    await request(app).post('/api/join/manager').send(manager).expect(201);
    await request(app)
      .post('/api/join/manager')
      .send({ ...manager, email: 'r2@example.com' })
      .expect(409);
    const ravi = request.agent(app);
    const login = await ravi.post('/api/auth/login').send({ email: manager.email, password: manager.password }).expect(200);
    assert.equal(login.body.user.position, 'manager');
    const research = await Department.findOne({ name: 'Research' });
    assert.equal(String(research.manager), login.body.user.id);

    // Content Integration already exists, with its assistant manager and
    // team but no manager.
    const ciAm = await makeUser({ name: 'CI AM', role: 'admin', department: 'Content Integration' });
    const ciPerson = await makeUser({ name: 'CI Person', department: 'Content Integration', reportsTo: ciAm.id });
    await Department.create({ name: 'Content Integration', admins: [ciAm._id] });

    // The managers see the whole company.
    const added = await ravi.post('/api/org/departments').send({ name: 'Data', managerName: 'Someone Else' }).expect(201);
    assert.equal(String(added.body.department.manager), login.body.user.id);
    assert.equal(added.body.department.managerName, 'Ravi Kumar');
    let org = (await ravi.get('/api/org').expect(200)).body;
    assert.deepEqual(org.departments.map((item) => item.name).sort(), ['Content Integration', 'Data', 'Research']);
    assert.ok(org.people.some((person) => person.name === 'CI Person'));
    const ci = await Department.findOne({ name: 'Content Integration' });
    await ravi.delete(`/api/org/departments/${ci.id}`).expect(409); // it still has people

    // A second manager waits for an existing manager. Rajesh asks to manage
    // Content Integration; a department with a manager cannot be asked for.
    await request(app)
      .post('/api/join/manager')
      .send({ ...manager, email: 'r3@example.com', department: 'Research' })
      .expect(409);
    const rajesh = { name: 'Rajesh Swain', email: 'rajesh@example.com', department: 'content integration', password: 'rajesh-pass-123' };
    const asked = await request(app).post('/api/join/manager').send(rajesh).expect(201);
    assert.equal(asked.body.pending, true);
    const waitingManager = await User.findOne({ email: rajesh.email });
    assert.deepEqual([waitingManager.approval, waitingManager.isActive, waitingManager.designation], ['pending', false, 'Manager']);
    await request(app).post('/api/auth/login').send({ email: rajesh.email, password: rajesh.password }).expect(401);
    org = (await ravi.get('/api/org').expect(200)).body;
    assert.equal(org.managerRequests.length, 1);
    await ravi.post(`/api/org/manager-requests/${org.managerRequests[0].id}/approve`).expect(200);

    // Rajesh now heads Content Integration: Rajesh, then the AM, then the team.
    const rajeshAgent = request.agent(app);
    const rajeshLogin = await rajeshAgent.post('/api/auth/login').send({ email: rajesh.email, password: rajesh.password }).expect(200);
    assert.equal(rajeshLogin.body.user.position, 'manager');
    const rajeshId = rajeshLogin.body.user.id;
    assert.equal(String((await Department.findById(ci.id)).manager), rajeshId);
    assert.equal(String((await User.findById(ciAm.id)).reportsTo), rajeshId);
    assert.equal(String((await User.findById(ciPerson.id)).reportsTo), ciAm.id);
    const team = (await rajeshAgent.get('/api/team').expect(200)).body;
    assert.equal(team.members.find((member) => member.name === 'CI AM').reportsTo, rajeshId);

    // A manager can also set who manages a department.
    await ravi.patch(`/api/org/departments/${added.body.department.id}`).send({ manager: rajeshId }).expect(200);
    assert.equal((await Department.findById(added.body.department.id)).managerName, 'Rajesh Swain');

    // An assistant manager or employee cannot open Organisation.
    const employee = await signIn(await makeUser({ department: 'Research' }));
    await employee.get('/api/org').expect(403);

    // The manager invites the assistant manager, who joins as admin.
    const sent = await ravi
      .post(`/api/departments/${research.id}/assistant-invite`)
      .send({ name: 'Sita Das', email: 'sita@example.com' })
      .expect(201);
    const token = sent.body.invite.link.split('/join/invite/')[1];
    await request(app).post(`/api/join/invite/${token}`).send({ name: 'Sita Das', password: 'sita-pass-12345' }).expect(201);
    const sita = await User.findOne({ email: 'sita@example.com' });
    assert.equal(sita.role, 'admin');
    assert.equal(String(sita.reportsTo), login.body.user.id);
    const sitaAgent = request.agent(app);
    await sitaAgent.post('/api/auth/login').send({ email: 'sita@example.com', password: 'sita-pass-12345' }).expect(200);
    await sitaAgent.get('/api/org').expect(403);
  });
});

describe('employee IDs', () => {
  beforeEach(async () => {
    await Department.init();
    await Department.deleteMany({});
  });

  it('gives each new person the next number in the CON series', async () => {
    await makeUser({ employeeId: 'CON-001' });
    await makeUser({ employeeId: 'CON-030' });
    const owner = await organiser();
    const dept = (await owner.post('/api/org/departments').send({ name: 'Research' }).expect(201)).body.department;

    const first = await owner
      .post('/api/org/people')
      .send({ name: 'Asha Das', email: 'asha@example.com', department: dept.id })
      .expect(201);
    assert.equal(first.body.person.employeeId, 'CON-031');
    const second = await owner
      .post('/api/org/people')
      .send({ name: 'Bina Roy', email: 'bina@example.com', department: dept.id })
      .expect(201);
    assert.equal(second.body.person.employeeId, 'CON-032');
  });
});

describe('the department on the dashboard', () => {
  it("shows colleagues' leave (who and when, not why) and only from the same department", async () => {
    const me = await signIn(await makeUser({ department: 'Sales' }));
    const colleague = await makeUser({ name: 'Colleague One', department: 'Sales' });
    const outsider = await makeUser({ name: 'Other Dept', department: 'HR' });
    await makeUser({ role: 'admin', department: 'Sales' });
    await makeUser({ role: 'admin', department: 'HR' });
    await apply(await signIn(colleague), { from: '2031-03-03', to: '2031-03-03', reason: 'Private reason' }).expect(201);
    await apply(await signIn(outsider), { from: '2031-03-04', to: '2031-03-04' }).expect(201);

    const { body } = await me.get('/api/me/summary?year=2031').expect(200);
    const team = [...body.upcoming, ...body.past].filter((entry) => entry.kind === 'team');
    assert.deepEqual(
      team.map((entry) => entry.title),
      ['Colleague One'],
    );
    assert.equal(team[0].status, 'pending');
    assert.ok(!JSON.stringify(team).includes('Private reason'));
  });
});

describe('people, positions and totals', () => {
  beforeEach(async () => {
    await Department.init();
    await Department.deleteMany({});
  });

  it("lets people change their own email with their password, and admins change anyone's", async () => {
    const person = await makeUser({ name: 'Mail Person', email: 'old.mail@example.com' });
    const agent = await signIn(person);
    await agent.patch('/api/me/profile').send({ email: 'new.mail@example.com' }).expect(400);
    await agent.patch('/api/me/profile').send({ email: 'new.mail@example.com', currentPassword: 'wrong-pass' }).expect(400);
    const taken = await makeUser({ email: 'taken@example.com' });
    await agent.patch('/api/me/profile').send({ email: taken.email, currentPassword: PASSWORD }).expect(409);
    await agent.patch('/api/me/profile').send({ email: 'new.mail@example.com', currentPassword: PASSWORD }).expect(200);
    await request(app).post('/api/auth/login').send({ email: 'new.mail@example.com', password: PASSWORD }).expect(200);

    const admin = await signIn(await makeUser({ role: 'admin' }));
    await admin.patch(`/api/admin/employees/${person.id}`).send({ email: taken.email }).expect(409);
    await admin.patch(`/api/admin/employees/${person.id}`).send({ email: 'third.mail@example.com' }).expect(200);
    assert.equal((await User.findById(person.id)).email, 'third.mail@example.com');
  });

  it("sends leave to the assistant manager the manager chose, and saves everyone's position", async () => {
    const manager = await makeUser({ role: 'admin', name: 'Big Manager', department: 'Sales' });
    const salesAm = await makeUser({ role: 'admin', name: 'Sales AM', department: 'Sales' });
    const dataAm = await makeUser({ role: 'admin', name: 'Data AM', department: 'Data' });
    const seller = await makeUser({ name: 'Seller', department: 'Sales' });
    const secondAm = await makeUser({ role: 'admin', name: 'Second AM', department: 'Sales', designation: 'Assistant Manager' });
    const sales = await Department.create({ name: 'Sales', manager: manager._id, admins: [salesAm._id, secondAm._id] });
    await Department.create({ name: 'Data', admins: [dataAm._id] });

    // Positions are saved on the users for reading the database.
    const position = async (user) => (await User.findById(user.id)).position;
    assert.deepEqual(
      [await position(manager), await position(salesAm), await position(dataAm), await position(seller)],
      ['manager', 'assistantmanager', 'assistantmanager', 'employee'],
    );

    const boss = await signIn(manager);
    const page = (await boss.get(`/api/departments/${sales.id}`).expect(200)).body;
    // Only Sales' own assistant managers and its manager, never another
    // department's AM.
    assert.deepEqual(
      page.assistants.map((item) => `${item.name} (${item.place})`),
      ['Sales AM (Assistant Manager)', 'Second AM (Assistant Manager)', 'Big Manager (Manager)'],
    );
    const am = await signIn(salesAm);
    await am.patch(`/api/departments/${sales.id}/members/${seller.id}`).send({ leaveReportTo: secondAm.id }).expect(403);
    await boss.patch(`/api/departments/${sales.id}/members/${seller.id}`).send({ leaveReportTo: seller.id }).expect(400);
    await boss.patch(`/api/departments/${sales.id}/members/${seller.id}`).send({ leaveReportTo: dataAm.id }).expect(400);
    await boss.patch(`/api/departments/${sales.id}/members/${seller.id}`).send({ leaveReportTo: secondAm.id }).expect(200);

    // The seller's leave now goes to the second AM, who sees and decides it.
    const sellerAgent = await signIn(seller);
    const to = (await sellerAgent.get('/api/me/compose').expect(200)).body.to.map((item) => item.email);
    assert.deepEqual(to, [secondAm.email]);
    const leave = (await apply(sellerAgent, { from: '2031-03-03', to: '2031-03-03' }).expect(201)).body.leave;
    const secondAgent = await signIn(secondAm);
    const pending = (await secondAgent.get('/api/admin/leaves?status=pending').expect(200)).body.items.map((item) => item.id);
    assert.deepEqual(pending, [leave.id]);
    await secondAgent.patch(`/api/admin/leaves/${leave.id}/review`).send({ decision: 'approved' }).expect(200);
    const team = (await sellerAgent.get('/api/team').expect(200)).body.members;
    assert.equal(team.find((member) => member.name === 'Seller').leaveReportTo, secondAm.id);
  });

  it('lets the manager and the AM add an employee to their department, as Organisation does', async () => {
    await makeUser({ employeeId: 'CON-040' });
    const boss = await makeUser({ role: 'admin', name: 'Add Boss', department: 'Ops' });
    const am = await makeUser({ role: 'admin', name: 'Add AM', department: 'Ops' });
    const ops = await Department.create({ name: 'Ops', manager: boss._id, admins: [am._id] });
    const other = await Department.create({ name: 'Elsewhere' });

    const amAgent = await signIn(am);
    const added = await amAgent
      .post(`/api/departments/${ops.id}/people`)
      .send({ name: 'Neha Rao', email: 'neha.rao@example.com', designation: 'Analyst' })
      .expect(201);
    assert.equal(added.body.person.employeeId, 'CON-041');
    assert.equal(added.body.person.department, 'Ops');
    assert.equal(String(added.body.person.reportsTo), am.id);
    assert.equal(added.body.startingPassword, `Neha@${new Date().getFullYear()}`);
    await request(app).post('/api/auth/login').send({ email: 'neha.rao@example.com', password: added.body.startingPassword }).expect(200);
    await amAgent.post(`/api/departments/${ops.id}/people`).send({ name: 'Neha Two', email: 'neha.rao@example.com' }).expect(409);
    // Not into a department they do not run, and not as an employee.
    await amAgent.post(`/api/departments/${other.id}/people`).send({ name: 'No One', email: 'no.one@example.com' }).expect(403);
    const employee = await signIn(await makeUser({ department: 'Ops' }));
    await employee.post(`/api/departments/${ops.id}/people`).send({ name: 'No One', email: 'no.two@example.com' }).expect(403);
    // The manager adds one too.
    await (
      await signIn(boss)
    )
      .post(`/api/departments/${ops.id}/people`)
      .send({ name: 'Ravi Das', email: 'ravi.das@example.com' })
      .expect(201);
  });

  it('shows leave totals: every department for a manager, only their own for others', async () => {
    const one = await makeUser({ name: 'Total One', department: 'Sales' });
    await makeUser({ name: 'Total Two', department: 'Sales' });
    const salesAm = await makeUser({ name: 'Sales Lead', role: 'admin', department: 'Sales' });
    const boss = await makeUser({ name: 'Boss', role: 'admin', department: 'Data' });
    await Department.create({ name: 'Sales', admins: [salesAm._id] });
    await Department.create({ name: 'Data', manager: boss._id });
    await apply(await signIn(one), { from: '2031-03-03', to: '2031-03-03' }).expect(201);

    // An employee: their own department's totals, no names, no choice.
    const someone = await signIn(await makeUser({ name: 'Total Three', department: 'Data' }));
    const mine = (await someone.get('/api/team/totals?department=Sales').expect(200)).body;
    assert.equal(mine.canChooseDepartment, false);
    assert.deepEqual([mine.department, mine.departments], ['Data', ['Data']]);
    assert.equal(mine.summary.people, 2);
    assert.deepEqual(mine.rows, []);
    assert.ok(!JSON.stringify(mine).includes('Total One'));

    // The assistant manager: their department, person by person.
    const am = (await (await signIn(salesAm)).get('/api/team/totals?department=Data').expect(200)).body;
    assert.equal(am.department, 'Sales');
    assert.equal(am.rowKind, 'person');
    assert.deepEqual(am.rows.map((row) => row.name).sort(), ['Sales Lead', 'Total One', 'Total Two']);

    // The manager: every department, or one, for any month.
    const manager = await signIn(boss);
    const all = (await manager.get('/api/team/totals').expect(200)).body;
    assert.equal(all.canChooseDepartment, true);
    assert.deepEqual(all.departments, ['Data', 'Sales']);
    assert.equal(all.rowKind, 'department');
    assert.equal(
      all.summary.people,
      all.rows.reduce((sum, row) => sum + row.people, 0),
    );
    const sales = (await manager.get('/api/team/totals?department=sales&month=3').expect(200)).body;
    assert.equal(sales.department, 'Sales');
    assert.equal(sales.monthName, 'March');
    assert.equal(sales.rows.length, 3);
    assert.equal(sales.months.length, 12);

    // Counted like the tracker sheet: Casual/Sick leave by default; availed is
    // leave taken (approved), balance is the year's quota minus availed, and
    // each month shows what was taken in it. Pending leave is not taken yet.
    const thisYear = new Date().getFullYear();
    const taken = (await apply(await signIn(one), { from: `${thisYear}-12-01`, to: `${thisYear}-12-01` }).expect(201)).body.leave;
    let row = (await manager.get('/api/team/totals?department=Sales').expect(200)).body.rows.find((item) => item.name === 'Total One');
    assert.deepEqual([row.availed, row.balance], [0, casual.annualQuota]);
    await (await signIn(salesAm)).patch(`/api/admin/leaves/${taken.id}/review`).send({ decision: 'approved' }).expect(200);
    const sheet = (await manager.get('/api/team/totals?department=Sales&month=12').expect(200)).body;
    row = sheet.rows.find((item) => item.name === 'Total One');
    assert.equal(sheet.type.code, casual.code);
    assert.deepEqual([row.availed, row.balance, row.months[11], row.takenInMonth], [1, casual.annualQuota - 1, 1, 1]);
    assert.equal(sheet.summary.availed, 1);
    assert.equal(sheet.summary.months[11], 1);
  });
});

describe('who may change whom', () => {
  beforeEach(async () => {
    await Department.init();
    await Department.deleteMany({});
  });

  async function team(name) {
    const manager = await makeUser({ role: 'admin', name: `${name} Manager`, department: name, designation: 'Manager' });
    const assistant = await makeUser({ role: 'admin', name: `${name} AM`, department: name, designation: 'Assistant Manager' });
    const member = await makeUser({ name: `${name} Member`, department: name });
    const department = await Department.create({ name, manager: manager._id, admins: [assistant._id] });
    return { manager, assistant, member, department };
  }

  it('lets an assistant manager change the team but never their manager', async () => {
    const { manager, assistant, member } = await team('Sales');
    const am = await signIn(assistant);
    // The team: yes.
    await am.patch(`/api/admin/employees/${member.id}`).send({ designation: 'Senior Analyst' }).expect(200);
    // The manager: not their email (which would let them reset the password),
    // access, role or balance.
    await am.patch(`/api/admin/employees/${manager.id}`).send({ email: 'taken-over@example.com' }).expect(403);
    await am.patch(`/api/admin/employees/${manager.id}`).send({ isActive: false }).expect(403);
    await am.patch(`/api/admin/employees/${manager.id}`).send({ role: 'employee' }).expect(403);
    await am
      .post(`/api/admin/employees/${manager.id}/adjustments`)
      .send({ leaveTypeId: casual.id, year: 2031, days: 5, reason: 'Extra days' })
      .expect(403);
    // They may still look, and correct their own balance.
    await am.get(`/api/admin/employees/${manager.id}`).expect(200);
    await am
      .post(`/api/admin/employees/${assistant.id}/adjustments`)
      .send({ leaveTypeId: casual.id, year: 2031, days: 1, reason: 'My own fix' })
      .expect(201);
    const fresh = await User.findById(manager.id);
    assert.deepEqual([fresh.email, fresh.isActive, fresh.role], [manager.email, true, 'admin']);
  });

  it('ends sessions and reset links when an email is changed for someone', async () => {
    const { manager, member } = await team('Support');
    const boss = await signIn(manager);
    const old = await signIn(member);
    await User.updateOne({ _id: member._id }, { resetTokenHash: 'x'.repeat(64), resetTokenExpires: new Date(Date.now() + 60000) });
    await boss.patch(`/api/admin/employees/${member.id}`).send({ email: 'moved@example.com' }).expect(200);
    await old.get('/api/auth/me').expect(401);
    const fresh = await User.findById(member.id).select('+resetTokenHash');
    assert.equal(fresh.resetTokenHash, undefined);
  });

  it('lets a manager change only the departments they run', async () => {
    const sales = await team('Sales');
    const data = await team('Data');
    const salesBoss = await signIn(sales.manager);
    await salesBoss.get('/api/org').expect(200);
    await salesBoss.patch(`/api/org/departments/${sales.department.id}`).send({ location: 'Pune' }).expect(200);
    await salesBoss.patch(`/api/org/departments/${data.department.id}`).send({ manager: sales.manager.id }).expect(403);
    await salesBoss.patch(`/api/org/departments/${data.department.id}`).send({ name: 'Mine now' }).expect(403);
    await salesBoss.delete(`/api/org/departments/${data.department.id}`).expect(403);
    // Another manager is not theirs to move, or to edit.
    await salesBoss.patch(`/api/org/people/${data.manager.id}`).send({ department: sales.department.id }).expect(403);
    await salesBoss.patch(`/api/admin/employees/${data.manager.id}`).send({ email: 'x@example.com' }).expect(403);
    // A department with no manager yet can be taken on.
    const empty = await Department.create({ name: 'Content Integration' });
    await salesBoss.patch(`/api/org/departments/${empty.id}`).send({ manager: sales.manager.id }).expect(200);
  });

  it('lets managers and assistant managers delete people below them, and managers other managers', async () => {
    const { default: Notification } = await import('../src/models/Notification.js');
    const { manager, assistant, member, department } = await team('Ops');
    const other = await team('Sales');
    const am = await signIn(assistant);
    const boss = await signIn(manager);
    // The page says who may delete whom.
    assert.equal((await am.get(`/api/admin/employees/${member.id}`).expect(200)).body.canDelete, true);
    assert.equal((await am.get(`/api/admin/employees/${manager.id}`).expect(200)).body.canDelete, false);
    // An AM cannot delete their manager, or themselves.
    await am.delete(`/api/admin/employees/${manager.id}`).expect(403);
    await am.delete(`/api/admin/employees/${assistant.id}`).expect(409);
    // An employee cannot delete anyone.
    const someone = await signIn(member);
    await someone.delete(`/api/admin/employees/${assistant.id}`).expect(403);

    // The member goes, with everything that was only theirs.
    await User.updateOne({ _id: assistant._id }, { reportsTo: member._id });
    await Notification.create({ recipient: member._id, kind: 'balance', title: 'Hi', body: '', link: '/' });
    await am.delete(`/api/admin/employees/${member.id}`).expect(204);
    assert.equal(await User.exists({ _id: member._id }), null);
    assert.equal(await Notification.countDocuments({ recipient: member._id }), 0);
    assert.equal((await User.findById(assistant._id)).reportsTo, null);

    // A manager deletes their AM, and another manager.
    await boss.delete(`/api/admin/employees/${assistant.id}`).expect(204);
    assert.deepEqual((await Department.findById(department._id)).admins, []);
    await boss.delete(`/api/admin/employees/${other.manager.id}`).expect(204);
    assert.equal((await Department.findById(other.department._id)).manager, null);
    await boss.delete(`/api/admin/employees/${manager.id}`).expect(409);
  });

  it('lets assistant managers add leave types and holidays, and managers change them', async () => {
    const { manager, assistant } = await team('Ops');
    const am = await signIn(assistant);
    await am.get('/api/leave-types').expect(200);
    // An AM adds to the lists...
    const { body: added } = await am.post('/api/holidays').send({ name: 'Raja', date: '2031-06-14' }).expect(201);
    const { body: made } = await am
      .post('/api/leave-types')
      .send({ name: 'Marriage Leave', code: 'ml', annualQuota: 3, description: 'For your own wedding.' })
      .expect(201);
    assert.equal(made.leaveType.code, 'ML');
    assert.ok(made.leaveType.order > (casual.order ?? 0));
    await am.post('/api/leave-types').send({ name: 'Again', code: 'ML', annualQuota: 1 }).expect(409);
    // ...but does not change or remove what is there.
    await am.patch(`/api/leave-types/${casual.id}`).send({ annualQuota: 99 }).expect(403);
    await am.patch(`/api/holidays/${added.holiday.id}`).send({ name: 'Raja Parba' }).expect(403);
    await am.delete(`/api/holidays/${added.holiday.id}`).expect(403);
    // An employee adds nothing.
    const someone = await signIn(await makeUser({ department: 'Ops' }));
    await someone.post('/api/holidays').send({ name: 'Made up', date: '2031-05-05' }).expect(403);
    await someone.post('/api/leave-types').send({ name: 'Made up', code: 'MU', annualQuota: 9 }).expect(403);
    const boss = await signIn(manager);
    const { body } = await boss.post('/api/holidays').send({ name: 'Founders Day', date: '2031-05-05' }).expect(201);
    await boss.patch(`/api/holidays/${added.holiday.id}`).send({ name: 'Raja Parba' }).expect(200);
    await boss.delete(`/api/holidays/${body.holiday.id}`).expect(204);
  });
});

describe('everyone who registers is in the users collection', () => {
  beforeEach(async () => {
    await Department.init();
    await Department.deleteMany({});
  });

  it('keeps people waiting or turned down out of the app, and lets them ask again', async () => {
    const boss = await makeUser({ role: 'admin', name: 'Ops Manager', department: 'Ops', designation: 'Manager' });
    const ops = await Department.create({ name: 'Ops', manager: boss._id, joinCode: 'opsjoin1234' });
    const manager = await signIn(boss);
    const nina = { name: 'Nina Das', email: 'nina@example.com', designation: 'Analyst', password: 'nina-pass-123' };
    await request(app).post('/api/join/opsjoin1234').send(nina).expect(201);

    // In the collection, but in no list of people and not signed in.
    const waiting = await User.findOne({ email: nina.email });
    assert.equal(waiting.approval, 'pending');
    const everyone = (await manager.get('/api/admin/employees?status=all').expect(200)).body.items;
    assert.ok(!everyone.some((person) => person.email === nina.email));
    const team = (await manager.get('/api/team').expect(200)).body.members;
    assert.ok(!team.some((person) => person.name === 'Nina Das'));
    await request(app).post('/api/auth/login').send({ email: nina.email, password: nina.password }).expect(401);

    // Turned down: still there, marked so.
    const requests = (await manager.get(`/api/departments/${ops.id}`).expect(200)).body.requests;
    await manager.post(`/api/departments/${ops.id}/requests/${requests[0].id}/reject`).expect(204);
    const rejected = await User.findOne({ email: nina.email });
    assert.deepEqual([rejected.approval, rejected.isActive], ['rejected', false]);

    // They may ask again, and the same record waits again.
    await request(app).post('/api/join/opsjoin1234').send(nina).expect(201);
    const again = await User.findOne({ email: nina.email });
    assert.deepEqual([again.id, again.approval], [waiting.id, 'pending']);
    assert.equal(await User.countDocuments({ email: nina.email }), 1);
  });

  it('adds people who were already waiting', async () => {
    const { syncPendingUsers } = await import('../src/services/pendingUsers.js');
    const ops = await Department.create({ name: 'Ops' });
    const old = await JoinRequest.create({ department: ops._id, name: 'Old Request', email: 'old@example.com', passwordHash: 'x' });
    assert.equal(await syncPendingUsers(), 1);
    assert.equal(await syncPendingUsers(), 0, 'safe to run again');
    const user = await User.findOne({ email: 'old@example.com' });
    assert.deepEqual(
      [user.approval, user.isActive, user.department, String((await JoinRequest.findById(old.id)).user)],
      ['pending', false, 'Ops', user.id],
    );
  });

  it('fills in every detail of people added by hand or before a field existed', async () => {
    const { completeUsers } = await import('../src/services/pendingUsers.js');
    const ops = await Department.create({ name: 'Ops' });
    // Saved straight into the collection with only a few fields, like an old import.
    await User.collection.insertOne({ name: 'Bare Person', email: 'bare@example.com', employeeId: 'CON-900', role: 'employee' });
    const bare = await User.findOne({ email: 'bare@example.com' });
    await JoinRequest.create({
      department: ops._id,
      name: 'Bare Person',
      email: 'bare@example.com',
      phone: '9876543210',
      designation: 'Analyst',
      status: 'approved',
      user: bare._id,
    });
    const kept = await makeUser({ name: 'Kept', designation: 'Lead', phone: '1112223334', department: 'Ops' });
    assert.ok((await completeUsers()) >= 1);
    const raw = await User.collection.findOne({ _id: bare._id });
    for (const field of [
      'position',
      'department',
      'designation',
      'phone',
      'signatureHtml',
      'avatarUrl',
      'isActive',
      'approval',
      'hidden',
      'reportsTo',
      'leaveReportTo',
      'teamLead',
      'workFromHome',
      'joinedOn',
    ]) {
      assert.ok(field in raw, `${field} is shown`);
    }
    assert.deepEqual(
      [raw.phone, raw.designation, raw.department, raw.approval, raw.isActive],
      ['9876543210', 'Analyst', 'Ops', 'approved', true],
    );
    // What was already there is left alone.
    const same = await User.collection.findOne({ _id: kept._id });
    assert.deepEqual([same.designation, same.phone], ['Lead', '1112223334']);
    assert.equal(await completeUsers(), 0, 'safe to run again');
  });
});

describe('work tracker', () => {
  beforeEach(async () => {
    const { default: WorkEntry } = await import('../src/models/WorkEntry.js');
    await Department.init();
    await Promise.all([Department.deleteMany({}), WorkEntry.deleteMany({})]);
  });

  async function crew() {
    const manager = await makeUser({ role: 'admin', name: 'Ops Manager', department: 'Ops', designation: 'Manager' });
    const assistant = await makeUser({ role: 'admin', name: 'Ops AM', department: 'Ops', designation: 'Assistant Manager' });
    const lead = await makeUser({ name: 'Tara Lead', department: 'Ops', teamLead: true });
    const worker = await makeUser({ name: 'Wasim Office', department: 'Ops', reportsTo: lead._id });
    const home = await makeUser({ name: 'Hema Home', department: 'Ops', workFromHome: true, reportsTo: lead._id });
    await Department.create({ name: 'Ops', manager: manager._id, admins: [assistant._id] });
    return { manager, assistant, lead, worker, home };
  }

  it('lets leads set targets and people fill in their own work, and shows the difference', async () => {
    const { assistant, lead, worker, home } = await crew();
    const tara = await signIn(lead);
    // 2 to 7 March 2026 (a month gone by, so the work can be filled in): six days.
    const { body } = await tara
      .post('/api/work/targets')
      .send({ users: [worker.id, home.id], from: '2026-03-02', to: '2026-03-07', task: 'Profiles', target: 100 })
      .expect(200);
    assert.equal(body.set, 12);
    // Work is given out apart from the tree: a lead sets targets for any
    // employee of the department, not only the people under them.
    const elsewhere = await makeUser({ name: 'Not Taras', department: 'Ops' });
    await tara.put('/api/work/entries').send({ user: elsewhere.id, date: '2026-03-03', task: 'Profiles', target: 50 }).expect(200);
    // A lead may add work of their own, but cannot set the AM's target; the
    // AM sets the lead's, and then it is not the lead's to change.
    await tara.put('/api/work/entries').send({ user: lead.id, date: '2026-03-03', task: 'Own notes', target: 5 }).expect(200);
    await tara.put('/api/work/entries').send({ user: assistant.id, date: '2026-03-03', task: 'Profiles', target: 50 }).expect(403);
    const am = await signIn(assistant);
    await am.put('/api/work/entries').send({ user: lead.id, date: '2026-03-03', task: 'Review', target: 50 }).expect(200);
    await tara.put('/api/work/entries').send({ user: lead.id, date: '2026-03-03', task: 'Review', target: 1 }).expect(403);

    // Wasim fills in his day; he cannot fill in Hema's, or set his own target.
    const wasim = await signIn(worker);
    await wasim
      .put('/api/work/entries')
      .send({ user: worker.id, date: '2026-03-03', task: 'Profiles', achieved: 112, overtime: 5 })
      .expect(200);
    await wasim.put('/api/work/entries').send({ user: home.id, date: '2026-03-03', task: 'Profiles', achieved: 1 }).expect(403);
    await wasim.put('/api/work/entries').send({ user: worker.id, date: '2026-03-03', task: 'Profiles', target: 1 }).expect(403);
    // An office worker can be given a second piece of work the same day.
    await tara.put('/api/work/entries').send({ user: worker.id, date: '2026-03-03', task: 'News', target: 20 }).expect(200);
    // Everyone works alike, at home or not: a second piece of work is added.
    await tara.put('/api/work/entries').send({ user: home.id, date: '2026-03-03', task: 'Tagging', target: 80 }).expect(200);
    // Work Tara assigned: Wasim cannot remove it. Work he adds himself (with
    // his own target) he may remove; once a lead sets its target, it is theirs.
    const assigned = (await wasim.get('/api/work/sheet?month=2026-03').expect(200)).body.entries.find(
      (entry) => entry.user === worker.id && entry.date === '2026-03-03' && entry.task === 'Profiles',
    );
    await wasim.delete(`/api/work/entries/${assigned.id}`).expect(403);
    const { body: own } = await wasim
      .put('/api/work/entries')
      .send({ user: worker.id, date: '2026-03-04', task: 'Self study', target: 10, achieved: 12 })
      .expect(200);
    await wasim.put('/api/work/entries').send({ user: worker.id, date: '2026-03-04', task: 'Profiles', target: 999 }).expect(403);
    await wasim.delete(`/api/work/entries/${own.entry.id}`).expect(204);
    // Sundays are off.
    await tara.put('/api/work/entries').send({ user: worker.id, date: '2026-03-08', task: 'Profiles', target: 1 }).expect(400);

    const sheet = (await wasim.get('/api/work/sheet?month=2026-03').expect(200)).body;
    const day = (id) => sheet.entries.filter((entry) => entry.user === id && entry.date === '2026-03-03');
    assert.deepEqual(
      day(worker.id)
        .map((entry) => [entry.task, entry.target, entry.achieved])
        .sort(),
      [
        ['News', 20, null],
        ['Profiles', 100, 112],
      ],
    );
    assert.deepEqual(
      day(home.id)
        .map((entry) => [entry.task, entry.target])
        .sort(),
      [
        ['Profiles', 100],
        ['Tagging', 80],
      ],
    );
    // Everyone sees the sheet; only their own row is theirs to fill.
    const me = sheet.people.find((person) => person.id === worker.id);
    assert.deepEqual([me.canFill, me.canLead, sheet.people.find((person) => person.id === home.id).canFill], [true, false, false]);
    assert.equal(sheet.people[0].position, 'manager');

    // The export is the same sheet, with formulas.
    const file = await wasim
      .get('/api/work/sheet.xlsx?month=2026-03')
      .buffer(true)
      .parse((res, done) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => done(null, Buffer.concat(chunks)));
      })
      .expect(200);
    const { default: ExcelJS } = await import('exceljs');
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(file.body);
    const ws = book.worksheets[0];
    assert.equal(ws.getCell('B1').value, 'Target');
    assert.equal(ws.getCell('C2').value, 'Sun');
    assert.equal(ws.getCell('A3').value, 'Total Daily Target');
    const row = [...Array(ws.rowCount).keys()].map((i) => i + 1).find((r) => ws.getCell(r, 1).value === 'Wasim Office');
    assert.equal(ws.getCell(row, 5).value, 120); // 3 March: 100 + 20
    assert.equal(ws.getCell(row + 1, 5).value, 112);
    assert.equal(ws.getCell(row + 3, 5).value.formula, `E${row + 1}-E${row}`);
    assert.equal(ws.getCell(row + 3, 5).value.result, -8);
    assert.ok([...Array(ws.rowCount).keys()].some((i) => ws.getCell(i + 1, 1).value === 'Hema Home (WFH)'));
  });

  it('keeps comments on a day, like cell comments, and exports them as notes', async () => {
    const { default: WorkComment } = await import('../src/models/WorkComment.js');
    await WorkComment.deleteMany({});
    const { lead, worker, home } = await crew();
    const wasim = await signIn(worker);
    const tara = await signIn(lead);
    const report = 'Date 03.03.2026\nTask broken RSS\nTotal no. of URLs inspected 120\nNo. of Integrated/fixed RSS 46';
    const { body } = await wasim.post('/api/work/comments').send({ user: worker.id, date: '2026-03-03', text: report }).expect(201);
    // His lead answers; a colleague cannot comment on his day.
    await tara
      .post('/api/work/comments')
      .send({ user: worker.id, date: '2026-03-03', text: 'Good, finish the pending 24 tomorrow.' })
      .expect(201);
    const hema = await signIn(home);
    await hema.post('/api/work/comments').send({ user: worker.id, date: '2026-03-03', text: 'Hi' }).expect(403);
    await wasim.post('/api/work/comments').send({ user: worker.id, date: '2026-03-03', text: '   ' }).expect(400);

    const sheet = (await hema.get('/api/work/sheet?month=2026-03').expect(200)).body;
    const thread = sheet.comments.filter((comment) => comment.user === worker.id);
    assert.deepEqual(
      thread.map((comment) => comment.author.name),
      ['Wasim Office', 'Tara Lead'],
    );
    assert.equal(thread[0].text, report);

    // Only whoever wrote it removes it.
    await tara.delete(`/api/work/comments/${body.comment.id}`).expect(403);

    const file = await wasim
      .get('/api/work/sheet.xlsx?month=2026-03')
      .buffer(true)
      .parse((res, done) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => done(null, Buffer.concat(chunks)));
      })
      .expect(200);
    const { default: ExcelJS } = await import('exceljs');
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(file.body);
    const ws = book.worksheets[0];
    const row = [...Array(ws.rowCount).keys()].map((i) => i + 1).find((r) => ws.getCell(r, 1).value === 'Wasim Office');
    // As one plain note on the day's achieved cell: each comment starts with
    // who wrote it and when (12-hour time), the worker's first and the lead's
    // answer after a line of "=". (The Apps Script in docs/google-sheets makes
    // these real comments.)
    const note = ws.getCell(row + 1, 5).note;
    const text = typeof note === 'string' ? note : note.texts.map((part) => part.text).join('');
    const [first, answer, ...rest] = text.split('\n==========\n');
    const when = '\\d{1,2} [A-Z][a-z]{2}, \\d{1,2}:\\d{2} (am|pm)';
    assert.match(first, new RegExp(`^Wasim Office · ${when}\\nDate 03\\.03\\.2026\\nTask broken RSS\\nTotal no\\. of URLs inspected 120`));
    assert.match(answer, new RegExp(`^Tara Lead · ${when}\\nGood, finish the pending 24 tomorrow\\.$`));
    assert.equal(rest.length, 0);

    await wasim.delete(`/api/work/comments/${body.comment.id}`).expect(204);
    assert.equal(await WorkComment.countDocuments({ user: worker._id }), 1);
  });

  it('keeps each department to itself, and no filling in days ahead', async () => {
    const { worker } = await crew();
    const other = await makeUser({ name: 'Elsewhere', department: 'Sales' });
    const wasim = await signIn(worker);
    await wasim.get('/api/work/sheet?department=Sales').expect(403);
    await wasim.put('/api/work/entries').send({ user: other.id, date: '2031-03-03', task: 'X', achieved: 1 }).expect(404);
    await wasim.put('/api/work/entries').send({ user: worker.id, date: '2099-03-03', task: 'X', achieved: 1 }).expect(400);
  });
});

describe('work tracker: where and what came of it', () => {
  beforeEach(async () => {
    const { default: WorkEntry } = await import('../src/models/WorkEntry.js');
    const { default: WorkComment } = await import('../src/models/WorkComment.js');
    await Department.init();
    await Promise.all([Department.deleteMany({}), WorkEntry.deleteMany({}), WorkComment.deleteMany({})]);
  });

  it('lets a lead say where the work is, and the person count what came of it as their comment', async () => {
    const manager = await makeUser({ role: 'admin', name: 'Ops Manager', department: 'Ops', designation: 'Manager' });
    const lead = await makeUser({ name: 'Tara Lead', department: 'Ops', teamLead: true });
    const worker = await makeUser({ name: 'Wasim Office', department: 'Ops', reportsTo: lead._id });
    await Department.create({ name: 'Ops', manager: manager._id });
    const tara = await signIn(lead);
    const wasim = await signIn(worker);

    await tara
      .post('/api/work/targets')
      .send({
        users: [worker.id],
        from: '2026-03-03',
        to: '2026-03-03',
        task: 'Broken RSS',
        target: 120,
        sourceName: 'Broken RSS – March sheet',
        sourceUrl: 'https://docs.google.com/spreadsheets/d/abc',
      })
      .expect(200);
    await tara
      .post('/api/work/targets')
      .send({ users: [worker.id], from: '2026-03-03', to: '2026-03-03', task: 'X', target: 1, sourceUrl: 'javascript:alert(1)' })
      .expect(400);
    // The person cannot move their lead's work elsewhere.
    await wasim.put('/api/work/entries').send({ user: worker.id, date: '2026-03-03', task: 'Broken RSS', sourceName: 'Mine' }).expect(403);

    const counts = [
      { label: 'Fixed', count: 46 },
      { label: 'Working fine', count: 22 },
      { label: 'Webpage issue', count: 49 },
    ];
    await wasim
      .put('/api/work/entries')
      .send({ user: worker.id, date: '2026-03-03', task: 'Broken RSS', achieved: 117, breakdown: counts })
      .expect(200);
    let sheet = (await wasim.get('/api/work/sheet?month=2026-03').expect(200)).body;
    const entry = sheet.entries.find((item) => item.user === worker.id);
    assert.deepEqual(
      [entry.sourceName, entry.sourceUrl, entry.achieved],
      ['Broken RSS – March sheet', 'https://docs.google.com/spreadsheets/d/abc', 117],
    );
    assert.deepEqual(entry.breakdown, counts);
    let comments = sheet.comments.filter((item) => item.user === worker.id);
    assert.equal(comments.length, 1);
    const rule = '-'.repeat(28);
    assert.equal(
      comments[0].text,
      ['Broken RSS:- 117', 'Fixed :- 46', 'Working fine :- 22', 'Webpage issue :- 49'].map((line) => `${line}\n${rule}`).join('\n'),
    );
    assert.equal(comments[0].fromBreakdown, true);

    // Saving the breakdown again rewrites the same comment.
    await wasim
      .put('/api/work/entries')
      .send({ user: worker.id, date: '2026-03-03', task: 'Broken RSS', breakdown: [{ label: 'Fixed', count: 50 }] })
      .expect(200);
    sheet = (await wasim.get('/api/work/sheet?month=2026-03').expect(200)).body;
    comments = sheet.comments.filter((item) => item.user === worker.id);
    assert.equal(comments.length, 1);
    assert.match(comments[0].text, /Fixed :- 50\n-{28}$/);

    // Work done on a second sheet the same day joins the same comment.
    const more = [
      { label: 'Fixed', count: 46 },
      { label: 'Integration Fixed', count: 2 },
      { label: 'Highlight to tech team', count: 5 },
    ];
    await wasim
      .put('/api/work/entries')
      .send({ user: worker.id, date: '2026-03-03', task: 'Sourcing Error Report', achieved: 53, breakdown: more })
      .expect(200);
    sheet = (await wasim.get('/api/work/sheet?month=2026-03').expect(200)).body;
    comments = sheet.comments.filter((item) => item.user === worker.id);
    assert.equal(comments.length, 1);
    assert.equal(
      comments[0].text,
      [
        'Broken RSS:- 117',
        'Fixed :- 50',
        'Sourcing Error Report:- 53',
        'Fixed :- 46',
        'Integration Fixed :- 2',
        'Highlight to tech team :- 5',
      ]
        .map((line) => `${line}\n${rule}`)
        .join('\n'),
    );

    // The writer may edit their comment; nobody else may.
    await tara.patch(`/api/work/comments/${comments[0].id}`).send({ text: 'Not mine' }).expect(403);
    await wasim.patch(`/api/work/comments/${comments[0].id}`).send({ text: 'Fixed 50, two pending for tomorrow' }).expect(200);
    sheet = (await wasim.get('/api/work/sheet?month=2026-03').expect(200)).body;
    const edited = sheet.comments.find((item) => item.id === comments[0].id);
    assert.equal(edited.text, 'Fixed 50, two pending for tomorrow');
    assert.ok(edited.editedAt);
  });

  it('heads the comment with the kind of work, and exports the sheet as CSV', async () => {
    const lead = await makeUser({ name: 'Tara Lead', department: 'Content Integration', teamLead: true });
    const worker = await makeUser({ name: 'Wasim Office', department: 'Content Integration' });
    await Department.create({ name: 'Content Integration' });
    const tara = await signIn(lead);
    const wasim = await signIn(worker);
    const rule = '-'.repeat(28);

    // Work of their own: one named with its kind in it, one named on its own.
    const own = (category, task, target, achieved, addBreakdown) =>
      wasim
        .put('/api/work/entries')
        .send({ user: worker.id, date: '2026-03-03', category, task, target, achieved, addBreakdown })
        .expect(200);
    await own('Sourcing', 'Sourcing and Feedback entity', 50, 55, [
      { label: 'Fixed', count: 40 },
      { label: 'Webpage issue', count: 15 },
    ]);
    await own('Broken RSS', "Can't Fix", 30, 50, [
      { label: 'Fixed', count: 30 },
      { label: 'Webpage issue', count: 5 },
      { label: "Can't be fixed", count: 15 },
    ]);
    const sheet = (await tara.get('/api/work/sheet?month=2026-03').expect(200)).body;
    const [comment] = sheet.comments.filter((item) => item.user === worker.id);
    assert.equal(
      comment.text,
      [
        'Sourcing and Feedback entity:- 55',
        'Fixed :- 40',
        'Webpage issue :- 15',
        "Broken RSS - Can't Fix:- 50",
        'Fixed :- 30',
        'Webpage issue :- 5',
        "Can't be fixed :- 15",
      ]
        .map((line) => `${line}\n${rule}`)
        .join('\n'),
    );

    // The CSV: the sheet's rows with their numbers (a minus as a number),
    // then the comments.
    const file = await tara.get('/api/work/sheet.csv?month=2026-03').expect(200);
    assert.match(file.headers['content-type'], /text\/csv/);
    assert.match(file.headers['content-disposition'], /Work-tracker-Content-Integration-2026-03\.csv/);
    const lines = file.text.replace(/^﻿/, '').split('\r\n');
    assert.ok(lines[0].startsWith('"","Target","1-Mar","2-Mar","3-Mar"'));
    const row = (label) => lines.find((line) => line.startsWith(`"${label}"`));
    // 1 Mar is a Sunday (0), 2 Mar has nothing, 3 Mar: target 80, 105 done.
    assert.ok(row('Wasim Office').startsWith('"Wasim Office",80,0,"",80'));
    // A total or difference of 0 is written as 0, not left empty.
    assert.ok(row('Total Daily Target').startsWith('"Total Daily Target",80,0,0,80,'));
    assert.ok(row('Difference (Target-Daily Achieved)').startsWith('"Difference (Target-Daily Achieved)",0,0,0,0,'));
    assert.ok(row('Daily Achieved').length);
    assert.ok(lines.some((line) => line.startsWith('"Difference (Daily Target-Achieved)",25,')));
    assert.ok(lines.includes('"Comments"'));
    assert.ok(lines.some((line) => line.startsWith('"Wasim Office","3-Mar","Wasim Office ·')));
  });

  it('shows an assistant manager their department and the month so far, and a manager every shared one', async () => {
    const manager = await makeUser({ role: 'admin', name: 'Big Manager', department: 'Head Office', designation: 'Manager' });
    const am = await makeUser({ role: 'admin', name: 'CI AM', department: 'Content Integration', designation: 'Assistant Manager' });
    const lead = await makeUser({ name: 'Tara Lead', department: 'Content Integration', teamLead: true });
    const worker = await makeUser({ name: 'Wasim Office', department: 'Content Integration' });
    await makeUser({ name: 'Sales One', department: 'Sales' });
    await makeUser({ name: 'Sales Two', department: 'Sales' });
    await Department.create([
      { name: 'Head Office', manager: manager._id },
      { name: 'Content Integration', admins: [am._id] },
      { name: 'Sales' },
    ]);
    const tara = await signIn(lead);
    await tara
      .post('/api/work/targets')
      .send({ users: [worker.id], from: '2026-03-03', to: '2026-03-04', category: 'Sourcing', lines: [{ target: 50 }] })
      .expect(200);
    const wasim = await signIn(worker);
    await wasim.put('/api/work/entries').send({ user: worker.id, date: '2026-03-03', task: 'Sourcing', achieved: 40 }).expect(200);

    // The manager sees every department that has not made its work private.
    const boss = await signIn(manager);
    const all = (await boss.get('/api/work/departments?month=2026-03').expect(200)).body.items;
    assert.deepEqual(
      all.map((item) => item.name),
      ['Content Integration', 'Head Office', 'Sales'],
    );
    assert.deepEqual(
      all.filter((item) => item.name === 'Content Integration').map((item) => [item.people, item.target, item.achieved]),
      [[3, 100, 40]],
    );
    assert.equal((await boss.get('/api/auth/me').expect(200)).body.user.workTracker, true);
    // Its assistant manager sees the department they run, with the month so far.
    const assistant = await signIn(am);
    const { items } = (await assistant.get('/api/work/departments?month=2026-03').expect(200)).body;
    assert.deepEqual(
      items.map((item) => [item.name, item.on, item.people, item.target, item.achieved]),
      [['Content Integration', true, 3, 100, 40]],
    );
  });
});

describe('work tracker: removing set work', () => {
  it('lets a lead remove many pieces of work at once, and nobody else', async () => {
    const { default: WorkEntry } = await import('../src/models/WorkEntry.js');
    await Department.init();
    await Promise.all([Department.deleteMany({}), WorkEntry.deleteMany({})]);
    const manager = await makeUser({ role: 'admin', name: 'Ops Manager', department: 'Ops', designation: 'Manager' });
    const lead = await makeUser({ name: 'Tara Lead', department: 'Ops', teamLead: true });
    const worker = await makeUser({ name: 'Wasim Office', department: 'Ops', reportsTo: lead._id });
    await Department.create({ name: 'Ops', manager: manager._id });
    const tara = await signIn(lead);
    const wasim = await signIn(worker);
    await tara
      .post('/api/work/targets')
      .send({ users: [worker.id], from: '2026-03-02', to: '2026-03-07', task: 'Broken RSS', target: 100 })
      .expect(200);
    const ids = (await tara.get('/api/work/sheet?month=2026-03').expect(200)).body.entries.map((entry) => entry.id);
    assert.equal(ids.length, 6);
    await wasim.post('/api/work/entries/remove').send({ ids }).expect(403);
    assert.equal((await tara.post('/api/work/entries/remove').send({ ids }).expect(200)).body.removed, 6);
    assert.equal(await WorkEntry.countDocuments({ user: worker._id }), 0);
  });
});

describe('work tracker: work types, pieces of work, and who sees it', () => {
  beforeEach(async () => {
    const { default: WorkEntry } = await import('../src/models/WorkEntry.js');
    const { default: WorkType } = await import('../src/models/WorkType.js');
    await Department.init();
    await Promise.all([Department.deleteMany({}), WorkEntry.deleteMany({}), WorkType.deleteMany({})]);
  });

  it('is on for every department, with no switch to turn it off', async () => {
    const manager = await makeUser({ role: 'admin', name: 'Ops Manager', department: 'Ops', designation: 'Manager' });
    const assistant = await makeUser({ role: 'admin', name: 'Ops AM', department: 'Ops', designation: 'Assistant Manager' });
    const worker = await makeUser({ name: 'Wasim Office', department: 'Ops' });
    const ops = await Department.create({ name: 'Ops', manager: manager._id, admins: [assistant._id] });
    const other = await makeUser({ name: 'Sales Person', department: 'Sales' });
    await Department.create({ name: 'Sales' });
    const wasim = await signIn(worker);
    const am = await signIn(assistant);
    // On without anyone turning it on, for its people and its AM.
    assert.equal((await wasim.get('/api/auth/me').expect(200)).body.user.workTracker, true);
    await wasim.get('/api/work/sheet').expect(200);
    await am.get('/api/work/sheet').expect(200);
    // There is no switch.
    await am.patch(`/api/departments/${ops.id}/work-tracker`).send({ on: false }).expect(404);
    // Its manager sees the work too, while it is not private.
    const boss = await signIn(manager);
    assert.equal((await boss.get('/api/work/sheet?department=Ops').expect(200)).body.department, 'Ops');
    // Every other department has its own.
    const sales = await signIn(other);
    assert.equal((await sales.get('/api/auth/me').expect(200)).body.user.workTracker, true);
    assert.equal((await sales.get('/api/work/sheet').expect(200)).body.department, 'Sales');
    await sales.get('/api/work/sheet?department=Ops').expect(403);
  });

  it('gives a kind of work with several pieces, each with its target, and adds up counts', async () => {
    const manager = await makeUser({ role: 'admin', name: 'CI Manager', department: 'Content Integration', designation: 'Manager' });
    const assistant = await makeUser({ role: 'admin', name: 'CI AM', department: 'Content Integration', designation: 'Assistant Manager' });
    const lead = await makeUser({ name: 'Tara Lead', department: 'Content Integration', teamLead: true });
    const worker = await makeUser({ name: 'Wasim Office', department: 'Content Integration', workFromHome: true });
    await Department.create({ name: 'Content Integration', manager: manager._id, admins: [assistant._id] });
    const tara = await signIn(lead);
    const am = await signIn(assistant);
    const wasim = await signIn(worker);

    // The usual three kinds are there; only an AM or manager adds more.
    const types = (await tara.get('/api/work/types').expect(200)).body.items.map((type) => type.name);
    assert.deepEqual(types, ['Broken RSS', 'New Integration', 'Sourcing']);
    await tara.post('/api/work/types').send({ name: 'Snapshot' }).expect(403);
    await am.post('/api/work/types').send({ name: 'Snapshot' }).expect(201);
    await am.post('/api/work/types').send({ name: 'sourcing' }).expect(409);

    // Sourcing with two pieces, each its own target; it does not overwrite.
    await tara
      .post('/api/work/targets')
      .send({
        users: [worker.id],
        from: '2026-03-03',
        to: '2026-03-03',
        category: 'Sourcing',
        lines: [
          { task: 'Sourcing Error Report', target: 70, sourceUrl: 'https://docs.google.com/spreadsheets/d/errors' },
          { task: 'New Integration Request', target: 60 },
        ],
      })
      .expect(200);
    await tara
      .post('/api/work/targets')
      .send({
        users: [worker.id],
        from: '2026-03-03',
        to: '2026-03-03',
        category: 'Sourcing',
        lines: [{ task: 'X', target: 1, sourceUrl: 'ftp://nope' }],
      })
      .expect(400);
    await tara
      .post('/api/work/targets')
      .send({ users: [worker.id], from: '2026-03-03', to: '2026-03-03', category: 'Broken RSS', lines: [{ target: 100 }] })
      .expect(200);
    await tara
      .post('/api/work/targets')
      .send({ users: [worker.id], from: '2026-03-03', to: '2026-03-03', category: 'Made up', lines: [{ target: 1 }] })
      .expect(400);
    let sheet = (await wasim.get('/api/work/sheet?month=2026-03').expect(200)).body;
    assert.deepEqual(sheet.entries.map((entry) => [entry.category, entry.task, entry.target]).sort(), [
      ['Broken RSS', 'Broken RSS', 100],
      ['Sourcing', 'New Integration Request', 60],
      ['Sourcing', 'Sourcing Error Report', 70],
    ]);

    // Counts add up with each save.
    await wasim
      .put('/api/work/entries')
      .send({ user: worker.id, date: '2026-03-03', task: 'Sourcing Error Report', addBreakdown: [{ label: 'Fixed', count: 40 }] })
      .expect(200);
    await wasim
      .put('/api/work/entries')
      .send({
        user: worker.id,
        date: '2026-03-03',
        task: 'Sourcing Error Report',
        addBreakdown: [
          { label: 'fixed', count: 20 },
          { label: 'Highlight to tech team', count: 5 },
        ],
      })
      .expect(200);
    sheet = (await wasim.get('/api/work/sheet?month=2026-03').expect(200)).body;
    const piece = sheet.entries.find((entry) => entry.task === 'Sourcing Error Report');
    assert.deepEqual(piece.breakdown, [
      { label: 'Fixed', count: 60 },
      { label: 'Highlight to tech team', count: 5 },
    ]);
    assert.equal(piece.sourceUrl, 'https://docs.google.com/spreadsheets/d/errors');
    assert.equal(sheet.entries.find((entry) => entry.task === 'New Integration Request').sourceUrl, '');
    // The custom comment, written as the team writes the day's comment: its
    // counts become each piece of work's counts (and so the report's charts),
    // and the day's one comment comes out in the same format.
    const note = (text) => wasim.put('/api/work/day-note').send({ user: worker.id, date: '2026-03-03', text });
    const written = [
      'Sourcing Error Report:- 50',
      '----------------------------',
      'Fixed :- 38',
      '----------------------------',
      'Highlight To Tech Team :- 10',
      '----------------------------',
      'Integration Fixed :- 2',
      '----------------------------',
      'Sourcing Issues New Integration Request:- 25',
      '----------------------------',
      'Fixed :- 4, PDF Story :- 1, Working Fine :- 19',
      '3rd Party Content :- 1',
      'Site was slow today',
    ].join('\n');
    const saved = (await note(written).expect(200)).body;
    assert.deepEqual(saved.notes, ['Site was slow today']);
    sheet = (await wasim.get('/api/work/sheet?month=2026-03').expect(200)).body;
    const byTask = Object.fromEntries(sheet.entries.map((entry) => [entry.task, entry]));
    assert.equal(byTask['Sourcing Error Report'].achieved, 50);
    assert.deepEqual(byTask['Sourcing Error Report'].breakdown, [
      { label: 'Fixed', count: 38 },
      { label: 'Highlight To Tech Team', count: 10 },
      { label: 'Integration Fixed', count: 2 },
    ]);
    assert.equal(byTask['New Integration Request'].achieved, 25);
    assert.deepEqual(
      byTask['New Integration Request'].breakdown.map((line) => [line.label, line.count]),
      [
        ['Fixed', 4],
        ['PDF Story', 1],
        ['Working Fine', 19],
        ['3rd Party Content', 1],
      ],
    );
    assert.equal(sheet.dayNotes[0].text, written);
    const dayComments = sheet.comments.filter(
      (comment) => comment.user === worker.id && comment.date === '2026-03-03' && comment.fromBreakdown,
    );
    assert.equal(dayComments.length, 1);
    const rule = '-'.repeat(28);
    assert.ok(
      dayComments[0].text.includes(
        ['Sourcing Error Report:- 50', 'Fixed :- 38', 'Highlight To Tech Team :- 10', 'Integration Fixed :- 2'].join(`\n${rule}\n`),
      ),
    );
    assert.ok(
      dayComments[0].text.includes(['Fixed :- 4', 'PDF Story :- 1', 'Working Fine :- 19', '3rd Party Content :- 1'].join(`\n${rule}\n`)),
    );
    assert.ok(dayComments[0].text.endsWith(`Comment :- Site was slow today\n${rule}`));
    // The other way the team writes it: a name and its count at the end,
    // comma separated. Each is a count for the report, under the work it
    // names, or the one named before it; before any, under the day itself.
    const commaWay = [
      'Sourcing_Error_Report_Nov & Dec_2026 5,',
      '-----------------------------------------------',
      'Highlighted Sourcing Issues 22,',
      '-----------------------------------------------',
      'Work Assignment & Doubt Clearing & Rechecking 10, Sourcing Issues | New Integration Request 65',
    ].join('\n');
    // The popup's preview reads it the same way, and saves nothing.
    const preview = (
      await wasim.post('/api/work/day-note/preview').send({ user: worker.id, date: '2026-03-03', text: commaWay }).expect(200)
    ).body;
    assert.deepEqual(
      preview.pieces.map((piece) => [piece.task, piece.lines.map((line) => `${line.label} ${line.count}`)]),
      [
        [
          'Sourcing Error Report',
          ['Sourcing_Error_Report_Nov & Dec_2026 5', 'Highlighted Sourcing Issues 22', 'Work Assignment & Doubt Clearing & Rechecking 10'],
        ],
        ['New Integration Request', ['Sourcing Issues | New Integration Request 65']],
      ],
    );
    assert.equal((await wasim.get('/api/work/sheet?month=2026-03').expect(200)).body.dayNotes[0].text, written);
    await wasim.post('/api/work/day-note/preview').send({ user: worker.id, date: '2026-03-03', text: 'Fixed :- 2.3' }).expect(400);
    assert.deepEqual((await note(commaWay).expect(200)).body.counts, []);
    sheet = (await wasim.get('/api/work/sheet?month=2026-03').expect(200)).body;
    const pieceNamed = (task) => sheet.entries.find((entry) => entry.task === task).breakdown.map((line) => [line.label, line.count]);
    assert.deepEqual(pieceNamed('Sourcing Error Report'), [
      ['Sourcing_Error_Report_Nov & Dec_2026', 5],
      ['Highlighted Sourcing Issues', 22],
      ['Work Assignment & Doubt Clearing & Rechecking', 10],
    ]);
    assert.deepEqual(pieceNamed('New Integration Request'), [['Sourcing Issues | New Integration Request', 65]]);
    const dayFirst = (await note('Highlighted Sourcing Issues 22, Sourcing Error Report 5').expect(200)).body;
    assert.deepEqual(dayFirst.counts, [{ label: 'Highlighted Sourcing Issues', count: 22 }]);
    sheet = (await wasim.get('/api/work/sheet?month=2026-03').expect(200)).body;
    assert.deepEqual(sheet.dayNotes[0].counts, [{ label: 'Highlighted Sourcing Issues', count: 22 }]);
    assert.match(sheet.comments.find((comment) => comment.fromBreakdown).text, /Highlighted Sourcing Issues :- 22/);
    // The changed comment no longer names New Integration Request: its old counts go.
    assert.deepEqual(sheet.entries.find((entry) => entry.task === 'New Integration Request').breakdown, []);
    // Add a line is off while the custom comment is there.
    await wasim
      .put('/api/work/entries')
      .send({ user: worker.id, date: '2026-03-03', task: 'Sourcing Error Report', addBreakdown: [{ label: 'Fixed', count: 1 }] })
      .expect(409);
    // Counts need the work's name first when there is more than one piece of work.
    assert.match((await note('Fixed :- 3').expect(400)).body.message, /Start with the name of your work/);
    await note('Sourcing Error Report:- 2.3').expect(400);
    // Nobody else's day; empty takes it away (the counts stay), and Add a line works again.
    const other = await signIn(await makeUser({ name: 'Other Worker', department: 'Content Integration' }));
    await other.put('/api/work/day-note').send({ user: worker.id, date: '2026-03-03', text: 'Mine' }).expect(403);
    await note('').expect(200);
    sheet = (await wasim.get('/api/work/sheet?month=2026-03').expect(200)).body;
    assert.deepEqual(sheet.dayNotes, []);
    assert.deepEqual(sheet.entries.find((entry) => entry.task === 'Sourcing Error Report').breakdown, [
      { label: 'Sourcing Error Report', count: 5 },
    ]);
    await wasim
      .put('/api/work/entries')
      .send({ user: worker.id, date: '2026-03-03', task: 'Sourcing Error Report', addBreakdown: [{ label: 'Fixed', count: 1 }] })
      .expect(200);
  });

  it('shows a full day of leave as 0, with a Leave comment', async () => {
    const { default: WorkEntry } = await import('../src/models/WorkEntry.js');
    const lead = await makeUser({ name: 'Tara Lead', department: 'Content Integration', teamLead: true });
    const worker = await makeUser({ name: 'Wasim Office', department: 'Content Integration' });
    const admin = await makeUser({ role: 'admin', name: 'CI Admin', department: 'Content Integration' });
    await Department.create({ name: 'Content Integration' });
    const tara = await signIn(lead);
    const wasim = await signIn(worker);
    const boss = await signIn(admin);

    // A target first, then the person takes that day off.
    await tara
      .post('/api/work/targets')
      .send({ users: [worker.id], from: '2031-03-04', to: '2031-03-04', category: 'Sourcing', lines: [{ target: 50 }] })
      .expect(200);
    const { body } = await apply(wasim, { from: '2031-03-04', to: '2031-03-04' }).expect(201);
    await boss.patch(`/api/admin/leaves/${body.leave.id}/review`).send({ decision: 'approved' }).expect(200);

    const sheet = (await tara.get('/api/work/sheet?month=2031-03').expect(200)).body;
    const entry = sheet.entries.find((item) => item.user === worker.id && item.date === '2031-03-04');
    assert.deepEqual([entry.target, entry.achieved], [0, 0]);
    const said = sheet.comments.filter((item) => item.user === worker.id && item.date === '2031-03-04');
    assert.deepEqual(
      said.map((item) => [item.text, item.fromLeave, item.mine]),
      [['Leave', true, false]],
    );
    // What is stored stays, so a cancelled leave brings the target back.
    assert.equal((await WorkEntry.findOne({ user: worker._id })).target, 50);

    // The export: 0 in the rows, and Leave in the note.
    const file = await tara
      .get('/api/work/sheet.xlsx?month=2031-03')
      .buffer(true)
      .parse((res, done) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => done(null, Buffer.concat(chunks)));
      })
      .expect(200);
    const { default: ExcelJS } = await import('exceljs');
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(file.body);
    const ws = book.worksheets[0];
    const row = [...Array(ws.rowCount).keys()].map((i) => i + 1).find((r) => ws.getCell(r, 1).value === 'Wasim Office');
    // Column C is the 1st, so the 4th is F.
    assert.equal(ws.getCell(row, 6).value, 0);
    assert.equal(ws.getCell(row + 1, 6).value, 0);
    const note = ws.getCell(row + 1, 6).note;
    assert.equal(typeof note === 'string' ? note : note.texts.map((part) => part.text).join(''), 'Leave');
  });

  it('says which half a half day of leave is, in the sheet', async () => {
    const lead = await makeUser({ name: 'Tara Lead', department: 'Content Integration', teamLead: true });
    const worker = await makeUser({ name: 'Wasim Office', department: 'Content Integration' });
    const admin = await makeUser({ role: 'admin', name: 'CI Admin', department: 'Content Integration' });
    await Department.create({ name: 'Content Integration' });
    const wasim = await signIn(worker);
    const boss = await signIn(admin);
    const approve = async (body) => {
      const { body: made } = await apply(wasim, body).expect(201);
      await boss.patch(`/api/admin/leaves/${made.leave.id}/review`).send({ decision: 'approved' }).expect(200);
    };
    // Tue 4 Mar, first half; Thu 6 and Fri 7 Mar, the Friday's second half.
    await approve({ from: '2031-03-04', to: '2031-03-04', session: 'first' });
    await approve({ from: '2031-03-06', to: '2031-03-07', halfDays: [{ date: '2031-03-07', session: 'second' }] });

    const sheet = (await (await signIn(lead)).get('/api/work/sheet?month=2031-03').expect(200)).body;
    const away = sheet.people.find((person) => person.id === worker.id).away;
    assert.deepEqual(away, { '2031-03-04': 'first', '2031-03-06': 'full', '2031-03-07': 'second' });
    const said = (date) => sheet.comments.filter((item) => item.user === worker.id && item.date === date).map((item) => item.text);
    assert.deepEqual(said('2031-03-04'), ['First Half Leave']);
    assert.deepEqual(said('2031-03-06'), ['Leave']);
    assert.deepEqual(said('2031-03-07'), ['Second Half Leave']);
  });

  it('shows a public holiday as off like a Sunday, sheet and export', async () => {
    const { default: WorkEntry } = await import('../src/models/WorkEntry.js');
    const lead = await makeUser({ name: 'Tara Lead', department: 'Content Integration', teamLead: true });
    const worker = await makeUser({ name: 'Wasim Office', department: 'Content Integration' });
    await Department.create({ name: 'Content Integration' });
    const tara = await signIn(lead);
    // A target set before the day was made a holiday (Tue 4 Mar 2031).
    await tara
      .post('/api/work/targets')
      .send({ users: [worker.id], from: '2031-03-04', to: '2031-03-04', category: 'Sourcing', lines: [{ target: 50 }] })
      .expect(200);
    await Holiday.create({ name: 'Founders Day', date: parseDay('2031-03-04') });

    const sheet = (await tara.get('/api/work/sheet?month=2031-03').expect(200)).body;
    const holiday = sheet.days.find((day) => day.date === '2031-03-04');
    assert.deepEqual([holiday.holiday, holiday.off, holiday.sunday], ['Founders Day', true, false]);
    assert.equal(sheet.days.find((day) => day.date === '2031-03-05').off, false);
    // The office is closed: nothing to set or fill that day.
    const closed = await tara
      .put('/api/work/entries')
      .send({ user: worker.id, date: '2031-03-04', task: 'Sourcing', target: 10 })
      .expect(400);
    assert.match(closed.body.message, /Founders Day is a holiday/);
    const entry = sheet.entries.find((item) => item.user === worker.id && item.date === '2031-03-04');
    assert.deepEqual([entry.target, entry.achieved], [0, null]);
    assert.equal((await WorkEntry.findOne({ user: worker._id })).target, 50);

    const file = await tara
      .get('/api/work/sheet.xlsx?month=2031-03')
      .buffer(true)
      .parse((res, done) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => done(null, Buffer.concat(chunks)));
      })
      .expect(200);
    const { default: ExcelJS } = await import('exceljs');
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(file.body);
    const ws = book.worksheets[0];
    // Like a Sunday: 0 for the target, nothing in achieved and OT, for both
    // people, with or without work set.
    for (const name of ['Wasim Office', 'Tara Lead']) {
      const row = [...Array(ws.rowCount).keys()].map((i) => i + 1).find((r) => ws.getCell(r, 1).value === name);
      assert.deepEqual([ws.getCell(row, 6).value, ws.getCell(row + 1, 6).value, ws.getCell(row + 2, 6).value], [0, null, null], name);
    }
  });

  it('lets leads keep what can come of each work type, and the AM set the sheet order', async () => {
    const am = await makeUser({ role: 'admin', name: 'CI AM', department: 'Content Integration', designation: 'Assistant Manager' });
    const lead = await makeUser({ name: 'Tara Lead', department: 'Content Integration', teamLead: true });
    const first = await makeUser({ name: 'Wasim Office', department: 'Content Integration', employeeId: 'T-0001' });
    const second = await makeUser({ name: 'Pritik Nayak', department: 'Content Integration', employeeId: 'T-0002' });
    const third = await makeUser({ name: 'Mohan Dalei', department: 'Content Integration', employeeId: 'T-0003' });
    const stranger = await makeUser({ name: 'Ops Person', department: 'Ops' });
    await Department.create({ name: 'Content Integration', admins: [am._id] });
    const boss = await signIn(am);
    const tara = await signIn(lead);
    const wasim = await signIn(first);

    // What can come of Broken RSS: a team lead keeps the list, each name once.
    const types = (await tara.get('/api/work/types').expect(200)).body.items;
    const broken = types.find((type) => type.name === 'Broken RSS');
    await wasim
      .patch(`/api/work/types/${broken.id}`)
      .send({ outcomes: ['Fixed'] })
      .expect(403);
    await tara
      .patch(`/api/work/types/${broken.id}`)
      .send({ outcomes: ['Fixed', 'Webpage Issue', 'fixed', 'Working Fine', 'Highlight To Tech'] })
      .expect(200);
    let sheet = (await wasim.get('/api/work/sheet').expect(200)).body;
    assert.deepEqual(sheet.types.find((type) => type.name === 'Broken RSS').outcomes, [
      'Fixed',
      'Webpage Issue',
      'Working Fine',
      'Highlight To Tech',
    ]);
    assert.deepEqual(sheet.types.find((type) => type.name === 'Sourcing').outcomes, []);

    // The sheet's order: by employee ID until the AM sets one.
    const names = (body) =>
      body.people.map((person) => person.name).filter((name) => ['Wasim Office', 'Pritik Nayak', 'Mohan Dalei'].includes(name));
    assert.deepEqual(names(sheet), ['Wasim Office', 'Pritik Nayak', 'Mohan Dalei']);
    const everyone = sheet.people.map((person) => person.id);
    const wanted = [am.id, lead.id, first.id, third.id, second.id];
    assert.deepEqual([...everyone].sort(), [...wanted].sort());
    await wasim.put('/api/work/order').send({ ids: wanted }).expect(403);
    await boss
      .put('/api/work/order')
      .send({ ids: [...wanted, stranger.id] })
      .expect(400);
    await boss.put('/api/work/order').send({ ids: wanted }).expect(200);
    sheet = (await wasim.get('/api/work/sheet').expect(200)).body;
    assert.deepEqual(
      sheet.people.map((person) => person.id),
      wanted,
    );
    assert.deepEqual(names(sheet), ['Wasim Office', 'Mohan Dalei', 'Pritik Nayak']);
  });

  it('keeps each department to its own work types', async () => {
    const manager = await makeUser({ role: 'admin', name: 'Big Manager', department: 'Content Integration', designation: 'Manager' });
    const ciAm = await makeUser({ role: 'admin', name: 'CI AM', department: 'Content Integration', designation: 'Assistant Manager' });
    const opsAm = await makeUser({ role: 'admin', name: 'Ops AM', department: 'Ops', designation: 'Assistant Manager' });
    const opsLead = await makeUser({ name: 'Ops Lead', department: 'Ops', teamLead: true });
    const opsWorker = await makeUser({ name: 'Ops Worker', department: 'Ops' });
    const ciWorker = await makeUser({ name: 'CI Worker', department: 'Content Integration' });
    // An assistant manager who helps run both departments.
    const bothAm = await makeUser({ role: 'admin', name: 'Both AM', department: 'Content Integration', designation: 'Assistant Manager' });
    await Department.create({ name: 'Content Integration', manager: manager._id, admins: [ciAm._id, bothAm._id] });
    await Department.create({ name: 'Ops', manager: manager._id, admins: [opsAm._id, bothAm._id] });
    const boss = await signIn(manager);
    const both = await signIn(bothAm);
    const ci = await signIn(ciAm);
    const ops = await signIn(opsAm);
    const lead = await signIn(opsLead);
    const names = (body) => body.items.map((type) => type.name);

    // Content Integration has the usual three; Ops starts with none of them.
    assert.deepEqual(names((await ci.get('/api/work/types').expect(200)).body), ['Broken RSS', 'New Integration', 'Sourcing']);
    assert.deepEqual(names((await ops.get('/api/work/types').expect(200)).body), []);
    // Ops adds its own, even one with a name Content Integration also has.
    await ops.post('/api/work/types').send({ name: 'Snapshot' }).expect(201);
    await ops.post('/api/work/types').send({ name: 'Sourcing' }).expect(201);
    assert.deepEqual(names((await ops.get('/api/work/types').expect(200)).body), ['Snapshot', 'Sourcing']);
    assert.ok(!names((await ci.get('/api/work/types').expect(200)).body).includes('Snapshot'));
    // An AM sees and changes only their own department's.
    await ops.get('/api/work/types?department=Content Integration').expect(403);
    const ciSourcing = (await ci.get('/api/work/types').expect(200)).body.items.find((type) => type.name === 'Sourcing');
    await ops.delete(`/api/work/types/${ciSourcing.id}`).expect(403);
    // The manager sees both, neither being private.
    assert.deepEqual(names((await boss.get('/api/work/types?department=Ops').expect(200)).body), ['Snapshot', 'Sourcing']);
    await boss.get('/api/work/sheet?department=Ops').expect(200);
    // Someone running both sees each, one at a time, and their sheets.
    assert.deepEqual(names((await both.get('/api/work/types?department=Ops').expect(200)).body), ['Snapshot', 'Sourcing']);
    assert.equal(names((await both.get('/api/work/types?department=Content Integration').expect(200)).body).length, 3);
    const sheet = (await both.get('/api/work/sheet?department=Ops').expect(200)).body;
    assert.equal(sheet.department, 'Ops');
    assert.deepEqual(
      sheet.types.map((type) => type.name),
      ['Snapshot', 'Sourcing'],
    );
    assert.ok(sheet.departments.includes('Content Integration') && sheet.departments.includes('Ops'));
    await both.get('/api/work/sheet.xlsx?department=Ops').expect(200);

    // Work is given only in a kind the person's department has.
    const day = { users: [opsWorker.id], from: '2026-03-03', to: '2026-03-03', lines: [{ target: 5 }] };
    await lead
      .post('/api/work/targets')
      .send({ ...day, category: 'Snapshot' })
      .expect(200);
    await lead
      .post('/api/work/targets')
      .send({ ...day, category: 'Broken RSS' })
      .expect(400);
    // And one department at a time.
    await both
      .post('/api/work/targets')
      .send({ ...day, users: [opsWorker.id, ciWorker.id], category: 'Sourcing' })
      .expect(400);
  });
});

describe('time tracker', () => {
  beforeEach(async () => {
    const models = await Promise.all(
      ['TimeProject', 'TimeJob', 'TimeLog', 'TimeTimer', 'Timesheet', 'Notification'].map((name) => import(`../src/models/${name}.js`)),
    );
    await Department.init();
    await Promise.all([Department.deleteMany({}), ...models.map(({ default: model }) => model.deleteMany({}))]);
    await Promise.all(models.map(({ default: model }) => model.init()));
  });

  async function team() {
    const manager = await makeUser({ role: 'admin', name: 'Sales Manager', department: 'Sales', designation: 'Manager' });
    const assistant = await makeUser({ role: 'admin', name: 'Sales AM', department: 'Sales', designation: 'Assistant Manager' });
    const worker = await makeUser({ name: 'Sara Worker', department: 'Sales' });
    const other = await makeUser({ name: 'Omar Other', department: 'Sales' });
    const outsider = await makeUser({ name: 'Ira Elsewhere', department: 'Finance' });
    await Department.create({ name: 'Sales', manager: manager._id, admins: [assistant._id] });
    await Department.create({ name: 'Finance' });
    return { manager, assistant, worker, other, outsider };
  }

  async function setUp() {
    const people = await team();
    const am = await signIn(people.assistant);
    const project = (await am.post('/api/time/projects').send({ name: 'Contify (Internal)', client: 'Contify' }).expect(201)).body.project;
    const job = (await am.post('/api/time/jobs').send({ project: project.id, name: 'Sourcing Rule' }).expect(201)).body.job;
    const billableJob = (await am.post('/api/time/jobs').send({ project: project.id, name: 'Client work', billable: true }).expect(201))
      .body.job;
    return { ...people, am, project, job, billableJob };
  }

  it('lets only AMs, managers and HR keep projects and jobs, with unique names', async () => {
    const { worker, am, project, job } = await setUp();
    const sara = await signIn(worker);
    await sara.post('/api/time/projects').send({ name: 'Mine' }).expect(403);
    await sara.post('/api/time/jobs').send({ project: project.id, name: 'Mine' }).expect(403);
    await sara.get('/api/time/projects').expect(403);
    await am.post('/api/time/projects').send({ name: 'contify (internal)' }).expect(409);
    await am.post('/api/time/jobs').send({ project: project.id, name: 'SOURCING RULE' }).expect(409);
    // Everyone sees the open projects and jobs to log to.
    const { body } = await sara.get('/api/time/options').expect(200);
    assert.equal(body.canManage, false);
    assert.deepEqual(
      body.projects.map((item) => [item.name, item.jobs.map((one) => one.name)]),
      [['Contify (Internal)', ['Client work', 'Sourcing Rule']]],
    );
    // A job given to some people is only theirs; an archived job is gone.
    await am
      .patch(`/api/time/jobs/${job.id}`)
      .send({ assignees: [worker.id] })
      .expect(200);
    const omar = await signIn(await User.findOne({ name: 'Omar Other' }));
    assert.deepEqual(
      (await omar.get('/api/time/options').expect(200)).body.projects[0].jobs.map((one) => one.name),
      ['Client work'],
    );
    await am.patch(`/api/time/jobs/${job.id}`).send({ active: false }).expect(200);
    // Deleting: only what has no time logged; the employee cannot.
    const spare = (await am.post('/api/time/projects').send({ name: 'Spare' }).expect(201)).body.project;
    const spareJob = (await am.post('/api/time/jobs').send({ project: spare.id, name: 'Idle' }).expect(201)).body.job;
    await sara.delete(`/api/time/projects/${spare.id}`).expect(403);
    await am.delete(`/api/time/jobs/${spareJob.id}`).expect(204);
    await am.delete(`/api/time/projects/${spare.id}`).expect(204);
    await am.delete(`/api/time/projects/${spare.id}`).expect(404);
    assert.deepEqual(
      (await sara.get('/api/time/options').expect(200)).body.projects[0].jobs.map((one) => one.name),
      ['Client work'],
    );
  });

  it('logs a day of time, with leave and holidays on the days, and refuses the impossible', async () => {
    const { worker, project, job, billableJob } = await setUp();
    const sara = await signIn(worker);
    await Holiday.create({ name: 'Republic Day', date: parseDay('2026-01-26') });
    await Leave.create({
      user: worker._id,
      leaveType: casual._id,
      from: parseDay('2026-01-27'),
      to: parseDay('2026-01-27'),
      session: 'first',
      days: 0.5,
      year: 2026,
      reason: 'Errand',
      status: 'approved',
    });
    const { body } = await sara
      .post('/api/time/logs')
      .send({
        date: '2026-01-28',
        rows: [
          { project: project.id, job: job.id, workItem: 'Rule 12', description: 'Fixed rules', minutes: 240 },
          { project: project.id, job: billableJob.id, minutes: 90 },
        ],
      })
      .expect(201);
    // Billable starts as the job's.
    assert.deepEqual(
      body.logs.map((log) => [log.minutes, log.billable]),
      [
        [240, false],
        [90, true],
      ],
    );
    // A job of another project, a day to come, more than 24 hours: no.
    const other = (
      await (await signIn(await User.findOne({ name: 'Sales AM' }))).post('/api/time/projects').send({ name: 'Other' }).expect(201)
    ).body.project;
    await sara
      .post('/api/time/logs')
      .send({ date: '2026-01-28', rows: [{ project: other.id, job: job.id, minutes: 10 }] })
      .expect(400);
    await sara
      .post('/api/time/logs')
      .send({ date: '2999-01-01', rows: [{ project: project.id, job: job.id, minutes: 10 }] })
      .expect(400);
    await sara
      .post('/api/time/logs')
      .send({ date: '2026-01-28', rows: [{ project: project.id, job: job.id, minutes: 1200 }] })
      .expect(400);

    const week = (await sara.get('/api/time/logs?from=2026-01-25&to=2026-01-31').expect(200)).body;
    assert.equal(week.logs.length, 2);
    assert.equal(week.logs[0].project.name, 'Contify (Internal)');
    const byDate = Object.fromEntries(week.days.map((one) => [one.date, one]));
    assert.equal(byDate['2026-01-25'].weekend, true);
    assert.equal(byDate['2026-01-26'].holiday, 'Republic Day');
    assert.deepEqual(byDate['2026-01-27'].leave, { part: 'first', type: 'Casual' });

    // Or logged with a start and end time, as in Zoho: the minutes follow.
    const timed = (
      await sara
        .post('/api/time/logs')
        .send({ date: '2026-01-29', rows: [{ project: project.id, job: job.id, startTime: '10:00', endTime: '12:30' }] })
        .expect(201)
    ).body.logs[0];
    assert.deepEqual([timed.minutes, timed.startTime, timed.endTime], [150, '10:00', '12:30']);
    await sara
      .post('/api/time/logs')
      .send({ date: '2026-01-29', rows: [{ project: project.id, job: job.id, startTime: '12:30', endTime: '10:00' }] })
      .expect(400);
    await sara
      .post('/api/time/logs')
      .send({ date: '2026-01-29', rows: [{ project: project.id, job: job.id }] })
      .expect(400);
    const changed = (await sara.patch(`/api/time/logs/${timed.id}`).send({ minutes: 60 }).expect(200)).body.log;
    const am = await signIn(await User.findOne({ name: 'Sales AM' }));
    assert.match((await am.delete(`/api/time/projects/${project.id}`).expect(409)).body.message, /logged, so it cannot be deleted/);
    await am.delete(`/api/time/jobs/${job.id}`).expect(409);
    assert.deepEqual([changed.minutes, changed.startTime], [60, '']);
    // Change and remove a log of one's own; not someone else's.
    const [first] = week.logs;
    await sara.patch(`/api/time/logs/${first.id}`).send({ minutes: 200 }).expect(200);
    const omar = await signIn(await User.findOne({ name: 'Omar Other' }));
    await omar.delete(`/api/time/logs/${first.id}`).expect(404);
    await sara.delete(`/api/time/logs/${first.id}`).expect(204);
    // Nobody reads another's logs unless they approve their timesheets.
    await omar.get(`/api/time/logs?from=2026-01-25&to=2026-01-31&user=${worker.id}`).expect(403);
  });

  it('runs a timer and logs its time on stop', async () => {
    const { worker, project, job } = await setUp();
    const sara = await signIn(worker);
    const { body } = await sara.post('/api/time/timer/start').send({ project: project.id, job: job.id, workItem: 'Rule 7' }).expect(201);
    assert.equal(body.timer.job.name, 'Sourcing Rule');
    await sara.post('/api/time/timer/start').send({ project: project.id, job: job.id }).expect(409);
    const { default: TimeTimer } = await import('../src/models/TimeTimer.js');
    await TimeTimer.updateOne({ user: worker._id }, { startedAt: new Date(Date.now() - 95 * 60000) });
    const stopped = (await sara.post('/api/time/timer/stop').send({ description: 'Done' }).expect(200)).body.log;
    assert.equal(stopped.minutes, 95);
    assert.equal(stopped.source, 'timer');
    assert.equal(stopped.description, 'Done');
    await sara.post('/api/time/timer/stop').send({}).expect(404);
  });

  it('sends a timesheet to the AM, locks it, and lets the AM approve or reject it', async () => {
    const { worker, assistant, other, project, job } = await setUp();
    const sara = await signIn(worker);
    const row = { project: project.id, job: job.id, minutes: 480 };
    await sara
      .post('/api/time/logs')
      .send({ date: '2026-02-02', rows: [row] })
      .expect(201);
    await sara
      .post('/api/time/logs')
      .send({ date: '2026-02-03', rows: [{ ...row, minutes: 420 }] })
      .expect(201);
    await sara.post('/api/time/timesheets').send({ from: '2026-02-09', to: '2026-02-15' }).expect(400);
    const sent = (await sara.post('/api/time/timesheets').send({ from: '2026-02-02', to: '2026-02-08' }).expect(201)).body;
    assert.equal(sent.timesheet.minutes, 900);
    assert.deepEqual(
      sent.reviewers.map((person) => person.name),
      ['Sales AM'],
    );
    await sara.post('/api/time/timesheets').send({ from: '2026-02-03', to: '2026-02-03' }).expect(409);

    // Locked: no new logs on those days, no changes.
    await sara
      .post('/api/time/logs')
      .send({ date: '2026-02-04', rows: [row] })
      .expect(409);
    const week = (await sara.get('/api/time/logs?from=2026-02-02&to=2026-02-08').expect(200)).body;
    await sara.patch(`/api/time/logs/${week.logs[0].id}`).send({ minutes: 60 }).expect(409);

    // The AM sees it to decide, and Sara's logs; a colleague does not.
    const am = await signIn(assistant);
    const list = (await am.get('/api/time/timesheets?scope=review&status=pending').expect(200)).body.items;
    assert.deepEqual(
      list.map((item) => [item.user.name, item.minutes]),
      [['Sara Worker', 900]],
    );
    const omar = await signIn(other);
    assert.equal((await omar.get('/api/time/timesheets?scope=review').expect(200)).body.items.length, 0);
    await omar.get(`/api/time/timesheets/${sent.timesheet.id}`).expect(403);
    const detail = (await am.get(`/api/time/timesheets/${sent.timesheet.id}`).expect(200)).body;
    assert.equal(detail.canDecide, true);
    assert.equal(detail.logs.length, 2);
    await am.get(`/api/time/logs?from=2026-02-02&to=2026-02-08&user=${worker.id}`).expect(200);

    // Rejecting needs a reason, and lets the logs change again.
    await sara.post(`/api/time/timesheets/${sent.timesheet.id}/review`).send({ decision: 'approved' }).expect(403);
    await am.post(`/api/time/timesheets/${sent.timesheet.id}/review`).send({ decision: 'rejected' }).expect(400);
    await am.post(`/api/time/timesheets/${sent.timesheet.id}/review`).send({ decision: 'rejected', note: 'Add Feb 4' }).expect(200);
    await sara
      .post('/api/time/logs')
      .send({ date: '2026-02-04', rows: [row] })
      .expect(201);
    const again = (await sara.post('/api/time/timesheets').send({ from: '2026-02-02', to: '2026-02-08' }).expect(201)).body.timesheet;
    assert.equal(again.minutes, 1380);
    // Withdrawn, then sent and approved: locked for good.
    await sara.post(`/api/time/timesheets/${again.id}/withdraw`).expect(204);
    const last = (await sara.post('/api/time/timesheets').send({ from: '2026-02-02', to: '2026-02-08' }).expect(201)).body.timesheet;
    const approved = (await am.post(`/api/time/timesheets/${last.id}/review`).send({ decision: 'approved' }).expect(200)).body.timesheet;
    assert.equal(approved.status, 'approved');
    assert.equal(approved.reviewedBy.name, 'Sales AM');
    await am.post(`/api/time/timesheets/${last.id}/review`).send({ decision: 'rejected', note: 'x' }).expect(409);
    await sara.post(`/api/time/timesheets/${last.id}/withdraw`).expect(409);
    await sara
      .post('/api/time/logs')
      .send({ date: '2026-02-05', rows: [row] })
      .expect(409);
    const mine = (await sara.get('/api/time/timesheets').expect(200)).body.items;
    assert.deepEqual(mine.map((item) => item.status).sort(), ['approved', 'rejected']);
  });

  it('reports hours by project, job, person and billing, for the people one looks after', async () => {
    const { worker, other, outsider, am, project, job, billableJob } = await setUp();
    const sara = await signIn(worker);
    const omar = await signIn(other);
    const ira = await signIn(outsider);
    await sara
      .post('/api/time/logs')
      .send({
        date: '2026-03-02',
        rows: [
          { project: project.id, job: job.id, minutes: 120 },
          { project: project.id, job: billableJob.id, minutes: 60 },
        ],
      })
      .expect(201);
    await omar
      .post('/api/time/logs')
      .send({ date: '2026-03-03', rows: [{ project: project.id, job: job.id, minutes: 30 }] })
      .expect(201);
    await ira
      .post('/api/time/logs')
      .send({ date: '2026-03-03', rows: [{ project: project.id, job: job.id, minutes: 45 }] })
      .expect(201);
    const range = 'from=2026-03-01&to=2026-03-31';

    // The Sales AM sees Sales only, not Finance.
    const byPerson = (await am.get(`/api/time/reports?${range}&groupBy=person`).expect(200)).body;
    assert.deepEqual(
      byPerson.groups.map((group) => [group.label, group.minutes]),
      [
        ['Sara Worker', 180],
        ['Omar Other', 30],
      ],
    );
    assert.deepEqual(byPerson.totals, { minutes: 210, billableMinutes: 60, nonBillableMinutes: 150, logs: 3, people: 2 });
    const byJob = (await am.get(`/api/time/reports?${range}&groupBy=job`).expect(200)).body;
    assert.deepEqual(
      byJob.groups.map((group) => [group.label, group.minutes]),
      [
        ['Sourcing Rule', 150],
        ['Client work', 60],
      ],
    );
    const byBilling = (await am.get(`/api/time/reports?${range}&groupBy=billable`).expect(200)).body;
    assert.deepEqual(
      byBilling.groups.map((group) => [group.label, group.minutes]),
      [
        ['Non-billable', 150],
        ['Billable', 60],
      ],
    );
    // Only approved time: none yet.
    assert.equal((await am.get(`/api/time/reports?${range}&status=approved`).expect(200)).body.totals.minutes, 0);
    // An employee sees only their own, and cannot ask for someone else.
    assert.equal((await sara.get(`/api/time/reports?${range}`).expect(200)).body.totals.minutes, 180);
    await sara.get(`/api/time/reports?${range}&user=${other.id}`).expect(403);
    await am.get(`/api/time/reports?${range}&user=${outsider.id}`).expect(403);
    // And the Excel export.
    const file = await am
      .get(`/api/time/reports.xlsx?${range}&groupBy=project`)
      .buffer(true)
      .parse((res, done) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => done(null, Buffer.concat(chunks)));
      })
      .expect(200);
    assert.match(file.headers['content-type'], /spreadsheetml/);
    const { default: ExcelJS } = await import('exceljs');
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(file.body);
    assert.deepEqual(book.getWorksheet('Summary').getRow(2).values.slice(1, 4), ['Contify (Internal)', '', 3.5]);
    assert.equal(book.getWorksheet('Time logs').rowCount, 4);
  });
});

describe('attendance', () => {
  let AttendanceDay;
  let atClock;
  beforeEach(async () => {
    ({ default: AttendanceDay } = await import('../src/models/AttendanceDay.js'));
    ({ atClock } = await import('../src/services/attendance.js'));
    const { default: Regularization } = await import('../src/models/Regularization.js');
    await Department.init();
    await AttendanceDay.init();
    await Promise.all([Department.deleteMany({}), AttendanceDay.deleteMany({}), Regularization.deleteMany({})]);
  });

  const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
  const back = (days) => new Date(Date.parse(`${today()}T00:00:00Z`) - days * 86400000).toISOString().slice(0, 10);
  // `count` working days gone by (not Sundays), at least 2 days back, all in
  // one month and within the last 25 days.
  function pastDays(count) {
    const byMonth = {};
    for (let ago = 2; ago <= 25; ago += 1) {
      const date = back(ago);
      if (new Date(`${date}T00:00:00Z`).getUTCDay() === 0) continue;
      (byMonth[date.slice(0, 7)] ??= []).push(date);
    }
    return Object.values(byMonth)
      .find((list) => list.length >= count)
      .slice(0, count)
      .sort();
  }
  const sunday = () => {
    for (let ago = 1; ; ago += 1) if (new Date(`${back(ago)}T00:00:00Z`).getUTCDay() === 0) return back(ago);
  };
  const record = (user, date, sessions) =>
    AttendanceDay.create({
      user: user._id,
      date: parseDay(date),
      sessions: sessions.map(([from, to]) => ({ in: atClock(date, from), out: to ? atClock(date, to) : null })),
    });
  const dayOf = async (agent, date, user) =>
    (await agent.get(`/api/attendance/month?month=${date.slice(0, 7)}${user ? `&user=${user.id}` : ''}`).expect(200)).body.days.find(
      (item) => item.date === date,
    );

  async function crew() {
    const manager = await makeUser({ role: 'admin', name: 'Sales Manager', department: 'Sales', designation: 'Manager' });
    const assistant = await makeUser({ role: 'admin', name: 'Sales AM', department: 'Sales', designation: 'Assistant Manager' });
    const worker = await makeUser({ name: 'Sara Worker', department: 'Sales' });
    const other = await makeUser({ name: 'Omar Other', department: 'Sales' });
    await Department.create({ name: 'Sales', manager: manager._id, admins: [assistant._id] });
    return { manager, assistant, worker, other };
  }

  it('shows nothing before attendance started, for everyone, even a day someone checked in to try it', async () => {
    const { statusOf } = await import('../src/services/attendance.js');
    const [tried, started] = pastDays(2);
    const at = (clock) => atClock(tried, clock);
    const open = { sessions: [{ in: at('10:00'), out: null }] };
    const short = { sessions: [{ in: at('10:00'), out: at('11:00') }] };
    for (const record of [open, short, null]) {
      assert.equal(statusOf({ date: tried, record, today: today(), start: started }).status, 'none');
    }
    assert.equal(statusOf({ date: tried, record: open, today: today(), start: started }).minutes, 0);
    // From the day it started, the same check-ins count.
    assert.equal(statusOf({ date: tried, record: open, today: today(), start: tried }).status, 'absent');
    assert.equal(statusOf({ date: tried, record: null, today: today(), start: tried }).status, 'absent');
    // An accepted regularization still makes the day Present.
    assert.equal(statusOf({ date: tried, record: { ...short, regularized: true }, today: today(), start: started }).status, 'present');
    // Before someone joined, the same.
    assert.equal(statusOf({ date: tried, record: open, today: today(), start: tried, joined: started }).status, 'none');
  });

  it('checks in and out, more than once a day', async () => {
    const { worker, other } = await crew();
    const sara = await signIn(worker);
    assert.equal((await sara.get('/api/attendance/status').expect(200)).body.status, 'not-yet');
    // Before anyone has ever checked in, everyone is yet to check in today.
    const omar = await signIn(other);
    assert.equal((await dayOf(sara, today())).status, 'not-yet');
    const first = (await sara.post('/api/attendance/check-in').expect(201)).body;
    // Colleagues see who is In, Out or yet to check in, without times.
    const seen = (await omar.get('/api/attendance/presence').expect(200)).body.presence;
    assert.equal(seen[worker.id], 'in');
    assert.equal(seen[other.id], 'not-yet');
    assert.equal(first.checkedIn, true);
    assert.equal(first.status, 'checked-in');
    await sara.post('/api/attendance/check-in').expect(409);
    const out = (await sara.post('/api/attendance/check-out').expect(200)).body;
    assert.equal(out.checkedIn, false);
    // Checked out short of 8 hours: a half day, until they check in again.
    assert.equal(out.status, 'half-day');
    await sara.post('/api/attendance/check-out').expect(409);
    assert.equal((await omar.get('/api/attendance/presence').expect(200)).body.presence[worker.id], 'out');
    await sara.post('/api/attendance/check-in').expect(201);
    const state = (await sara.get('/api/attendance/status').expect(200)).body;
    assert.equal(state.record.sessions.length, 2);
  });

  it('reads each day as Zoho does: hours from first in to last out, with grace', async () => {
    const { worker } = await crew();
    const sara = await signIn(worker);
    const [full, half, missing, none, short] = pastDays(5);
    await record(worker, full, [
      ['10:07', '13:00'],
      ['14:00', '17:55'],
    ]);
    await record(worker, half, [['10:00', '14:30']]);
    await record(worker, missing, [['10:00', null]]);
    await record(worker, short, [['10:00', '11:00']]);
    const fullDay = await dayOf(sara, full);
    assert.equal(fullDay.status, 'present');
    assert.equal(fullDay.minutes, 480);
    assert.equal((await dayOf(sara, half)).status, 'half-day');
    const open = await dayOf(sara, missing);
    assert.deepEqual([open.status, open.missingCheckout], ['absent', true]);
    assert.equal((await dayOf(sara, none)).status, 'absent');
    // Checked in and out, however short of 8 hours, is a half day.
    assert.equal((await dayOf(sara, short)).status, 'half-day');
    assert.equal((await dayOf(sara, sunday())).status, 'weekend');
    // Half a day of leave needs only half a day's hours.
    await Leave.create({
      user: worker._id,
      leaveType: casual._id,
      from: parseDay(half),
      to: parseDay(half),
      session: 'second',
      days: 0.5,
      year: Number(half.slice(0, 4)),
      reason: 'Errand',
      status: 'approved',
    });
    const withLeave = await dayOf(sara, half);
    assert.deepEqual([withLeave.status, withLeave.leave.part], ['present', 'second']);
  });

  it('puts a missed check-out right through the AM, three times a month', async () => {
    const { worker, assistant, other } = await crew();
    const sara = await signIn(worker);
    const [one, two, three, four] = pastDays(4);
    await record(worker, one, [['10:00', null]]);
    const ask = (date, extra = {}) =>
      sara
        .post('/api/attendance/regularizations')
        .send({ date, checkIn: '10:00', checkOut: '18:00', reason: 'Forgot to check out', ...extra });
    await ask(one, { checkOut: '09:00' }).expect(400);
    await ask(sunday()).expect(400);
    await ask('2999-01-01').expect(400);
    await ask(today()).expect(400);
    await ask(back(60)).expect(400);
    const sent = (await ask(one).expect(201)).body;
    assert.deepEqual(
      sent.reviewers.map((person) => person.name),
      ['Sales AM'],
    );
    assert.equal(sent.left, undefined);
    await ask(one).expect(409);

    // A colleague cannot decide it; the AM sees it and approves.
    const omar = await signIn(other);
    assert.equal((await omar.get('/api/attendance/regularizations?scope=review').expect(200)).body.items.length, 0);
    await omar.post(`/api/attendance/regularizations/${sent.regularization.id}/review`).send({ decision: 'approved' }).expect(403);
    const am = await signIn(assistant);
    const waiting = (await am.get('/api/attendance/regularizations?scope=review&status=pending').expect(200)).body.items;
    assert.deepEqual(
      waiting.map((item) => [item.user.name, item.date]),
      [['Sara Worker', one]],
    );
    await am.post(`/api/attendance/regularizations/${sent.regularization.id}/review`).send({ decision: 'rejected' }).expect(400);
    await am.post(`/api/attendance/regularizations/${sent.regularization.id}/review`).send({ decision: 'approved' }).expect(200);
    const fixed = await dayOf(sara, one);
    assert.deepEqual([fixed.status, fixed.regularized, fixed.minutes], ['present', true, 480]);
    await am.post(`/api/attendance/regularizations/${sent.regularization.id}/review`).send({ decision: 'approved' }).expect(409);
    // The AM can read Sara's month; Omar cannot.
    await am.get(`/api/attendance/month?month=${one.slice(0, 7)}&user=${worker.id}`).expect(200);
    await omar.get(`/api/attendance/month?month=${one.slice(0, 7)}&user=${worker.id}`).expect(403);

    // No limit on how many a month: a fourth goes through as well. Withdrawn
    // and rejected ones are not counted as sent.
    const second = (await ask(two).expect(201)).body.regularization;
    await ask(three).expect(201);
    const again = (await ask(four).expect(201)).body.regularization;
    await sara.post(`/api/attendance/regularizations/${second.id}/withdraw`).expect(204);
    await am.post(`/api/attendance/regularizations/${again.id}/review`).send({ decision: 'rejected', note: 'You were not in' }).expect(200);
    const month = (await sara.get(`/api/attendance/month?month=${one.slice(0, 7)}`).expect(200)).body.regularization;
    assert.deepEqual([month.used, month.left, month.limit], [2, undefined, undefined]);
    assert.equal((await dayOf(sara, four)).status, 'absent');
  });

  it('shows the AM the team for a day, and exports the month', async () => {
    const { worker, assistant, other } = await crew();
    const [date] = pastDays(1);
    await record(worker, date, [['10:00', '18:00']]);
    const am = await signIn(assistant);
    const team = (await am.get(`/api/attendance/team?date=${date}`).expect(200)).body;
    const byName = Object.fromEntries(team.items.map((item) => [item.name, item.status]));
    assert.equal(byName['Sara Worker'], 'present');
    assert.equal(byName['Omar Other'], 'absent');
    const sara = await signIn(worker);
    await sara.get('/api/attendance/team').expect(403);
    // The team calendar is for everyone: a colleague sees their own
    // department, present or absent, but no times and no leave reasons.
    const mates = (await sara.get(`/api/attendance/team-month?month=${date.slice(0, 7)}`).expect(200)).body;
    assert.equal(mates.full, false);
    assert.deepEqual(mates.departments, []);
    assert.ok(mates.people.every((person) => person.department === 'Sales'));
    const own = mates.people.find((person) => person.name === 'Sara Worker').days.find((item) => item.date === date);
    assert.equal(own.status, 'present');
    assert.equal(own.firstIn, undefined);
    assert.equal(own.minutes, undefined);
    const grid = (await am.get(`/api/attendance/team-month?month=${date.slice(0, 7)}&department=Sales`).expect(200)).body;
    const gridRow = grid.people.find((person) => person.name === 'Sara Worker');
    assert.equal(gridRow.days.find((item) => item.date === date).status, 'present');
    assert.deepEqual(grid.departments, ['Sales']);
    const file = await am
      .get(`/api/attendance/team.xlsx?month=${date.slice(0, 7)}`)
      .buffer(true)
      .parse((res, done) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => done(null, Buffer.concat(chunks)));
      })
      .expect(200);
    const { default: ExcelJS } = await import('exceljs');
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(file.body);
    const sheet = book.worksheets[0];
    const saraRow = sheet.getRow(2 + team.items.findIndex((item) => item.name === 'Sara Worker'));
    assert.equal(saraRow.getCell(2 + Number(date.slice(8))).value, 'P');
    assert.equal(book.getWorksheet('Check-ins').rowCount, 2);
    void other;
  });
});

describe('work tracker: private work', () => {
  beforeEach(async () => {
    await Department.init();
    await Department.deleteMany({});
  });

  it('shows the work to the managers and HR until its assistant manager makes it private, and never to another department', async () => {
    const manager = await makeUser({ role: 'admin', name: 'Big Manager', department: 'Content Integration', designation: 'Manager' });
    const am = await makeUser({ role: 'admin', name: 'CI AM', department: 'Content Integration', designation: 'Assistant Manager' });
    const lead = await makeUser({ name: 'Tara Lead', department: 'Content Integration', teamLead: true });
    const worker = await makeUser({ name: 'Wasim Office', department: 'Content Integration' });
    const outsider = await makeUser({ name: 'Sales One', department: 'Sales' });
    // HR cannot sign in for now, so what HR may open is asked of scope.js.
    const owner = await makeUser({ role: 'owner', name: 'HR Person', department: 'HR' });
    const { workDepartmentsFor } = await import('../src/services/scope.js');
    await Department.create([
      { name: 'Content Integration', manager: manager._id, admins: [am._id] },
      { name: 'Sales', manager: manager._id },
    ]);
    const [boss, assistant, tara, wasim, sales] = await Promise.all([manager, am, lead, worker, outsider].map(signIn));
    const CI = 'Content Integration';

    // Shared by default: HR and the manager see it, another department does not.
    assert.equal((await boss.get(`/api/work/sheet?department=${CI}`).expect(200)).body.department, CI);
    assert.equal((await boss.get('/api/auth/me').expect(200)).body.user.workTracker, true);
    assert.deepEqual(await workDepartmentsFor(owner), [CI, 'Sales']);
    await sales.get(`/api/work/sheet?department=${CI}`).expect(403);
    // Only the assistant manager has the switch.
    assert.deepEqual((await assistant.get('/api/work/sheet').expect(200)).body.visibility, { private: false, canChange: true });
    assert.deepEqual((await wasim.get('/api/work/sheet').expect(200)).body.visibility, { private: false, canChange: false });
    for (const other of [boss, tara, wasim]) {
      await other.patch('/api/work/visibility').send({ department: CI, private: true }).expect(403);
    }

    // Private: HR and the manager lose it, its own people keep it.
    const made = await assistant.patch('/api/work/visibility').send({ private: true }).expect(200);
    assert.deepEqual(made.body.visibility, { private: true, canChange: true });
    await boss.get(`/api/work/sheet?department=${CI}`).expect(403);
    await boss.get(`/api/work/sheet.xlsx?department=${CI}`).expect(403);
    assert.deepEqual(await workDepartmentsFor(owner), ['Sales']);
    assert.deepEqual(
      (await boss.get('/api/work/departments').expect(200)).body.items.map((item) => item.name),
      ['Sales'],
    );
    assert.equal((await boss.get('/api/work/sheet').expect(200)).body.department, 'Sales');
    for (const insider of [assistant, tara, wasim]) {
      assert.equal((await insider.get('/api/work/sheet').expect(200)).body.department, CI);
    }
    // With every department private, the manager still has the tab and is told why it is empty.
    await Department.updateOne({ name: 'Sales' }, { workPrivate: true });
    const none = await boss.get('/api/work/sheet').expect(403);
    assert.match(none.body.message ?? none.body.error ?? '', /private/);
    assert.equal((await boss.get('/api/auth/me').expect(200)).body.user.workTracker, true);
    assert.deepEqual(await workDepartmentsFor(owner), []);

    // Shared again.
    await assistant.patch('/api/work/visibility').send({ private: false }).expect(200);
    await boss.get(`/api/work/sheet?department=${CI}`).expect(200);
  });
});

describe('work tracker: the whole day in one save, with its mail', () => {
  const DAY = '2026-03-03';
  let worker;
  let wasim;
  let tara;
  let WorkEntry;
  let WorkMail;

  beforeEach(async () => {
    ({ default: WorkEntry } = await import('../src/models/WorkEntry.js'));
    ({ default: WorkMail } = await import('../src/models/WorkMail.js'));
    await Department.init();
    await Promise.all([Department.deleteMany({}), WorkEntry.deleteMany({}), WorkMail.deleteMany({})]);
    const assistant = await makeUser({ role: 'admin', name: 'Ops AM', email: 'ops.am@example.com', department: 'Ops' });
    const lead = await makeUser({ name: 'Tara Lead', department: 'Ops', teamLead: true, reportsTo: assistant._id });
    worker = await makeUser({ name: 'Wasim Office', department: 'Ops', reportsTo: lead._id });
    await Department.create({ name: 'Ops', admins: [assistant._id] });
    tara = await signIn(lead);
    wasim = await signIn(worker);
    await tara.post('/api/work/targets').send({ users: [worker.id], from: DAY, to: DAY, task: 'Sourcing Error Report', target: 90 }).expect(200);
  });

  const mail = { to: ['ops.am@example.com'], cc: ['hr@example.com'], subject: 'Work Details - 03/03/2026', message: 'Hi Sir,\nMy work.' };
  const save = (agent, body) => agent.put('/api/work/day').send({ user: worker.id, date: DAY, ...body });

  it('saves every piece of work and the mail together', async () => {
    const start = (await wasim.get(`/api/work/mail?date=${DAY}`).expect(200)).body;
    assert.deepEqual([start.to, start.cc, start.sent], [['ops.am@example.com'], [], null]);
    assert.equal(start.message, 'Hi Sir,\nPlease find below my work details for 03/03/2026.');

    const { body } = await save(wasim, {
      entries: [
        { task: 'Sourcing Error Report', achieved: 88, addBreakdown: [{ label: 'Fixed', count: 69 }] },
        { task: 'Extra checks', target: 5, achieved: 6 },
      ],
      mail,
    }).expect(200);
    assert.deepEqual(
      body.entries.map((entry) => [entry.task, entry.achieved, entry.date]),
      [
        ['Sourcing Error Report', 88, DAY],
        ['Extra checks', 6, DAY],
      ],
    );
    assert.equal(body.mail.subject, mail.subject);
    await new Promise((resolve) => setTimeout(resolve, 150));

    const after = (await wasim.get(`/api/work/mail?date=${DAY}`).expect(200)).body;
    assert.equal(after.sent.status, 'sent');
    // The next day starts from the same people.
    const next = (await wasim.get('/api/work/mail?date=2026-03-04').expect(200)).body;
    assert.deepEqual([next.to, next.cc, next.sent], [mail.to, mail.cc, null]);
    // Sent again, it answers the first one.
    const again = (await save(wasim, { mail }).expect(200)).body;
    assert.equal(again.mail.subject, `Re: ${mail.subject}`);
    const sheet = (await wasim.get('/api/work/sheet?month=2026-03').expect(200)).body;
    assert.equal(sheet.comments.filter((comment) => comment.user === worker.id).length, 1);
  });

  it('saves nothing when one part of it is refused', async () => {
    // The lead's target is not theirs to change, so the other piece waits too.
    await save(wasim, {
      entries: [
        { task: 'Extra checks', achieved: 6 },
        { task: 'Sourcing Error Report', target: 1 },
      ],
    }).expect(403);
    assert.equal(await WorkEntry.countDocuments({ user: worker._id }), 1);
    // Nothing done yet is nothing to mail, and only one's own work is mailed.
    await save(wasim, { mail }).expect(400);
    await save(tara, { entries: [{ task: 'Sourcing Error Report', achieved: 5 }], mail }).expect(403);
    await save(wasim, {}).expect(400);
    await save(wasim, { entries: [{ task: 'Sourcing Error Report', achieved: 5 }], mail: { ...mail, to: [] } }).expect(400);
    assert.equal((await WorkEntry.findOne({ user: worker._id })).achieved, null);
    assert.equal(await WorkMail.countDocuments(), 0);
    // A lead saves someone's day without a mail.
    await save(tara, { entries: [{ task: 'Sourcing Error Report', target: 100, achieved: 5 }] }).expect(200);
  });
});
