/**
 * SQS consumer for document processing.
 * Messages are either S3 "ObjectCreated" notifications (normal uploads) or
 * `{ documentId }` (reprocess requests from the API).
 */
import type { SQSBatchResponse, SQSEvent, SQSRecord } from 'aws-lambda';
import connectDB from './lib/db';
import { getPipelineDeps } from './lib/receipts/deps';
import { processDocument } from './lib/receipts/pipeline';
import { parseDocumentKey } from './lib/receipts/storage';
import ReceiptDocument from './models/ReceiptDocument';

interface Job {
  documentId: string;
  /** Present for S3 events: the object that triggered processing. */
  key?: string;
  force?: boolean;
}

export function parseJobs(body: string): Job[] {
  let message: unknown;
  try {
    message = JSON.parse(body);
  } catch {
    return [];
  }
  const payload = message as { documentId?: unknown; force?: unknown; Records?: { s3?: { object?: { key?: string } } }[] };

  if (typeof payload.documentId === 'string' && /^[a-f0-9]{24}$/.test(payload.documentId)) {
    return [{ documentId: payload.documentId, force: payload.force === true }];
  }
  const jobs: Job[] = [];
  for (const record of payload.Records ?? []) {
    const rawKey = record.s3?.object?.key;
    if (!rawKey) continue;
    // S3 URL-encodes keys in notifications and uses "+" for spaces.
    const key = decodeURIComponent(rawKey.replace(/\+/g, ' '));
    const parsed = parseDocumentKey(key);
    if (parsed) jobs.push({ documentId: parsed.documentId, key });
  }
  return jobs;
}

async function handleRecord(record: SQSRecord): Promise<boolean> {
  const receiveCount = Number(record.attributes?.ApproximateReceiveCount ?? 1);
  for (const job of parseJobs(record.body)) {
    if (job.key) {
      // Only process an object that is the registered upload for that document.
      const known = await ReceiptDocument.exists({ _id: job.documentId, 'source.key': job.key });
      if (!known) continue;
    }
    const { outcome } = await processDocument(job.documentId, getPipelineDeps(), { receiveCount, force: job.force });
    if (outcome === 'retry') return false;
  }
  return true;
}

export const process = async (event: SQSEvent): Promise<SQSBatchResponse> => {
  await connectDB();
  const batchItemFailures: SQSBatchResponse['batchItemFailures'] = [];
  for (const record of event.Records) {
    try {
      if (!(await handleRecord(record))) batchItemFailures.push({ itemIdentifier: record.messageId });
    } catch (error) {
      // Never log the message body: it can contain object keys tied to a user.
      console.error(JSON.stringify({ event: 'worker_error', messageId: record.messageId, error: (error as Error).name }));
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }
  return { batchItemFailures };
};
