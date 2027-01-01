/**
 * Provider-independent contract for document extraction. Business logic
 * (pipeline, validation, persistence) depends only on these types, so another
 * model or vendor can be added by implementing DocumentAIProvider.
 */

export type DocumentPart =
  | { type: 'text'; text: string }
  | { type: 'image'; format: 'jpeg' | 'png'; bytes: Uint8Array }
  | { type: 'pdf'; bytes: Uint8Array };

export type PreprocessStrategy = 'image' | 'image_tiled' | 'pdf_text' | 'pdf_native';

export interface DocumentInput {
  parts: DocumentPart[];
  strategy: PreprocessStrategy;
  pageCount: number;
  /** Set for a targeted correction pass after deterministic validation failed. */
  correction?: { previous: unknown; issues: string[] };
  /** Ask for a shorter response (used when retrying a truncated output). */
  compact?: boolean;
  maxOutputTokens?: number;
}

export type StopReason = 'complete' | 'truncated' | 'refused' | 'other';

export interface DocumentExtractionResult {
  /** Parsed JSON from the model, unvalidated. null when nothing parseable came back. */
  raw: unknown | null;
  stopReason: StopReason;
  usage: { inputTokens: number; outputTokens: number };
  provider: string;
  modelId: string;
  promptVersion: string;
  latencyMs: number;
}

export interface DocumentAIProvider {
  readonly name: string;
  readonly modelId: string;
  /** Hard ceiling on output tokens for this model. */
  readonly maxOutputTokens: number;
  extract(input: DocumentInput): Promise<DocumentExtractionResult>;
}

export class ProviderError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly retryable: boolean
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

/** Pull the first JSON object out of free text (handles ```json fences). Returns null if none parses. */
export function parseJsonFromText(text: string): unknown | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const candidate = fenced ? fenced[1] : text;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
}
