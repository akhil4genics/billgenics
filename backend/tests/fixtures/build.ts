import type { DocumentFixture } from './documents';
import { renderPdf, renderReceiptPng } from './render';

/** The bytes a user would upload for a fixture. */
export async function buildFixtureFile(fixture: DocumentFixture): Promise<{ bytes: Buffer; contentType: string; extension: string }> {
  if (fixture.format === 'pdf') return { bytes: renderPdf(fixture.pages), contentType: 'application/pdf', extension: 'pdf' };
  return { bytes: await renderReceiptPng(fixture.pages[0], fixture.style ?? 'clean'), contentType: 'image/png', extension: 'png' };
}
