// If streaming is on, makes the pipeline bar compare text length between the last pass and the one right now, kinda trying to make it show progress. Doesn't work with hyperfast models.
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
        // Length of the previous pass's text — the yardstick the current stream is
        // measured against. Char length, not word count: the bar is an estimate either
        // way, and counting words per chunk is wasted work for a guess.
        this.previousPassLength = 1;
        this.isActive = false;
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

    start(totalPasses, initialText) {
        this.totalPasses = totalPasses;
        this.previousPassLength = Math.max(1, (initialText || '').length);
        this.isActive = true;

        // show()/hide(): jQuery animations may be disabled (fx.off under reduced
        // motion), and then fadeIn/fadeOut never change display.
        this.progressBar.show();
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
        const currentLength = currentText?.length ?? 0;

        // The stream outgrew the yardstick — let the target recede so the bar
        // approaches its slot instead of pegging at 100% mid-pass.
        if (currentLength >= this.previousPassLength) {
            this.previousPassLength = currentLength + 50;
        }

        const ratio = Math.min(currentLength / this.previousPassLength, 1.0);

        const currentPercent = this.basePercent + (ratio * maxChunkInfluence);
        this.progressFill.css("width", `${currentPercent}%`);
    }

    finishPass(finalText) {
        // Snap to the end of this pass's full slot before moving to the next
        const endPercent = this.basePercent + this.passPercentInfluence;
        this.progressFill.css("width", `${endPercent}%`);
        // Re-baseline the yardstick for the next pass's stream
        this.previousPassLength = Math.max(1, (finalText || '').length);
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
        this.progressBar.hide();
        this.formShield.removeClass("recast-input-active");
    }
}

export const pipelineBar = new PipelineBar();
