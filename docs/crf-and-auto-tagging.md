# CRF Sequence Tagging, Suggestions, and Auto-Tagging

This document describes the sequence tagging, interactive suggestion ranking, and batch auto-tagging implementation in EasperWeb. All model training, sequence inference, and dictionary indexing run locally in the browser in JavaScript.

---

## 1. Overview and Scope

### Task Scope: Closed-Class Tagging vs. Open-Class Lexical Glossing
EasperWeb separates token-level annotation into two regimes based on tagset cardinality $K$:

1. **Closed- and Semi-Closed-Class Tags ($K \le 160$)**: Part-of-speech (POS) tags, morphological categories, person/number/tense markers, and clause-role labels can be modeled with a **Linear-Chain Conditional Random Field (CRF)** ([`src/utils/crfTagger.js`](../src/utils/crfTagger.js); Lafferty et al., 2001). Because exact Forward–Backward and Viterbi inference scale as $O(N \cdot K^2)$ per segment of length $N$, CRF training enforces an upper limit of `MAX_RECOMMENDED_CRF_TAGS = 160`.
2. **Open-Class Lexical Glosses ($K > 160$)**: Free-form stem glosses or word translations (often spanning hundreds or thousands of distinct meanings) are outside the scope of the CRF. Open-class lexical glosses come directly from the **Active Lexicon** and previously annotated project corpora via exact or fuzzy lookup, without training a CRF model.

Whether or not a CRF model is used, every live suggestion and batch auto-tagging prediction is scored by a marginal posterior probability $P(y_t = k \mid \mathbf{x}) \in [0, 1]$ and filtered by a single **Min Confidence** threshold.

### Data Flow and Source Files

```
┌───────────────────────┐  ┌───────────────────────┐  ┌───────────────────────┐
│   IndexedDB v4        │  │   IndexedDB v4        │  │   IndexedDB v4        │
│ 'tagger_models' (CRF) │  │ 'lexicons' (Dicts)    │  │ 'projects' (Corpora)  │
└───────────┬───────────┘  └───────────┬───────────┘  └───────────┬───────────┘
            │                          │                          │
            ▼                          ▼                          ▼
┌───────────────────────┐  ┌──────────────────────────────────────────────────┐
│  Linear-Chain CRF     │  │   External Evidence & SymSpell Index             │
│ • src/utils/crfTagger │  │ • src/utils/tagSuggestions.js                    │
│ • taggerModelState    │  │ • src/utils/symSpell.js                          │
└───────────┬───────────┘  └─────────────────────────┬────────────────────────┘
            │                                        │
            └───────────────────┬────────────────────┘
                                │
                                ▼
            ┌────────────────────────────────────────┐
            │     Probabilistic Sequence Decoder     │
            │  • Token & Type Dictionary Constraints │
            │  • Coupled Lexicon/Corpus/Fuzzy Feats  │
            │  • Posterior Marginals P(y_t = k | x)  │
            └───────────────────┬────────────────────┘
               ┌────────────────┴────────────────┐
               ▼                                 ▼
┌──────────────────────────────┐  ┌───────────────────────────────────────────┐
│   Interactive Suggestions    │  │           Batch Auto-Tagging              │
│ • WordSubTierEditor.svelte   │  │ • src/utils/autoTagging.js                │
│ • Clamped Forward-Backward   │  │ • AutoTaggingSettingsPanel.svelte         │
│ • Posterior Badges (%, ≈, ×) │  │ • Min Confidence Threshold                │
└──────────────────────────────┘  └───────────────────────────────────────────┘
```

