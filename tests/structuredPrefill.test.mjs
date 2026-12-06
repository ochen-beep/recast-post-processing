import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selfTest, buildPrefillSchema, auditEnforcement, unwrapFinal, isTruncatedResponse, isTruncatedStream, sourceSupportsStructured } from '../util/structuredPrefill.js';

// The module carries an extensive compile-and-behave self-test; it must stay green.
test('structuredPrefill selfTest passes', () => {
    const result = selfTest();
    assert.deepEqual(result.failures, []);
    assert.ok(result.passed);
});

test('schema rejects an empty prefill', () => {
    assert.throws(() => buildPrefillSchema('   '), /empty/);
});

test('pattern requires the prefix and a long-enough continuation', () => {
    const schema = buildPrefillSchema('<rewrite>', { minCharsAfterPrefix: 10 });
    assert.ok(auditEnforcement('<rewrite>more than ten chars here', schema.pattern));
    assert.ok(!auditEnforcement('<rewrite>short', schema.pattern));
    assert.ok(!auditEnforcement('no prefix at all, plenty of chars', schema.pattern));
});

test('truncated responses are detected in both provider shapes', () => {
    assert.ok(isTruncatedResponse({ choices: [{ finish_reason: 'length' }] }));
    assert.ok(isTruncatedResponse({ candidates: [{ finishReason: 'MAX_TOKENS' }] }));
    assert.ok(!isTruncatedResponse({ choices: [{ finish_reason: 'stop' }] }));
});

test('a streamed reply whose response string never closes is reported as truncated', () => {
    assert.ok(isTruncatedStream('{"response":"<rewrite>cut off mid sente'));
    assert.ok(isTruncatedStream('{"prefix":"<rewrite>","response":"cut off mid sente'));
    assert.ok(!isTruncatedStream('{"response":"<rewrite>complete text"}'));
    assert.ok(!isTruncatedStream('{"response":"he said \\"hi\\""}'));
    assert.ok(!isTruncatedStream('{"response":"complete"}   '));
    assert.ok(!isTruncatedStream('<think>reasoning first</think>{"response":"complete text"}'));
    assert.ok(!isTruncatedStream('{"prefix":"<rewrite>","response":"complete"}'));
    assert.ok(!isTruncatedStream('plain provider text'));
    assert.ok(!isTruncatedStream(''));
});

test('unwrapFinal throws on empty assistant message instead of passing it through', () => {
    assert.throws(() => unwrapFinal({ choices: [{ message: { role: 'assistant', content: '' } }] }), /empty assistant message/);
});

test('source support classification', () => {
    assert.equal(sourceSupportsStructured('openrouter'), 'supported');
    assert.equal(sourceSupportsStructured('makersuite'), 'envelope');
    assert.equal(sourceSupportsStructured('custom', 'gemini-2.5-pro'), 'envelope');
    assert.equal(sourceSupportsStructured('claude'), 'unsupported');
    assert.equal(sourceSupportsStructured('custom', 'llama-3'), 'unknown');
});
