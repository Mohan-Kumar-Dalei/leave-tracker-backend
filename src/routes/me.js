import { gunzipSync } from 'node:zlib';
import bcrypt from 'bcryptjs';
import { Router } from 'express';
import { z } from 'zod';
import env from '../config/env.js';
import { appPasswordLimiter } from '../middleware/security.js';
import { validate } from '../middleware/validate.js';
import AppPasswordLink from '../models/AppPasswordLink.js';
import BalanceAdjustment from '../models/BalanceAdjustment.js';
import Holiday from '../models/Holiday.js';
import Leave, { ACTIVE_STATUSES, LEAVE_STATUSES } from '../models/Leave.js';
import { BALANCE_HEADERS, balanceCells, getBalances, getMonthlyUsage } from '../services/balances.js';
import { mailContacts } from '../services/contacts.js';
import { appCanMail } from '../services/mail.js';
import { departmentOf, leaveOwnersIn, reviewersFor } from '../services/scope.js';
import {
  appPasswordAvailable,
  checkAppPassword,
  looksLikeAppPassword,
  removeAppPassword,
  saveAppPassword,
} from '../services/appPassword.js';
import { deleteFile, fileDetails, isUsableAvatar, uploadAuth } from '../services/imagekit.js';
import User from '../models/User.js';
import { cleanSignature, MAX_SIGNATURE_LENGTH } from '../services/signature.js';
import { APPLICATION_SUBJECT, designationOf, signatureData, standardSignatureHtml } from '../services/leaveMail.js';
import { isWeekend } from '../services/leaveDays.js';
import { toDayString, todayString, yearRange } from '../utils/dates.js';
import { badRequest, conflict, forbidden, pageMeta, paginate, toCsv } from '../utils/http.js';
import { email as emailSchema, idParams, limit, page, phone, year } from '../utils/schemas.js';

const router = Router();

const currentYear = () => Number(todayString(env.TIMEZONE).slice(0, 4));

const reviewerFields = 'name';
const typeFields = 'name code tracksBalance restrictedHolidayOnly';

function leaveEntry(leave) {
  const json = leave.toJSON();
  return {
    kind: 'leave',
    id: json.id,
    from: json.from,
    to: json.to,
    title: leave.leaveType?.name ?? 'Leave',
    typeCode: leave.leaveType?.code,
    days: json.days,
    session: json.session,
    status: json.status,
    reason: json.reason,
  };
}

function holidayEntry(holiday, availedIds, rhAvailable) {
  const json = holiday.toJSON();
  const availed = availedIds.has(json.id);
  return {
    kind: 'holiday',
    id: json.id,
    from: json.date,
    to: json.date,
    title: json.name,
    note: json.note,
    restricted: json.restricted,
    availed,
    // A restricted holiday on a weekly off is already a day off.
    canAvail: json.restricted && !availed && rhAvailable > 0 && !isWeekend(holiday.date),
  };
}

