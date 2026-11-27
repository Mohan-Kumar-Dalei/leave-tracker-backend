import mongoose from 'mongoose';
import { MAX_SIGNATURE_LENGTH } from '../services/signature.js';

const userSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 80 },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true, maxlength: 160 },
    employeeId: { type: String, required: true, unique: true, trim: true, uppercase: true, maxlength: 20 },
    // The owner (the company's HR or CEO) runs the organisation: departments
    // and their admins. It is not part of any department's leave.
    role: { type: String, enum: ['employee', 'admin', 'owner'], default: 'employee', index: true },
    // The person's place, saved so the users collection reads clearly in the
    // database: manager, assistant manager or employee (HR for the owner).
    // Kept in step with the departments by refreshPositions().
    position: {
      type: String,
      enum: ['manager', 'assistantmanager', 'employee', 'hr'],
      default: 'employee',
      index: true,
    },
    department: { type: String, trim: true, maxlength: 60, default: '' },
    designation: { type: String, trim: true, maxlength: 80, default: '' },
    phone: { type: String, trim: true, maxlength: 20, default: '' },
    // A signature the person pasted, already cleaned. Empty means the standard one.
    // The same limit the profile route checks, so a long Gmail signature that
    // passed there is not refused here with a vague error.
    signatureHtml: { type: String, maxlength: MAX_SIGNATURE_LENGTH, default: '' },
    // Profile photo on ImageKit, set only after the API checked the file.
    avatarUrl: { type: String, default: '' },
    avatarFileId: { type: String, default: '', select: false },
    joinedOn: { type: Date },
    isActive: { type: Boolean, default: true, index: true },
    // Everyone who registers is saved here at once: 'pending' until a manager
    // approves them (no password, access off), 'rejected' if turned down.
    // People added by a manager are approved from the start.
    approval: { type: String, enum: ['approved', 'pending', 'rejected'], default: 'approved', index: true },
    // A test account: it works, but is left out of every list others see.
    hidden: { type: Boolean, default: false, index: true },
    // Who this person reports to, for the department tree and "Reporting to".
    reportsTo: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    // Who this person's leave requests go to, when the manager has chosen an
    // assistant manager for them (otherwise their department's AM).
    leaveReportTo: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    // Made a team lead by their manager or assistant manager; others in the
    // department can then report to them.
    teamLead: { type: Boolean, default: false },
    // Where the person's rows sit on the work tracker's team sheet, as the
    // assistant manager arranged them (lowest first; unset ones after).
    sheetOrder: { type: Number, default: null },
    // Works from home, shown as a tag in the department tree.
    workFromHome: { type: Boolean, default: false },

    passwordHash: { type: String, select: false },
    tokenVersion: { type: Number, default: 0, select: false },
    failedLogins: { type: Number, default: 0, select: false },
    lockedUntil: { type: Date, select: false },
    resetTokenHash: { type: String, select: false, index: true, sparse: true },
    resetTokenExpires: { type: Date, select: false },
  },
  {
    timestamps: true,
    toJSON: {
      transform(_doc, ret) {
        ret.id = ret._id.toString();
        delete ret._id;
        delete ret.__v;
        delete ret.passwordHash;
        delete ret.tokenVersion;
        delete ret.failedLogins;
        delete ret.lockedUntil;
        delete ret.resetTokenHash;
        delete ret.resetTokenExpires;
        delete ret.avatarFileId;
        return ret;
      },
    },
  },
);

// The users collection sorted the way people read it: by department, then
// manager, assistant manager and team, then employee ID (CON-001, CON-002...).
userSchema.index({ department: 1, position: 1, employeeId: 1 });

export default mongoose.model('User', userSchema);
