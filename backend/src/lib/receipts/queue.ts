/** Enqueue a processing job directly (used for reprocessing; first-time uploads arrive via the S3 event). */
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';

let client: SQSClient | null = null;

export async function enqueueDocument(queueUrl: string, documentId: string, force: boolean): Promise<void> {
  client = client ?? new SQSClient({});
  await client.send(new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: JSON.stringify({ documentId, force }) }));
}
