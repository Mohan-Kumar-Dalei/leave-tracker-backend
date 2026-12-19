import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { after, before, beforeEach, describe, it } from 'node:test';

process.env.NODE_ENV = 'test';
process.env.MONGO_DB_NAME = 'leave_tracker_test_gmail';
process.env.JWT_ACCESS_SECRET ??= 'test-secret-test-secret-test-secret-1234';
process.env.MONGO_URI ??= 'mongodb://localhost:27017/';
process.env.CLIENT_ORIGINS = 'http://localhost:5173';
process.env.APP_URL = 'http://localhost:5173';
process.env.GMAIL_TOKEN_KEY = 'cd'.repeat(32);
process.env.SMTP_HOST = '';
process.env.LEAVE_MAIL_CC = 'HR Team <hr@example.com>';

const { default: bcrypt } = await import('bcryptjs');
const { default: mongoose } = await import('mongoose');
const { default: request } = await import('supertest');
const { createApp } = await import('../src/app.js');
const { connectDb } = await import('../src/config/db.js');
const { default: Notification } = await import('../src/models/Notification.js');
const { default: User } = await import('../src/models/User.js');
const { open } = await import('../src/services/secretBox.js');
const { deliverMail, newMessageId, outbox } = await import('../src/services/mail.js');
const { smtp } = await import('../src/services/appPassword.js');
const { default: AppPasswordLink } = await import('../src/models/AppPasswordLink.js');
const { default: Department } = await import('../src/models/Department.js');
const { createInvite } = await import('../src/services/departments.js');

// Gmail's SMTP, swapped per test. verify() and sendMail() follow `gmailSmtp`.
let gmailSmtp;
smtp.create = (email, password) => ({
  verify: async () => gmailSmtp.verify(email, password),
  sendMail: async (message) => gmailSmtp.send(email, password, message),
  close: () => {},
});
const authError = () => Object.assign(new Error('535 Username and Password not accepted'), { code: 'EAUTH', responseCode: 535 });

const PASSWORD = 'correct-horse-42';
let app;
let passwordHash;
async function makeUser(overrides = {}) {
  const suffix = new mongoose.Types.ObjectId().toString().slice(-8);
  return User.create({
    name: 'Gmail Person',
    email: `person-${suffix}@example.com`,
    employeeId: `G-${suffix}`,
    passwordHash,
    ...overrides,
  });
}

async function signIn(user) {
  const agent = request.agent(app);
  await agent.post('/api/auth/login').send({ email: user.email, password: PASSWORD }).expect(200);
  return agent;
}

before(async () => {
  passwordHash = await bcrypt.hash(PASSWORD, 4);
  await connectDb();
  app = createApp();
});

after(async () => {
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  await fs.rm('.mail-outbox', { recursive: true, force: true });
});

beforeEach(async () => {
  gmailSmtp = { verify: async () => true, send: async () => ({}) };
  await Promise.all([
    User.deleteMany({}),
    AppPasswordLink.deleteMany({}),
    Notification.deleteMany({}),
  ]);
});

