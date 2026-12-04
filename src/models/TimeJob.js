import mongoose from 'mongoose';
import { toDayString } from '../utils/dates.js';

const { ObjectId } = mongoose.Schema.Types;

// A job under a project (Sourcing Rule, Daily Sync Meeting...): what people
// log their hours to. With assignees, only they see it; with none, everyone
// does. Billable is what new logs for it start as.
const timeJobSchema = new mongoose.Schema(
  {
    project: { type: ObjectId, ref: 'TimeProject', required: true, index: true },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    description: { type: String, trim: true, maxlength: 500, default: '' },
    billable: { type: Boolean, default: false },
    assignees: { type: [{ type: ObjectId, ref: 'User' }], default: [] },
    startDate: { type: Date, default: null },
    endDate: { type: Date, default: null },
    // The hours planned for it, for the report (0: not planned).
    estimatedHours: { type: Number, min: 0, max: 100000, default: 0 },
    active: { type: Boolean, default: true },
    createdBy: { type: ObjectId, ref: 'User' },
  },
  {
    timestamps: true,
    toJSON: {
      transform(_doc, ret) {
        ret.id = ret._id.toString();
        ret.project = ret.project?.toString?.() ?? ret.project;
        ret.assignees = (ret.assignees ?? []).map((person) => person.toString());
        ret.startDate = ret.startDate ? toDayString(ret.startDate) : null;
        ret.endDate = ret.endDate ? toDayString(ret.endDate) : null;
        delete ret._id;
        delete ret.__v;
        return ret;
      },
    },
  },
);

// One job of a name in a project, whatever the case.
timeJobSchema.index({ project: 1, name: 1 }, { unique: true, collation: { locale: 'en', strength: 2 } });

export default mongoose.model('TimeJob', timeJobSchema);