- [`src/utils/crfTagger.js`](../src/utils/crfTagger.js) — Feature extraction, token-clamped and type-constrained Forward–Backward and Viterbi inference, proximal Elastic Net + AdaGrad training, and `.tagger.json` serialization (including optional bigram stripping).
- [`src/state/taggerModelState.svelte.js`](../src/state/taggerModelState.svelte.js) — IndexedDB persistence (`tagger_models` in [`src/services/db.js`](../src/services/db.js)), runtime `Float64Array` compilation cache, and `.tagger.json` import/export.
- [`src/utils/symSpell.js`](../src/utils/symSpell.js) — Symmetric-delete hash index (Garbe, 2012) for $O(L)$ Damerau–Levenshtein distance-1 lookup.
- [`src/utils/tagSuggestions.js`](../src/utils/tagSuggestions.js) — Extracts external token evidence (lexicon senses, corpus counts, SymSpell neighbor distributions, and type-constraint sets) and computes segment posteriors via the CRF or a Dirichlet-smoothed First-Order HMM.
- [`src/state/tagSuggestionState.svelte.js`](../src/state/tagSuggestionState.svelte.js) — Per-tier suggestion index cache shared across segment editors.
- [`src/utils/autoTagging.js`](../src/utils/autoTagging.js) — Iterative multi-pass auto-tagging governed by `minConfidence`.
- [`src/components/main/AutoTaggingSettingsPanel.svelte`](../src/components/main/AutoTaggingSettingsPanel.svelte) — UI for running auto-tagging (over all segments, a selected time interval, or one segment), training/updating CRF models, and importing/exporting `.tagger.json` files.
- [`src/components/main/WordSubTierEditor.svelte`](../src/components/main/WordSubTierEditor.svelte) — Token-level editor displaying ranked suggestions and posterior/source badges.

---

## 2. Linear-Chain CRF Model (`src/utils/crfTagger.js`)

### 2.1 Feature Templates
For each token position $t \in \{1, \dots, N\}$ in a segment, the feature extractor generates uncoupled observation features $\boldsymbol{\phi}(\mathbf{x}, t)$ (each paired with a $K$-dimensional weight vector) and three coupled observation–label features (each paired with a scalar weight shared across all tags):

| Feature Group | Feature Keys | Description |
| :--- | :--- | :--- |
| **Token Identity** | `bias`, `m0=...`, `bf0=...` | Intercept term, normalized lowercase token form, and token form with attached non-space boundary markers. |
| **Local Token Window** | `m-1`, `m+1`, `bf-2..+2`, `bg:bf-1,0`, `bg:bf0,+1`, `bg:bf-1,+1` | Surrounding token forms within a $\pm 2$ window and adjacent/skip-1 token-pair bigrams (`bg:*`). On corpora with $\ge 20$ segments, singleton `bg:*` features are omitted during training. |
| **Word-Level Context** | `pwFirst`, `pwLast`, `nwFirst`, `utt=BOS`, `utt=EOS` | Neighboring phonological word edges and utterance start/end indicators. |
| **Orthographic Cues** | `cLen=...`, `shape=...`, `redup=...`, `rPre2`, `rSuf2`, `rSuf1`, `isAngleTag` | Character-length bucket, collapsed character-case/digit shape, adjacent reduplication flags, and 1–2 character prefix/suffix strings on tokens of length $\ge 5$. |
| **Boundary Delimiters** *(Morpheme-Aware)* | `ld=...`, `rd=...`, `ld_rd=...`, `role=free\|initial\|medial\|final`, `wIdx`, `wRevIdx`, `wLen`, `wFirst`, `wStem` | When a sub-tier specifies non-space token delimiters (such as `-` or `=`), records left/right boundary characters and intra-word position so free stems (`a`), suffixes (`-a`), and clitics (`=a`) remain distinct. When only whitespace delimiters are used, every token receives `role=free` and `wLen=1`. |
| **Coupled External Signals** (`coupled`) | `in_lexicon(x_t, k)`, `corpus_prob(k \| x_t)`, `fuzzy_prob(k \| x_t)` | Three scalar weights $\boldsymbol{\theta}_{\text{coupled}} = [\theta_{\text{lex}}, \theta_{\text{corp}}, \theta_{\text{fuzzy}}]$ multiplying external lexicon membership, empirical corpus probability, and SymSpell distance-1 neighbor probability. |

When optional **Lexicon Bootstrapping** is enabled during training, `extractLexicalHeadwordFeatures` extracts single-token features (`m0`, `bf0`, `role`, `cLen`, `ld`/`rd`, and 2-character affixes) for dictionary headwords with sample weight `0.5`, omitting `BOS`/`EOS` and transition updates so isolated headwords do not distort utterance-boundary parameters.

### 2.2 Token and Type Constraints in Inference and Training
For a token sequence $\mathbf{x} = (x_1, \dots, x_N)$, let $\mathcal{T}(x_t) \subseteq \{1, \dots, K\}$ denote the allowed tag set at position $t$. Following Täckström et al. (2013), the conditional distribution under token and type constraints is:

