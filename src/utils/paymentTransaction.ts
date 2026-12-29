import mongoose, { ClientSession } from 'mongoose';
import { AppError } from './AppError';

/** Payment writes must be all-or-nothing; MongoDB standalone deployments are not safe for this workflow. */
export async function runPaymentTransaction<T>(work: (session: ClientSession) => Promise<T>): Promise<T> {
  try {
    return await mongoose.connection.transaction(work);
  } catch (error) {
    const e = error as { code?: number; message?: string };
    if (e.code === 20 && /transaction|replica set|mongos/i.test(e.message || '')) {
      throw new AppError('Payments require a transaction-capable MongoDB replica set or sharded cluster. No payment was recorded.', 503);
    }
    throw error;
  }
}
