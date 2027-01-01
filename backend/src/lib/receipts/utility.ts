/** Electricity-bill analysis: derived daily figures, internal consistency checks and bill-to-bill comparison. */
import { daysBetween } from './money';
import type { ElectricityDetails, Extraction } from './schema';

export interface ElectricityMetrics {
  billingDays: number | null;
  totalKwh: number | null;
  /** Calculated, not printed. */
  averageDailyKwh: number | null;
  /** Calculated, not printed. */
  averageDailyCostCents: number | null;
  /** Calculated: total charges / kWh, in cents. Includes supply charges, so it is not a tariff rate. */
  effectiveCentsPerKwh: number | null;
  solarExportKwh: number | null;
}

const round = (value: number, places = 2) => Math.round(value * 10 ** places) / 10 ** places;

export function resolveBillingDays(extraction: Extraction): number | null {
  const printed = extraction.electricity?.billingDays ?? null;
  if (printed) return printed;
  const { billingPeriodStart, billingPeriodEnd } = extraction.invoice;
  if (!billingPeriodStart || !billingPeriodEnd) return null;
  const days = daysBetween(billingPeriodStart, billingPeriodEnd) + 1; // both ends inclusive
  return days > 0 ? days : null;
}

export function resolveTotalKwh(details: ElectricityDetails): number | null {
  if (details.totalKwh !== null) return details.totalKwh;
  const parts = [details.peakKwh, details.offPeakKwh, details.shoulderKwh].filter((v): v is number => v !== null);
  return parts.length > 0 ? round(parts.reduce((a, b) => a + b, 0), 3) : null;
}

export function computeElectricityMetrics(extraction: Extraction): ElectricityMetrics | null {
  const details = extraction.electricity;
  if (!details) return null;
  const billingDays = resolveBillingDays(extraction);
  const totalKwh = resolveTotalKwh(details);
  const totalCents = extraction.totals.totalIncludingGstCents;
  return {
    billingDays,
    totalKwh,
    averageDailyKwh: billingDays && totalKwh !== null ? round(totalKwh / billingDays) : null,
    averageDailyCostCents: billingDays && totalCents !== null ? Math.round(totalCents / billingDays) : null,
    effectiveCentsPerKwh: totalKwh && totalCents !== null ? round(totalCents / totalKwh) : null,
    solarExportKwh: details.solarExportKwh,
  };
}

/** Consistency warnings. Tolerances are loose: bills round each tier separately. */
export function checkElectricity(extraction: Extraction): string[] {
  const details = extraction.electricity;
  if (!details) return [];
  const warnings: string[] = [];

  const tiers = [details.peakKwh, details.offPeakKwh, details.shoulderKwh].filter((v): v is number => v !== null);
  if (details.totalKwh !== null && tiers.length >= 2) {
    const sum = tiers.reduce((a, b) => a + b, 0);
    if (Math.abs(sum - details.totalKwh) > Math.max(1, details.totalKwh * 0.01)) {
      warnings.push(`Peak/off-peak/shoulder usage (${round(sum)} kWh) does not add up to total usage (${details.totalKwh} kWh)`);
    }
  }

  for (const rate of details.usageRates) {
    if (rate.kwh === null || rate.rateCentsPerKwh === null || rate.amountCents === null) continue;
    const expected = rate.kwh * rate.rateCentsPerKwh;
    // A rate that only reconciles when read as dollars means the unit was misread.
    if (Math.abs(expected - Math.abs(rate.amountCents)) > Math.max(5, Math.abs(rate.amountCents) * 0.02)) {
      warnings.push(`Usage line "${rate.label ?? 'usage'}": ${rate.kwh} kWh × ${rate.rateCentsPerKwh} c/kWh does not match the charged amount`);
    }
  }

  if (details.solarExportKwh !== null && details.feedInTariffCentsPerKwh !== null && details.solarCreditCents !== null) {
    const expected = details.solarExportKwh * details.feedInTariffCentsPerKwh;
    if (Math.abs(expected - Math.abs(details.solarCreditCents)) > Math.max(5, Math.abs(details.solarCreditCents) * 0.02)) {
      warnings.push('Solar export × feed-in tariff does not match the solar credit');
    }
  }

  const billingDays = resolveBillingDays(extraction);
  if (billingDays !== null && (billingDays < 1 || billingDays > 190)) {
    warnings.push(`Billing period of ${billingDays} days is outside the expected range`);
  }
  return warnings;
}

export interface ElectricityComparison {
  dailyKwhChangePct: number | null;
  dailyCostChangePct: number | null;
  solarExportChangePct: number | null;
}

const pct = (current: number | null, previous: number | null) =>
  current !== null && previous ? round(((current - previous) / previous) * 100, 1) : null;

/** Compares per-day figures so bills with different period lengths are comparable. */
export function compareElectricity(current: ElectricityMetrics, previous: ElectricityMetrics): ElectricityComparison {
  const dailyExport = (m: ElectricityMetrics) =>
    m.solarExportKwh !== null && m.billingDays ? m.solarExportKwh / m.billingDays : null;
  return {
    dailyKwhChangePct: pct(current.averageDailyKwh, previous.averageDailyKwh),
    dailyCostChangePct: pct(current.averageDailyCostCents, previous.averageDailyCostCents),
    solarExportChangePct: pct(dailyExport(current), dailyExport(previous)),
  };
}