$$
P(\mathbf{y} \mid \mathbf{x}) = \frac{\mathbb{I}\!\left[\forall t,\, y_t \in \mathcal{T}(x_t)\right]}{Z(\mathbf{x}, \mathcal{T})} \exp\!\left(\sum_{t=1}^{N} E(t, y_t) + \sum_{t=2}^{N} T[y_{t-1}, y_t]\right)
$$

with local emission potential:

$$
E(t, k) = \mathbf{w}_k^\top \boldsymbol{\phi}(\mathbf{x}, t) + \theta_{\text{lex}}\,\mathbb{I}[k \in \text{Lex}(x_t)] + \theta_{\text{corp}}\,\hat{P}_{\text{corp}}(k \mid x_t) + \theta_{\text{fuzzy}}\,\hat{P}_{\text{fuzzy}}(k \mid x_t)
$$

(plus `bos[k]` at $t=1$ and `eos[k]` at $t=N$). Disallowed states ($k \notin \mathcal{T}(x_t)$) are set to $-\infty$ in both `forwardBackward` and `viterbiDecode`.

This formulation supports three operations with the same inference routines:
1. **Training on Incomplete Annotations (Tsuboi et al., 2008)**: Documentation corpora frequently contain partially annotated segments (some tokens tagged, others blank). For observed token subset $\mathcal{O} \subseteq \{1, \dots, N\}$, maximizing the marginal log-likelihood $\log P(\mathbf{y}_{\mathcal{O}} \mid \mathbf{x}) = \log Z(\mathbf{x}, \mathbf{y}_{\mathcal{O}}) - \log Z(\mathbf{x})$ computes exact clamped vs. unclamped feature expectations via two Forward–Backward passes, allowing partially annotated segments to be used without discarding them or treating blank slots as a label.
2. **Conditioned Interactive Suggestions**: When editing token $t$ in `WordSubTierEditor.svelte`, all other already-filled tags in the segment ($\{j \neq t : y_j \neq \varnothing\}$) are clamped as token constraints, yielding conditioned marginals $P(y_t = k \mid \mathbf{x}, \mathbf{y}_{-t})$.
3. **Type-Dictionary Constraints (Täckström et al., 2013)**: At inference time, if $x_t$ appears in the Active Lexicon or has at least `TYPE_CONSTRAINT_MIN_CORPUS_COUNT = 2` corpus attestations, $\mathcal{T}(x_t)$ is restricted to the union of its attested lexicon and corpus tags:
   - If $|\mathcal{T}(x_t)| = 1$, $P(y_t = k^* \mid \mathbf{x}) = 1.0$.
   - If $|\mathcal{T}(x_t)| \ge 2$ (homographs), probability mass is restricted to the attested senses and apportioned by sequence transitions and contextual features.
   - Words seen only once in the corpus (`count = 1`) and absent from the lexicon remain unconstrained ($\mathcal{T}(x_t) = \{1, \dots, K\}$) and contribute only through `corpus_prob`, so opposing sequence context can still override a single corpus occurrence.

### 2.3 Training and Incremental Update Procedure
`trainOrUpdateCrfModel` optimizes the regularized marginal log-likelihood using stochastic gradient ascent with AdaGrad step sizes (Duchi et al., 2011). Several design choices are included to support small corpora and incremental updates (note that these are modeling choices rather than empirically benchmarked guarantees across languages):

- **Project Selection**: Training defaults to the active project only, with checkboxes to include other saved projects explicitly so unrelated recordings are not mixed inadvertently.
- **Leave-One-Out Coupled Feature Estimation**: During training, `corpus_prob` and `fuzzy_prob` are computed on each token after subtracting that token's own occurrence from the training counts, avoiding trivial self-memorization of `coupled` weights.
- **End-of-Epoch Proximal Elastic Net**: L1 and L2 penalties are applied once per epoch to the full parameter set rather than per token step (avoiding disproportionate shrinkage on frequent words).
- **Iterate Averaging and L2 Prior Anchoring**: Parameters are averaged over the second half of training epochs (Polyak & Juditsky, 1992) with the aim of reducing late-epoch SGD variance. When updating an existing model (*Update Selected*), the L2 penalty shrinks toward the prior model's parameters $\mathbf{w}_{\text{prior}}$ rather than zero, which is intended to regularize updates toward previous weights while accommodating newly added data or tags; empirical evaluation on target corpora is needed to measure retention under domain or dialect shift.