describe('Gmail App Password', () => {
  const mail = (sender) => ({
    to: ['boss@example.com'],
    sender,
    subject: 'Leave Application',
    html: '<p>Hi Sir</p>',
    text: 'Hi Sir',
    messageId: '<leave.9@example.com>',
  });

  it('uses the app mailbox for people without an App Password', async () => {
    const user = await makeUser();
    let used = false;
    gmailSmtp.send = async () => {
      used = true;
    };
    assert.equal(await deliverMail(mail(user)), true);
    assert.equal(used, false);
  });

  it('names the domain the mail leaves from in its Message-ID', async () => {
    const user = await makeUser({ email: 'someone@gmail.com' });
    const agent = await signIn(user);
    await agent.post('/api/me/gmail/app-password').send({ appPassword: 'abcd efgh ijkl mnop' });
    const link = await AppPasswordLink.findOne({ user: user._id });
    assert.match(await newMessageId(user), link ? /^<[0-9a-f-]{36}@gmail\.com>$/ : /^never$/);
    assert.doesNotMatch(await newMessageId(await makeUser()), /gmail\.com/);
  });

  it('checks the App Password with Gmail before saving it, encrypted', async () => {
    const user = await makeUser();
    const agent = await signIn(user);

    await agent.post('/api/me/gmail/app-password').send({ appPassword: 'short' }).expect(400);

    gmailSmtp.verify = async () => {
      throw authError();
    };
    const refused = await agent.post('/api/me/gmail/app-password').send({ appPassword: 'abcd efgh ijkl mnop' }).expect(400);
    assert.match(refused.body.message, /did not accept/);
    assert.equal(await AppPasswordLink.countDocuments(), 0);

    let signedInAs;
    gmailSmtp.verify = async (email, password) => {
      signedInAs = [email, password];
    };
    const { body } = await agent.post('/api/me/gmail/app-password').send({ appPassword: 'ABCD efgh IJKL mnop' }).expect(200);
    assert.deepEqual(signedInAs, [user.email, 'abcdefghijklmnop']);
    assert.equal(JSON.stringify(body).includes('abcd'), false);

    const link = await AppPasswordLink.findOne({ user: user._id }).select('+password');
    assert.equal(link.password.includes('abcdefghijklmnop'), false);
    assert.equal(open(link.password), 'abcdefghijklmnop');

    const status = await agent.get('/api/me/gmail').expect(200);
    assert.deepEqual([status.body.connected, status.body.email], [true, user.email]);
    assert.equal(JSON.stringify(status.body).includes('abcdefghijklmnop'), false);

    await agent.delete('/api/me/gmail/app-password').expect(204);
    assert.equal(await AppPasswordLink.countDocuments(), 0);
  });

  it('sends the forgot password mail from their own Gmail to themselves', async () => {
    const { resetMail } = await import('../src/services/mailTemplates.js');
    const user = await makeUser({ name: 'Asha Rao' });
    const agent = await signIn(user);
    await agent.post('/api/me/gmail/app-password').send({ appPassword: 'abcdefghijklmnop' }).expect(200);

    let sent;
    gmailSmtp.send = async (email, password, message) => {
      sent = { email, message };
    };
    // The same options the forgot password route sends with.
    assert.equal(await deliverMail({ to: user.email, sender: user, ...resetMail({ user, token: 'tok-123' }) }), true);
    assert.equal(sent.email, user.email, 'signed in to Gmail as the person');
    assert.deepEqual(sent.message.from, { name: 'Asha Rao', address: user.email });
    assert.deepEqual(sent.message.to.map((to) => to.address ?? to), [user.email]);
    assert.match(sent.message.subject, /Reset your .* password/);
    assert.match(sent.message.html, /reset-password\?token=tok-123/);
  });

  it('sends from their own address over Gmail SMTP', async () => {
    const user = await makeUser({ name: 'Asha Rao' });
    const agent = await signIn(user);
    await agent.post('/api/me/gmail/app-password').send({ appPassword: 'abcdefghijklmnop' }).expect(200);

    let sent;
    gmailSmtp.send = async (email, password, message) => {
      sent = { email, password, message };
    };
    assert.equal(await deliverMail(mail(user)), true);
    assert.deepEqual([sent.email, sent.password], [user.email, 'abcdefghijklmnop']);
    assert.deepEqual(sent.message.from, { name: 'Asha Rao', address: user.email });
    assert.equal(sent.message.replyTo, undefined);
    assert.equal(sent.message.messageId, '<leave.9@example.com>');
  });

  it('marks it and tells the person when Google stops accepting it', async () => {
    const user = await makeUser();
    const agent = await signIn(user);
    await agent.post('/api/me/gmail/app-password').send({ appPassword: 'abcdefghijklmnop' }).expect(200);

    gmailSmtp.send = async () => {
      throw authError();
    };
    assert.equal(await deliverMail(mail(user)), true, 'the mail still goes, from the app');
    const link = await AppPasswordLink.findOne({ user: user._id });
    assert.ok(link.brokenAt);
    assert.ok(await Notification.findOne({ recipient: user._id, kind: 'gmail', title: /App Password/ }));
    const status = await agent.get('/api/me/gmail').expect(200);
    assert.deepEqual([status.body.connected, status.body.needsReconnect], [false, true]);
  });
});

