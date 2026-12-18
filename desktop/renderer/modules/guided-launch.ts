export type GuidedFields = { ticker: string; start: string; end: string; interval: string };

export const GUIDED_DEFAULTS: GuidedFields = {
  ticker: 'ETH-USD', start: '2023-01-01', end: '2024-01-01', interval: '1d',
};

// Availability still depends on the symbol, date range and provider retention.
export const GUIDED_INTERVALS = [
  '1m', '2m', '5m', '15m', '30m', '60m', '90m', '1h', '1d', '5d', '1wk', '1mo', '3mo',
];

export function builderStateToConfig({ ticker, start, end, interval }: GuidedFields) {
  return {
    command: 'run',
    params: { ticker: ticker.trim(), start, end, interval, paper: false },
  } as const;
}

function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) return false;
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function guidedValidationError({ ticker, start, end, interval }: GuidedFields): string | null {
  if (!ticker.trim() || /[\s,]/.test(ticker.trim())) return 'Enter a single ticker.';
  if (!GUIDED_INTERVALS.includes(interval)) return 'Select a supported interval.';
  if (!isCalendarDate(start) || !isCalendarDate(end)) return 'Enter valid start and end dates.';
  if (start >= end) return 'Start must be earlier than end.';
  return null;
}

// Only plain or quoted top-level scalars from experiment YAML. Never load strategy settings.
export function extractTemplateFromYaml(text: string): Partial<GuidedFields> {
  const fields: Partial<GuidedFields> = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^(ticker|start|end|interval):[ \t]*(['"]?)([\w.^=+-]+)\2[ \t]*(?:#.*)?$/.exec(line);
    if (!match) continue;
    const [, key, , value] = match;
    fields[key as keyof GuidedFields] = value;
  }
  return fields;
}
