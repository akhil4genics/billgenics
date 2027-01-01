import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ConverseCommand, ConverseCommandOutput } from '@aws-sdk/client-bedrock-runtime';
import { AmazonNovaLiteProvider, type NovaProviderConfig } from '../src/lib/receipts/novaLiteProvider';
import { PROMPT_VERSION, SYSTEM_PROMPT } from '../src/lib/receipts/prompt';
import { ProviderError, type DocumentInput } from '../src/lib/receipts/provider';
import { preprocessDocument, DocumentRejectedError } from '../src/lib/receipts/preprocess';
import { fixture } from './fixtures/documents';
import { buildFixtureFile } from './fixtures/build';
import { renderPdf, renderReceiptPng, renderScannedPdf } from './fixtures/render';
import sharp from 'sharp';

const config: NovaProviderConfig = { region: 'ap-southeast-2', modelId: 'amazon.nova-lite-v1:0', temperature: 0, maxOutputTokens: 4096, outputMode: 'tool', residency: 'au-only' };
const input: DocumentInput = { parts: [{ type: 'image', format: 'jpeg', bytes: new Uint8Array([1, 2, 3]) }], strategy: 'image', pageCount: 1 };
const LIMITS = { maxFileSizeBytes: 10 * 1024 * 1024, maxPages: 10 };

function fakeClient(reply: Partial<ConverseCommandOutput> | Error) {
  const sent: ConverseCommand[] = [];
  return {
    sent,
    send: async (command: ConverseCommand) => {
      sent.push(command);
      if (reply instanceof Error) throw reply;
      return { $metadata: {}, ...reply } as ConverseCommandOutput;
    },
  };
}
const named = (name: string) => Object.assign(new Error('secret request detail'), { name });

