import mongoose from 'mongoose';
import { toDayString } from '../utils/dates.js';

const { ObjectId } = mongoose.Schema.Types;

// Someone's check-ins and check-outs on a day, as Zoho People keeps them:
// each time they checked in, and out (null while they are still in). The
// day's hours run from the first check-in to the last check-out. A day put
// right by an approved regularization has those times instead.
const attendanceDaySchema = new mongoose.Schema(
  {
    user: { type: ObjectId, ref: 'User', required: true },
    date: { type: Date, required: true },
    sessions: {
      type: [
        {
          _id: false,
          in: { type: Date, required: true },
          out: { type: Date, default: null },
          source: { type: String, enum: ['web', 'regularization'], default: 'web' },
        },
      ],
      default: [],
    },
    regularized: { type: Boolean, default: false },
  },
  {
    timestamps: true,
    toJSON: {
      transform(_doc, ret) {
        ret.id = ret._id.toString();
        ret.user = ret.user?.toString?.() ?? ret.user;
        ret.date = toDayString(ret.date);
        ret.sessions = (ret.sessions ?? []).map((session) => ({
          in: session.in.toISOString(),
          out: session.out ? session.out.toISOString() : null,
          source: session.source,
        }));
        delete ret._id;
        delete ret.__v;
        return ret;
      },
    },
  },
);

attendanceDaySchema.index({ user: 1, date: 1 }, { unique: true });
attendanceDaySchema.index({ date: 1 });

export default mongoose.model('AttendanceDay', attendanceDaySchema);
