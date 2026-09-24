// diffViewer.js — Recast Diff Viewer
// Word-level diff rendering and review modal management.
// sponsored by claude the goat

/// Helpers

function escapeHtml(str) {
    if (str === null || str === undefined) return "";
    return str
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
}

// Attribute-safe variant of escapeHtml (quotes must also be escaped)
function escapeAttr(str) {
    return escapeHtml(str).replace(/"/g, "&quot;");
}

// Split text into tokens: words and whitespace, preserving round-trip fidelity
function tokenize(text) {
    return text.split(/(\s+)/);
}

//

const MAX_DIFF_TOKENS = 50000;

// Above this token count (either side) the live highlight updates on typing are
// skipped: a full Myers diff + DOM rebuild per pause freezes the UI on long texts
// (worst in Firefox/Gecko). The diff still renders once when the modal opens, and
// Accept always saves the edited text — only the live highlight tracking stops.
const LIVE_DIFF_MAX_TOKENS = 8000;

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
function computeOps(oldText, newText) {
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

function computeWordDiff(oldText, newText, interactive = false) {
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
function buildRevertMap(ops) {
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
function buildRestoreMap(ops) {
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

//

let _acceptCallback = null;
let _rejectCallback = null;
let _retryCallback = null;
// Transformed text as shown at modal open — any textarea deviation from it means
// the user edited the result, which retry would discard (hence the confirm).
let _initialTransformed = null;

// Step navigation state
let _steps = null;
let _currentStep = 0;

// Last textarea value rendered into the full-diff view — tells the revert-on-click
// handler whether the DOM data-i indices are stale (user typed since the render).
let _lastRenderedValue = null;

import { extension_settings } from "../../../../extensions.js";
import { tr, trFormat } from "./i18n.js";
import { Popup } from "../../../../popup.js";

//

// Build comparison steps from pass snapshots.
// snapshots: [originalText, afterPass1, afterPass2, ..., finalText]
// passNames: ["Pass1Name", "Pass2Name", ...] — names of enabled passes in order
function buildSteps(snapshots, passNames) {
    if (!snapshots || snapshots.length < 2) return null;

    const getPassName = (i) => (passNames && passNames[i - 1]) ? passNames[i - 1] : null;

    const steps = [];

    // Step 0: full diff — original vs final (current default view)
    steps.push({
        oldText: snapshots[0],
        newText: snapshots[snapshots.length - 1],
        oldLabel: tr("Original", "recast.diff.original"),
        newLabel: tr("Final", "recast.diff.final")
    });

    // Steps 1..N: incremental diffs between consecutive passes
    for (let i = 0; i < snapshots.length - 1; i++) {
        steps.push({
            oldText: snapshots[i],
            newText: snapshots[i + 1],
            oldLabel: i === 0 ? tr("Original", "recast.diff.original") : trFormat(`Pass {n}`, "recast.diff.labelPass", { n: i }),
            newLabel: trFormat(`Pass {n}`, "recast.diff.labelPass", { n: i + 1 }),
            caption: i === 0 ? tr("Original → Pass 1", "recast.diff.captionOriginalToPass") : trFormat(`Pass {a} → Pass {b}`, "recast.diff.captionPassToPass", { a: i, b: i + 1 }),
            passName: getPassName(i + 1)
        });
    }

    return steps;
}

function getStepCaption(stepIndex) {
    if (stepIndex === 0) return "Full Diff";
    if (!_steps || !_steps[stepIndex]) return `Step ${stepIndex}`;
    return _steps[stepIndex].caption || `Step ${stepIndex}`;
}

//

// The "original" side of the full-diff view: step 0 in steps mode, or the stored
// original text in classic mode.
function getOriginalForCurrentView() {
    return _steps ? _steps[0].oldText : ($("#recast_diff_modal").data("original") || "");
}

// Render the full-diff view (original vs current textarea value) into both panels.
// Single source of truth for step 0 and classic mode; also refreshes the mapping
// between clickable <ins> elements and their revert targets.
function renderFullDiff() {
    const value = $("#recast_diff_transformed").val() ?? "";
    _lastRenderedValue = value;
    const { oldHtml, newHtml } = computeWordDiff(getOriginalForCurrentView(), value, true);
    $("#recast_diff_original_view").html(oldHtml);
    $("#recast_diff_transformed_view").html(newHtml);
    invalidateScrollSizes(); // content changed — cached scroll ranges are stale
}

function renderStep(stepIndex) {
    if (!_steps || stepIndex < 0 || stepIndex >= _steps.length) return;
    _currentStep = stepIndex;

    const step = _steps[stepIndex];
    const disableEditable = extension_settings["Recast"] && extension_settings["Recast"].disable_editable_diff;

    // Step 0 mirrors the live textarea (user edits + click-to-revert included);
    // intermediate steps show the recorded pass snapshots.
    if (stepIndex === 0) {
        renderFullDiff();
    } else {
        const { oldHtml, newHtml } = computeWordDiff(step.oldText, step.newText);
        $("#recast_diff_original_view").html(oldHtml);
        $("#recast_diff_transformed_view").html(newHtml);
        invalidateScrollSizes(); // content changed — cached scroll ranges are stale
    }

    // Update panel header labels
    $(".rc-diff-original-header .rc-diff-panel-label").text(step.oldLabel);
    $(".rc-diff-transformed-header .rc-diff-panel-label").text(step.newLabel);

    // Textarea is editable only on step 0 (the full-diff / accept view)
    if (stepIndex === 0 && !disableEditable) {
        $("#recast_diff_transformed").show();
        $("#recast_diff_transformed_view").css({ "height": "", "flex": "" });
        $(".rc-diff-edit-hint").show();
    } else {
        $("#recast_diff_transformed").hide();
        $("#recast_diff_transformed_view").css({ "height": "100%", "flex": "1 1 auto" });
        $(".rc-diff-edit-hint").hide();
    }

    // Textarea visibility changed — re-link scroll sync to the visible elements
    updateScrollLinks();

    // Update active dot
    $(".rc-diff-dot").removeClass("rc-diff-dot-active");
    $(`.rc-diff-dot[data-step="${stepIndex}"]`).addClass("rc-diff-dot-active");

    // Update step caption text — append pass name annotation when available
    const caption = getStepCaption(stepIndex);
    const passName = stepIndex > 0 && step.passName ? step.passName : null;
    if (passName) {
        $("#recast_diff_step_label").html(`${caption} <span class="rc-diff-step-name">(${escapeHtml(passName)})</span>`);
    } else {
        $("#recast_diff_step_label").text(caption);
    }

    // Update arrow disabled state
    $("#recast_diff_prev").prop("disabled", stepIndex === 0);
    $("#recast_diff_next").prop("disabled", stepIndex === _steps.length - 1);
}

function renderNavigation() {
    const stepsBar = $("#recast_diff_steps");
    const dotsContainer = $("#recast_diff_dots");
    dotsContainer.empty();

    // Navigation only makes sense with 3+ steps (i.e., 2+ passes producing distinct diffs)
    if (!_steps || _steps.length < 3) {
        stepsBar.hide();
        return;
    }

    for (let i = 0; i < _steps.length; i++) {
        dotsContainer.append(
            $(`<button class="rc-diff-dot" data-step="${i}" title="${getStepCaption(i)}"></button>`)
        );
    }

    stepsBar.show();
}

export function showDiffModal(originalText, transformedText, onAccept, onReject = null, passSnapshots = null, passNames = null, onRetry = null) {
    _acceptCallback = onAccept;
    _rejectCallback = onReject;
    _retryCallback = onRetry;
    _initialTransformed = transformedText;
    _currentStep = 0;

    // Build navigation steps when 2+ passes are present
    _steps = (passSnapshots && passSnapshots.length >= 3) ? buildSteps(passSnapshots, passNames) : null;

    // Store original text and pre-fill textarea
    $("#recast_diff_modal").data("original", originalText);
    $("#recast_diff_transformed").val(transformedText);

    if (_steps) {
        renderNavigation();
        renderStep(0);
    } else {
        // Classic single-view mode
        renderFullDiff();

        // Reset panel labels to defaults
        $(".rc-diff-original-header .rc-diff-panel-label").text(tr("Original", "recast.diff.original"));
        $(".rc-diff-transformed-header .rc-diff-panel-label").text(tr("Transformed", "recast.diff.transformed"));

        if (extension_settings["Recast"] && extension_settings["Recast"].disable_editable_diff) {
            $("#recast_diff_transformed").hide();
            $("#recast_diff_transformed_view").css({ "height": "100%", "flex": "1 1 auto" });
            $(".rc-diff-edit-hint").hide();
        } else {
            $("#recast_diff_transformed").show();
            $("#recast_diff_transformed_view").css({ "height": "", "flex": "" });
            $(".rc-diff-edit-hint").show();
        }

        $("#recast_diff_steps").hide();
    }

    $("#recast_diff_backdrop").fadeIn(200);
    $("#recast_diff_modal").fadeIn(220);
    updateScrollLinks();
}

export function hideDiffModal(isReject = false) {
    if (isReject && typeof _rejectCallback === "function") {
        _rejectCallback();
    }
    if (diffInputTimer) {
        clearTimeout(diffInputTimer);
        diffInputTimer = null;
    }
    _steps = null;
    _currentStep = 0;
    _lastRenderedValue = null;
    _retryCallback = null;
    _initialTransformed = null;
    detachScrollSync();
    $("#recast_diff_backdrop").fadeOut(180);
    $("#recast_diff_modal").fadeOut(200);
}

let diffInputTimer = null; // debounce handle for the live-diff textarea

// Retry entry point, shared by the button click and the long-press scope menu.
// scope: "all" (re-run everything that produced this result) or a 1-based pass
// number (re-run from that pass; index.js maps it onto the run's snapshots).
// If the user edited the textarea, ask first — retry always discards edits
// (its input is the recorded original/snapshot text). ST popups are native
// <dialog>.showModal() — top layer — so the confirm renders above this modal.
export async function requestDiffRetry(scope = "all") {
    if (!$("#recast_diff_modal").is(":visible")) return;
    const value = $("#recast_diff_transformed").val() ?? "";
    if (_initialTransformed !== null && value !== _initialTransformed) {
        const ok = await Popup.show.confirm(
            tr("Retry", "recast.diff.retry"),
            tr("You edited the result. Retry will discard your edits and re-run from the recorded text. Continue?", "recast.retry.confirmEdits"),
        );
        if (!ok) return; // keep the modal (and the edits) on screen
    }
    const callback = _retryCallback;
    hideDiffModal(false); // no reject callback — the message is already at its baseline
    if (typeof callback === "function") callback(scope);
}

// ===== Linked panel scrolling =====
// Scrolling one panel moves the other proportionally (the two texts differ in
// length, so pixel-exact sync is impossible — ratio sync keeps them aligned).
// Performance: passive listeners bound only while the modal is open, one
// RAF-coalesced DOM write per frame at most, zero work when idle.
// The scroll ranges (scrollHeight - clientHeight) are cached: reading them on
// every scroll event forces a full layout of the panel (huge inline content,
// expensive in Gecko). The cache is invalidated on re-renders and on any actual
// element resize (ResizeObserver).

let _scrollPairs = [];
let _scrollGuard = false;
let _scrollRaf = null;
let _pendingScroll = null; // { el, ratio } — latest scroll state, applied next frame
let _scrollSizeCache = new WeakMap(); // el -> max scroll (scrollHeight - clientHeight)
let _scrollSizeObserver = null;

function getScrollMax(el) {
    let max = _scrollSizeCache.get(el);
    if (max === undefined) {
        max = el.scrollHeight - el.clientHeight; // one forced layout per invalidation
        _scrollSizeCache.set(el, max);
    }
    return max;
}

function invalidateScrollSizes() {
    _scrollSizeCache = new WeakMap();
}

function detachScrollSync() {
    for (const pair of _scrollPairs) pair.off();
    _scrollPairs = [];
    if (_scrollSizeObserver) {
        _scrollSizeObserver.disconnect();
        _scrollSizeObserver = null;
    }
    if (_scrollRaf !== null) {
        cancelAnimationFrame(_scrollRaf);
        _scrollRaf = null;
    }
    _pendingScroll = null;
    invalidateScrollSizes();
}

function syncScrollTo(el, ratio) {
    if (_scrollGuard || !el) return;
    const max = getScrollMax(el);
    if (max <= 0) return;
    const target = ratio * max;
    if (Math.abs(el.scrollTop - target) < 0.5) return; // no-op — also breaks feedback loops
    _scrollGuard = true;
    el.scrollTop = target;
    _scrollGuard = false;
}

function linkScrollPair(a, b) {
    const onScroll = (e) => {
        if (_scrollGuard) return;
        const source = e.target;
        const other = source === a ? b : a;
        const max = getScrollMax(source);
        if (max <= 0) return;
        _pendingScroll = { el: other, ratio: source.scrollTop / max };
        if (_scrollRaf !== null) return; // a write is already queued this frame — latest wins
        _scrollRaf = requestAnimationFrame(() => {
            _scrollRaf = null;
            const pending = _pendingScroll;
            _pendingScroll = null;
            if (pending) syncScrollTo(pending.el, pending.ratio);
        });
    };
    a.addEventListener("scroll", onScroll, { passive: true });
    b.addEventListener("scroll", onScroll, { passive: true });
    _scrollPairs.push({
        off: () => {
            a.removeEventListener("scroll", onScroll);
            b.removeEventListener("scroll", onScroll);
        }
    });
}

// Re-link after the modal opens or a step changes (the textarea is only visible
// on step 0, so it joins the sync chain only while it's on screen).
function updateScrollLinks() {
    detachScrollSync();
    const orig = document.getElementById("recast_diff_original_view");
    const trans = document.getElementById("recast_diff_transformed_view");
    if (!orig || !trans) return;
    linkScrollPair(orig, trans);
    const textarea = document.getElementById("recast_diff_transformed");
    if (textarea && textarea.offsetParent !== null) linkScrollPair(trans, textarea);
    // Panel resizes (window resize, flex relayout) invalidate the size cache —
    // content-only changes (re-renders) invalidate it explicitly.
    _scrollSizeObserver = new ResizeObserver(() => invalidateScrollSizes());
    _scrollSizeObserver.observe(orig);
    _scrollSizeObserver.observe(trans);
    if (textarea) _scrollSizeObserver.observe(textarea);
}

export function initDiffViewer() {
    $("#recast_diff_accept").on("click", () => {
        const text = $("#recast_diff_transformed").val();
        if (typeof _acceptCallback === "function") _acceptCallback(text);
        hideDiffModal(false);
    });

    $("#recast_diff_reject, #recast_diff_close").on("click", () => hideDiffModal(true));

    $("#recast_diff_retry").on("click", () => requestDiffRetry("all"));

    // Backdrop clicks deliberately do NOT close the modal: an accidental tap outside
    // (easy on touch screens) used to reject the changes and save the original text,
    // permanently discarding the pipeline result. Closing is explicit — Accept/Reject/×.

    // Live diff — recompute highlights as the user edits the transformed textarea.
    // Debounced: a full word-level Myers diff per keystroke freezes the UI on long
    // texts, so recompute 250ms after the user stops typing instead.
    $("#recast_diff_transformed").on("input", function () {
        clearTimeout(diffInputTimer);
        diffInputTimer = setTimeout(() => {
            diffInputTimer = null;
            if (!$("#recast_diff_modal").is(":visible")) return; // modal closed while typing
            if (_steps && _currentStep !== 0) return; // textarea is hidden on other steps anyway
            // Live-diff cap: for very large texts skip the recompute so typing
            // stays smooth; the view keeps the highlights rendered at open.
            const value = $("#recast_diff_transformed").val() ?? "";
            if (tokenize(value).length > LIVE_DIFF_MAX_TOKENS
                || tokenize(getOriginalForCurrentView()).length > LIVE_DIFF_MAX_TOKENS) return;
            renderFullDiff();
        }, 250);
    });

    // Click-to-revert: on the full-diff view, clicking an inserted word replaces
    // it with the original word it replaced (or removes it if it was a pure
    // addition). Scoped to step 0 — intermediate steps show pass snapshots that
    // can't be mapped onto the final text.
    $(document).on("click", "#recast_diff_transformed_view .rc-ins", function () {
        try {
            if (!$("#recast_diff_modal").is(":visible")) return;
            if (_currentStep !== 0) {
                toastr.info(tr("Click-to-revert works on the Full Diff step only.", "recast.diff.clickToRevert"));
                return;
            }
            if (!this.dataset.i) return; // non-interactive render (defensive)
            const idx = parseInt(this.dataset.i, 10);
            if (Number.isNaN(idx)) return;
            const clickedText = this.dataset.t ?? "";
            const textarea = $("#recast_diff_transformed");
            const value = textarea.val() ?? "";
            // The user may have typed since the last render — refresh so the run
            // indices (and the DOM) line up with the current text.
            if (value !== _lastRenderedValue) renderFullDiff();
            const ops = computeOps(getOriginalForCurrentView(), value);
            if (!ops) return; // too large — fallback view has no highlights to click
            const runs = buildRevertMap(ops);
            // Prefer the run that matches the clicked token (its index may have
            // shifted after a re-render); fall back to the positional index.
            let run = runs[idx];
            if (run && clickedText && !run.tokens.includes(clickedText)) {
                run = runs.find(r => r.tokens.includes(clickedText)) ?? run;
            }
            if (!run) {
                console.warn("Recast: revert failed — clicked word not found in the current diff.");
                return;
            }
            const newValue = value.slice(0, run.startOffset) + (run.revertText ?? "") + value.slice(run.startOffset + run.insText.length);
            textarea.val(newValue);
            renderFullDiff();
        } catch (e) {
            console.warn("Recast: click-to-revert failed:", e);
        }
    });

    // Click-to-restore (symmetric to revert): clicking a deleted word in the
    // ORIGINAL panel puts it back into the final text at the position where it
    // was removed (replacing the inserted text that took its place, if any).
    $(document).on("click", "#recast_diff_original_view .rc-del", function () {
        try {
            if (!$("#recast_diff_modal").is(":visible")) return;
            if (_currentStep !== 0) {
                toastr.info(tr("Click-to-restore works on the Full Diff step only.", "recast.diff.clickToRestore"));
                return;
            }
            if (!this.dataset.d) return; // non-interactive render (defensive)
            const idx = parseInt(this.dataset.d, 10);
            if (Number.isNaN(idx)) return;
            const clickedText = this.dataset.t ?? "";
            const textarea = $("#recast_diff_transformed");
            const value = textarea.val() ?? "";
            if (value !== _lastRenderedValue) renderFullDiff();
            const ops = computeOps(getOriginalForCurrentView(), value);
            if (!ops) return;
            const runs = buildRestoreMap(ops);
            let run = runs[idx];
            if (run && clickedText && !run.tokens.includes(clickedText)) {
                run = runs.find(r => r.tokens.includes(clickedText)) ?? run;
            }
            if (!run) {
                console.warn("Recast: restore failed — clicked word not found in the current diff.");
                return;
            }
            const newValue = value.slice(0, run.insPos) + run.delText + value.slice(run.insPos + run.insText.length);
            textarea.val(newValue);
            renderFullDiff();
        } catch (e) {
            console.warn("Recast: click-to-restore failed:", e);
        }
    });

    // Step navigation — prev/next arrows
    $("#recast_diff_prev").on("click", () => {
        if (_steps && _currentStep > 0) renderStep(_currentStep - 1);
    });

    $("#recast_diff_next").on("click", () => {
        if (_steps && _currentStep < _steps.length - 1) renderStep(_currentStep + 1);
    });

    // Step navigation — dot clicks (delegated since dots are dynamic)
    $(document).on("click", "#recast_diff_dots .rc-diff-dot", function () {
        if (_steps) renderStep(parseInt($(this).data("step"), 10));
    });
}
