import { Schema, model } from 'mongoose';

// A tiny coordination collection. Updating the same key inside a transaction
// serializes otherwise independent attendance/task documents across API instances.
const schema = new Schema<{ _id: string; version: number }>({
  _id: { type: String, required: true },
  version: { type: Number, default: 0 },
}, { versionKey: false, timestamps: false });
export const WorkStateLock = model('WorkStateLock', schema);
