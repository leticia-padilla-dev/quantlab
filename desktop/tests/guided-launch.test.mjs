import test from 'node:test';
import assert from 'node:assert/strict';
import {
  builderStateToConfig, extractTemplateFromYaml, guidedValidationError,
} from '../renderer/modules/guided-launch.ts';

const fields = { ticker: 'ETH-USD', start: '2023-01-01', end: '2024-01-01', interval: '1d' };

test('Guided serializes only historical Run fields regardless of extra input', () => {
  const request = builderStateToConfig({
    ...fields, ticker: ' ETH-USD ', command: 'sweep', paper: true,
    validation_mode: 'walkforward', notes: 'ignored', fee: 0, initial_cash: 100,
  });
  assert.deepEqual(request, { command: 'run', params: { ...fields, paper: false } });
  assert.equal(guidedValidationError(request.params), null);
});

test('missing fields, multiple tickers and unsupported intervals block submission', () => {
  for (const change of [
    { ticker: ' ' }, { ticker: 'ETH-USD,BTC-USD' }, { ticker: 'BTC ETH' },
    { start: '' }, { end: '' }, { interval: '' }, { interval: '4h' }, { interval: '1w' },
  ]) {
    assert.ok(guidedValidationError({ ...fields, ...change }), JSON.stringify(change));
  }
});

test('dates must be real ISO calendar dates in ascending order', () => {
  for (const start of ['2023-02-29', '2023-04-31', '2023-2-1', 'invalid', fields.end, '2025-01-01']) {
    assert.ok(guidedValidationError({ ...fields, start }), start);
  }
  assert.ok(guidedValidationError({ ...fields, end: '2024-02-30' }));
  assert.equal(guidedValidationError({ ...fields, start: '2020-02-29', interval: '1wk' }), null);
});

test('YAML preloads only supported top-level scalars and preserves the exact ticker', () => {
  const template = extractTemplateFromYaml([
    'ticker: "^GSPC" # index', "interval: '1d'", 'start: 2023-01-01', 'end: "2024-01-01"',
    'paper: true', 'fee: 0.1', 'param_grid:', '  ticker: ABC', 'splits:', '  start: 2000-01-01',
  ].join('\r\n'));
  assert.deepEqual(template, { ...fields, ticker: '^GSPC' });
  assert.deepEqual(builderStateToConfig({ ...fields, ...template, ticker: 'BTC-USD' }).params,
    { ...fields, ticker: 'BTC-USD', paper: false });
  assert.deepEqual(extractTemplateFromYaml('ticker:\n  nested: text\ninterval: [1d, 1wk]'), {});
});
