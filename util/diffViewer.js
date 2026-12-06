// diffViewer.js — Recast Diff Viewer
// Review modal management; the pure diff machinery lives in util/diffCore.js.
// sponsored by claude the goat

import { escapeHtml, tokenize, computeOps, computeWordDiff, buildRevertMap, buildRestoreMap, LIVE_DIFF_MAX_TOKENS } from './diffCore.js';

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
    if (stepIndex === 0) return tr("Full Diff", "recast.diff.fullDiff");
    if (!_steps || !_steps[stepIndex]) return `Step ${stepIndex}`;
    return _steps[stepIndex].caption || `Step ${stepIndex}`;
}

//

// The "original" side of the full-diff view: step 0 in steps mode, or the stored
// original text in classic mode.
function getOriginalForCurrentView() {
    return _steps ? _steps[0].oldText : ($("#recast_diff_modal").data("original") || "");
}

// Textarea is editable only on the full-diff step (and when the setting allows);
// the highlighted view then takes the remaining height.
function setEditMode(editable) {
    $("#recast_diff_transformed").toggle(editable);
    $("#recast_diff_transformed_view").css(editable ? { "height": "", "flex": "" } : { "height": "100%", "flex": "1 1 auto" });
    $(".rc-diff-edit-hint").toggle(editable);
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
    setEditMode(stepIndex === 0 && !disableEditable);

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

        setEditMode(!(extension_settings["Recast"] && extension_settings["Recast"].disable_editable_diff));

        $("#recast_diff_steps").hide();
    }

    // show()/hide(), not fadeIn/fadeOut: ST disables jQuery animations (jQuery.fx.off)
    // under reduced motion, and fadeOut then never applies display:none — the modal
    // would stay on screen after Accept/Reject. The rc-slide-up CSS animation still
    // plays on show, so nothing visual is lost.
    $("#recast_diff_backdrop").show();
    $("#recast_diff_modal").show();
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
    $("#recast_diff_backdrop").hide();
    $("#recast_diff_modal").hide();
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
