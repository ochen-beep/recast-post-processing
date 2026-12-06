// diffCore.js — pure word-level diff machinery: tokenizing, Myers diff, HTML rendering
// and the revert/restore maps for click-to-revert. No DOM, no SillyTavern imports —
// this module runs in node --test as-is.

export function escapeHtml(str) {
    if (str === null || str === undefined) return "";
    return str
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
}

// Attribute-safe variant of escapeHtml (quotes must also be escaped)
export function escapeAttr(str) {
    return escapeHtml(str).replace(/"/g, "&quot;");
}

// Split text into tokens: words and whitespace, preserving round-trip fidelity
export function tokenize(text) {
    return text.split(/(\s+)/);
}

export const MAX_DIFF_TOKENS = 50000;

// Above this token count (either side) the live highlight updates on typing are
// skipped: a full Myers diff + DOM rebuild per pause freezes the UI on long texts
// (worst in Firefox/Gecko). The diff still renders once when the modal opens, and
// Accept always saves the edited text — only the live highlight tracking stops.
export const LIVE_DIFF_MAX_TOKENS = 8000;

function myersDiff(oldTokens, newTokens) {
    const oldLength = oldTokens.length;
    const newLength = newTokens.length;
    const maxTotalLength = oldLength + newLength;
    const furthestPaths = new Int32Array(2 * maxTotalLength + 1);
    const pathHistory = [];

    furthestPaths[maxTotalLength + 1] = 0;

    for (let editDepth = 0; editDepth <= maxTotalLength; editDepth++) {
        // Memory safeguard for highly divergent huge texts. pathHistory grows O(D²)
        // (a slice per depth step), so D=10000 could reach ~400MB; 3000 keeps the
        // worst case in the tens of MB while covering any prose diff that matters.
        // Beyond this, the fallback (delete-all + insert-all) is better than a freeze.
        if (editDepth > 3000) return null;

        pathHistory.push(furthestPaths.slice(maxTotalLength - editDepth, maxTotalLength + editDepth + 1));

        for (let diagonal = -editDepth; diagonal <= editDepth; diagonal += 2) {
            let oldPos;
            const goDown = (diagonal === -editDepth || (diagonal !== editDepth && furthestPaths[maxTotalLength + diagonal - 1] < furthestPaths[maxTotalLength + diagonal + 1]));

            if (goDown) {
                oldPos = furthestPaths[maxTotalLength + diagonal + 1];
            } else {
                oldPos = furthestPaths[maxTotalLength + diagonal - 1] + 1;
            }

            let newPos = oldPos - diagonal;

            while (oldPos < oldLength && newPos < newLength && oldTokens[oldPos] === newTokens[newPos]) {
                oldPos++;
                newPos++;
            }

            furthestPaths[maxTotalLength + diagonal] = oldPos;

            if (oldPos >= oldLength && newPos >= newLength) {
                const ops = [];
                let currOldPos = oldLength, currNewPos = newLength;

                for (let step = editDepth; step > 0; step--) {
                    const historyArray = pathHistory[step];
                    const currDiagonal = currOldPos - currNewPos;
                    const histIndex = step + currDiagonal;

                    const wentDown = (currDiagonal === -step || (currDiagonal !== step && historyArray[histIndex - 1] < historyArray[histIndex + 1]));

                    let startX, startY;
                    if (wentDown) {
                        startX = historyArray[histIndex + 1];
                    } else {
                        startX = historyArray[histIndex - 1] + 1;
                    }
                    startY = startX - currDiagonal;

                    while (currOldPos > startX && currNewPos > startY && currOldPos > 0 && currNewPos > 0) {
                        ops.unshift({ type: "equal", v: oldTokens[currOldPos - 1] });
                        currOldPos--; currNewPos--;
                    }

                    if (wentDown) {
                        if (currNewPos > 0) {
                            ops.unshift({ type: "insert", v: newTokens[currNewPos - 1] });
                            currNewPos--;
                        }
                    } else {
                        if (currOldPos > 0) {
                            ops.unshift({ type: "delete", v: oldTokens[currOldPos - 1] });
                            currOldPos--;
                        }
                    }
                }
                while (currOldPos > 0 && currNewPos > 0) {
                    ops.unshift({ type: "equal", v: oldTokens[currOldPos - 1] });
                    currOldPos--; currNewPos--;
                }
                while (currOldPos > 0) {
                    ops.unshift({ type: "delete", v: oldTokens[currOldPos - 1] });
                    currOldPos--;
                }
                while (currNewPos > 0) {
                    ops.unshift({ type: "insert", v: newTokens[currNewPos - 1] });
                    currNewPos--;
                }
                return ops;
            }
        }
    }
    return [];
}

// Compute the token-level operation list (equal/insert/delete) for a diff, with
// common prefix/suffix stripped for speed and re-attached. Returns null when the
// texts are too large to diff — callers fall back to plain unhighlighted output.
export function computeOps(oldText, newText) {
    const a = tokenize(oldText);
    const b = tokenize(newText);

    if (a.length > MAX_DIFF_TOKENS || b.length > MAX_DIFF_TOKENS) return null;

    // Optimization 1: Strip common prefix
    let start = 0;
    while (start < a.length && start < b.length && a[start] === b[start]) {
        start++;
    }

    // Optimization 2: Strip common suffix
    let endA = a.length - 1;
    let endB = b.length - 1;
    while (endA >= start && endB >= start && a[endA] === b[endB]) {
        endA--;
        endB--;
    }

    const subA = a.slice(start, endA + 1);
    const subB = b.slice(start, endB + 1);

    let ops = myersDiff(subA, subB);
    if (!ops) {
        // Fallback if diff is too divergent
        ops = [
            ...subA.map(v => ({ type: "delete", v })),
            ...subB.map(v => ({ type: "insert", v }))
        ];
    }

    // Reconstruct operations including common prefix and suffix
    return [
        ...a.slice(0, start).map(v => ({ type: "equal", v })),
        ...ops,
        ...a.slice(endA + 1).map(v => ({ type: "equal", v }))
    ];
}

export function computeWordDiff(oldText, newText, interactive = false) {
    const fullOps = computeOps(oldText, newText);

    // Graceful fallback for very large texts — skip highlighting (and interactivity)
    if (!fullOps) {
        return { oldHtml: escapeHtml(oldText), newHtml: escapeHtml(newText) };
    }

    let oldHtml = "", newHtml = "";
    let insIndex = 0;   // index of the current contiguous run of inserted tokens
    let inInsRun = false;
    let delIndex = 0;   // index of the current contiguous run of deleted tokens
    let inDelRun = false;
    for (const op of fullOps) {
        if (op.v === undefined || op.v === null) continue;
        const v = escapeHtml(op.v);
        if (op.type === "equal") {
            inInsRun = false;
            inDelRun = false;
            oldHtml += v; newHtml += v;
        } else if (op.type === "delete") {
            inInsRun = false;
            if (!inDelRun) { inDelRun = true; delIndex++; }
            // On the editable full-diff view, deleted words are clickable too —
            // clicking one restores it into the final text (data-d / data-t mirror
            // the revert runs of the transformed side).
            oldHtml += interactive
                ? `<del class="rc-del rc-del-restore" data-d="${delIndex - 1}" data-t="${escapeAttr(op.v)}" title="Click to restore this word in the final text">${v}</del>`
                : `<del class="rc-del">${v}</del>`;
        } else {
            inDelRun = false;
            if (!inInsRun) { inInsRun = true; insIndex++; }
            // On the editable full-diff view, inserted words are clickable to
            // revert them to the original. data-i maps to the revert run; data-t
            // carries the raw token text so the click can survive a re-render
            // (run indices shift if the user edited the textarea meanwhile).
            newHtml += interactive
                ? `<ins class="rc-ins rc-ins-revert" data-i="${insIndex - 1}" data-t="${escapeAttr(op.v)}" title="Click to revert to the original word">${v}</ins>`
                : `<ins class="rc-ins">${v}</ins>`;
        }
    }

    return { oldHtml, newHtml };
}

// Build the revert map for a diff's new text: one entry per contiguous run of
// inserted tokens (a word plus any whitespace inserted around it). Each run gets
// its start offset in newText, the full inserted text, and the original tokens
// it replaced — paired positionally with the deleted tokens of the same change
// block (ins[i] <-> del[i]). Runs without a pair are pure additions, so
// reverting them removes the whole run (no stray double spaces).
export function buildRevertMap(ops) {
    const runs = [];
    let newOffset = 0;
    let block = []; // non-equal ops of the current change block
    let currentRun = null;

    const flushBlock = () => {
        const dels = block.filter(op => op.type === "delete");
        const inses = block.filter(op => op.type === "insert");
        let delIdx = 0;
        for (const ins of inses) {
            if (!currentRun) {
                currentRun = { startOffset: newOffset, insText: "", tokens: [], revertText: null };
                runs.push(currentRun);
            }
            currentRun.insText += ins.v;
            currentRun.tokens.push(ins.v);
            newOffset += ins.v.length;
            if (delIdx < dels.length) {
                currentRun.revertText = (currentRun.revertText ?? "") + dels[delIdx].v;
                delIdx++;
            }
        }
        currentRun = null;
        block = [];
    };

    for (const op of ops) {
        if (op.type === "equal") {
            flushBlock();
            newOffset += op.v.length;
        } else {
            block.push(op);
        }
    }
    flushBlock();

    return runs;
}

// Mirror of buildRevertMap for the ORIGINAL side: one entry per contiguous run of
// deleted tokens. Each run knows where it starts in the old text, the full deleted
// text, and where in the FINAL text the corresponding insertion lives (insPos +
// insText is the span to replace — empty for pure deletions, in which case the
// word is inserted at insPos).
export function buildRestoreMap(ops) {
    const runs = [];
    let oldOffset = 0; // position in the OLD text
    let newOffset = 0; // position in the NEW text
    let block = [];

    const flushBlock = () => {
        let insText = "";
        const dels = [];
        for (const op of block) {
            if (op.type === "insert") insText += op.v;
            else dels.push(op.v);
        }
        // The first insert of a block always starts at the block's new-side
        // boundary (deletes produce no new text), so insPos is exact.
        const insPos = newOffset;
        let run = null;
        for (const op of block) {
            if (op.type === "delete") {
                if (!run) {
                    run = { startOffset: oldOffset, delText: "", tokens: [], insPos, insText };
                    runs.push(run);
                }
                run.delText += op.v;
                run.tokens.push(op.v);
                oldOffset += op.v.length;
            } else {
                run = null; // an insert breaks the del-run
            }
        }
        for (const op of block) {
            if (op.type === "insert") newOffset += op.v.length;
        }
        block = [];
    };

    for (const op of ops) {
        if (op.type === "equal") {
            flushBlock();
            oldOffset += op.v.length;
            newOffset += op.v.length;
        } else {
            block.push(op);
        }
    }
    flushBlock();

    return runs;
}
