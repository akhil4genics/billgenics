/** Projects a processed document onto the existing Bill model so dashboards, search and stats keep working unchanged. */
import { Types } from 'mongoose';
import Bill, { EBillStatus, EEntryMethod } from '../../models/Bill';
import type { IReceiptDocument } from '../../models/ReceiptDocument';
import { EExpenseCategory, EXPENSE_TO_BILL_CATEGORY } from '../../shared/types';
import type { Extraction } from './schema';

export function billFieldsFromExtraction(extraction: Extraction, businessExpense: boolean) {
  const category = extraction.category ?? EExpenseCategory.OTHER;
  const totalCents = extraction.totals.totalIncludingGstCents ?? extraction.totals.amountDueCents;
  if (!extraction.merchant.name || !extraction.invoice.issueDate || totalCents === null) {
    throw new Error('Document is missing merchant, date or total and cannot be saved as a bill');
  }

  const address = [extraction.merchant.address, extraction.merchant.suburb, extraction.merchant.state, extraction.merchant.postcode]
    .filter(Boolean)
    .join(', ');

  return {
    // The printed name is kept as-is; merchant matching never rewrites it.
    storeName: extraction.merchant.name,
    storeABN: extraction.merchant.abn ?? undefined,
    storeAddress: address || undefined,
    date: new Date(`${extraction.invoice.issueDate}T00:00:00.000Z`),
    category: EXPENSE_TO_BILL_CATEGORY[category],
    expenseCategory: category,
    items: extraction.items
      .filter((item) => item.description && item.totalCents !== null)
      .map((item) => {
        const quantity = item.quantity && item.quantity > 0 ? item.quantity : 1;
        return {
          name: item.description!,
          quantity,
          unitPrice: (item.unitPriceCents ?? Math.round(item.totalCents! / quantity)) / 100,
          total: item.totalCents! / 100,
          productCode: item.productCode ?? undefined,
          unit: item.unit ?? undefined,
          gstTreatment: item.gstTreatment,
          expenseCategory: item.category ?? undefined,
        };
      }),
    subtotal: (extraction.totals.subtotalExcludingGstCents ?? 0) / 100,
    tax: (extraction.totals.gstCents ?? 0) / 100,
    total: totalCents / 100,
    paymentMethod: extraction.payment.paymentMethod ?? undefined,
    businessExpense,
  };
}

/** Create or update the bill for a document. Safe to call repeatedly and concurrently. */
export async function upsertBillForDocument(
  document: Pick<IReceiptDocument, '_id' | 'userId' | 'businessExpenseConfirmed'>,
  extraction: Extraction
): Promise<Types.ObjectId> {
  const fields = billFieldsFromExtraction(extraction, document.businessExpenseConfirmed);
  const filter = { receiptDocumentId: document._id };
  const update = {
    $set: fields,
    $setOnInsert: { userId: document.userId, entryMethod: EEntryMethod.SCAN, status: EBillStatus.ACTIVE, tags: [], attachments: [] },
  };
  try {
    const bill = await Bill.findOneAndUpdate(filter, update, { upsert: true, new: true });
    return bill!._id as Types.ObjectId;
  } catch (error) {
    // Two workers raced on the unique index: the other one inserted, so update theirs.
    if ((error as { code?: number }).code !== 11000) throw error;
    const bill = await Bill.findOneAndUpdate(filter, { $set: fields }, { new: true });
    return bill!._id as Types.ObjectId;
  }
}
