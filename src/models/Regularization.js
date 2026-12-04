import mongoose from 'mongoose';
import { toDayString } from '../utils/dates.js';

const { ObjectId } = mongoose.Schema.Types;

// A request to put a day's attendance right (a missed check-in or
// check-out), like Zoho People's attendance regularization: the day, the
// check-in and check-out times it should have, and why. Whoever decides the
// person's leave approves it; approved, the day takes these times. Each
// person may send a few a month (REGULARIZATION_LIMIT; waiting and approved
// ones count).
const regularizationSchema = new mongoose.Schema(
  {
    user: { type: ObjectId, ref: 'User', required: true, index: true },
    date: { type: Date, required: true },
    month: { type: String, required: true }, // YYYY-MM of the day, for the limit
    checkIn: { type: String, required: true }, // HH:mm, office time
    checkOut: { type: String, required: true },
    reason: { type: String, required: true, trim: true, maxlength: 500 },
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
        ret.date = toDayString(ret.date);
        delete ret._id;
        delete ret.__v;
        return ret;
      },
    },
  },
);

regularizationSchema.index({ user: 1, month: 1, status: 1 });

export default mongoose.model('Regularization', regularizationSchema);