### 2.4 `.tagger.json` Format and Data-Privacy Considerations
Trained models are stored in IndexedDB and can be exported as JSON files (`format: "easper-crf-tagger-v1"`). Weights with $|\mathbf{w}_{f,k}| < 5 \times 10^{-4}$ are omitted and remaining values are rounded to 4 decimal places.

**Privacy and Vocabulary Disclosure**: An exported `.tagger.json` file **contains no audio and no complete utterances, but does contain individual word forms** (e.g., `m0=blong`, `m-1=...`, `pwFirst=...`) **and, by default, word pairs** (`bg:*` features). Consequently, the training vocabulary and two-word collocations can be recovered by inspecting the JSON keys. For language communities where personal names, clan names, or restricted cultural/sacred vocabulary are sensitive, `.tagger.json` files should be treated with the same access controls as word lists. To reduce local phrase recoverability when sharing models, the Auto Tagging panel provides an **Exclude word-pair (bigram) features on export** checkbox (`stripBigramFeaturesFromModel`), which removes all `bg:*` entries before saving the file (individual word forms remain).

---

## 3. External Evidence, SymSpell, and HMM Fallback

### 3.1 Corpus, Lexicon, and SymSpell Indexing (`src/utils/symSpell.js`, `src/utils/tagSuggestions.js`)
`buildTagSuggestionIndex` compiles an in-memory index from the enabled lookup sources:
- **Multi-Sense Lexicon**: Maps each normalized headword to the `Set` of all non-empty values in the selected lexicon field, preserving multiple entries for homographs.
- **Weighted Corpus Counts**: Tallies word–tag occurrences, utterance-initial (`bos`), utterance-final (`eos`), and tag-bigram (`prevTag -> tag`) counts across the current project (weight `1.0`) and matching tokenised sub-tiers in other saved projects (weight `0.7`).
- **SymSpell Distance-1 Lookup**: Pre-computes all single-character deletions for vocabulary items of length $\ge 3$ (Garbe, 2012). For unknown tokens of length $\ge 3$ (absent from both lexicon and corpus), `findSymSpellDistanceOne` retrieves vocabulary neighbors within Damerau–Levenshtein distance 1 (one insertion, deletion, substitution, or adjacent transposition; Damerau, 1964) in $O(L)$ hash lookups to form an empirical neighbor distribution $\hat{P}_{\text{fuzzy}}(k \mid x_t)$.

### 3.2 Decoding Without a CRF Model (Dirichlet-Smoothed First-Order HMM)
When no CRF model is selected (for example, before training a tagger or on open-class tiers with $> 160$ tags), `inferSegmentTagPosteriors` runs the same `forwardBackward` and `viterbiDecode` functions over a First-Order Hidden Markov Model estimated from `buildTagSuggestionIndex`:
- **Transitions**: Dirichlet-smoothed tag bigrams $\log \frac{c(j \to k) + \alpha_{\text{trans}} P_0(k)}{c(j) + \alpha_{\text{trans}}}$ when *Use context* is enabled, or $\log P_0(k)$ when *Use context* is disabled, where $P_0(k) = \frac{c(k) + \alpha_0}{\sum_{k'} c(k') + K \alpha_0}$.
- **Scaled Emissions**: By Bayes' rule, $\log \frac{P(x_t \mid y_t = k)}{P(x_t)} = \log \frac{P(y_t = k \mid x_t)}{P_0(k)}$, which differs from $\log P(x_t \mid y_t = k)$ only by a tag-independent constant canceled in $Z(\mathbf{x})$. Token clamping and $\mathcal{T}(x_t)$ type constraints apply identically in both CRF and HMM modes.

### 3.3 Acceptance Criterion and Multi-Pass Convergence (`src/utils/autoTagging.js`)
To reduce low-confidence errors during batch **Auto Tag All**, **Auto Tag Range**, or **Tag Selected**:
1. At each unlocked token $t$, the Viterbi tag $\hat{y}_t$ is accepted if and only if its evidence source is enabled (*Fuzzy match unknown words* for fuzzy-only tokens; *Predict unseen words from context* for unseen tokens without a CRF model) **and** its marginal posterior satisfies:
   $$P(y_t = \hat{y}_t \mid \mathbf{x}) \ge \text{Min Confidence}$$