describe('on the live server, which has no mailbox of its own', () => {
  const mail = (sender) => ({ to: ['boss@example.com'], sender, subject: 'Leave Application', html: '<p>Hi</p>', text: 'Hi' });
  const bell = (user) => Notification.find({ recipient: user._id, kind: 'gmail' });
  before(() => {
    outbox.on = false;
  });
  after(() => {
    outbox.on = true;
  });

  it('says a mail without an App Password did not go, and tells the sender', async () => {
    const user = await makeUser();
    assert.equal(await deliverMail(mail(user)), false);
    const [note, ...more] = await bell(user);
    assert.equal(more.length, 0);
    assert.equal(note.title, 'Your mail did not go');
    assert.match(note.body, /"Leave Application" was not mailed.*App Password/);
    assert.equal(note.link, '/profile');

    const agent = await signIn(user);
    const { body } = await agent.get('/api/me/gmail').expect(200);
    assert.deepEqual([body.connected, body.appCanMail], [false, false]);
  });

  it('stays quiet for callers that say it themselves', async () => {
    const user = await makeUser();
    assert.equal(await deliverMail({ ...mail(user), quiet: true }), false);
    assert.equal((await bell(user)).length, 0);
  });

  it('tells once when Google stops accepting the App Password, or cannot be reached', async () => {
    const user = await makeUser();
    const agent = await signIn(user);
    await agent.post('/api/me/gmail/app-password').send({ appPassword: 'abcdefghijklmnop' }).expect(200);
    assert.equal(await deliverMail(mail(user)), true);
    assert.equal((await bell(user)).length, 0);

    gmailSmtp.send = async () => {
      throw new Error('timed out');
    };
    assert.equal(await deliverMail(mail(user)), false);
    assert.match((await bell(user))[0].body, /Gmail did not take it/);

    await Notification.deleteMany({});
    gmailSmtp.send = async () => {
      throw authError();
    };
    assert.equal(await deliverMail(mail(user)), false);
    const notes = await bell(user);
    assert.equal(notes.length, 1);
    assert.equal(notes[0].title, 'Add your App Password again');
    assert.match(notes[0].body, /was not mailed/);
  });

  it('answers a forgotten password the same for everyone', async () => {
    const user = await makeUser();
    const answers = await Promise.all(
      [user.email, 'nobody@example.com'].map((email) => request(app).post('/api/auth/forgot-password').send({ email }).expect(200)),
    );
    assert.equal(answers[0].body.message, answers[1].body.message);
    assert.match(answers[0].body.message, /App Password/);
  });
});

describe('invitations start with the Gmail App Password', () => {
  it('needs a Gmail App Password Google accepts, then saves it to the new account', async () => {
    await Department.deleteMany({ name: 'Invite Dept' });
    const department = await Department.create({ name: 'Invite Dept' });
    const inviter = await makeUser({ role: 'admin' });
    const { token } = await createInvite({
      department,
      role: 'assistant',
      name: 'Invited AM',
      email: 'invited.am@example.com',
      designation: 'Assistant Manager',
      invitedBy: inviter._id,
    });
    const page = await request(app).get(`/api/join/invite/${token}`).expect(200);
    assert.equal(page.body.appPassword, true);

    const account = { name: 'Invited AM', password: 'invited-pass-123' };
    await request(app).post(`/api/join/invite/${token}`).send(account).expect(400);
    gmailSmtp.verify = async () => {
      throw authError();
    };
    await request(app).post(`/api/join/invite/${token}`).send({ ...account, appPassword: 'abcdabcdabcdabcd' }).expect(400);
    gmailSmtp.verify = async () => true;
    await request(app).post(`/api/join/invite/${token}`).send({ ...account, appPassword: 'abcd abcd abcd abcd' }).expect(201);

    const user = await User.findOne({ email: 'invited.am@example.com' });
    const link = await AppPasswordLink.findOne({ user: user._id }).select('+password');
    assert.equal(open(link.password), 'abcdabcdabcdabcd');
  });
});