router.get(
  '/summary',
  validate({ query: z.object({ year: year.optional() }) }),
  async (req, res) => {
    const selectedYear = req.valid.query.year ?? currentYear();
    const { start, end } = yearRange(selectedYear);
    const today = todayString(env.TIMEZONE);

    // Leave of the others in the department, as on the team calendar: who and
    // when, never the reason or the leave type.
    const colleagues = await leaveOwnersIn([departmentOf(req.user)]);
    const [balances, leaves, holidays, monthly, adjustments, teamLeaves] = await Promise.all([
      getBalances(req.user.id, selectedYear),
      Leave.find({ user: req.user.id, year: selectedYear, status: { $in: ACTIVE_STATUSES } })
        .populate('leaveType', typeFields)
        .sort({ from: 1 }),
      Holiday.find({ date: { $gte: start, $lte: end } }).sort({ date: 1 }),
      getMonthlyUsage(req.user.id, selectedYear),
      BalanceAdjustment.find({ user: req.user.id, year: selectedYear, dismissedAt: null })
        .populate('leaveType', 'name')
        .populate('createdBy', 'name')
        .sort({ updatedAt: -1 }),
      Leave.find({
        user: { ...colleagues, $ne: req.user._id },
        year: selectedYear,
        status: { $in: ['pending', 'approved'] },
      })
        .populate('user', 'name')
        .sort({ from: 1 }),
    ]);

    const rhBalance = balances.find((balance) => balance.leaveType.restrictedHolidayOnly);
    const availedIds = new Set(leaves.filter((l) => l.holiday).map((l) => String(l.holiday)));

    const entries = [
      ...leaves.map(leaveEntry),
      ...teamLeaves.map((leave) => {
        const { id, from, to, days, status } = leave.toJSON();
        return {
          kind: 'team',
          id,
          from,
          to,
          days,
          status,
          title: leave.user?.name ?? 'Someone',
          detail: `${days} ${days === 1 ? 'day' : 'days'}`,
        };
      }),
      ...holidays.map((holiday) => holidayEntry(holiday, availedIds, rhBalance?.available ?? 0)),
    ];

    const upcoming = entries
      .filter((entry) => entry.to >= today)
      .sort((a, b) => a.from.localeCompare(b.from));
    const past = entries
      .filter((entry) => entry.to < today)
      .sort((a, b) => b.from.localeCompare(a.from));

    const bookedThisYear = balances.reduce((sum, balance) => sum + balance.booked, 0);
    const absent = balances
      .filter((balance) => !balance.leaveType.tracksBalance)
      .reduce((sum, balance) => sum + balance.earlier + balance.approved, 0);

    res.json({
      year: selectedYear,
      today,
      bookedThisYear,
      absent,
      balances,
      monthly,
      adjustments: adjustments.map((item) => ({
        id: item.id,
        leaveType: item.leaveType?.name,
        days: item.days,
        reason: item.reason,
        by: item.createdBy?.name,
        date: todayString(env.TIMEZONE, item.updatedAt),
      })),
      upcoming,
      past,
      restrictedHolidayTypeId: rhBalance?.leaveType.id ?? null,
    });
  },
);

router.get(
  '/leaves',
  validate({
    query: z.object({
      status: z.enum(LEAVE_STATUSES).optional(),
      year: year.optional(),
      page: page.optional(),
      limit: limit.optional(),
    }),
  }),
  async (req, res) => {
    const { status, year: selectedYear } = req.valid.query;
    const pageInfo = paginate(req.valid.query);

    const filter = { user: req.user.id };
    if (status) filter.status = status;
    if (selectedYear) filter.year = selectedYear;

    const [items, total] = await Promise.all([
      Leave.find(filter)
        .populate('leaveType', typeFields)
        .populate('reviewedBy', reviewerFields)
        .sort({ createdAt: -1 })
        .skip(pageInfo.skip)
        .limit(pageInfo.limit),
      Leave.countDocuments(filter),
    ]);

    res.json({ items, ...pageMeta(total, pageInfo) });
  },
);

