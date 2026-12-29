// Read-only ledger reconciliation. Supply a database READ-ONLY account explicitly.
// No update, delete, index creation, migration, or repair is performed.
import mongoose from 'mongoose';
import { Invoice } from '../models/Invoice.model';
import { Payment } from '../models/Payment.model';
import { roundMoney } from '../utils/invoiceMath';

async function main() {
  const uri = process.env.EMS_AUDIT_MONGODB_URI;
  if (!uri || !process.argv.includes('--read-only')) {
    throw new Error('Supply EMS_AUDIT_MONGODB_URI for a read-only account and --read-only to run this audit.');
  }
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false });
  try {
    const ledgers = await Payment.aggregate<{ _id: mongoose.Types.ObjectId; amount: number; count: number }>([
      { $match: { isDeleted: { $ne: true } } },
      { $group: { _id: '$invoice', amount: { $sum: '$amountReceived' }, count: { $sum: 1 } } },
    ]);
    const ledgerMap = new Map(ledgers.map(row => [row._id.toString(), row]));
    const findings: Record<string, unknown>[] = [];
    let checked = 0;
    for await (const invoice of Invoice.find({}).select('_id invoiceNumber amountPaid balanceDue grandTotal currency status isDeleted').lean().cursor()) {
      checked++;
      const key = invoice._id.toString();
      const ledger = ledgerMap.get(key);
      ledgerMap.delete(key);
      const ledgerAmount = roundMoney(ledger?.amount ?? 0);
      const expectedBalance = roundMoney(Math.max(0, invoice.grandTotal - ledgerAmount));
      const issues: string[] = [];
      if (roundMoney(invoice.amountPaid) !== ledgerAmount) issues.push('paid_amount_differs_from_payment_ledger');
      if (roundMoney(invoice.balanceDue) !== expectedBalance) issues.push('balance_differs_from_payment_ledger');
      if (ledgerAmount > roundMoney(invoice.grandTotal)) issues.push('payment_ledger_exceeds_invoice_total');
      if (ledgerAmount > 0 && (invoice.isDeleted || ['draft','cancelled'].includes(invoice.status))) issues.push('payment_on_deleted_draft_or_cancelled_invoice');
      if (['issued','partially_paid','paid'].includes(invoice.status) && invoice.grandTotal > 0) {
        const expectedStatus = ledgerAmount === 0 ? 'issued' : expectedBalance === 0 ? 'paid' : 'partially_paid';
        if (invoice.status !== expectedStatus) issues.push('status_differs_from_payment_ledger');
      }
      if (issues.length) findings.push({ invoiceId: key, invoiceNumber: invoice.invoiceNumber, currency: invoice.currency, ledgerAmount, recordedPaid: invoice.amountPaid, recordedBalance: invoice.balanceDue, expectedBalance, issues });
    }
    for (const [invoiceId, ledger] of ledgerMap) findings.push({ invoiceId, ledgerAmount: roundMoney(ledger.amount), payments: ledger.count, issues: ['payment_without_invoice'] });
    console.log(JSON.stringify({ checked, discrepancies: findings.length, findings, note: 'Read-only audit; do not repair automatically. Run when payments are idle or on a database snapshot.' }, null, 2));
  } finally { await mongoose.disconnect(); }
}
main().catch(error => { console.error('Payment audit failed:', error instanceof Error ? error.message : 'Unknown error'); process.exitCode = 1; });
