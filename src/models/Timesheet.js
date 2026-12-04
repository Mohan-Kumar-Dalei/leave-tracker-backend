import mongoose from 'mongoose';
import { toDayString } from '../utils/dates.js';

const { ObjectId } = mongoose.Schema.Types;

// A run of days of someone's time logs sent for approval, like Zoho People's
// timesheets. It goes to whoever decides their leave; approved, its logs are
// locked; rejected (with a note), its logs can be changed and sent again.
const timesheetSchema = new mongoose.Schema(
  {
    user: { type: ObjectId, ref: 'User', required: true, index: true },
    from: { type: Date, required: true },
    to: { type: Date, required: true },
    minutes: { type: Number, default: 0 },
    billableMinutes: { type: Number, default: 0 },
    logCount: { type: Number, default: 0 },
    status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending', index: true },
    reviewedBy: { type: ObjectId, ref: 'User', default: null },
    reviewedAt: { type: Date, default: null },
    note: { type: String, trim: true, maxlength: 500, default: '' },
  },
  {
    timestamps: true,
    toJSON: {
      transform(_doc, ret) {
        ret.id = ret._id.toString();
        ret.from = toDayString(ret.from);
        ret.to = toDayString(ret.to);
        delete ret._id;
        delete ret.__v;
        return ret;
      },
    },
  },
);

export default mongoose.model('Timesheet', timesheetSchema);