router.get(
  '/leaves.csv',
  validate({ query: z.object({ year: year.optional() }) }),
  async (req, res) => {
    const selectedYear = req.valid.query.year ?? currentYear();
    const [leaves, balances] = await Promise.all([
      Leave.find({ user: req.user.id, year: selectedYear }).populate('leaveType', 'name').sort({ from: 1 }),
      getBalances(req.user.id, selectedYear, { includeInactive: true }),
    ]);
    // Each row also shows that leave type's balance for the year, as it stands now.
    const balanceOf = (typeId) => balances.find((balance) => balance.leaveType.id === String(typeId)) ?? null;

    const csv = toCsv(
      ['From', 'To', 'Leave type', 'Days', 'Status', 'Reason', ...BALANCE_HEADERS],
      leaves.map((leave) => [
        toDayString(leave.from),
        toDayString(leave.to),
        leave.leaveType?.name,
        leave.days,
        leave.status,
        leave.reason,
        ...balanceCells(leave.leaveType ? balanceOf(leave.leaveType.id) : null),
      ]),
    );

    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="my-leave-${selectedYear}.csv"`);
    res.send(`﻿${csv}`);
  },
);

router.patch('/adjustments/:id/dismiss', validate({ params: idParams }), async (req, res) => {
  await BalanceAdjustment.updateOne({ _id: req.valid.params.id, user: req.user.id }, { dismissedAt: new Date() });
  res.status(204).end();
});

// What the apply form and the admin's reply box need to show the mail before
// it goes: who it is to, who is copied by default, who else can be copied, and
// the signature.
router.get('/compose', async (req, res) => {
  const { contacts } = await mailContacts();
  // To: whoever decides this person's leave (see services/scope.js).
  const admins = await reviewersFor(req.user);
  const to = admins.map((admin) => admin.email);
  // The usual CC list in the server settings belongs to Content Integration.
  const usualCc = departmentOf(req.user) === env.DEFAULT_DEPARTMENT ? env.leaveMailContacts : [];

  res.json({
    greeting: env.LEAVE_MAIL_GREETING,
    subject: APPLICATION_SUBJECT,
    to: admins.map(({ name, email }) => ({ name, email })),
    defaultCc: usualCc.filter((contact) => contact.email !== req.user.email && !to.includes(contact.email)),
    contacts: contacts.filter((contact) => contact.email !== req.user.email),
    signature: {
      ...signatureData(),
      name: req.user.name,
      designation: designationOf(req.user),
      phone: req.user.phone,
      email: req.user.email,
      customHtml: req.user.signatureHtml,
      // The standard signature exactly as the mail carries it, for the preview.
      standardHtml: standardSignatureHtml(req.user),
    },
  });
});

const MAX_SIGNATURE_GZIP = 12000;
// Unpacking stops at this size, so a small upload cannot expand into a huge one.
const MAX_SIGNATURE_UNPACKED = 200000;

function unpackSignature(packed) {
  if (!packed) return '';
  try {
    return gunzipSync(Buffer.from(packed, 'base64'), { maxOutputLength: MAX_SIGNATURE_UNPACKED }).toString('utf8');
  } catch {
    throw badRequest('That signature could not be read. Paste it again.');
  }
}

/* Profile photo */

// A single use signature for one upload straight to ImageKit.
router.get('/photo/upload-auth', (req, res) => {
  if (!env.imagekitEnabled) throw badRequest('Profile photos are not set up on this server yet.');
  res.json({ ...uploadAuth(req.user.id), urlEndpoint: env.IMAGEKIT_URL_ENDPOINT });
});

// Saves the uploaded file as the photo once ImageKit confirms it is ours.
router.post(
  '/photo',
  validate({ body: z.strictObject({ fileId: z.string().trim().min(5).max(64).regex(/^[A-Za-z0-9_-]+$/) }) }),
  async (req, res) => {
    if (!env.imagekitEnabled) throw badRequest('Profile photos are not set up on this server yet.');
    const details = await fileDetails(req.valid.body.fileId);
    if (!isUsableAvatar(details)) {
      if (details?.fileId) await deleteFile(details.fileId);
      throw badRequest('That picture could not be used. Upload a JPG or PNG under 2 MB.');
    }

    const user = await User.findById(req.user.id).select('+avatarFileId');
    const previous = user.avatarFileId;
    user.avatarUrl = details.url;
    user.avatarFileId = details.fileId;
    await user.save();
    if (previous && previous !== details.fileId) await deleteFile(previous);

    res.json({ user });
  },
);

router.delete('/photo', async (req, res) => {
  const user = await User.findById(req.user.id).select('+avatarFileId');
  if (user.avatarFileId && env.imagekitEnabled) await deleteFile(user.avatarFileId);
  user.avatarUrl = '';
  user.avatarFileId = '';
  await user.save();
  res.json({ user });
});

/* Send from your own Gmail, with a Gmail App Password */

// Whether the person's leave mails go from their own Gmail.
router.get('/gmail', async (req, res) => {
  const available = appPasswordAvailable();
  const link = available ? await AppPasswordLink.findOne({ user: req.user.id }) : null;
  res.json({
    available,
    connected: Boolean(link && !link.brokenAt),
    // Without an App Password, whether the app can mail for them at all.
    appCanMail: appCanMail(),
    email: link?.email ?? req.user.email,
    needsReconnect: Boolean(link?.brokenAt),
    lastSentAt: link?.lastSentAt ?? null,
  });
});

// The App Password way: it must sign in to Gmail as the person's own address
// before it is saved. It is never sent back.
router.post(
  '/gmail/app-password',
  appPasswordLimiter,
  validate({ body: z.strictObject({ appPassword: z.string().max(40) }) }),
  async (req, res) => {
    if (!appPasswordAvailable()) throw badRequest('Sending with an App Password is not set up on this server yet.');
    const { appPassword } = req.valid.body;
    if (!looksLikeAppPassword(appPassword)) {
      throw badRequest('An App Password is 16 letters, shown by Google in four groups of four.');
    }

    const check = await checkAppPassword(req.user.email, appPassword);
    if (!check.ok) {
      throw badRequest(
        check.rejected
          ? `Google did not accept that App Password for ${req.user.email}. Make one for this exact Gmail and try again.`
          : 'Could not reach Gmail to check it. Please try again in a minute.',
      );
    }

    await saveAppPassword(req.user.id, req.user.email, appPassword);
    res.json({ connected: true, email: req.user.email });
  },
);

router.delete('/gmail/app-password', async (req, res) => {
  await removeAppPassword(req.user.id);
  res.status(204).end();
});

// Everyone keeps their own name, email, phone, designation and department up
// to date, along with the signature their leave mails end with. A new email
// needs the current password, and the Gmail App Password made for the old
// address is dropped. The employee ID stays with the admin.
router.patch(
  '/profile',
  validate({
    body: z.strictObject({
      name: z.string().trim().min(2, 'Enter your full name').max(80).optional(),
      email: emailSchema.optional(),
      currentPassword: z.string().max(200).optional(),
      phone: phone.optional(),
      designation: z.string().trim().max(80).optional(),
      signatureHtml: z.string().max(100000, 'That signature is too long').optional(),
      // The app sends the signature gzipped and base64 encoded. Pasted HTML is
      // full of style attributes and often over 8 KB, which the hosting
      // firewall blocks in a request body. It is unpacked and cleaned here.
      signatureGzip: z
        .string()
        .max(MAX_SIGNATURE_GZIP, 'That signature is too long. Paste it without large pictures.')
        .regex(/^[A-Za-z0-9+/]*={0,2}$/, 'That signature could not be read.')
        .optional(),
    }),
  }),
  async (req, res) => {
    const { name, email: newEmail, currentPassword, phone: phoneNumber, designation, signatureGzip } = req.valid.body;
    // A manager's or assistant manager's title comes with the role; it is
    // not something to give yourself.
    if (designation !== undefined && req.user.role !== 'admin' && /manager/i.test(designation) && designation !== req.user.designation) {
      throw forbidden('Manager titles are given by the organisation. Ask your manager.');
    }
    if (newEmail !== undefined && newEmail !== req.user.email) {
      const me = await User.findById(req.user._id).select('+passwordHash');
      if (!currentPassword || !(await bcrypt.compare(currentPassword, me.passwordHash ?? ''))) {
        throw badRequest('Enter your current password to change your email.');
      }
      if (await User.exists({ email: newEmail, _id: { $ne: req.user._id } })) throw conflict('Someone already uses that email.');
      req.user.email = newEmail;
      await AppPasswordLink.deleteOne({ user: req.user._id });
    }
    const signatureHtml = signatureGzip !== undefined ? unpackSignature(signatureGzip) : req.valid.body.signatureHtml;
    if (name !== undefined) req.user.name = name;
    if (phoneNumber !== undefined) req.user.phone = phoneNumber;
    if (designation !== undefined) req.user.designation = designation;
    if (signatureHtml !== undefined) {
      const cleaned = cleanSignature(signatureHtml);
      if (cleaned.length > MAX_SIGNATURE_LENGTH) {
        throw badRequest('That signature is too long. Paste it without large pictures.');
      }
      req.user.signatureHtml = cleaned;
    }
    await req.user.save();
    res.json({ user: req.user });
  },
);

export default router;
