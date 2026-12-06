import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tokenize, computeOps, computeWordDiff, buildRevertMap, buildRestoreMap, escapeHtml } from '../util/diffCore.js';

// The one invariant everything else hangs on: applying the ops must round-trip
// both texts exactly.
function applyOps(ops) {
    let oldText = '', newText = '';
    for (const op of ops) {
        if (op.type !== 'insert') oldText += op.v;
        if (op.type !== 'delete') newText += op.v;
    }
    return { oldText, newText };
}

test('tokenize preserves round-trip', () => {
    const text = 'Hello,  world!\nNew line.';
    assert.equal(tokenize(text).join(''), text);
});

test('identical texts produce only equal ops', () => {
    const ops = computeOps('same text here', 'same text here');
    assert.ok(ops.every(op => op.type === 'equal'));
});

test('ops round-trip old and new text', () => {
    const cases = [
        ['the quick brown fox', 'the quick red fox'],
        ['', 'fully inserted text'],
        ['fully deleted text', ''],
        ['a b c d e f g', 'a x c y e f z'],
        ['no common tokens at all', 'nothing shared here either'],
        ['multi\nline\ntext here', 'multi\nline\nchanged here'],
    ];
    for (const [oldT, newT] of cases) {
        const ops = computeOps(oldT, newT);
        assert.ok(ops, `computeOps returned null for "${oldT}"`);
        const { oldText, newText } = applyOps(ops);
        assert.equal(oldText, oldT);
        assert.equal(newText, newT);
    }
});

test('computeWordDiff marks deletions and insertions', () => {
    const { oldHtml, newHtml } = computeWordDiff('the quick brown fox', 'the quick red fox');
    assert.match(oldHtml, /<del class="rc-del">brown<\/del>/);
    assert.match(newHtml, /<ins class="rc-ins">red<\/ins>/);
});

test('computeWordDiff escapes HTML in both panels', () => {
    const { oldHtml, newHtml } = computeWordDiff('<b>old</b>', '<i>new</i>');
    assert.ok(!oldHtml.includes('<b>old</b>'), 'old panel must not contain raw HTML');
    assert.ok(!newHtml.includes('<i>new</i>'), 'new panel must not contain raw HTML');
});

test('interactive renders carry data-i / data-d run indices', () => {
    const { oldHtml, newHtml } = computeWordDiff('alpha beta gamma', 'alpha DELTA gamma', true);
    assert.match(newHtml, /data-i="0"/);
    assert.match(oldHtml, /data-d="0"/);
});

test('revert run restores the replaced original word', () => {
    const oldT = 'the quick brown fox jumps';
    const newT = 'the quick red fox jumps';
    const ops = computeOps(oldT, newT);
    const runs = buildRevertMap(ops);
    assert.equal(runs.length, 1);
    const run = runs[0];
    const reverted = newT.slice(0, run.startOffset) + (run.revertText ?? '') + newT.slice(run.startOffset + run.insText.length);
    assert.equal(reverted, oldT);
});

test('revert of a pure addition removes it without stray spaces', () => {
    const oldT = 'the fox jumps';
    const newT = 'the quick fox jumps';
    const runs = buildRevertMap(computeOps(oldT, newT));
    assert.equal(runs.length, 1);
    const run = runs[0];
    assert.equal(run.revertText, null); // pure addition — nothing to restore
    const reverted = newT.slice(0, run.startOffset) + newT.slice(run.startOffset + run.insText.length);
    assert.equal(reverted, oldT);
});

test('restore run re-inserts the deleted word at the right spot', () => {
    const oldT = 'the quick brown fox jumps';
    const newT = 'the quick red fox jumps';
    const runs = buildRestoreMap(computeOps(oldT, newT));
    assert.equal(runs.length, 1);
    const run = runs[0];
    const restored = newT.slice(0, run.insPos) + run.delText + newT.slice(run.insPos + run.insText.length);
    assert.equal(restored, oldT);
});

test('restore of a pure deletion inserts without replacing', () => {
    const oldT = 'the quick fox jumps';
    const newT = 'the fox jumps';
    const runs = buildRestoreMap(computeOps(oldT, newT));
    assert.equal(runs.length, 1);
    const run = runs[0];
    const restored = newT.slice(0, run.insPos) + run.delText + newT.slice(run.insPos + run.insText.length);
    assert.equal(restored, oldT);
});

test('escapeHtml handles null and markup', () => {
    assert.equal(escapeHtml(null), '');
    assert.equal(escapeHtml('<a & b>'), '&lt;a &amp; b&gt;');
});
