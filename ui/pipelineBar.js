// If streaming is on, makes the pipeline bar compare word count between the last pass and the one right now, kinda trying to make it show progress. Doesn't work with hyperfast models.
import { tr, trFormat } from "../util/i18n.js";

export class PipelineBar {
    constructor() {
        this.progressBar = null;
        this.progressText = null;
        this.progressFill = null;
        this.formShield = null;
        
        this.totalPasses = 0;
        this.currentPassIndex = 0;
        this.basePercent = 0;
        this.passPercentInfluence = 0;
        this.previousPassLength = 0;
        this.isActive = false;

        // Incremental word-count cache (see _countWordsIncremental)
        this._cachedTextLength = 0;
        this._cachedWords = 0;
    }

    init(stopCallback) {
        this.progressBar = $("#recast_progress_bar");
        this.progressText = $("#recast_progress_text");
        this.progressFill = $("#recast_progress_fill");
        this.formShield = $("#form_sheld");

        this.progressBar.find("#recast_stop_pipeline").on("click", () => {
            this.hide();
            if (stopCallback) stopCallback();
        });
    }

    _countWords(text) {
        const m = text?.match(/\S+/g);
        return m ? m.length : 0;
    }

    // Chunks arrive as cumulative text; counting the whole text per chunk would be
    // O(total²) over a long stream. Count only the delta and drop a word that was
    // split across the chunk seam (already counted by the previous chunk).
    _countWordsIncremental(text) {
        const len = text.length;
        if (len < this._cachedTextLength) {
            // Text shrank (new pass) — recount from scratch
            this._cachedWords = this._countWords(text);
        } else {
            const delta = text.slice(this._cachedTextLength);
            let deltaWords = delta.match(/\S+/g)?.length ?? 0;
            const prevChar = text[this._cachedTextLength - 1];
            const nextChar = delta[0];
            if (deltaWords > 0 && /\S/.test(prevChar ?? '') && /\S/.test(nextChar ?? '')) {
                deltaWords--;
            }
            this._cachedWords += deltaWords;
        }
        this._cachedTextLength = len;
        return this._cachedWords;
    }

    start(totalPasses, initialText) {
        this.totalPasses = totalPasses;
        const text = initialText || '';
        this._cachedTextLength = text.length;
        this._cachedWords = this._countWords(text);
        const wc = this._cachedWords;
        this.previousPassWords = wc > 0 ? wc : 1;
        this.isActive = true;
        
        this.progressBar.fadeIn(200);
        this.progressText.text(tr(`Starting pipeline...`, "recast.progress.starting"));
        this.progressFill.css("width", `0%`);
        this.formShield.addClass("recast-input-active");
    }

    updatePass(index, passName) {
        this.currentPassIndex = index;
        this.basePercent = (index / this.totalPasses) * 100;
        this.passPercentInfluence = (1 / this.totalPasses) * 100;
        
        this.progressText.text(trFormat(`Pass {index}/{total}: {name}`, "recast.progress.pass", { index: index + 1, total: this.totalPasses, name: passName }));
        this.progressFill.css("width", `${this.basePercent}%`);
    }

    updateChunk(currentText) {
        if (!this.isActive || this.totalPasses === 0) return;
        
        // Progress up to influence minus 5%
        const maxChunkInfluence = Math.max(0, this.passPercentInfluence - 5);
        const currentWords = this._countWordsIncremental(currentText);
        
        if (currentWords >= this.previousPassWords) {
            this.previousPassWords = currentWords + 10;
        }

        const ratio = Math.min(currentWords / this.previousPassWords, 1.0);
        
        const currentPercent = this.basePercent + (ratio * maxChunkInfluence);
        this.progressFill.css("width", `${currentPercent}%`);
    }

    finishPass(finalText) {
        // Snap to the end of this pass's full slot before moving to the next
        const endPercent = this.basePercent + this.passPercentInfluence;
        this.progressFill.css("width", `${endPercent}%`);
        // Re-baseline the counter for the next pass's stream
        const text = finalText || '';
        this._cachedTextLength = text.length;
        this._cachedWords = this._countWords(text);
        const wc = this._cachedWords;
        this.previousPassWords = wc > 0 ? wc : 1;
    }

    complete() {
        this.isActive = false;
        this.progressFill.css("width", `100%`);
        this.progressText.text(tr(`Pipeline complete!`, "recast.progress.complete"));
        setTimeout(() => {
            this.hide();
        }, 1500);
    }

    hide() {
        this.isActive = false;
        this.progressBar.fadeOut(300);
        this.formShield.removeClass("recast-input-active");
    }
}

export const pipelineBar = new PipelineBar();
