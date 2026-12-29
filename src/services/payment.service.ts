import { FilterQuery } from 'mongoose';
import { paymentRepository } from '../repositories/PaymentRepository';
import { IPayment } from '../models/Payment.model';
import { invoiceService } from './invoice.service';
import { AppError } from '../utils/AppError';
import { roundMoney } from '../utils/invoiceMath';
import { multiWordSearch } from '../utils/escapeRegex';
import { runPaymentTransaction } from '../utils/paymentTransaction';

class PaymentService {
  async create(data: Partial<IPayment> & { invoice: string; amountReceived: number; bankCharges?: number }, actorId: string) {
    const paymentId = data.paymentId?.trim();
    const amount = roundMoney(data.amountReceived);
    const bankCharges = Number(data.bankCharges ?? 0);
    if (!paymentId || !Number.isFinite(data.amountReceived) || amount <= 0 || Math.abs(amount - data.amountReceived) > 1e-8) {
      throw AppError.badRequest('Payment ID and a positive amount with at most three decimal places are required');
    }
    if (!Number.isFinite(bankCharges) || bankCharges < 0 || Math.abs(roundMoney(bankCharges) - bankCharges) > 1e-8 || bankCharges > amount) {
      throw AppError.badRequest('Bank charges must be non-negative, use at most three decimal places, and not exceed amount received');
    }
    const netDeposited = roundMoney(amount - bankCharges);
    // Session reads and both writes are kept in the same transaction. The driver retries
    // transient write conflicts, so concurrent payments see the newly committed balance.
    return runPaymentTransaction(async session => {
      const duplicate = await paymentRepository.findByPaymentId(paymentId, session);
      if (duplicate) throw AppError.conflict('Payment ID already exists; check payment history before retrying');
      const invoice = await invoiceService.applyPayment(data.invoice, amount, session);
      return paymentRepository.createInTransaction({
        ...data,
        paymentId,
        amountReceived: amount,
        invoice: invoice._id,
        customer: invoice.customer,
        bankCharges,
        netDeposited,
        createdBy: actorId as never,
      }, session);
    });
  }
  async list(filters: { invoice?: string; customer?: string; search?: string; paymentMode?: IPayment['paymentMode']; fromDate?: string; toDate?: string }, page = 1, limit = 20) {
    const query: FilterQuery<IPayment> = {};
    if (filters.invoice) query.invoice = filters.invoice as never;
    if (filters.customer) query.customer = filters.customer as never;
    if (filters.paymentMode) query.paymentMode = filters.paymentMode;
    if (filters.search) Object.assign(query, multiWordSearch(filters.search, ['paymentId','referenceId','depositedTo','notes']));
    if (filters.fromDate || filters.toDate) {
      query.paymentDate = {};
      if (filters.fromDate) (query.paymentDate as any).$gte = new Date(filters.fromDate);
      if (filters.toDate) { const end = new Date(filters.toDate); end.setHours(23,59,59,999); (query.paymentDate as any).$lte = end; }
    }
    return paymentRepository.list(query, page, limit);
  }
}
export const paymentService = new PaymentService();
