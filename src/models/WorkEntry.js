import mongoose from 'mongoose';
import { toDayString } from '../utils/dates.js';

const { ObjectId } = mongoose.Schema.Types;

// One piece of someone's work on one day, as the old Google Sheet kept it:
// the target a team lead set, what the person says they achieved, and any
// extra (OT). Work differs from person to person, so each entry names the
// work it counts. Someone working from home has one piece of work a day;
// someone in the office may have a few, and the sheet adds them up.
const workEntrySchema = new mongoose.Schema(
  {
    user: { type: ObjectId, ref: 'User', required: true },
    date: { type: Date, required: true },
    task: { type: String, required: true, trim: true, maxlength: 60 },
    target: { type: Number, min: 0, max: 100000, default: 0 },
    // Empty until the person fills it in, so "not filled" differs from "0".
    achieved: { type: Number, min: 0, max: 100000, default: null },
    overtime: { type: Number, min: 0, max: 100000, default: 0 },
    targetBy: { type: ObjectId, ref: 'User' },
    filledBy: { type: ObjectId, ref: 'User' },
  },
  {
    timestamps: true,
    toJSON: {
      transform(_doc, ret) {
        ret.id = ret._id.toString();
        ret.date = toDayString(ret.date);
        delete ret._id;
        delete ret.__v;
        return ret;
      },
    },
  },
);

workEntrySchema.index({ user: 1, date: 1, task: 1 }, { unique: true });
workEntrySchema.index({ date: 1 });

export default mongoose.models.WorkEntry ?? mongoose.model('WorkEntry', workEntrySchema);