2. Newly accepted tags act as clamped constraints for neighboring tokens (and update corpus statistics when *Current Project* is enabled). `autoTagSegments` therefore repeats sequence inference until no tags change or `MAX_PASSES = 6` is reached (with state-signature cycle detection), recording the entire converged result as a single **Undo** step.

---

## 4. Hyperparameters and Constants

The table below lists the fixed constants and default settings across [`crfTagger.js`](../src/utils/crfTagger.js), [`tagSuggestions.js`](../src/utils/tagSuggestions.js), [`symSpell.js`](../src/utils/symSpell.js), [`autoTagging.js`](../src/utils/autoTagging.js), and [`AutoTaggingSettingsPanel.svelte`](../src/components/main/AutoTaggingSettingsPanel.svelte):

| Parameter | Value | Location | Rationale |
| :--- | :--- | :--- | :--- |
| `MAX_RECOMMENDED_CRF_TAGS` | `160` | `crfTagger.js` | Caps $O(N \cdot K^2)$ decoding latency and restricts CRF training to closed/semi-closed tagsets. |
| Auto epoch schedule | `36` (`<40` segs), `28` (`<120`), `22` (`<350`), `16` (`<800`), `12` (`≥800`); `×0.75` (min `12`) for updates | `crfTagger.js` | Compensates for fewer gradient updates per epoch on small corpora while limiting runtime on larger corpora. |
| Validation hold-out | `15%` (`2–60` segs, when `≥8` segs exist) | `crfTagger.js` | Estimates held-out token accuracy (`meta.valAccuracy`) and chooses stopping epoch (`bestEpoch + 2`) before training on all selected data. |
| Base learning rate (`lrBase`) | `0.50` (new), `0.28` (update); AdaGrad init `1e-2` | `crfTagger.js` | Standard step size for AdaGrad on sparse binary CRF features; reduced during incremental updates to limit drift. |
| Cosine LR decay | `1.0×` $\rightarrow$ `0.25×` of `lrBase` | `crfTagger.js` | Smoothly reduces step size in later epochs without stalling updates completely. |
| Elastic Net (`c1`, `c2`) | New: `0.003`, `0.006`; Update: `0.0015`, `0.025` (`0.5× c1` on transitions) | `crfTagger.js` | L1 prunes noisy coincidence features; stronger L2 on updates anchors parameters toward `w_prior`. |
| Iterate averaging window | Final `50%` of epochs | `crfTagger.js` | Polyak–Ruppert tail averaging to dampen late-epoch SGD variance. |
| Coupled prior (`priorCoupled`) | `[2.0, 2.2, 1.8]` (`[lex, corp, fuzzy]`); legacy fallback `[1.8, 2.2, 1.4]` | `crfTagger.js` | Non-negative anchor ensuring external lexicon/corpus/fuzzy signals remain active even if absent during training. |
| Out-of-training tag offset | `-3.5` | `crfTagger.js` | Low baseline log-prior for tags dynamically added at test time so they do not outscore regularized trained tags on unconstrained words. |
| Lexical sample weight | `0.5` | `crfTagger.js` | Reduces influence of isolated dictionary headwords relative to in-context corpus tokens during training. |
| Singleton bigram filter | Count `≥ 2` when `≥ 20` segments | `crfTagger.js` | Drops once-occurring `bg:*` features on medium/large corpora to curb feature count and overfitting. |
| `PRUNE_THRESHOLD` | `5e-4` (4-decimal rounding) | `crfTagger.js` | Strips near-zero residual weights upon serialization to reduce `.tagger.json` file size. |
| Cross-project weight | `0.7` (vs. `1.0` current project) | `tagSuggestions.js` | Gives higher weight to annotations from the current recording/speaker than from other saved projects. |
| `TYPE_CONSTRAINT_MIN_CORPUS_COUNT` | `2` (or `≥ 1` in Active Lexicon) | `tagSuggestions.js` | Requires at least two corpus attestations before applying a hard type mask when a word is not in the curated lexicon. |
| `MIN_FUZZY_WORD_LEN` & edit limit | Length `≥ 3`, Damerau distance `1` | `symSpell.js` | Avoids spurious distance-1 matches on 1–2 character particles and affixes. |
| HMM smoothing constants | `alpha0 = 1.0`, `dirichletMass = 2.0`, `eos × 0.35`, `smooth = 0.25`, `eps = 0.18` | `tagSuggestions.js` | Prevents zero probabilities in sparse corpora when running Forward–Backward without a CRF model. |
| Default `Min Confidence` | `70%` in UI (`0.60` function default) | `AutoTaggingSettingsPanel.svelte`, `autoTagging.js` | Rejects 50/50 homograph splits and low-confidence sequence predictions while accepting unambiguous (`100%`) and single-count (`~84%`) corpus matches. |
| `MAX_PASSES` | `6` (with cycle detection) | `autoTagging.js` | Bounds iterative anchor propagation across passes and prevents oscillation in Overwrite mode. |

