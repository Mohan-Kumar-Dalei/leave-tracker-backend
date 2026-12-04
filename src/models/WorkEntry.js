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
    // The kind of work (a work type: Sourcing...) and the piece of it
    // ("Sourcing Error Report"); without a piece, task is the kind's name.
    category: { type: String, trim: true, maxlength: 60, default: '' },
    task: { type: String, required: true, trim: true, maxlength: 60 },
    target: { type: Number, min: 0, max: 100000, default: 0 },
    // Empty until the person fills it in, so "not filled" differs from "0".
    achieved: { type: Number, min: 0, max: 100000, default: null },
    overtime: { type: Number, min: 0, max: 100000, default: 0 },
    targetBy: { type: ObjectId, ref: 'User' },
    filledBy: { type: ObjectId, ref: 'User' },
    // Where the work is done, as the lead set it: a Google Sheet or a page of
    // the Contify admin, by name, and its link.
    sourceName: { type: String, trim: true, maxlength: 80, default: '' },
    sourceUrl: { type: String, trim: true, maxlength: 500, default: '' },
    // What came of it, as the person counts it ("Fixed 46", "Working fine
    // 22"...). It is also written as their comment on the day.
    breakdown: {
      type: [{ _id: false, label: { type: String, trim: true, maxlength: 40 }, count: { type: Number, min: 0, max: 100000 } }],
      default: [],
    },
    // Custom comments the person adds beside the counts (typed comma
    // separated: "Site down, Feed moved"). They go into the day's comment
    // too, and into the report.
    notes: { type: [{ type: String, trim: true, maxlength: 60 }], default: [] },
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
