import bcrypt from 'bcryptjs';
import { Router } from 'express';
import { z } from 'zod';
import env from '../config/env.js';
import { validate } from '../middleware/validate.js';
import Department from '../models/Department.js';
import JoinRequest from '../models/JoinRequest.js';
import OrgInvite from '../models/OrgInvite.js';
import User from '../models/User.js';
import {
  arrangeTree,
  canManage,
  createInvite,
  CASE_INSENSITIVE,
  joinCodeOf,
  leadOf,
  memberFilter,
  reportsToFor,
  syncRoles,
} from '../services/departments.js';
import { workTrackerAllowed } from '../services/workTrackerDepartments.js';
import { saveSealedAppPassword } from '../services/appPassword.js';
import { createWithNextId } from '../services/employeeIds.js';
import { approvePendingUser, rejectPendingUser } from '../services/pendingUsers.js';
import { sendMail } from '../services/mail.js';
import { notifyUsers } from '../services/notify.js';
import { approvedMail, inviteMail, inviteUrl, joinLinkMail, joinUrl } from '../services/orgMail.js';
import { peopleIn } from '../services/scope.js';
import { badRequest, conflict, forbidden, notFound } from '../utils/http.js';
import { todayString } from '../utils/dates.js';
import { email, idParams, objectId, phone } from '../utils/schemas.js';

// A department's own page, for whoever runs it: its manager, its assistant
// manager, and the organisation's owner. From here they share the join link,
// approve the people who ask to join and choose the assistant manager.
const router = Router();

const requestParams = z.strictObject({ id: objectId, requestId: objectId });

// A manager runs the company with the other managers, so they may open every
// department's page; an assistant manager only their own.
const isManager = (user) => Department.exists({ manager: user._id });

async function managed(req, id) {
  const department = await Department.findById(id);
  if (!department) throw notFound('That department was not found.');
  if (!canManage(req.user, department) && !(await isManager(req.user))) {
    throw forbidden('Only this department’s manager or assistant manager can do that.');
  }
  return department;
}

// The departments for the person's My department: every department for a
// manager (their own first), only their own for an assistant manager.
router.get('/mine', async (req, res) => {
  const id = req.user._id;
  // Their own department too, for an assistant manager who is not its first AM.
  const mine = req.user.role === 'admin' ? [{ name: req.user.department || env.DEFAULT_DEPARTMENT }] : [];
  const own = await Department.find({ $or: [{ manager: id }, { admins: id }, ...mine] })
    .collation(CASE_INSENSITIVE)
    .sort({ name: 1 });
  const others = (await isManager(req.user))
    ? await Department.find({ _id: { $nin: own.map((department) => department._id) } }).sort({ name: 1 })
    : [];
  res.json({ items: [...own, ...others].map((department) => ({ id: department.id, name: department.name })) });
});

router.get('/:id', validate({ params: idParams }), async (req, res) => {
  const department = await managed(req, req.valid.params.id);
  const [members, requests, code] = await Promise.all([
    User.find({ ...memberFilter, isActive: true, ...peopleIn([department.name]) })
      .collation(CASE_INSENSITIVE)
      .select('name employeeId email designation avatarUrl reportsTo teamLead leaveReportTo role')
      .sort({ name: 1 }),
    JoinRequest.find({ department: department._id, status: 'pending' }).sort({ createdAt: 1 }),
    joinCodeOf(department),
  ]);

  const manager = String(department.manager ?? '');
  const lead = String(leadOf(department) ?? '');
  const canChooseAssistant = req.user.role === 'owner' || String(req.user._id) === manager;
  const invited = await OrgInvite.findOne({
    department: department._id,
    role: 'assistant',
    acceptedAt: { $exists: false },
    expiresAt: { $gt: new Date() },
  });
  // A team lead is someone made one, or anyone others already report to.
  const reportedTo = new Set(members.map((person) => String(person.reportsTo ?? '')));
  res.json({
    department: {
      id: department.id,
      name: department.name,
      location: department.location,
      managerName: department.managerName,
      workTracker: Boolean(department.workTracker),
      // Whether this department may use the work tracker at all.
      workTrackerAllowed: workTrackerAllowed(department.name),
    },
    you: { canChooseAssistant, canInviteAssistant: canChooseAssistant && !lead },
    assistantInvite: invited ? { name: invited.name, email: invited.email } : null,
    joinLink: joinUrl(code),
    members: members.map((person) => ({
      ...person.toJSON(),
      designation: person.designation || env.DEFAULT_DESIGNATION,
      place:
        String(person._id) === manager
          ? 'manager'
          : String(person._id) === lead || person.role === 'admin'
            ? 'assistant'
            : 'member',
      teamLead: Boolean(person.teamLead) || reportedTo.has(person.id),
      reportsTo: person.reportsTo ? String(person.reportsTo) : null,
      leaveReportTo: person.leaveReportTo ? String(person.leaveReportTo) : null,
    })),
    // Who leave can be sent to: every department's assistant manager.
    assistants: await assistantChoices(department),
    requests,
  });
});

