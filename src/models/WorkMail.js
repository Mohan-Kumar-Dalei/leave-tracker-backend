import mongoose from 'mongoose';
import { toDayString } from '../utils/dates.js';

const { ObjectId } = mongoose.Schema.Types;

// A "work details" mail someone sent from the Mail tab: who it went to, so the next
// one starts from the same people, and whether it went. A second mail for the
// same day answers the first, in the same thread.
const workMailSchema = new mongoose.Schema(
  {
    user: { type: ObjectId, ref: 'User', required: true },
    date: { type: Date, required: true },
    to: { type: [String], default: [] },
    cc: { type: [String], default: [] },
    subject: { type: String, trim: true, maxlength: 150 },
    message: { type: String, trim: true, maxlength: 2000 },
    // The table, when it was changed by hand, so an update starts from it.
    sheet: { type: mongoose.Schema.Types.Mixed },
    // The table as the day's work made it then, to tell if the work changed since.
    made: { type: mongoose.Schema.Types.Mixed },
    messageId: { type: String },
    status: { type: String, enum: ['sending', 'sent', 'failed'], default: 'sending' },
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

workMailSchema.index({ user: 1, createdAt: -1 });

export default mongoose.models.WorkMail ?? mongoose.model('WorkMail', workMailSchema);
