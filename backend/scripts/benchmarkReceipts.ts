/**
 * Extraction benchmark: runs documents through preprocessing → provider →
 * normalisation → deterministic validation and scores the result against
 * hand-verified ground truth.
 *
 *   npm run benchmark:receipts                      # replay mode, free (no AI calls)
 *   RECEIPT_BENCHMARK_ENABLED=true npm run benchmark:receipts -- --live
 *   ... -- --live --only aldi,coles --out report.json
 *
 * Replay mode feeds each fixture's recorded model output back through the
 * pipeline. It exercises the harness and the deterministic code; it says
 * NOTHING about model accuracy. Only a --live run measures the model, and a
 * live run on synthetic, cleanly rendered fixtures is an upper bound on what
 * to expect from real phone photos.
 *
 * To compare another provider, construct it in `buildProvider` — the report
 * format is provider-independent.
 */
import { writeFileSync } from 'fs';
import { estimateCostUsd, getReceiptConfig } from '../src/lib/receipts/config';
import { matchMerchant } from '../src/lib/receipts/merchants';
import { AmazonNovaLiteProvider } from '../src/lib/receipts/novaLiteProvider';
import { preprocessDocument } from '../src/lib/receipts/preprocess';
import { PROMPT_VERSION } from '../src/lib/receipts/prompt';
import type { DocumentAIProvider, DocumentExtractionResult } from '../src/lib/receipts/provider';
import { SCHEMA_VERSION, normaliseDescription, normaliseExtraction, type Extraction } from '../src/lib/receipts/schema';
import { validateExtraction } from '../src/lib/receipts/validation';
import { buildFixtureFile } from '../tests/fixtures/build';
import { FIXTURES, type DocumentFixture } from '../tests/fixtures/documents';

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const option = (name: string) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : undefined);

const live = flag('live');
const config = getReceiptConfig();

/** Replays the recorded output for whichever fixture is current. */
class ReplayProvider implements DocumentAIProvider {
  readonly name = 'replay';
  readonly modelId = 'recorded-fixture-output';
  readonly maxOutputTokens = 10_000;
  current: DocumentFixture | null = null;
  async extract(): Promise<DocumentExtractionResult> {
    return {
      raw: this.current!.modelOutput,
      stopReason: 'complete',
      usage: { inputTokens: 0, outputTokens: 0 },
      provider: this.name,
      modelId: this.modelId,
      promptVersion: PROMPT_VERSION,
      latencyMs: 0,
    };
  }
}

function buildProvider(): DocumentAIProvider {
  return live ? new AmazonNovaLiteProvider(config) : new ReplayProvider();
}

const itemKey = (description: string | null, totalCents: number | null) => `${normaliseDescription(description ?? '')}|${totalCents ?? 'null'}`;

/** Multiset intersection size. */
function overlap(a: string[], b: string[]): number {
  const remaining = new Map<string, number>();
  for (const key of b) remaining.set(key, (remaining.get(key) ?? 0) + 1);
  let hits = 0;
  for (const key of a) {
    const left = remaining.get(key) ?? 0;
    if (left > 0) {
      hits++;
      remaining.set(key, left - 1);
    }
  }
  return hits;
}

interface Row {
  id: string;
  ok: boolean;
  error?: string;
  merchant: boolean;
  abn: boolean;
  date: boolean;
  total: boolean;
  gst: boolean;
  itemsExpected: number;
  itemsExtracted: number;
  itemsMatched: number;
  invented: string[];
  reconciled: boolean | null;
  needsReview: boolean;
  status: string;
  ms: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
}