// The manager invites their assistant manager by mail; the AM registers with
// the link and becomes the department's admin.
router.post(
  '/:id/assistant-invite',
  validate({
    params: idParams,
    body: z.strictObject({ name: z.string().trim().min(2, 'Write the full name').max(80), email }),
  }),
  async (req, res) => {
    const department = await managed(req, req.valid.params.id);
    if (req.user.role !== 'owner' && String(department.manager ?? '') !== String(req.user._id)) {
      throw forbidden('Only the manager invites the assistant manager.');
    }
    const { name, email: address } = req.valid.body;
    if (await User.exists({ email: address })) throw conflict(`${address} already has an account.`);
    const { invite, token } = await createInvite({
      department,
      role: 'assistant',
      name,
      email: address,
      designation: 'Assistant Manager',
      invitedBy: req.user._id,
    });
    const sent = await sendMail({ to: [address], sender: req.user, ...inviteMail({ invite, department, token, inviter: req.user }) });
    res.status(201).json({ invite: { name, email: address, link: inviteUrl(token), sent } });
  },
);

// Turns the work tracker on or off for the department's people.
router.patch(
  '/:id/work-tracker',
  validate({ params: idParams, body: z.strictObject({ on: z.boolean() }) }),
  async (req, res) => {
    const department = await managed(req, req.valid.params.id);
    if (req.valid.body.on && !workTrackerAllowed(department.name)) {
      throw badRequest('The work tracker is only for Content Integration.');
    }
    department.workTracker = req.valid.body.on;
    await department.save();
    res.json({ workTracker: department.workTracker });
  },
);

// A new join link; the old one stops working.
router.post('/:id/join-link', validate({ params: idParams }), async (req, res) => {
  const department = await managed(req, req.valid.params.id);
  res.json({ joinLink: joinUrl(await joinCodeOf(department, { fresh: true })) });
});

// Mails the join link to the team, from the person sending it.
router.post(
  '/:id/join-link/mail',
  validate({ params: idParams, body: z.strictObject({ emails: z.array(email).min(1, 'Add at least one email').max(50) }) }),
  async (req, res) => {
    const department = await managed(req, req.valid.params.id);
    const code = await joinCodeOf(department);
    const emails = [...new Set(req.valid.body.emails)];
    const results = await Promise.all(
      emails.map((address) => sendMail({ to: [address], sender: req.user, ...joinLinkMail({ department, code, sender: req.user }) })),
    );
    res.json({ sent: results.filter(Boolean).length, failed: results.filter((ok) => !ok).length });
  },
);

async function pendingRequest(department, requestId) {
  const request = await JoinRequest.findOne({ _id: requestId, department: department._id }).select('+passwordHash +appPassword');
  if (!request) throw notFound('That request was not found.');
  if (request.status !== 'pending') throw conflict(`This request is already ${request.status}.`);
  return request;
}

