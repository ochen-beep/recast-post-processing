# Recast

Fork of [Recast Post-Processing](https://github.com/closuretxt/recast-post-processing) (original author: closuretxt), reworked as **v2.0.0**.

> ⚠️ **Install at your own risk.** Personal-use fork with unreviewed modifications, not affiliated with the upstream project. Do not report fork-specific issues upstream.

Install: Extensions menu → Install Extension → paste this repository URL (or clone into `data/default-user/extensions/` and reload SillyTavern).

## Changes vs upstream (1.86)

- Structured prefill (per pass): enforce a prefill via JSON Schema — the model must generate it itself; supports OpenAI-style and Gemini sources
- Per-pass option to include the user persona ({{user}})
- Retry from the diff view: the whole chain or from a specific pass
- Per-message context menu: run the pipeline or a single selected pass
- Click words in the full diff to revert or restore individual changes
- Stop actually aborts the HTTP request — generation stops immediately
- Russian localization

Removed from upstream: Dynamic Substitution, Reopen Diff button.

AGPL-3.0, see [LICENSE](LICENSE).