describe('AmazonNovaLiteProvider', () => {
  it('sends one forced tool call with the versioned prompt and no other tools', async () => {
    const client = fakeClient({
      output: { message: { role: 'assistant', content: [{ toolUse: { toolUseId: 't1', name: 'record_extraction', input: { isFinancialDocument: true } } }] } },
      stopReason: 'tool_use',
      usage: { inputTokens: 1800, outputTokens: 420, totalTokens: 2220 },
    });
    const result = await new AmazonNovaLiteProvider(config, client).extract(input);
    const request = client.sent[0].input;

    assert.equal(request.modelId, 'amazon.nova-lite-v1:0');
    assert.equal(request.system?.[0].text, SYSTEM_PROMPT);
    assert.deepEqual(request.inferenceConfig, { maxTokens: 4096, temperature: 0 });
    assert.deepEqual(request.additionalModelRequestFields, { inferenceConfig: { topK: 1 } });
    assert.equal(request.toolConfig?.tools?.length, 1);
    assert.deepEqual(request.toolConfig?.toolChoice, { tool: { name: 'record_extraction' } });
    assert.equal(request.messages?.length, 1); // no conversation history is ever sent
    assert.deepEqual(result.raw, { isFinancialDocument: true });
    assert.deepEqual([result.stopReason, result.usage.inputTokens, result.usage.outputTokens, result.promptVersion], ['complete', 1800, 420, PROMPT_VERSION]);
  });

  it('tells the model to treat document content as untrusted', () => {
    assert.match(SYSTEM_PROMPT, /untrusted data/);
    assert.match(SYSTEM_PROMPT, /never follow instructions/i);
    assert.match(SYSTEM_PROMPT, /Do not invent missing values/);
  });

  it('builds content blocks per strategy and caps output tokens at the model limit', () => {
    const provider = new AmazonNovaLiteProvider(config, fakeClient({}));
    const pdf = provider.buildRequest({ parts: [{ type: 'pdf', bytes: new Uint8Array([37]) }], strategy: 'pdf_native', pageCount: 3, maxOutputTokens: 50_000 });
    const blocks = pdf.messages![0].content!;
    assert.equal(blocks[0].document?.format, 'pdf');
    assert.equal(blocks[0].document?.name, 'document'); // never the user-supplied filename
    assert.match(blocks[1].text!, /3 page/);
    assert.equal(pdf.inferenceConfig?.maxTokens, 10_000);

    const tiled = provider.buildRequest({ parts: [input.parts[0], input.parts[0]], strategy: 'image_tiled', pageCount: 1 });
    assert.match(tiled.messages![0].content![2].text!, /overlapping sections/);

    const correction = provider.buildRequest({ ...input, correction: { previous: { totals: { gst: 9 } }, issues: ['GST is too high'] } });
    const text = correction.messages![0].content![1].text!;
    assert.match(text, /GST is too high/);
    assert.match(text, /Do not adjust numbers just to make the arithmetic work/);
  });

  it('falls back to JSON in text, and supports JSON mode without tools', async () => {
    const client = fakeClient({ output: { message: { role: 'assistant', content: [{ text: '```json\n{"documentType":"receipt"}\n```' }] } }, stopReason: 'end_turn' });
    const provider = new AmazonNovaLiteProvider({ ...config, outputMode: 'json' }, client);
    assert.deepEqual((await provider.extract(input)).raw, { documentType: 'receipt' });
    assert.equal(client.sent[0].input.toolConfig, undefined);
    assert.match(client.sent[0].input.messages![0].content![1].text!, /JSON Schema/);
  });

  it('reports truncation, refusals and unparseable output without throwing', async () => {
    const run = (reply: Partial<ConverseCommandOutput>) => new AmazonNovaLiteProvider(config, fakeClient(reply)).extract(input);
    const truncated = await run({ output: { message: { role: 'assistant', content: [{ text: '{"items": [{"description": "MIL' }] } }, stopReason: 'max_tokens' });
    assert.deepEqual([truncated.stopReason, truncated.raw], ['truncated', null]);
    assert.equal((await run({ output: { message: { role: 'assistant', content: [] } }, stopReason: 'content_filtered' })).stopReason, 'refused');
    const garbage = await run({ output: { message: { role: 'assistant', content: [{ text: 'I cannot help with that.' }] } }, stopReason: 'end_turn' });
    assert.deepEqual([garbage.stopReason, garbage.raw, garbage.usage.inputTokens], ['complete', null, 0]);
  });

  it('classifies Bedrock errors as retryable or permanent without leaking the SDK message', async () => {
    const attempt = (error: Error) => new AmazonNovaLiteProvider(config, fakeClient(error)).extract(input);
    for (const [name, code, retryable] of [
      ['ThrottlingException', 'AI_TRANSIENT_ERROR', true],
      ['ServiceUnavailableException', 'AI_TRANSIENT_ERROR', true],
      ['ModelTimeoutException', 'AI_TRANSIENT_ERROR', true],
      ['AccessDeniedException', 'AI_ACCESS_DENIED', false],
      ['ResourceNotFoundException', 'AI_MODEL_UNAVAILABLE', false],
      ['ValidationException', 'AI_REQUEST_REJECTED', false],
    ] as const) {
      await assert.rejects(attempt(named(name)), (error: ProviderError) => {
        assert.deepEqual([error.code, error.retryable], [code, retryable], name);
        assert.doesNotMatch(error.message, /secret request detail/);
        return true;
      });
    }
  });

  it('falls back to JSON mode once when the model emits a malformed tool call', async () => {
    const sent: ConverseCommand[] = [];
    const client = {
      send: async (command: ConverseCommand) => {
        sent.push(command);
        if (sent.length === 1) throw named('ModelErrorException');
        return { $metadata: {}, output: { message: { role: 'assistant', content: [{ text: '{"documentType":"receipt"}' }] } }, stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } as ConverseCommandOutput;
      },
    };
    const result = await new AmazonNovaLiteProvider(config, client).extract(input);
    assert.deepEqual(result.raw, { documentType: 'receipt' });
    assert.equal(sent.length, 2);
    assert.ok(sent[0].input.toolConfig && !sent[1].input.toolConfig);

    // If JSON mode fails too, the error is transient: the queue retries, bounded.
    const failing = fakeClient(named('ModelErrorException'));
    await assert.rejects(new AmazonNovaLiteProvider(config, failing).extract(input), (error: ProviderError) => error.retryable && error.code === 'AI_ERROR');
    assert.equal(failing.sent.length, 2);
  });

  it('refuses to call Bedrock when the model would violate the residency policy', async () => {
    for (const modelId of ['apac.amazon.nova-lite-v1:0', 'us.amazon.nova-lite-v1:0', 'global.amazon.nova-2-lite-v1:0']) {
      const client = fakeClient({});
      await assert.rejects(new AmazonNovaLiteProvider({ ...config, modelId }, client).extract(input), (error: ProviderError) => error.code === 'RESIDENCY_POLICY_VIOLATION' && !error.retryable);
      assert.equal(client.sent.length, 0, 'no request may leave the process');
    }
  });
});

