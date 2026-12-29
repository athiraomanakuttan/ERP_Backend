import mongoose, { ClientSession } from 'mongoose';
import { WorkStateLock } from '../models/WorkStateLock.model';
import { AppError } from './AppError';

export const employeeWorkKey = (id: string) => `employee:${id}`;
export const taskWorkKey = (id: string) => `task:${id}`;

/** Serializes mutations for the same employee or task on every API replica.
 * Locks are persistent coordination rows, never held outside the transaction.
 * Create missing rows first so a parallel first use cannot cause an upsert conflict.
 */
export async function runWorkStateTransaction<T>(keys: string[], work: (session: ClientSession) => Promise<T>): Promise<T> {
  const ordered = [...new Set(keys)].sort();
  try {
    for (const key of ordered) {
      try {
        await WorkStateLock.updateOne({ _id: key }, { $setOnInsert: { version: 0 } }, { upsert: true });
      } catch (error) {
        if ((error as { code?: number }).code !== 11000) throw error;
      }
    }
    return await mongoose.connection.transaction(async session => {
      // No Promise.all inside a transaction. Deterministic order reduces contention.
      for (const key of ordered) {
        const result = await WorkStateLock.updateOne({ _id: key }, { $inc: { version: 1 } }, { session });
        if (result.matchedCount !== 1) throw AppError.conflict('Work state changed. Please retry.');
      }
      return work(session);
    });
  } catch (error) {
    const e = error as { code?: number; message?: string };
    if (e.code === 20 && /transaction|replica set|mongos/i.test(e.message || '')) {
      throw new AppError('Attendance and timers require a transaction-capable MongoDB replica set or sharded cluster. No work record changed.', 503);
    }
    if (e.code === 11000) throw AppError.conflict('An active timer or attendance session already exists. Refresh and try again.');
    throw error;
  }
}
