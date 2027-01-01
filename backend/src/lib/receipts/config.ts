/**
 * Runtime configuration for the document-processing engine.
 * Everything is env-driven so stages can differ without code changes.
 */

export type ResidencyPolicy = 'au-only' | 'apac';
export type OutputMode = 'tool' | 'json';
export type QueueMode = 'event' | 'inline';

export interface ReceiptConfig {
  enabled: boolean;
  region: string;
  modelId: string;
  temperature: number;
  maxOutputTokens: number;
  outputMode: OutputMode;
  residency: ResidencyPolicy;
  maxFileSizeBytes: number;
  maxPages: number;
  monthlyLimit: number;
  maxCorrectionAttempts: number;
  maxProcessingAttempts: number;
  fallbackEnabled: boolean;
  queueMode: QueueMode;
  documentsBucket: string;
  queueUrl?: string;
}

type Env = Record<string, string | undefined>;

function num(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return value !== undefined && value !== '' && Number.isFinite(n) ? n : fallback;
}

function bool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase());
}

export function getReceiptConfig(env: Env = process.env): ReceiptConfig {
  const offline = env.IS_OFFLINE === 'true';
  const queueUrl = env.RECEIPT_QUEUE_URL?.startsWith('https://') ? env.RECEIPT_QUEUE_URL : undefined;
  return {
    enabled: bool(env.RECEIPT_AI_ENABLED, true),
    region: env.BEDROCK_REGION || 'ap-southeast-2',
    modelId: env.BEDROCK_MODEL_ID || 'amazon.nova-lite-v1:0',
    temperature: num(env.BEDROCK_TEMPERATURE, 0),
    maxOutputTokens: num(env.BEDROCK_MAX_OUTPUT_TOKENS, 4096),
    outputMode: env.BEDROCK_OUTPUT_MODE === 'json' ? 'json' : 'tool',
    residency: env.RECEIPT_DATA_RESIDENCY === 'apac' ? 'apac' : 'au-only',
    maxFileSizeBytes: num(env.RECEIPT_MAX_FILE_SIZE_MB, 10) * 1024 * 1024,
    maxPages: num(env.RECEIPT_MAX_PAGES, 10),
    monthlyLimit: num(env.RECEIPT_MONTHLY_LIMIT, 50),
    maxCorrectionAttempts: num(env.RECEIPT_MAX_CORRECTION_ATTEMPTS, 1),
    maxProcessingAttempts: num(env.RECEIPT_MAX_PROCESSING_ATTEMPTS, 3),
    fallbackEnabled: bool(env.RECEIPT_FALLBACK_ENABLED, false),
    // serverless-offline has no S3 events or SQS: process inline and keep documents
    // under documents/ in the existing development bucket.
    queueMode: !offline && queueUrl && env.RECEIPT_QUEUE_MODE !== 'inline' ? 'event' : 'inline',
    documentsBucket: (offline ? env.S3_BUCKET_NAME : env.DOCUMENTS_BUCKET_NAME || env.S3_BUCKET_NAME) || '',
    queueUrl,
  };
}

/* ─── Data residency ──────────────────────────────────────────────────────
 * A Bedrock model ID with a geography prefix (`apac.`, `us.`, `global.` …) is a
 * cross-region inference profile: the request, including the document, may be
 * processed in any destination region of that profile. A bare model ID is
 * served in the region the client calls.
 */

const AUSTRALIAN_REGIONS = ['ap-southeast-2', 'ap-southeast-4'];
const PROFILE_PREFIX = /^([a-z]{2,6})\.(?=[a-z0-9-]+\.)/; // "apac." in "apac.amazon.nova-lite-v1:0"

export function inferenceProfilePrefix(modelId: string): string | null {
  const match = PROFILE_PREFIX.exec(modelId);
  return match ? match[1] : null;
}

export class ResidencyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ResidencyError';
  }
}

/** Throws unless the configured model/region satisfies the residency policy. Never falls back silently. */
export function assertResidency(config: Pick<ReceiptConfig, 'modelId' | 'region' | 'residency'>): void {
  const prefix = inferenceProfilePrefix(config.modelId);
  const inAustralia = AUSTRALIAN_REGIONS.includes(config.region);

  if (config.residency === 'au-only') {
    if (!inAustralia) {
      throw new ResidencyError(`RECEIPT_DATA_RESIDENCY=au-only requires an Australian Bedrock region, got ${config.region}`);
    }
    if (prefix !== null && prefix !== 'au') {
      throw new ResidencyError(
        `RECEIPT_DATA_RESIDENCY=au-only forbids the "${prefix}." inference profile (${config.modelId}); it can process data outside Australia`
      );
    }
    return;
  }

  // apac: in-region, au. or apac. profiles only — never us./eu./global.
  if (prefix !== null && !['au', 'apac'].includes(prefix)) {
    throw new ResidencyError(`Inference profile "${prefix}." is not permitted; allowed: in-region, au., apac.`);
  }
}

/* ─── Pricing registry ────────────────────────────────────────────────────
 * USD per 1M tokens, keyed by base model ID (profile prefix stripped).
 * Override or extend without a deploy: RECEIPT_PRICING_JSON='{"amazon.nova-lite-v1:0":{"inputPerMTokUsd":0.06,"outputPerMTokUsd":0.24}}'
 * Figures are list prices at the time of writing and must be re-checked against
 * https://aws.amazon.com/bedrock/pricing/ for the deployed region.
 */

export interface ModelPricing {
  inputPerMTokUsd: number;
  outputPerMTokUsd: number;
}

const DEFAULT_PRICING: Record<string, ModelPricing> = {
  'amazon.nova-lite-v1:0': { inputPerMTokUsd: 0.06, outputPerMTokUsd: 0.24 },
  'amazon.nova-micro-v1:0': { inputPerMTokUsd: 0.035, outputPerMTokUsd: 0.14 },
  'amazon.nova-pro-v1:0': { inputPerMTokUsd: 0.8, outputPerMTokUsd: 3.2 },
};

export function baseModelId(modelId: string): string {
  return modelId.replace(PROFILE_PREFIX, '');
}

export function getPricing(modelId: string, env: Env = process.env): ModelPricing | null {
  let registry = DEFAULT_PRICING;
  if (env.RECEIPT_PRICING_JSON) {
    try {
      registry = { ...DEFAULT_PRICING, ...(JSON.parse(env.RECEIPT_PRICING_JSON) as Record<string, ModelPricing>) };
    } catch {
      console.error('RECEIPT_PRICING_JSON is not valid JSON; using built-in pricing');
    }
  }
  return registry[baseModelId(modelId)] ?? null;
}

/** Estimated cost in USD, or null when the model has no pricing entry (never guessed). */
export function estimateCostUsd(
  modelId: string,
  inputTokens: number,
  outputTokens: number,
  env: Env = process.env
): number | null {
  const pricing = getPricing(modelId, env);
  if (!pricing) return null;
  const usd = (inputTokens * pricing.inputPerMTokUsd + outputTokens * pricing.outputPerMTokUsd) / 1_000_000;
  return Math.round(usd * 1e8) / 1e8;
}

/** Usage period key in Australian time, e.g. "2027-01". */
export function usagePeriod(date: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Sydney', year: 'numeric', month: '2-digit' }).formatToParts(date);
  const year = parts.find((p) => p.type === 'year')!.value;
  const month = parts.find((p) => p.type === 'month')!.value;
  return `${year}-${month}`;
}