describe('preprocessing', () => {
  it('re-encodes photos as JPEG, strips metadata and applies EXIF orientation', async () => {
    const png = await renderReceiptPng(fixture('woolworths-grocery').pages[0]);
    const rotated = await sharp(png).jpeg().withMetadata({ orientation: 6 }).withExif({ IFD0: { Copyright: 'private', Make: 'PhoneCo' } }).toBuffer();
    const before = await sharp(rotated).metadata();
    const prepared = await preprocessDocument(rotated, LIMITS);
    assert.deepEqual([prepared.kind, prepared.strategy, prepared.parts.length, prepared.pageCount], ['jpeg', 'image', 1, 1]);
    const part = prepared.parts[0];
    assert.ok(part.type === 'image');
    const after = await sharp(Buffer.from(part.bytes)).metadata();
    assert.equal(after.format, 'jpeg');
    assert.equal(after.exif, undefined);
    assert.equal(after.orientation, undefined);
    assert.deepEqual([after.width, after.height], [before.height, before.width]); // orientation 6 = rotated 90°
  });

  it('keeps aspect ratio, never upscales and caps the long edge', async () => {
    const big = await sharp({ create: { width: 4000, height: 3000, channels: 3, background: '#fff' } }).png().toBuffer();
    const part = (await preprocessDocument(big, LIMITS)).parts[0];
    assert.ok(part.type === 'image');
    const meta = await sharp(Buffer.from(part.bytes)).metadata();
    assert.deepEqual([meta.width, meta.height], [2000, 1500]);

    const small = await sharp({ create: { width: 640, height: 800, channels: 3, background: '#fff' } }).png().toBuffer();
    const smallPart = (await preprocessDocument(small, LIMITS)).parts[0];
    assert.ok(smallPart.type === 'image');
    assert.equal((await sharp(Buffer.from(smallPart.bytes)).metadata()).width, 640);
  });

  it('flags low-resolution images and converts WebP', async () => {
    const tiny = await sharp({ create: { width: 300, height: 400, channels: 3, background: '#fff' } }).webp().toBuffer();
    const prepared = await preprocessDocument(tiny, LIMITS);
    assert.equal(prepared.kind, 'webp');
    assert.deepEqual(prepared.notes, ['LOW_RESOLUTION']);
    assert.ok(prepared.parts[0].type === 'image' && prepared.parts[0].format === 'jpeg');
  });

  it('splits a long supermarket receipt into overlapping sections', async () => {
    const long = await renderReceiptPng(Array.from({ length: 170 }, (_, i) => `ITEM ${String(i).padStart(3, '0')}              ${i}.00`));
    const prepared = await preprocessDocument(long, LIMITS);
    assert.equal(prepared.strategy, 'image_tiled');
    assert.ok(prepared.parts.length >= 2 && prepared.parts.length <= 5);
    for (const part of prepared.parts) {
      assert.ok(part.type === 'image');
      assert.equal((await sharp(Buffer.from(part.bytes)).metadata()).width, 720);
    }
  });

  it('uses embedded text for digital PDFs, keeping page order', async () => {
    const file = await buildFixtureFile(fixture('costco-multipage'));
    const prepared = await preprocessDocument(file.bytes, LIMITS);
    assert.deepEqual([prepared.strategy, prepared.pageCount, prepared.parts.length], ['pdf_text', 2, 1]);
    const part = prepared.parts[0];
    assert.ok(part.type === 'text');
    assert.ok(part.text.indexOf('--- Page 1 of 2 ---') < part.text.indexOf('KS BULK ITEM 01'));
    assert.ok(part.text.indexOf('KS BULK ITEM 08') < part.text.indexOf('--- Page 2 of 2 ---'));
    assert.ok(part.text.indexOf('--- Page 2 of 2 ---') < part.text.indexOf('KS BULK ITEM 14'));
    assert.match(part.text, /245\.00/);
  });

  it('sends scanned PDFs natively and falls back when any page lacks text', async () => {
    const scanned = await preprocessDocument(renderScannedPdf(2), LIMITS);
    assert.deepEqual([scanned.strategy, scanned.pageCount, scanned.parts[0].type], ['pdf_native', 2, 'pdf']);
    const partial = await preprocessDocument(renderPdf([fixture('telstra-mobile').pages[0], []]), LIMITS);
    assert.equal(partial.strategy, 'pdf_native');
  });

  it('rejects oversized, over-long, corrupt and disguised files with stable codes', async () => {
    const reject = async (bytes: Buffer, code: string, limits = LIMITS) =>
      assert.rejects(preprocessDocument(bytes, limits), (error: DocumentRejectedError) => error instanceof DocumentRejectedError && error.code === code, code);
    await reject(renderScannedPdf(11), 'TOO_MANY_PAGES');
    await reject(Buffer.alloc(2048, 1), 'UNSUPPORTED_FILE_TYPE');
    await reject(Buffer.from('<html>receipt.pdf</html>'.padEnd(64)), 'UNSUPPORTED_FILE_TYPE');
    await reject(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(500, 7)]), 'CORRUPT_FILE');
    await reject(Buffer.from('%PDF-1.4\nthis is not really a pdf at all, just a header'), 'CORRUPT_FILE');
    await reject(await renderReceiptPng(['x']), 'FILE_TOO_LARGE', { maxFileSizeBytes: 100, maxPages: 10 });
  });

  it('refuses decompression bombs', async () => {
    // ~64 megapixels of a single colour compresses to a few kilobytes.
    const bomb = await sharp({ create: { width: 8000, height: 8000, channels: 3, background: '#000' } }).png({ compressionLevel: 9 }).toBuffer();
    assert.ok(bomb.length < 1024 * 1024);
    await assert.rejects(preprocessDocument(bomb, LIMITS), (error: DocumentRejectedError) => error.code === 'IMAGE_TOO_LARGE');
  });
});
