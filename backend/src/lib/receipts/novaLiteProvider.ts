/**
 * Amazon Nova Lite via the Bedrock Converse API.
 *
 * Nova Lite has no native structured-output mode, so the JSON contract is
 * enforced with a single forced tool call whose input schema is the extraction
 * schema. The tool is a data sink only: nothing is ever executed from it, and
 * no other tools are offered, so a document cannot steer the model into actions.
 */
import {
  BedrockRuntimeClient,
  ConverseCommand,
  type ContentBlock,
  type ConverseCommandInput,
  type ConverseCommandOutput,
} from '@aws-sdk/client-bedrock-runtime';
import { assertResidency, type ReceiptConfig } from './config';
import { PROMPT_VERSION, SYSTEM_PROMPT, buildUserInstruction } from './prompt';
import {
  ProviderError,
  parseJsonFromText,
  type DocumentAIProvider,
  type DocumentExtractionResult,
  type DocumentInput,
  type StopReason,
} from './provider';
import { MODEL_OUTPUT_SCHEMA } from './schema';

const TOOL_NAME = 'record_extraction';
const NOVA_LITE_MAX_OUTPUT_TOKENS = 10_000;

const RETRYABLE_ERRORS = new Set([
  'ThrottlingException',
  'ServiceUnavailableException',
  'InternalServerException',
  'ModelTimeoutException',
  'ModelNotReadyException',
  'ServiceQuotaExceededException',
  'TimeoutError',
]);

export interface ConverseClient {
  send(command: ConverseCommand): Promise<ConverseCommandOutput>;
}

export type NovaProviderConfig = Pick<
  ReceiptConfig,
  'region' | 'modelId' | 'temperature' | 'maxOutputTokens' | 'outputMode' | 'residency'
>;

export class AmazonNovaLiteProvider implements DocumentAIProvider {
  readonly name = 'amazon-bedrock';
  readonly modelId: string;
  readonly maxOutputTokens = NOVA_LITE_MAX_OUTPUT_TOKENS;
  private client: ConverseClient | undefined;

  constructor(
    private readonly config: NovaProviderConfig,
    client?: ConverseClient
  ) {
    this.modelId = config.modelId;
    this.client = client;
  }

  private getClient(): ConverseClient {
    if (!this.client) {
      // Credentials come from the default chain (the Lambda execution role in AWS).
      this.client = new BedrockRuntimeClient({ region: this.config.region, maxAttempts: 2 });
    }
    return this.client;
  }

  buildRequest(input: DocumentInput, mode: 'tool' | 'json' = this.config.outputMode): ConverseCommandInput {
    const jsonMode = mode === 'json';
    const content: ContentBlock[] = [];
    let page = 0;

    for (const part of input.parts) {
      if (part.type === 'image') {
        content.push({ image: { format: part.format, source: { bytes: part.bytes } } });
      } else if (part.type === 'pdf') {
        // Fixed, neutral name: the Converse API restricts the charset and the
        // uploaded filename is user-controlled text we do not want in the prompt.
        content.push({ document: { format: 'pdf', name: 'document', source: { bytes: part.bytes } } });
      } else {
        page += 1;
        content.push({ text: `<document_text part="${page}">\n${part.text}\n</document_text>` });
      }
    }
    content.push({ text: buildUserInstruction(input, jsonMode ? { jsonSchema: MODEL_OUTPUT_SCHEMA } : {}) });

    return {
      modelId: this.modelId,
      system: [{ text: SYSTEM_PROMPT }],
      messages: [{ role: 'user', content }],
      inferenceConfig: {
        maxTokens: Math.min(input.maxOutputTokens ?? this.config.maxOutputTokens, NOVA_LITE_MAX_OUTPUT_TOKENS),
        temperature: this.config.temperature,
      },
      // Greedy decoding, as AWS recommends for Nova tool calls: fewer malformed tool sequences.
      additionalModelRequestFields: { inferenceConfig: { topK: 1 } },
      ...(jsonMode
        ? {}
        : {
            toolConfig: {
              tools: [
                {
                  toolSpec: {
                    name: TOOL_NAME,
                    description: 'Record the structured extraction of the supplied financial document.',
                    inputSchema: { json: MODEL_OUTPUT_SCHEMA as never },
                  },
                },
              ],
              toolChoice: { tool: { name: TOOL_NAME } },
            },
          }),
    };
  }

  async extract(input: DocumentInput): Promise<DocumentExtractionResult> {
    // Checked on every call so a misconfigured stage fails closed instead of
    // sending a document to a region the policy does not allow.
    try {
      assertResidency(this.config);
    } catch (error) {
      throw new ProviderError((error as Error).message, 'RESIDENCY_POLICY_VIOLATION', false);
    }

    const started = Date.now();
    let response: ConverseCommandOutput;
    try {
      response = await this.getClient().send(new ConverseCommand(this.buildRequest(input)));
    } catch (error) {
      // Nova occasionally emits a malformed tool call (observed live, intermittent even at
      // temperature 0). Asking for plain JSON takes a different decoding path, so try that once.
      const malformedToolCall = (error as { name?: string })?.name === 'ModelErrorException' && this.config.outputMode === 'tool';
      if (!malformedToolCall) throw toProviderError(error);
      try {
        response = await this.getClient().send(new ConverseCommand(this.buildRequest(input, 'json')));
      } catch (second) {
        throw toProviderError(second);
      }
    }

    const blocks = response.output?.message?.content ?? [];
    const toolUse = blocks.find((block) => block.toolUse?.name === TOOL_NAME)?.toolUse;
    let raw: unknown | null = toolUse?.input ?? null;
    if (raw === null) {
      const text = blocks.map((block) => block.text ?? '').join('');
      raw = text ? parseJsonFromText(text) : null;
    }

    return {
      raw,
      stopReason: mapStopReason(response.stopReason),
      usage: {
        inputTokens: response.usage?.inputTokens ?? 0,
        outputTokens: response.usage?.outputTokens ?? 0,
      },
      provider: this.name,
      modelId: this.modelId,
      promptVersion: PROMPT_VERSION,
      latencyMs: Date.now() - started,
    };
  }
}

function mapStopReason(reason: string | undefined): StopReason {
  switch (reason) {
    case 'tool_use':
    case 'end_turn':
    case 'stop_sequence':
      return 'complete';
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return 'truncated';
    case 'content_filtered':
    case 'guardrail_intervened':
      return 'refused';
    default:
      return 'other';
  }
}

function toProviderError(error: unknown): ProviderError {
  const name = (error as { name?: string })?.name ?? 'UnknownError';
  // The SDK message can echo request details; keep only the error class.
  if (RETRYABLE_ERRORS.has(name)) return new ProviderError(`Bedrock transient error: ${name}`, 'AI_TRANSIENT_ERROR', true);
  if (name === 'AccessDeniedException') {
    return new ProviderError('Bedrock access denied: check model access and IAM permissions', 'AI_ACCESS_DENIED', false);
  }
  if (name === 'ResourceNotFoundException') {
    return new ProviderError('Bedrock model or inference profile not found (retired or wrong region?)', 'AI_MODEL_UNAVAILABLE', false);
  }
  if (name === 'ValidationException') {
    return new ProviderError('Bedrock rejected the request (unsupported input or parameters)', 'AI_REQUEST_REJECTED', false);
  }
  return new ProviderError(`Bedrock error: ${name}`, 'AI_ERROR', true);
}
