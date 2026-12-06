import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selfTest, applyContextRegex } from '../util/contextRegex.js';

test('contextRegex selfTest passes', () => {
    const result = selfTest();
    assert.deepEqual(result.failures, []);
    assert.ok(result.passed);
});

test('newest context message gets depth 1, depth grows toward older messages', () => {
    const depths = [];
    const engine = (text, placement, opts) => { depths.push(opts.depth); return text; };
    const history = [{ mes: 'old' }, { mes: 'mid' }, { mes: 'new' }];
    applyContextRegex(history, { getRegexedString: engine, regex_placement: { USER_INPUT: 1, AI_OUTPUT: 2 }, enabled: true });
    assert.deepEqual(depths, [3, 2, 1]);
});

test('a throwing engine degrades to raw text instead of killing the pass', () => {
    const out = applyContextRegex([{ mes: 'keep me' }], {
        getRegexedString: () => { throw new Error('boom'); },
        regex_placement: { USER_INPUT: 1, AI_OUTPUT: 2 },
        enabled: true,
    });
    assert.deepEqual(out, ['keep me']);
});
