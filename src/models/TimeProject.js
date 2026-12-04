import mongoose from 'mongoose';

const { ObjectId } = mongoose.Schema.Types;

// A project people log time against in the time tracker (Contify (Internal),
// Sourcing Rule...), like Zoho People's projects. It is for the whole company,
// so both branches can log to the same one; jobs sit under it. An assistant
// manager, a manager or HR adds and archives them.
const timeProjectSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 80 },
    client: { type: String, trim: true, maxlength: 80, default: '' },
    description: { type: String, trim: true, maxlength: 500, default: '' },
    active: { type: Boolean, default: true },
    createdBy: { type: ObjectId, ref: 'User' },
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

// One project of a name, whatever the case.
timeProjectSchema.index({ name: 1 }, { unique: true, collation: { locale: 'en', strength: 2 } });

export default mongoose.model('TimeProject', timeProjectSchema);
