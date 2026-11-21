import mongoose from 'mongoose';
import { toDayString } from '../utils/dates.js';

const { ObjectId } = mongoose.Schema.Types;

// A comment on someone's day in the work tracker, like the comments people
// added to a cell in the Google Sheet (Ctrl+Alt+M): what they worked on and
// how it went ("Total no. of URLs inspected 120, fixed 46..."), and their
// team lead's replies. `user` is whose row it is; `author` wrote it.
const workCommentSchema = new mongoose.Schema(
  {
    user: { type: ObjectId, ref: 'User', required: true },
    date: { type: Date, required: true },
    author: { type: ObjectId, ref: 'User', required: true },
    text: { type: String, required: true, trim: true, maxlength: 4000 },
    // Older: a comment written from the breakdown of one piece of work.
    entry: { type: ObjectId, ref: 'WorkEntry', default: null },
    // The comment written from the day's counts, all pieces of work in one;
    // saving counts again rewrites it.
    fromCounts: { type: Boolean, default: false },
    editedAt: { type: Date },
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

workCommentSchema.index({ user: 1, date: 1, createdAt: 1 });
workCommentSchema.index({ date: 1 });

export default mongoose.models.WorkComment ?? mongoose.model('WorkComment', workCommentSchema);
