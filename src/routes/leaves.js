import { Router } from 'express';
import { z } from 'zod';
import { applyLimiter } from '../middleware/security.js';
import { validate } from '../middleware/validate.js';
import Leave from '../models/Leave.js';
import { leaveDayList } from '../services/leaveDays.js';
import { assessLeave, halfDaysJson } from '../services/leaves.js';
import { cleanAddresses } from '../services/contacts.js';
import {
  applicationDraft,
  applicationMail,
  closingOf,
  leaveBreakdown,
  cancellationMail,
  REASON_PLACEHOLDER,
  reasonFromLetter,
  requestSentence,
} from '../services/leaveMail.js';
import { newMessageId, sendMail } from '../services/mail.js';
import { range } from '../services/mailTemplates.js';
import { broadcastChange, notifyUsers } from '../services/notify.js';
import { canReview, reviewersFor } from '../services/scope.js';
import { parseDay } from '../utils/dates.js';
import { badRequest, conflict, forbidden, notFound } from '../utils/http.js';
import { day, email, idParams, objectId } from '../utils/schemas.js';

const router = Router();

const applyFields = {
  leaveTypeId: objectId,
  from: day,
  to: day,
  session: z.enum(['full', 'first', 'second']).default('full'),
  // Days of the leave taken as half days; the rest are full days.
  halfDays: z
    .array(z.strictObject({ date: day, session: z.enum(['first', 'second']) }))
    .max(200)
    .optional(),
};

const previewSchema = z.strictObject(applyFields);
// The app sends the mail text the employee wrote. A short reason alone still
// works and gets the usual letter around it.
const applySchema = z
  .strictObject({
    ...applyFields,
    reason: z.string().trim().min(3, 'Add a short reason').max(500, 'Keep the reason under 500 characters').optional(),
    subject: z
      .string()
      .trim()
      .min(3, 'Write a subject')
      .max(150, 'Keep the subject under 150 characters')
      .regex(/^[^\r\n]+$/, 'Keep the subject on one line')
      .optional(),
    message: z.string().trim().min(20, 'Write a few lines for your admin').max(4000, 'Keep the mail under 4000 characters').optional(),
    mailTo: z.array(email).min(1, 'Add at least one person in To').max(10, 'Send to at most 10 people').optional(),
    cc: z.array(email).max(15, 'Copy at most 15 people').optional(),
  })
  .refine((body) => body.reason || body.message, { message: 'Write the mail for your admin.', path: ['message'] });

// Every date from the first day to the last, with the weekends and public
// holidays marked, for the apply form's day-by-day list.
router.get('/days', validate({ query: z.object({ from: day, to: day }) }), async (req, res) => {
  const from = parseDay(req.valid.query.from);
  const to = parseDay(req.valid.query.to);
  if (to < from) throw badRequest('The end date cannot be before the start date.');
  if (from.getUTCFullYear() !== to.getUTCFullYear()) throw badRequest('A leave cannot cross into the next year.');
  res.json({ items: await leaveDayList({ from, to }) });
});

router.post('/preview', validate({ body: previewSchema }), async (req, res) => {
  const { days, balance, leaveType, session, halfDays, dayParts } = await assessLeave(req.user, req.valid.body);
  const leave = { ...req.valid.body, session, halfDays: halfDaysJson(halfDays), dayParts, days };
  res.json({
    days,
    tracksBalance: leaveType.tracksBalance,
    // What is left now, and after this request, as the form's balance shows it.
    available: leaveType.tracksBalance ? balance.available : null,
    availableAfter: leaveType.tracksBalance ? balance.available - days : null,
    // The apply form builds the mail from these and swaps the sentence when the dates change.
    sentence: requestSentence(leave, leaveType.name),
    // A longer leave's days, one line each, which the form swaps too.
    breakdown: leaveBreakdown(leave),
    closing: closingOf(leave),
    draft: applicationDraft({ employee: req.user, leave, typeName: leaveType.name }),
  });
});

