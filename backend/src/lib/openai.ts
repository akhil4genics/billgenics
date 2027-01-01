import { EBillCategory } from '../models/Bill';

interface ParsedReceipt {
  storeName: string;
  storeABN?: string;
  storeAddress?: string;
  date: string;
  category: EBillCategory;
  items: { name: string; quantity: number; unitPrice: number; total: number }[];
  subtotal: number;
  tax: number;
  total: number;
  paymentMethod?: string;
}

export class NotAReceiptError extends Error {
  constructor(reason?: string) {
    super(reason || 'The uploaded image does not appear to be a receipt.');
    this.name = 'NotAReceiptError';
  }
}

const NULLABLE_STRING = { type: ['string', 'null'] };

// Strict JSON schema: OpenAI guarantees the reply matches it, so no free-text
// JSON extraction is needed. Strict mode requires every property to be listed in
// `required` and `additionalProperties: false`; optional values are nullable.
const RECEIPT_RESPONSE_FORMAT = {
  type: 'json_schema',
  json_schema: {
    name: 'receipt_scan',
    strict: true,
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['isReceipt', 'reason', 'receipt'],
      properties: {
        isReceipt: { type: 'boolean' },
        reason: {
          ...NULLABLE_STRING,
          description: 'When isReceipt is false: one short sentence on what the image actually shows. Otherwise null.',
        },
        receipt: {
          description: 'The extracted receipt, or null when isReceipt is false.',
          anyOf: [
            { type: 'null' },
            {
              type: 'object',
              additionalProperties: false,
              required: [
                'storeName', 'storeABN', 'storeAddress', 'date', 'category',
                'items', 'subtotal', 'tax', 'total', 'paymentMethod',
              ],
              properties: {
                storeName: { type: 'string' },
                storeABN: NULLABLE_STRING,
                storeAddress: NULLABLE_STRING,
                date: { type: 'string', description: 'Purchase date as YYYY-MM-DD' },
                category: { type: 'string', enum: Object.values(EBillCategory) },
                items: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['name', 'quantity', 'unitPrice', 'total'],
                    properties: {
                      name: { type: 'string' },
                      quantity: { type: 'number' },
                      unitPrice: { type: 'number' },
                      total: { type: 'number' },
                    },
                  },
                },
                subtotal: { type: 'number' },
                tax: { type: 'number' },
                total: { type: 'number' },
                paymentMethod: NULLABLE_STRING,
              },
            },
          ],
        },
      },
    },
  },
};

type Nullable<T> = { [K in keyof T]-?: T[K] | null };

interface ScanResponse {
  isReceipt: boolean;
  reason: string | null;
  receipt: Nullable<ParsedReceipt> | null;
}

export async function parseReceiptImage(imageUrl: string): Promise<ParsedReceipt> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error('OPENAI_API_KEY is not configured');
  }

  const response = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: 'gpt-4.1-mini',
      messages: [
        {
          role: 'system',
          content: `You are a receipt parser. Your first job is to determine whether the image is a purchase receipt or invoice (a printed/photographed proof of purchase from a store, restaurant, utility, transport provider, etc., showing line items and/or a total). Selfies, screenshots of unrelated UI, photos of people, landscapes, memes, business cards, hand-written notes without totals, or any non-receipt content must be rejected.

If the image is NOT a receipt, set isReceipt to false, give a one-sentence reason, and set receipt to null.

If the image IS a receipt, set isReceipt to true, reason to null, and fill in receipt. Use null for storeABN, storeAddress or paymentMethod when they are not shown. Use your best judgment to categorize the receipt. If you cannot determine a value, use reasonable defaults. If you cannot read certain items clearly, do your best to approximate. Do NOT fabricate a receipt from a non-receipt image — when in doubt, set isReceipt to false.`,
        },
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: 'Decide whether this image is a receipt. If yes, extract structured data; if not, return the rejection JSON.',
            },
            {
              type: 'image_url',
              image_url: {
                url: imageUrl,
              },
            },
          ],
        },
      ],
      response_format: RECEIPT_RESPONSE_FORMAT,
      max_tokens: 4000,
      temperature: 0.1,
    }),
  });

  if (!response.ok) {
    const error = await response.text();
    throw new Error(`OpenAI API error: ${response.status} - ${error}`);
  }

  const data = (await response.json()) as {
    choices?: {
      finish_reason?: string;
      message?: { content?: string | null; refusal?: string | null };
    }[];
  };
  const choice = data.choices?.[0];

  // The model declined to look at the image (safety refusal) — treat as not a receipt
  if (choice?.message?.refusal) {
    throw new NotAReceiptError();
  }

  // The schema guarantee only holds for complete responses
  if (choice?.finish_reason === 'length') {
    throw new Error('OpenAI response was truncated before the receipt was fully parsed');
  }

  const content = choice?.message?.content;
  if (!content) {
    throw new Error('No response from OpenAI');
  }

  const result = JSON.parse(content) as ScanResponse;

  if (!result.isReceipt || !result.receipt) {
    throw new NotAReceiptError(result.reason || undefined);
  }

  const { receipt } = result;

  return {
    storeName: receipt.storeName ?? '',
    storeABN: receipt.storeABN ?? undefined,
    storeAddress: receipt.storeAddress ?? undefined,
    date: receipt.date ?? '',
    category: receipt.category ?? EBillCategory.OTHER,
    // Drop refund / negative-priced lines so they don't pollute the user's bill
    items: (receipt.items ?? []).filter((item) => item.unitPrice >= 0 && item.total >= 0),
    subtotal: receipt.subtotal ?? 0,
    tax: receipt.tax ?? 0,
    total: receipt.total ?? 0,
    paymentMethod: receipt.paymentMethod ?? undefined,
  };
}
