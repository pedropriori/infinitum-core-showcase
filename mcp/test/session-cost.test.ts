import assert from 'node:assert/strict';
import test from 'node:test';
import { CoreError } from '../src/harness/errors.ts';
import { formatSessionCost, sessionCostFromFacts } from '../src/harness/session-cost.ts';
import { costUsd, emptyFacts, mergeFacts, normalizeFacts } from '../src/hook/store.ts';

const usage = { calls: 1, input: 1000000, output: 200000, cache_read: 500000, cache_write_5m: 100000, cache_write_1h: 50000 };
const price = { input: 2, output: 10, cache_read: 0.2, cache_write_5m: 3, cache_write_1h: 4 };

test('custo: completo, misto, sem preços, vazio, zero conhecido e fontes ausentes', () => {
  const complete = costUsd({ a: usage }, { a: price });
  assert.deepEqual(complete, { cost_usd: 4.6, coverage: 'complete', unpriced_models: [], missing_sources: [] });
  assert.deepEqual(costUsd({ b: usage, a: usage, c: usage }, { a: price }), { ...complete, coverage: 'partial', unpriced_models: ['b', 'c'] });
  assert.deepEqual(costUsd({ a: usage }, {}), { cost_usd: null, coverage: 'unknown', unpriced_models: ['a'], missing_sources: [] });
  assert.deepEqual(costUsd({}, { a: price }), { cost_usd: null, coverage: 'unknown', unpriced_models: [], missing_sources: [] });
  assert.equal(costUsd({ a: { ...usage, input: 0, output: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0 } }, { a: price }).cost_usd, 0);
  for (const source of ['claude_subagents', 'codex_subagents'] as const) {
    assert.deepEqual(costUsd({ a: usage }, { a: price }, [source, source]), { ...complete, coverage: 'partial', missing_sources: [source] });
    assert.equal(costUsd({}, {}, [source]).coverage, 'unknown');
  }
  assert.deepEqual(costUsd({ a: { ...usage, efforts: { high: usage } } }, { a: price }), complete);
});

test('cobertura: fatos históricos, preservação no merge e formas inválidas', () => {
  assert.equal(sessionCostFromFacts({}), null);
  const cost = costUsd({ a: usage }, { a: price }, ['claude_subagents']);
  const facts = { ...emptyFacts(), cost };
  assert.deepEqual(normalizeFacts(facts).cost, cost);
  assert.deepEqual(normalizeFacts({ ...facts, files: 42 }).cost, cost, 'normalização de outro fato não apaga a cobertura');
  assert.deepEqual(mergeFacts(facts, [], '/infinitum').cost, cost);
  assert.equal(formatSessionCost(4.6, 'partial'), 'US$ 4.6000 · parcial · equivalente de lista');
  assert.match(formatSessionCost(null, 'unknown'), /valor desconhecido/);
  for (const bad of [{ ...cost, coverage: 'complete' }, { ...cost, cost_usd: null }, { ...cost, missing_sources: ['inventado'] }]) {
    assert.throws(() => sessionCostFromFacts({ cost: bad }), (e: unknown) => e instanceof CoreError && e.code === 'DATA_INVALID');
    assert.throws(() => normalizeFacts({ cost: bad }), (e: unknown) => e instanceof CoreError && e.code === 'DATA_INVALID');
  }
});
