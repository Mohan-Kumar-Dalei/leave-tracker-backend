import mongoose from 'mongoose';

// The kinds of work a department does: Broken RSS, New Integration, Sourcing...
// Each department has its own; a team lead gives work of one of them, with as
// many pieces under it as needed (Sourcing: "Sourcing Error Report", "New
// Integration Request"), each with its own target. The department's assistant
// manager, or a manager, adds new kinds.
const workTypeSchema = new mongoose.Schema(
  {
    department: { type: String, required: true, trim: true, maxlength: 60 },
    name: { type: String, required: true, trim: true, maxlength: 60 },
    order: { type: Number, default: 0 },
    // What can come of this kind of work (Fixed, Working fine...), offered to
    // the team when they count their day. Leads keep the list.
    outcomes: { type: [{ type: String, trim: true, maxlength: 40 }], default: [] },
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

const SAME = { locale: 'en', strength: 2 };
workTypeSchema.index({ department: 1, name: 1 }, { unique: true, collation: SAME });

const WorkType = mongoose.models.WorkType ?? mongoose.model('WorkType', workTypeSchema);

// The team's usual three, for Content Integration, where they come from.
export const DEFAULT_WORK_TYPES = ['Broken RSS', 'New Integration', 'Sourcing'];
const DEFAULTS_FOR = 'content integration';

// Work types were once one list for the whole company, each name once. That
// list was Content Integration's: it becomes theirs, and the old index that
// let a name be used only once goes, so two departments may both have one.
let ready = null;
function prepared() {
  ready ??= (async () => {
    await WorkType.collection.dropIndex('name_1').catch(() => {});
    await WorkType.updateMany({ department: { $in: [null, ''] } }, { $set: { department: 'Content Integration' } });
  })().catch((error) => {
    ready = null;
    throw error;
  });
  return ready;
}

// A department's work types; Content Integration starts with the usual three.
export async function workTypes(department) {
  await prepared();
  const mine = () => WorkType.find({ department }).collation(SAME).sort({ order: 1, name: 1 });
  const found = await mine();
  if (found.length || department.toLowerCase() !== DEFAULTS_FOR) return found;
  await WorkType.insertMany(
    DEFAULT_WORK_TYPES.map((name, order) => ({ department, name, order })),
    { ordered: false },
  ).catch(() => {});
  return mine();
}

// One of a department's work types by name, in any case.
export async function workTypeNamed(department, name) {
  await workTypes(department);
  return WorkType.findOne({ department, name }).collation(SAME);
}

export default WorkType;
