import mongoose from 'mongoose';
import { toDayString } from '../utils/dates.js';

const { ObjectId } = mongoose.Schema.Types;

// A person's custom comment on a day of the Work Tracker, for all their work
// that day: short points typed comma separated ("Site down, Feed moved").
// It ends the day's one comment, after the counts, and shows in the report.
const workDayNoteSchema = new mongoose.Schema(
  {
    user: { type: ObjectId, ref: 'User', required: true },
    date: { type: Date, required: true },
    notes: { type: [{ type: String, trim: true, maxlength: 80 }], default: [] },
    updatedBy: { type: ObjectId, ref: 'User' },
  },
  {
    timestamps: true,
    toJSON: {
      transform(_doc, ret) {
        ret.id = ret._id.toString();
        ret.user = ret.user?.toString?.() ?? ret.user;
        ret.date = toDayString(ret.date);
        delete ret._id;
        delete ret.__v;
        return ret;
      },
    },
  },
);

workDayNoteSchema.index({ user: 1, date: 1 }, { unique: true });

export default mongoose.model('WorkDayNote', workDayNoteSchema);