async function run(fixture: DocumentFixture, provider: DocumentAIProvider): Promise<Row> {
  const row: Row = {
    id: fixture.id, ok: false, merchant: false, abn: false, date: false, total: false, gst: false,
    itemsExpected: 0, itemsExtracted: 0, itemsMatched: 0, invented: [], reconciled: null, needsReview: true,
    status: 'FAILED', ms: 0, inputTokens: 0, outputTokens: 0, costUsd: null,
  };
  const started = Date.now();
  try {
    const file = await buildFixtureFile(fixture);
    const prepared = await preprocessDocument(file.bytes, { maxFileSizeBytes: config.maxFileSizeBytes, maxPages: config.maxPages });
    if (provider instanceof ReplayProvider) provider.current = fixture;
    const result = await provider.extract({ parts: prepared.parts, strategy: prepared.strategy, pageCount: prepared.pageCount });
    row.inputTokens = result.usage.inputTokens;
    row.outputTokens = result.usage.outputTokens;
    row.costUsd = live ? estimateCostUsd(result.modelId, row.inputTokens, row.outputTokens) : 0;

    const extraction: Extraction = normaliseExtraction(result.raw);
    const validation = validateExtraction(extraction, { notes: prepared.notes });
    const reference = normaliseExtraction(fixture.modelOutput);
    const { truth } = fixture;

    row.merchant = matchMerchant(extraction.merchant.name, extraction.merchant.legalName)?.key === truth.merchantKey
      || normaliseDescription(extraction.merchant.name ?? '') === normaliseDescription(truth.merchantName);
    row.abn = extraction.merchant.abn === truth.abn;
    row.date = extraction.invoice.issueDate === truth.date;
    row.total = (extraction.totals.totalIncludingGstCents ?? extraction.totals.amountDueCents) === truth.totalCents;
    row.gst = extraction.totals.gstCents === truth.gstCents;

    const expected = reference.items.map((item) => itemKey(item.description, item.totalCents));
    const extracted = extraction.items.map((item) => itemKey(item.description, item.totalCents));
    row.itemsExpected = expected.length;
    row.itemsExtracted = extracted.length;
    row.itemsMatched = overlap(extracted, expected);

    // "Invented": a value returned where the document prints none.
    if (truth.abn === null && extraction.merchant.abn !== null) row.invented.push('abn');
    if (truth.gstCents === null && extraction.totals.gstCents !== null) row.invented.push('gst');
    if (row.itemsExtracted > row.itemsMatched) row.invented.push(`${row.itemsExtracted - row.itemsMatched} unmatched line item(s)`);

    row.reconciled = validation.totalsReconciled;
    row.needsReview = validation.requiresReview;
    row.status = validation.requiresReview ? 'NEEDS_REVIEW' : 'COMPLETED';
    row.ok = true;
  } catch (error) {
    row.error = `${(error as Error).name}: ${(error as { code?: string }).code ?? (error as Error).message}`;
  }
  row.ms = Date.now() - started;
  return row;
}

const pct = (hits: number, of: number) => (of === 0 ? 'n/a' : `${((100 * hits) / of).toFixed(1)}%`);

async function main() {
  if (live && process.env.RECEIPT_BENCHMARK_ENABLED !== 'true') {
    console.error('Refusing to make paid Bedrock calls: set RECEIPT_BENCHMARK_ENABLED=true to run with --live.');
    process.exit(2);
  }
  const only = option('only')?.split(',');
  const fixtures = only ? FIXTURES.filter((fixture) => only.includes(fixture.id)) : FIXTURES;
  const provider = buildProvider();

  const rows: Row[] = [];
  for (const fixture of fixtures) rows.push(await run(fixture, provider)); // sequential: keeps latency honest and avoids throttling

  const done = rows.filter((row) => row.ok);
  const sum = (pick: (row: Row) => number) => done.reduce((total, row) => total + pick(row), 0);
  const count = (pick: (row: Row) => boolean) => done.filter(pick).length;
  const matched = sum((row) => row.itemsMatched);
  const totalCost = sum((row) => row.costUsd ?? 0);

  const summary = {
    mode: live ? 'live' : 'replay (no model calls — harness check only, not a measure of model accuracy)',
    provider: provider.name,
    modelId: provider.modelId,
    promptVersion: PROMPT_VERSION,
    schemaVersion: SCHEMA_VERSION,
    ranAt: new Date().toISOString(),
    documents: rows.length,
    failed: rows.length - done.length,
    merchantAccuracy: pct(count((row) => row.merchant), done.length),
    abnAccuracy: pct(count((row) => row.abn), done.length),
    dateAccuracy: pct(count((row) => row.date), done.length),
    totalAccuracy: pct(count((row) => row.total), done.length),
    gstAccuracy: pct(count((row) => row.gst), done.length),
    lineItemPrecision: pct(matched, sum((row) => row.itemsExtracted)),
    lineItemRecall: pct(matched, sum((row) => row.itemsExpected)),
    missingLineItems: sum((row) => row.itemsExpected - row.itemsMatched),
    documentsWithInventedValues: count((row) => row.invented.length > 0),
    reconciliationRate: pct(count((row) => row.reconciled === true), done.length),
    manualReviewRate: pct(count((row) => row.needsReview), done.length),
    meanDurationMs: done.length ? Math.round(sum((row) => row.ms) / done.length) : null,
    inputTokens: sum((row) => row.inputTokens),
    outputTokens: sum((row) => row.outputTokens),
    estimatedCostUsd: live ? Number(totalCost.toFixed(6)) : null,
    estimatedCostUsdPerDocument: live && done.length ? Number((totalCost / done.length).toFixed(6)) : null,
  };

  console.table(rows.map((row) => ({
    id: row.id, merchant: row.merchant, abn: row.abn, date: row.date, total: row.total, gst: row.gst,
    items: `${row.itemsMatched}/${row.itemsExpected}`, invented: row.invented.join('; ') || '-', status: row.error ?? row.status,
    ms: row.ms, tokens: `${row.inputTokens}/${row.outputTokens}`,
  })));
  console.log(JSON.stringify(summary, null, 2));

  const out = option('out');
  if (out) {
    writeFileSync(out, JSON.stringify({ summary, documents: rows }, null, 2));
    console.log(`Report written to ${out}`);
  }
  if (rows.length !== done.length) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