router.post('/:id/requests/:requestId/approve', validate({ params: requestParams }), async (req, res) => {
  const department = await managed(req, req.valid.params.id);
  const request = await pendingRequest(department, req.valid.params.requestId);
  if (await User.exists({ email: request.email, approval: 'approved' })) throw conflict('Someone with that email already has an account.');

  // Their waiting user becomes their account, with the next CON employee ID.
  const user = await approvePendingUser(request, {
    name: request.name,
    phone: request.phone || '',
    designation: request.designation,
    department: department.name,
    role: 'employee',
    reportsTo: reportsToFor(department),
    passwordHash: request.passwordHash,
  });
  // The Gmail App Password from step 1 goes to their account.
  if (request.appPassword) await saveSealedAppPassword(user.id, user.email, request.appPassword);
  request.status = 'approved';
  request.decidedBy = req.user._id;
  request.decidedAt = new Date();
  request.user = user._id;
  request.passwordHash = undefined;
  request.appPassword = undefined;
  await request.save();

  res.json({ person: user });
  sendMail({ to: [user.email], sender: req.user, ...approvedMail({ request, department, approver: req.user }) });
});

router.post('/:id/requests/:requestId/reject', validate({ params: requestParams }), async (req, res) => {
  const department = await managed(req, req.valid.params.id);
  const request = await pendingRequest(department, req.valid.params.requestId);
  await rejectPendingUser(request);
  request.status = 'rejected';
  request.decidedBy = req.user._id;
  request.decidedAt = new Date();
  request.passwordHash = undefined;
  request.appPassword = undefined;
  await request.save();
  res.status(204).end();
});

// Adds an employee to the department straight away, the same way as from
// Organisation: the next employee ID in the CON series, and a starting
// password of first name @ year (e.g. Asha@2026), shown once.
const newPerson = z.strictObject({
  name: z.string().trim().min(2, 'Write the full name').max(80),
  email,
  designation: z.string().trim().max(80).optional(),
  phone: phone.optional(),
});
router.post('/:id/people', validate({ params: idParams, body: newPerson }), async (req, res) => {
  const department = await managed(req, req.valid.params.id);
  const fields = req.valid.body;
  if (await User.exists({ email: fields.email })) throw conflict('Someone already uses that email.');
  const year = todayString(env.TIMEZONE).slice(0, 4);
  const startingPassword = `${fields.name.split(/\s+/)[0]}@${year}`;
  const person = await createWithNextId({
    ...fields,
    department: department.name,
    role: 'employee',
    reportsTo: reportsToFor(department),
    passwordHash: await bcrypt.hash(startingPassword, 12),
  });
  res.status(201).json({ person, startingPassword });
});

// The manager or the assistant manager arranges the team: makes someone a
// team lead (or not), and picks who each person reports to: the assistant
// manager, the manager, or one of the team leads.
const memberParams = z.strictObject({ id: objectId, userId: objectId });

