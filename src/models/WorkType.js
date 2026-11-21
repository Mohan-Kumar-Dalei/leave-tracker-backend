import mongoose from 'mongoose';

// The kinds of work the team does: Broken RSS, New Integration, Sourcing...
// A team lead gives work of one of these kinds, with as many pieces under it
// as needed (Sourcing: "Sourcing Error Report", "New Integration Request"),
// each with its own target. An assistant manager or manager adds new kinds.
const workTypeSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 60 },
    order: { type: Number, default: 0 },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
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

workTypeSchema.index({ name: 1 }, { unique: true, collation: { locale: 'en', strength: 2 } });

const WorkType = mongoose.models.WorkType ?? mongoose.model('WorkType', workTypeSchema);

export const DEFAULT_WORK_TYPES = ['Broken RSS', 'New Integration', 'Sourcing'];

// The work types, starting with the team's usual three the first time.
export async function workTypes() {
  if ((await WorkType.estimatedDocumentCount()) === 0) {
    await WorkType.insertMany(DEFAULT_WORK_TYPES.map((name, order) => ({ name, order })), { ordered: false }).catch(() => {});
  }
  return WorkType.find({}).sort({ order: 1, name: 1 });
}

export default WorkType;
