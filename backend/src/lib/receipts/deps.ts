/** Wiring for the pipeline's external dependencies. Tests replace them with in-memory fakes. */
import { getReceiptConfig } from './config';
import { AmazonNovaLiteProvider } from './novaLiteProvider';
import type { PipelineDeps } from './pipeline';
import { S3DocumentStorage } from './storage';

let overrides: Partial<PipelineDeps> | null = null;
let cached: PipelineDeps | null = null;

export function getPipelineDeps(): PipelineDeps {
  if (!cached) {
    const config = getReceiptConfig();
    cached = { config, storage: new S3DocumentStorage(config.documentsBucket), provider: new AmazonNovaLiteProvider(config) };
  }
  return overrides ? { ...cached, ...overrides } : cached;
}

export function setPipelineDepsForTests(deps: Partial<PipelineDeps> | null): void {
  overrides = deps;
  cached = null;
}
