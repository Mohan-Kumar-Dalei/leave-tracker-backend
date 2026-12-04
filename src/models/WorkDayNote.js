import mongoose from 'mongoose';
import { toDayString } from '../utils/dates.js';

const { ObjectId } = mongoose.Schema.Types;

// A person's custom comment on a day of the Work Tracker, for all their work
// that day, written the way the team writes the day's comment:
//   Sourcing Error Report:- 50
//   Fixed :- 38
// Its counts become each piece of work's counts (so they chart in the
// report); any other text is kept as notes, at the end of the day's comment.
const workDayNoteSchema = new mongoose.Schema(
  {
    user: { type: ObjectId, ref: 'User', required: true },
    date: { type: Date, required: true },
    // As written, to edit it again.
    text: { type: String, trim: true, maxlength: 4000, default: '' },
    notes: { type: [{ type: String, trim: true, maxlength: 120 }], default: [] },
    // Counts that name none of the day's work ("Highlighted Sourcing Issues
    // 22" before any work is named): the day's own, in the report's All work.
    counts: {
      type: [{ _id: false, label: { type: String, trim: true, maxlength: 80 }, count: { type: Number, min: 0, max: 100000 } }],
      default: [],
    },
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
