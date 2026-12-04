import mongoose from 'mongoose';
import { toDayString } from '../utils/dates.js';

const { ObjectId } = mongoose.Schema.Types;

// Time someone spent on a job on a day: the project and job, what they worked
// on, billable or not, a note, and how long (minutes). Once it is in a
// timesheet that is waiting or approved (`timesheet` set) it can no longer be
// changed; a rejected timesheet lets its logs go again.
const timeLogSchema = new mongoose.Schema(
  {
    user: { type: ObjectId, ref: 'User', required: true },
    date: { type: Date, required: true },
    project: { type: ObjectId, ref: 'TimeProject', required: true },
    job: { type: ObjectId, ref: 'TimeJob', required: true },
    workItem: { type: String, trim: true, maxlength: 200, default: '' },
    billable: { type: Boolean, default: false },
    description: { type: String, trim: true, maxlength: 1000, default: '' },
    minutes: { type: Number, required: true, min: 1, max: 1440 },
    // When logged with a start and end time (HH:mm, office clock), as Zoho
    // allows; empty when only the hours were given.
    startTime: { type: String, default: '' },
    endTime: { type: String, default: '' },
    // Logged by hand, or by the timer.
    source: { type: String, enum: ['manual', 'timer'], default: 'manual' },
    timesheet: { type: ObjectId, ref: 'Timesheet', default: null, index: true },
  },
  {
    timestamps: true,
    toJSON: {
      transform(_doc, ret) {
        ret.id = ret._id.toString();
        ret.date = toDayString(ret.date);
        ret.timesheet = ret.timesheet ? ret.timesheet.toString() : null;
        delete ret._id;
        delete ret.__v;
        return ret;
      },
    },
  },
);

timeLogSchema.index({ user: 1, date: 1 });
timeLogSchema.index({ date: 1, project: 1 });

export default mongoose.model('TimeLog', timeLogSchema);