// Every department's assistant manager, with the department, for the
// "Leave goes to" choice.
// Who a person's leave can go to: their own department's assistant managers
// (anyone running it, or with that designation) and its manager. Never an
// AM of another department.
async function assistantChoices(department) {
  const assistants = await User.find({
    ...memberFilter,
    isActive: true,
    ...peopleIn([department.name]),
    _id: { $ne: department.manager ?? null },
    $or: [{ _id: { $in: department.admins ?? [] } }, { role: 'admin' }, { designation: /assistant\s*manager/i }],
  })
    .collation(CASE_INSENSITIVE)
    .select('name')
    .sort({ name: 1 });
  const manager = department.manager ? await User.findOne({ _id: department.manager, isActive: true }).select('name') : null;
  return [
    ...assistants.map((person) => ({ id: person.id, name: person.name, place: 'Assistant Manager' })),
    ...(manager ? [{ id: manager.id, name: manager.name, place: 'Manager' }] : []),
  ];
}
router.patch(
  '/:id/members/:userId',
  validate({
    params: memberParams,
    body: z.strictObject({ teamLead: z.boolean(), reportsTo: objectId.nullable(), leaveReportTo: objectId.nullable() }).partial(),
  }),
  async (req, res) => {
    const department = await managed(req, req.valid.params.id);
    const inDepartment = { ...memberFilter, isActive: true, ...peopleIn([department.name]) };
    const person = await User.findOne({ _id: req.valid.params.userId, ...inDepartment }).collation(CASE_INSENSITIVE);
    if (!person) throw notFound(`That person is not in ${department.name}.`);
    // The manager and every assistant manager (an admin in the department).
    const assistants = await User.find({ ...inDepartment, role: 'admin' }).collation(CASE_INSENSITIVE).select('_id');
    const leaders = [department.manager, leadOf(department), ...assistants.map((one) => one._id)].filter(Boolean).map(String);
    if (leaders.includes(person.id)) throw badRequest('The manager and the assistant manager are already above the team.');
    const { teamLead, reportsTo, leaveReportTo } = req.valid.body;
    // Only the manager chooses which assistant manager gets someone's leave.
    if (leaveReportTo !== undefined) {
      const isManagerHere = String(department.manager ?? '') === String(req.user._id);
      if (!isManagerHere && req.user.role !== 'owner') throw forbidden('Only the manager chooses who gets leave requests.');
      if (leaveReportTo) {
        const choices = (await assistantChoices(department)).map((choice) => choice.id);
        if (!choices.includes(String(leaveReportTo))) throw badRequest(`Pick an assistant manager or the manager of ${department.name}.`);
        if (String(leaveReportTo) === person.id) throw badRequest('Someone cannot approve their own leave.');
      }
      person.leaveReportTo = leaveReportTo ?? null;
    }
    const boss = leadOf(department) ?? department.manager ?? null;

    // The tree stays as it is: someone who already leads a team stays a team
    // lead, and only the manager decides who reports to whom.
    const team = await User.countDocuments({ ...inDepartment, reportsTo: person._id }).collation(CASE_INSENSITIVE);
    if (teamLead !== undefined) {
      if (!teamLead && team > 0) {
        throw conflict(`${person.name} leads ${team} ${team === 1 ? 'person' : 'people'}, so they stay a team lead.`);
      }
      person.teamLead = teamLead;
    }
    if (reportsTo !== undefined) {
      const target = reportsTo ? String(reportsTo) : null;
      if (target === person.id) throw badRequest('Someone cannot report to themselves.');
      if (target && !leaders.includes(target)) {
        const lead = await User.findOne({ _id: target, ...inDepartment }).collation(CASE_INSENSITIVE);
        const leadsSomeone = lead && (lead.teamLead || (await User.exists({ ...inDepartment, reportsTo: lead._id })));
        if (!leadsSomeone) throw badRequest('Pick the assistant manager, the manager or a team lead.');
        if (String(lead.reportsTo ?? '') === person.id) throw badRequest(`${lead.name} reports to ${person.name}.`);
      }
      person.reportsTo = target ?? boss;
    }
    await person.save();
    res.json({ person: { id: person.id, teamLead: person.teamLead, reportsTo: person.reportsTo ? String(person.reportsTo) : null } });
  },
);

// The manager (or the owner) chooses the assistant manager from the team.
// The team then reports to them, as in Content Integration.
router.put(
  '/:id/assistant',
  validate({ params: idParams, body: z.strictObject({ user: objectId.nullable() }) }),
  async (req, res) => {
    const department = await managed(req, req.valid.params.id);
    const isManager = String(department.manager ?? '') === String(req.user._id);
    if (req.user.role !== 'owner' && !isManager) throw forbidden('Only the manager can choose the assistant manager.');

    const chosen = req.valid.body.user;
    if (chosen) {
      const person = await User.findOne({ _id: chosen, ...memberFilter, isActive: true, ...peopleIn([department.name]) }).collation(
        CASE_INSENSITIVE,
      );
      if (!person) throw badRequest(`Pick someone in ${department.name}.`);
      if (String(person._id) === String(department.manager)) throw badRequest('The manager cannot also be the assistant manager.');
      if (!person.designation) {
        person.designation = 'Assistant Manager';
        await person.save();
      }
    }
    // A department can have more than one assistant manager: choosing one
    // adds them beside any already there (the first stays the default for
    // leave), it does not replace them.
    if (chosen && !department.admins.some((admin) => String(admin) === String(chosen))) {
      department.admins = [...department.admins, chosen];
    }
    await department.save();
    await syncRoles([chosen]);
    await arrangeTree(department);
    res.json({ ok: true });

    if (chosen) {
      await notifyUsers([chosen], {
        kind: 'request',
        title: `You are now the assistant manager of ${department.name}`,
        body: 'You can approve people who ask to join the department.',
        link: `/departments/${department.id}`,
      });
    }
  },
);

export default router;