---

## 5. Limitations

1. **Error Propagation Across Iterative Passes**: Because predictions exceeding `Min Confidence` become clamped token constraints for remaining tokens (and enter corpus counts when *Current Project* is active), an erroneous high-confidence prediction in Pass 1 can bias adjacent predictions in subsequent passes. Raising `Min Confidence` reduces this risk at the cost of lower recall.
2. **Incomplete Tag Dictionaries for Homographs**: Hard type constraints $\mathcal{T}(x_t)$ assume that all valid tags for a lexicon word (or a word attested $\ge 2$ times in the corpus) have already been recorded. If a known word appears in a previously unattested grammatical category, the mask $\mathcal{T}(x_t)$ blocks the unattested tag until the lexicon or token annotation is updated manually. In addition, homographs appearing in locally identical syntactic contexts cannot be disambiguated by a first-order linear-chain model.
3. **Orthography, Script, and Morphology Sensitivity in Fuzzy Matching**: SymSpell distance-1 matching operates on JavaScript string code units for tokens of length $\ge 3$. It does not normalize Unicode composition (NFC vs. NFD combining marks), treat multi-character digraphs as single phonological units, or model multi-edit phonological alternations. Conversely, in inflectional paradigms where distinct grammatical forms differ by a single character, distance-1 fuzzy matching on an out-of-vocabulary form may transfer a neighbor's tag inappropriately; disabling *Fuzzy match unknown words* avoids this behavior.
4. **Vocabulary Recovery from Exported Models**: As noted in Section 2.4, `.tagger.json` files store surface word forms in feature keys (`m0=...`, `m-1=...`, `pwFirst=...`) and, unless excluded at export, adjacent word pairs (`bg:*`). Models trained on restricted or culturally sensitive recordings should not be distributed publicly.
5. **Pre-Tokenized Boundaries Only**: Delimiter features (`ld`, `rd`, `role`) preserve boundaries produced by the sub-tier's configured splitters (e.g., `-`, `=`), but the tagger does not perform automatic morphological segmentation on unsegmented surface words.

---

## 6. References

- Damerau, F. J. (1964). A technique for computer detection and correction of spelling errors. *Communications of the ACM*, 7(3), 171–176.
- Duchi, J., Hazan, E., & Singer, Y. (2011). Adaptive subgradient methods for online learning and stochastic optimization. *Journal of Machine Learning Research*, 12, 2121–2159.
- Garbe, W. (2012). *SymSpell: 1,000,000x faster spelling correction & fuzzy search through Symmetric Delete spelling correction algorithm*. https://github.com/wolfgarbe/SymSpell
- Lafferty, J., McCallum, A., & Pereira, F. C. N. (2001). Conditional random fields: Probabilistic models for segmenting and labeling sequence data. In *Proceedings of the 18th International Conference on Machine Learning (ICML)* (pp. 282–289).
- Polyak, B. T., & Juditsky, A. B. (1992). Acceleration of stochastic approximation by averaging. *SIAM Journal on Control and Optimization*, 30(4), 838–855.
- Täckström, O., Das, D., Petrov, S., McDonald, R., & Nivre, J. (2013). Token and type constraints for cross-lingual part-of-speech tagging. *Transactions of the Association for Computational Linguistics (TACL)*, 1, 1–12.
- Tsuboi, Y., Kashima, H., Mori, S., Oda, H., & Matsumoto, Y. (2008). Training conditional random fields using incomplete annotations. In *Proceedings of the 22nd International Conference on Computational Linguistics (COLING)* (pp. 897–904).