router.post('/', applyLimiter, validate({ body: applySchema }), async (req, res) => {
  const { body } = req.valid;
  if (body.message?.includes(REASON_PLACEHOLDER)) {
    throw badRequest(`Write your reason in place of ${REASON_PLACEHOLDER}.`);
  }

  const { leaveType, holiday, from, to, days, year, session, halfDays, dayParts } = await assessLeave(req.user, body);

  // The request goes to whoever decides it: the assistant manager for an
  // employee, the manager for the assistant manager, HR for the manager.
  const reviewers = await reviewersFor(req.user);
  const mailTo = reviewers;
  // The employee may change To and CC. Without a choice, the admins get it.
  const chosenTo = body.mailTo ? cleanAddresses(body.mailTo, [req.user.email]) : undefined;
  if (chosenTo && chosenTo.length === 0) throw badRequest('Add at least one person other than you in To.');
  const cc = body.cc ? cleanAddresses(body.cc, [req.user.email, ...(chosenTo ?? mailTo.map((admin) => admin.email))]) : undefined;

  const leave = await Leave.create({
    user: req.user.id,
    leaveType: leaveType.id,
    holiday: holiday?.id,
    from,
    to,
    session,
    halfDays: halfDays.length ? halfDays : undefined,
    days,
    year,
    reason: body.reason ?? reasonFromLetter(body.message),
    subject: body.subject,
    message: body.message,
    mailTo: chosenTo,
    cc,
    mailMessageId: await newMessageId(req.user),
  });

  res.status(201).json({ leave });

  const leaveJson = leave.toJSON();

  await notifyUsers(req.user.hidden ? [] : reviewers.map((admin) => admin.id), {
    kind: 'request',
    title: `${req.user.name} asked for ${days} ${days === 1 ? 'day' : 'days'} of leave`,
    body: `${leaveType.name}, ${range(leaveJson)}`,
    link: '/admin/requests?status=pending',
  });

  broadcastChange();

  sendMail({
    ...applicationMail({
      employee: req.user,
      admins: mailTo,
      leave: { ...leaveJson, dayParts },
      typeName: leaveType.name,
    }),
    messageId: leave.mailMessageId,
  });
});

router.patch('/:id/cancel', validate({ params: idParams }), async (req, res) => {
  const leave = await Leave.findById(req.valid.params.id)
    .select('+mailMessageId')
    .populate('leaveType', 'name')
    .populate('user', 'name email employeeId designation phone role signatureHtml department');

  if (!leave) throw notFound('That leave request was not found.');

  const isOwner = leave.user.id === req.user.id;
  // Someone else's leave can be cancelled by whoever may decide it.
  const isAdmin = !isOwner && (await canReview(req.user, leave.user));
  if (!isOwner && !isAdmin) throw forbidden();

  if (!['pending', 'approved'].includes(leave.status)) {
    throw conflict(`This request is already ${leave.status}.`);
  }

  // Once approved, the leave stands for the employee: only whoever decides it
  // can cancel it (to put a mistake right, say).
  if (leave.status === 'approved' && !isAdmin) {
    throw conflict('This leave is already approved. Please ask your admin if it has to change.');
  }

  const updated = await Leave.findOneAndUpdate(
    { _id: leave.id, status: leave.status },
    { status: 'cancelled', cancelledBy: req.user.id, cancelledAt: new Date() },
    { returnDocument: 'after' },
  );
  if (!updated) throw conflict('This request just changed. Please refresh.');

  res.json({ leave: updated });

  const admins = await reviewersFor(leave.user);
  const adminIds = admins.map((admin) => admin.id);
  const cancelledByAdmin = !isOwner;

  await notifyUsers(cancelledByAdmin ? [leave.user.id] : adminIds.filter((id) => id !== req.user.id), {
    kind: 'cancellation',
    title: cancelledByAdmin ? 'An admin cancelled your leave' : `${leave.user.name} cancelled a leave`,
    body: `${leave.leaveType.name}, ${range(updated.toJSON())}`,
    link: cancelledByAdmin ? '/requests' : '/admin/requests',
  });

  broadcastChange();

  const others = admins.filter((admin) => admin.id !== leave.user.id);
  sendMail(
    cancellationMail({
      employee: leave.user,
      admins: others.length ? others : admins,
      cancelledBy: req.user,
      leave: { ...updated.toJSON(), mailMessageId: leave.mailMessageId },
    }),
  );
});

export default router;
