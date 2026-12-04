import mongoose from 'mongoose';

const { ObjectId } = mongoose.Schema.Types;

// Someone's running timer in the time tracker: what it is for and when it
// started. One each at most; stopping it turns it into a time log.
const timeTimerSchema = new mongoose.Schema(
  {
    user: { type: ObjectId, ref: 'User', required: true, unique: true },
    project: { type: ObjectId, ref: 'TimeProject', required: true },
    job: { type: ObjectId, ref: 'TimeJob', required: true },
    workItem: { type: String, trim: true, maxlength: 200, default: '' },
    billable: { type: Boolean, default: false },
    description: { type: String, trim: true, maxlength: 1000, default: '' },
    startedAt: { type: Date, required: true },
  },
  {
    timestamps: true,
    toJSON: {
      transform(_doc, ret) {
        ret.id = ret._id.toString();
        delete ret._id;
        delete ret.__v;
        return ret;
      },
    },
  },
);

export default mongoose.model('TimeTimer', timeTimerSchema);
