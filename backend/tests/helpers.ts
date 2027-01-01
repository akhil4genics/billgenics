import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import jwt from 'jsonwebtoken';
import User from '../src/models/User';
import { getReceiptConfig, type ReceiptConfig } from '../src/lib/receipts/config';
import { PROMPT_VERSION } from '../src/lib/receipts/prompt';
import type { DocumentAIProvider, DocumentExtractionResult, DocumentInput, StopReason } from '../src/lib/receipts/provider';
import type { DocumentStorage } from '../src/lib/receipts/storage';

let mongo: MongoMemoryServer | null = null;

export async function startDatabase(): Promise<void> {
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  await mongoose.connect(mongo.getUri());
  // Build indexes up front: the unique indexes are part of the behaviour under test.
  await Promise.all(Object.values(mongoose.models).map((model) => model.init()));
}

export async function stopDatabase(): Promise<void> {
  await mongoose.disconnect();
  await mongo?.stop();
}

export async function resetDatabase(): Promise<void> {
  for (const collection of Object.values(mongoose.connection.collections)) await collection.deleteMany({});
  // Every data route re-reads the account (requireActiveAccount), so the test users must exist.
  await User.insertMany(
    [USER_A, USER_B, USER_C].map((id, i) => ({
      _id: id,
      firstName: 'Test',
      lastName: `User ${i + 1}`,
      name: `Test User ${i + 1}`,
      username: `test_user_${i + 1}`,
      email: `${id}@example.test`,
      password: 'not-a-usable-hash',
      activated: true,
      userVerified: true,
    }))
  );
}

export class MemoryStorage implements DocumentStorage {
  files = new Map<string, Buffer>();
  async head(key: string) {
    const file = this.files.get(key);
    return file ? { size: file.length } : null;
  }
  async get(key: string) {
    const file = this.files.get(key);
    if (!file) throw new Error('NoSuchKey');
    return file;
  }
  async delete(key: string) {
    this.files.delete(key);
  }
  async presignUpload(key: string) {
    return `https://storage.test/upload/${key}`;
  }
  async presignDownload(key: string) {
    return `https://storage.test/download/${key}`;
  }
}

type Reply = { raw?: unknown; stopReason?: StopReason; error?: Error; inputTokens?: number; outputTokens?: number };

/** Scripted stand-in for Bedrock: replies are consumed in order, the last one repeats. */
export class MockProvider implements DocumentAIProvider {
  readonly name = 'mock';
  readonly modelId = 'amazon.nova-lite-v1:0';
  readonly maxOutputTokens = 10_000;
  calls: DocumentInput[] = [];
  constructor(private replies: Reply[]) {}

  setReplies(replies: Reply[]) {
    this.replies = replies;
    this.calls = [];
  }

  async extract(input: DocumentInput): Promise<DocumentExtractionResult> {
    this.calls.push(input);
    const reply = this.replies[Math.min(this.calls.length - 1, this.replies.length - 1)];
    if (reply.error) throw reply.error;
    return {
      raw: reply.raw ?? null,
      stopReason: reply.stopReason ?? 'complete',
      usage: { inputTokens: reply.inputTokens ?? 2000, outputTokens: reply.outputTokens ?? 500 },
      provider: this.name,
      modelId: this.modelId,
      promptVersion: PROMPT_VERSION,
      latencyMs: 5,
    };
  }
}

export function testConfig(overrides: Partial<ReceiptConfig> = {}): ReceiptConfig {
  return { ...getReceiptConfig({}), queueMode: 'inline', documentsBucket: 'test-bucket', ...overrides };
}

export const USER_A = '64b000000000000000000001';
export const USER_B = '64b000000000000000000002';
/** A user with no seeded data, for tests that must start from empty. */
export const USER_C = '64b000000000000000000003';

export function tokenFor(userId: string): string {
  return jwt.sign({ id: userId, email: `${userId}@example.test` }, process.env.AUTH_SECRET!);
}
