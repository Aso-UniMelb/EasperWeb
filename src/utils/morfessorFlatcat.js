/**
 * Pure-JS Port of Morfessor FlatCat (Category-HMM Unsupervised & Semi-Supervised Morphological Segmentation)
 *
 * Adapted from `aalto-speech/flatcat` (`flatcat/flatcat.py`, `flatcat/categorizationscheme.py`):
 *   Copyright (c) 2014, Stig-Arne Grönroos, Sami Virpioja, Peter Smit, Mikko Kurimo
 *   Aalto University — Licensed under the Simplified 2-Clause BSD License.
 *
 * Models word-internal sequential morphotactics with a 4-category Hidden Markov Model:
 *   - PRE (Prefix), STM (Stem), SUF (Suffix), ZZZ (Non-morpheme fragment) + '#' (Word boundary)
 *   - Left/right context perplexity (accessor variety) and morph-length sigmoids
 *   - Split, context-sensitive bimorph Join, and Viterbi Resegment local-search operators
 *   - HeuristicPostprocessor (`--remove-nonmorphemes`) to merge/retag residual ZZZ fragments
 *   - Optional smoothed unseen-stem Viterbi fallback for OOV words containing novel roots + known affixes
 */

import {
  MORFESSOR_FORMAT_ID,
  DEFAULT_MORPHEME_DELIMITER,
  LexiconEncoding,
  CorpusEncoding,
  MorphLengthCorpusWeight,
  MorfessorBaselineModel,
  splitGraphemes,
  getCountModifier,
  extractCorpusFromSources,
} from './morfessor.js';

export const WORD_BOUNDARY = '#';
export const CATEGORIES = Object.freeze(['PRE', 'STM', 'SUF', 'ZZZ']);
export const CATEGORIES_WB = Object.freeze([
  'PRE',
  'STM',
  'SUF',
  'ZZZ',
  WORD_BOUNDARY,
]);

export const CAT_PRE = 0;
export const CAT_STM = 1;
export const CAT_SUF = 2;
export const CAT_ZZZ = 3;
export const CAT_WB = 4;

export const DEFAULT_CATEGORY = 'STM';
export const LOGPROB_ZERO = 1000000.0;
const EXTRA_ZERO = LOGPROB_ZERO * LOGPROB_ZERO;
const TAG_EXTRA_ZERO = LOGPROB_ZERO * 100.0;
const LOG_C = Math.log(2.865);

const CAT_INDEX = Object.freeze({
  PRE: CAT_PRE,
  STM: CAT_STM,
  SUF: CAT_SUF,
  ZZZ: CAT_ZZZ,
  [WORD_BOUNDARY]: CAT_WB,
});

// Context flags matching categorizationscheme.py
const CONTEXT_FLAG_INITIAL = 1;
const CONTEXT_FLAG_FINAL = 2;
const CONTEXT_TYPE_INTERNAL = 0;

// 5x5 boolean table of forbidden transitions: (WB,WB), (PRE,WB), (PRE,SUF), (WB,SUF)
const FORBIDDEN_TRANSITIONS = new Uint8Array(25);
FORBIDDEN_TRANSITIONS[CAT_WB * 5 + CAT_WB] = 1;
FORBIDDEN_TRANSITIONS[CAT_PRE * 5 + CAT_WB] = 1;
FORBIDDEN_TRANSITIONS[CAT_PRE * 5 + CAT_SUF] = 1;
FORBIDDEN_TRANSITIONS[CAT_WB * 5 + CAT_SUF] = 1;

const FORBIDDEN_WITH_NO_ZZZ = new Uint8Array(FORBIDDEN_TRANSITIONS);
FORBIDDEN_WITH_NO_ZZZ[CAT_WB * 5 + CAT_ZZZ] = 1;
FORBIDDEN_WITH_NO_ZZZ[CAT_PRE * 5 + CAT_ZZZ] = 1;
FORBIDDEN_WITH_NO_ZZZ[CAT_STM * 5 + CAT_ZZZ] = 1;
FORBIDDEN_WITH_NO_ZZZ[CAT_SUF * 5 + CAT_ZZZ] = 1;

const VALID_TRANSITION_PAIRS = (() => {
  const pairs = [];
  for (let c1 = 0; c1 < 5; c1++) {
    for (let c2 = 0; c2 < 5; c2++) {
      if (!FORBIDDEN_TRANSITIONS[c1 * 5 + c2]) {
        pairs.push([c1, c2]);
      }
    }
  }
  return pairs;
})();

export function zlog(x) {
  if (!(x > 0)) return LOGPROB_ZERO;
  return -Math.log(x);
}

export function sigmoid(value, threshold, slope) {
  const z = -slope * (value - threshold);
  if (z > 500) return 0.0;
  if (z < -500) return 1.0;
  return 1.0 / (1.0 + Math.exp(z));
}

export function universalPrior(positiveNumber) {
  return LOG_C + Math.log(Math.max(1e-12, positiveNumber));
}

/**
 * Estimates a sensible corpus-size-aware perplexity threshold when `'auto'` is used,
 * bridging small fieldwork corpora (5–20) and large corpora (100+).
 *
 * @param {number} numWordTypes
 * @returns {number}
 */
export function estimateAutoPerplexityThreshold(numWordTypes) {
  const v = Math.max(1, Number(numWordTypes) || 1);
  // Scales smoothly from small fieldwork corpora (V=100 -> 4, V=600 -> 6, V=1200 -> 8)
  // up to large corpora (V=5000 -> 14, V=50000 -> 42, V=250000 -> 92).
  return Math.max(
    4,
    Math.min(150, Number((0.18 * Math.sqrt(v) + 1.5).toFixed(1))),
  );
}

/**
 * Represents a morph paired with an optional category ('PRE' | 'STM' | 'SUF' | 'ZZZ' | null).
 */
export class CategorizedMorph {
  /**
   * @param {string} morph
   * @param {string|null} [category=null]
   */
  constructor(morph, category = null) {
    this.morph = morph;
    this.category = category;
    this._atomLen = -1;
  }

  get atomLength() {
    if (this._atomLen < 0) {
      this._atomLen =
        this.morph === WORD_BOUNDARY ? 0 : splitGraphemes(this.morph).length;
    }
    return this._atomLen;
  }

  toString() {
    return this.category ? `${this.morph}/${this.category}` : this.morph;
  }
}

function detagMorph(m) {
  return m instanceof CategorizedMorph ? m.morph : String(m);
}

function detagWord(segments) {
  const out = new Array(segments.length);
  for (let i = 0; i < segments.length; i++) {
    out[i] = detagMorph(segments[i]);
  }
  return out;
}

function analysesEqual(a, b) {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].morph !== b[i].morph || a[i].category !== b[i].category) {
      return false;
    }
  }
  return true;
}

function computePerplexityFromMap(counterMap) {
  if (typeof counterMap === 'number') {
    if (counterMap <= 0) return 1.0;
    let entropy = 0.0;
    const p = 1.0 / counterMap;
    for (let i = 0; i < counterMap; i++) {
      entropy -= p * Math.log(p);
    }
    return Math.exp(entropy);
  }
  let total = 0.0;
  for (const v of counterMap.values()) total += v;
  if (total <= 0) return 1.0;
  let entropy = 0.0;
  for (const v of counterMap.values()) {
    if (v > 0) {
      const p = v / total;
      entropy -= p * Math.log(p);
    }
  }
  return Math.exp(entropy);
}

const DEFAULT_MORPH_CONTEXT = Object.freeze({
  count: 0,
  leftPerplexity: 1.0,
  rightPerplexity: 1.0,
});

/**
 * Morph usage properties computing P(Category | Morph) from left/right perplexity and morph length.
 */
export class MorphUsageProperties {
  constructor({
    pplThreshold = 100,
    pplSlope = null,
    lengthThreshold = 3.0,
    lengthSlope = 2.0,
    typePerplexity = false,
    minPerplexityLength = 4,
    prePplThreshold = null,
    uncappedPpl = false,
    pythonStringSplitBugCompat = false,
  } = {}) {
    this._pplThreshold =
      pplThreshold == null ? 100.0 : Number(pplThreshold) || 100.0;
    this._prePplThreshold =
      prePplThreshold == null
        ? this._pplThreshold
        : Number(prePplThreshold) || this._pplThreshold;
    this._lengthThreshold = Number(lengthThreshold) || 3.0;
    this._lengthSlope = Number(lengthSlope) || 2.0;
    this.typePerplexity = Boolean(typePerplexity);
    this._minPerplexityLength =
      minPerplexityLength == null ? 4 : Number(minPerplexityLength);
    this._pplSlope =
      pplSlope != null ? Number(pplSlope) : 10.0 / this._pplThreshold;
    this._prePplSlope =
      pplSlope != null ? Number(pplSlope) : 10.0 / this._prePplThreshold;
    this._uncappedPpl = Boolean(uncappedPpl);
    this._pythonStringSplitBugCompat = Boolean(pythonStringSplitBugCompat);

    /** @type {Map<string, { count: number, leftPerplexity: number, rightPerplexity: number }>} */
    this._contexts = new Map();
    /** @type {Map<string, Float64Array>} */
    this._condprobCache = new Map();
    /** @type {Float64Array|null} */
    this._categoryTokenCount = null;
    /** @type {Float64Array|null} */
    this._zlctc = null;
  }

  getParams() {
    return {
      'perplexity-threshold': this._pplThreshold,
      'pre-perplexity-threshold': this._prePplThreshold,
      'perplexity-slope': this._pplSlope,
      'pre-perplexity-slope': this._prePplSlope,
      'length-threshold': this._lengthThreshold,
      'length-slope': this._lengthSlope,
      'type-perplexity': this.typePerplexity,
      'min-perplexity-length': this._minPerplexityLength,
    };
  }

  setParams(params = {}) {
    if (params['perplexity-threshold'] != null) {
      this._pplThreshold = Number(params['perplexity-threshold']);
      if (params['perplexity-slope'] == null) {
        this._pplSlope = 10.0 / this._pplThreshold;
      }
    }
    if (params['pre-perplexity-threshold'] != null) {
      this._prePplThreshold = Number(params['pre-perplexity-threshold']);
      if (params['pre-perplexity-slope'] == null) {
        this._prePplSlope = 10.0 / this._prePplThreshold;
      }
    }
    if (params['perplexity-slope'] != null) {
      this._pplSlope = Number(params['perplexity-slope']);
    }
    if (params['pre-perplexity-slope'] != null) {
      this._prePplSlope = Number(params['pre-perplexity-slope']);
    }
    if (params['length-threshold'] != null) {
      this._lengthThreshold = Number(params['length-threshold']);
    }
    if (params['length-slope'] != null) {
      this._lengthSlope = Number(params['length-slope']);
    }
    if (params['type-perplexity'] != null) {
      this.typePerplexity = Boolean(params['type-perplexity']);
    }
    if (params['min-perplexity-length'] != null) {
      this._minPerplexityLength = Number(params['min-perplexity-length']);
    }
    this._condprobCache.clear();
    this._categoryTokenCount = null;
    this._zlctc = null;
  }

  clear() {
    this._contexts.clear();
    this._condprobCache.clear();
    this._categoryTokenCount = null;
    this._zlctc = null;
  }

  /**
   * @param {() => Array<[number, Array<string>]>} segFunc
   */
  calculateUsageFeatures(segFunc) {
    this.clear();
    /** @type {Map<string, { count: number, left: Map<string, number>, right: Map<string, number> }>} */
    const builders = new Map();
    const rows = segFunc();

    for (let r = 0; r < rows.length; r++) {
      const [rcount, segments] = rows[r];
      const pcount = this.typePerplexity ? 1 : rcount;
      const segLen = segments.length;

      for (let i = 0; i < segLen; i++) {
        const morph = segments[i];
        let b = builders.get(morph);
        if (!b) {
          b = { count: 0, left: new Map(), right: new Map() };
          builders.set(morph, b);
        }

        // Left neighbor
        let leftNeighbour = null;
        if (i === 0) {
          leftNeighbour = WORD_BOUNDARY;
        } else {
          const prevM = segments[i - 1];
          if (splitGraphemes(prevM).length >= this._minPerplexityLength) {
            leftNeighbour = prevM;
          }
        }
        if (leftNeighbour !== null) {
          b.left.set(leftNeighbour, (b.left.get(leftNeighbour) || 0) + pcount);
        }

        // Right neighbor
        let rightNeighbour = null;
        if (i === segLen - 1) {
          rightNeighbour = WORD_BOUNDARY;
        } else {
          const nextM = segments[i + 1];
          if (splitGraphemes(nextM).length >= this._minPerplexityLength) {
            rightNeighbour = nextM;
          }
        }
        if (rightNeighbour !== null) {
          b.right.set(
            rightNeighbour,
            (b.right.get(rightNeighbour) || 0) + pcount,
          );
        }

        b.count += rcount;
      }
    }

    for (const [morph, b] of builders.entries()) {
      const ctx = {
        count: b.count,
        leftPerplexity: computePerplexityFromMap(b.left),
        rightPerplexity: computePerplexityFromMap(b.right),
      };
      if (
        ctx.count !== 0 ||
        ctx.leftPerplexity !== 1.0 ||
        ctx.rightPerplexity !== 1.0
      ) {
        this._contexts.set(morph, ctx);
      }
    }
  }

  /**
   * Returns Float64Array(4) of [P(PRE|m), P(STM|m), P(SUF|m), P(ZZZ|m)].
   * @param {string} morph
   * @returns {Float64Array}
   */
  condprobs(morph) {
    let cached = this._condprobCache.get(morph);
    if (cached) return cached;

    const context = this._contexts.get(morph) || DEFAULT_MORPH_CONTEXT;
    const morphLen = splitGraphemes(morph).length;

    const prelike = sigmoid(
      context.rightPerplexity,
      this._prePplThreshold,
      this._prePplSlope,
    );
    const suflike = sigmoid(
      context.leftPerplexity,
      this._pplThreshold,
      this._pplSlope,
    );
    const stmlike = sigmoid(morphLen, this._lengthThreshold, this._lengthSlope);

    let pNonmorpheme = (1.0 - prelike) * (1.0 - suflike) * (1.0 - stmlike);
    let pPre = 0.0;
    let pSuf = 0.0;
    let pStm = 0.0;

    if (pNonmorpheme < 1.0) {
      if (pNonmorpheme < 0.001) pNonmorpheme = 0.001;
      const denom = prelike * prelike + suflike * suflike + stmlike * stmlike;
      if (denom > 0) {
        const normcoeff = (1.0 - pNonmorpheme) / denom;
        pPre = prelike * prelike * normcoeff;
        pSuf = suflike * suflike * normcoeff;
        pStm = Math.max(0.0, 1.0 - pPre - pSuf - pNonmorpheme);
      } else {
        pStm = Math.max(0.0, 1.0 - pNonmorpheme);
      }
    }

    cached = new Float64Array([pPre, pStm, pSuf, pNonmorpheme]);
    this._condprobCache.set(morph, cached);
    return cached;
  }

  _ensureMarginalizer() {
    if (!this._categoryTokenCount) {
      const totals = new Float64Array(4);
      for (const [morph, ctx] of this._contexts.entries()) {
        if (ctx.count > 0) {
          const cp = this.condprobs(morph);
          totals[0] += ctx.count * cp[0];
          totals[1] += ctx.count * cp[1];
          totals[2] += ctx.count * cp[2];
          totals[3] += ctx.count * cp[3];
        }
      }
      this._categoryTokenCount = totals;
      this._zlctc = null;
    }
    return this._categoryTokenCount;
  }

  get categoryTokenCount() {
    return this._ensureMarginalizer();
  }

  zlogCategoryTokenCount() {
    if (!this._zlctc) {
      const ctc = this._ensureMarginalizer();
      this._zlctc = new Float64Array([
        zlog(ctc[0]),
        zlog(ctc[1]),
        zlog(ctc[2]),
        zlog(ctc[3]),
      ]);
    }
    return this._zlctc;
  }

  featureCost(morph) {
    const ctx = this._contexts.get(morph) || DEFAULT_MORPH_CONTEXT;
    return (
      universalPrior(ctx.rightPerplexity) + universalPrior(ctx.leftPerplexity)
    );
  }

  estimateContexts(oldMorphs, newMorphs, maxContexts = null) {
    const maxPpl =
      !this._uncappedPpl && maxContexts != null
        ? computePerplexityFromMap(maxContexts)
        : Infinity;

    let leftParentKey;
    let rightParentKey;
    if (typeof oldMorphs === 'string') {
      if (this._pythonStringSplitBugCompat) {
        const g = splitGraphemes(oldMorphs);
        leftParentKey = g[0] || oldMorphs;
        rightParentKey = g[g.length - 1] || oldMorphs;
      } else {
        leftParentKey = oldMorphs;
        rightParentKey = oldMorphs;
      }
    } else {
      leftParentKey = oldMorphs[0];
      rightParentKey = oldMorphs[oldMorphs.length - 1];
    }

    const temporaries = [];
    for (let i = 0; i < newMorphs.length; i++) {
      const morph = newMorphs[i];
      if (this.has(morph)) continue;

      let lPpl = 1.0;
      if (i === 0) {
        lPpl = (this._contexts.get(leftParentKey) || DEFAULT_MORPH_CONTEXT)
          .leftPerplexity;
        if (!this._uncappedPpl) lPpl = Math.min(lPpl, maxPpl);
      }

      let rPpl = 1.0;
      if (i === newMorphs.length - 1) {
        rPpl = (this._contexts.get(rightParentKey) || DEFAULT_MORPH_CONTEXT)
          .rightPerplexity;
        if (!this._uncappedPpl) rPpl = Math.min(rPpl, maxPpl);
      }

      if (lPpl !== 1.0 || rPpl !== 1.0) {
        this._contexts.set(morph, {
          count: 0,
          leftPerplexity: lPpl,
          rightPerplexity: rPpl,
        });
      } else {
        this._contexts.delete(morph);
      }
      this._condprobCache.delete(morph);
      temporaries.push(morph);
    }
    return temporaries;
  }

  removeTemporaries(temporaries) {
    for (const morph of temporaries) {
      const ctx = this._contexts.get(morph);
      if (ctx && ctx.count > 0) continue;
      this._contexts.delete(morph);
      this._condprobCache.delete(morph);
    }
  }

  has(morph) {
    const ctx = this._contexts.get(morph);
    return Boolean(ctx && ctx.count > 0);
  }

  seenMorphs() {
    const out = [];
    for (const [morph, ctx] of this._contexts.entries()) {
      if (ctx.count > 0) out.push(morph);
    }
    return out;
  }

  count(morph) {
    const ctx = this._contexts.get(morph);
    return ctx ? ctx.count : 0;
  }

  setCount(morph, newCount) {
    const oldCount = this.count(morph);
    if (this._categoryTokenCount && oldCount > 0) {
      const cp = this.condprobs(morph);
      this._categoryTokenCount[0] -= oldCount * cp[0];
      this._categoryTokenCount[1] -= oldCount * cp[1];
      this._categoryTokenCount[2] -= oldCount * cp[2];
      this._categoryTokenCount[3] -= oldCount * cp[3];
    }

    const prev = this._contexts.get(morph) || DEFAULT_MORPH_CONTEXT;
    if (
      newCount === 0 &&
      prev.leftPerplexity === 1.0 &&
      prev.rightPerplexity === 1.0
    ) {
      this._contexts.delete(morph);
    } else {
      this._contexts.set(morph, {
        count: newCount,
        leftPerplexity: prev.leftPerplexity,
        rightPerplexity: prev.rightPerplexity,
      });
    }

    if (this._categoryTokenCount && newCount > 0) {
      const cp = this.condprobs(morph);
      this._categoryTokenCount[0] += newCount * cp[0];
      this._categoryTokenCount[1] += newCount * cp[1];
      this._categoryTokenCount[2] += newCount * cp[2];
      this._categoryTokenCount[3] += newCount * cp[3];
    }
    this._zlctc = null;
  }

  static contextType(prevCat, nextCat) {
    let ctype = CONTEXT_TYPE_INTERNAL;
    if (prevCat === WORD_BOUNDARY || prevCat === 'PRE') {
      ctype += CONTEXT_FLAG_INITIAL;
    }
    if (nextCat === WORD_BOUNDARY || nextCat === 'SUF') {
      ctype += CONTEXT_FLAG_FINAL;
    }
    return ctype;
  }
}

/**
 * Lexicon encoding cost for FlatCat (character cost + Rissanen universal prior on perplexities).
 */
export class FlatcatLexiconEncoding extends LexiconEncoding {
  constructor(morphUsage) {
    super();
    this._morphUsage = morphUsage;
    this.logfeaturesum = 0.0;
  }

  clear() {
    this.logtokensum = 0.0;
    this.logfeaturesum = 0.0;
    this.tokens = 0;
    this.boundaries = 0;
    this.atoms.clear();
  }

  add(morph) {
    const atoms = splitGraphemes(morph);
    super.add(atoms);
    this.logfeaturesum += this._morphUsage.featureCost(morph);
  }

  remove(morph) {
    const atoms = splitGraphemes(morph);
    super.remove(atoms);
    this.logfeaturesum -= this._morphUsage.featureCost(morph);
  }

  getCost() {
    if (this.boundaries <= 0) return 0.0;
    const n = this.tokens + this.boundaries;
    if (n <= 0) return 0.0;
    return (
      n * Math.log(n) -
      this.boundaries * Math.log(this.boundaries) -
      this.logtokensum +
      this.permutationsCost() +
      this.logfeaturesum +
      this.frequencyDistributionCost()
    );
  }

  getCodelength(morph) {
    const atoms = splitGraphemes(morph);
    return super.getCodelength(atoms) + this._morphUsage.featureCost(morph);
  }
}

/**
 * Corpus & HMM grammar encoding cost for FlatCat.
 */
export class FlatcatEncoding extends CorpusEncoding {
  constructor(morphUsage, lexiconEncoding, weight = 1.0) {
    super(lexiconEncoding, weight);
    this._morphUsage = morphUsage;
    /** @type {Map<string, Float64Array>} */
    this._emissionCounts = new Map();
    this._transitionCounts = new Float64Array(25);
    this._catTagCount = new Float64Array(5);

    this._logTransitionProbCache = new Float64Array(25);
    this._transitionCacheValid = false;
    /** @type {Map<string, Float64Array>} */
    this._emissionProbCache = new Map();

    this.logcondprobsum = 0.0;
  }

  clearTransitionCounts() {
    this._transitionCounts.fill(0);
    this._catTagCount.fill(0);
    this._transitionCacheValid = false;
  }

  clearTransitionCache() {
    this._transitionCacheValid = false;
  }

  clearEmissionCounts() {
    this.tokens = 0;
    this.logtokensum = 0.0;
    this.logcondprobsum = 0.0;
    this._emissionCounts.clear();
    this._emissionProbCache.clear();
  }

  clearEmissionCache() {
    this._emissionProbCache.clear();
  }

  updateTransitionCount(prevCat, nextCat, diffCount) {
    const pIdx = typeof prevCat === 'number' ? prevCat : CAT_INDEX[prevCat];
    const nIdx = typeof nextCat === 'number' ? nextCat : CAT_INDEX[nextCat];
    this._transitionCounts[pIdx * 5 + nIdx] += diffCount;
    this._catTagCount[pIdx] += diffCount;
  }

  _ensureTransitionCache() {
    if (this._transitionCacheValid) return;
    for (let p = 0; p < 5; p++) {
      const denom = this._catTagCount[p];
      const zDenom = zlog(denom);
      for (let n = 0; n < 5; n++) {
        const idx = p * 5 + n;
        if (denom <= 0) {
          this._logTransitionProbCache[idx] = LOGPROB_ZERO;
        } else {
          this._logTransitionProbCache[idx] =
            zlog(this._transitionCounts[idx]) - zDenom;
        }
      }
    }
    this._transitionCacheValid = true;
  }

  logTransitionProbIdx(prevIdx, nextIdx) {
    this._ensureTransitionCache();
    return this._logTransitionProbCache[prevIdx * 5 + nextIdx];
  }

  logTransitionProb(prevCat, nextCat) {
    return this.logTransitionProbIdx(CAT_INDEX[prevCat], CAT_INDEX[nextCat]);
  }

  _emissionHelper(morph) {
    let cached = this._emissionProbCache.get(morph);
    if (cached) return cached;

    const count = this._morphUsage.count(morph);
    const zlcount = zlog(count);
    const zlctc = this._morphUsage.zlogCategoryTokenCount();
    const condprobs = this._morphUsage.condprobs(morph);

    cached = new Float64Array(4);
    for (let c = 0; c < 4; c++) {
      if (this._catTagCount[c] <= 0 || count <= 0) {
        cached[c] = LOGPROB_ZERO;
      } else {
        cached[c] = zlcount + zlog(condprobs[c]) - zlctc[c];
      }
    }

    if (this._emissionProbCache.size > 50000) {
      this._emissionProbCache.clear();
    }
    this._emissionProbCache.set(morph, cached);
    return cached;
  }

  logEmissionProbIdx(catIdx, morph, extraZero = false) {
    const val = this._emissionHelper(morph)[catIdx];
    if (extraZero && val >= LOGPROB_ZERO) {
      return val * val;
    }
    return val;
  }

  logEmissionProb(category, morph, extraZero = false) {
    return this.logEmissionProbIdx(CAT_INDEX[category], morph, extraZero);
  }

  transitEmitCostIdx(prevIdx, nextIdx, morph) {
    if (FORBIDDEN_TRANSITIONS[prevIdx * 5 + nextIdx]) {
      return LOGPROB_ZERO;
    }
    return (
      this.logTransitionProbIdx(prevIdx, nextIdx) +
      this.logEmissionProbIdx(nextIdx, morph)
    );
  }

  updateEmissionCount(category, morph, diffCount) {
    if (diffCount === 0) return;
    const catIdx =
      typeof category === 'number' ? category : CAT_INDEX[category];

    let counts = this._emissionCounts.get(morph);
    const oldTotal = counts ? counts[0] + counts[1] + counts[2] + counts[3] : 0;
    const oldCatCount = counts ? counts[catIdx] : 0;
    const newCatCount = oldCatCount + diffCount;

    const logcondprob = -zlog(this._morphUsage.condprobs(morph)[catIdx]);
    if (oldCatCount > 0) this.logcondprobsum -= oldCatCount * logcondprob;
    if (newCatCount > 0) this.logcondprobsum += newCatCount * logcondprob;

    if (!counts) counts = new Float64Array(4);
    else counts = new Float64Array(counts);
    counts[catIdx] = newCatCount;

    const newTotal = counts[0] + counts[1] + counts[2] + counts[3];
    if (newTotal <= 0) {
      this._emissionCounts.delete(morph);
    } else {
      this._emissionCounts.set(morph, counts);
    }

    if (oldTotal > 0) {
      if (oldTotal > 1) this.logtokensum -= oldTotal * Math.log(oldTotal);
      this.tokens -= oldTotal;
    }
    if (newTotal > 0) {
      if (newTotal > 1) this.logtokensum += newTotal * Math.log(newTotal);
      this.tokens += newTotal;
    }

    this.clearEmissionCache();
  }

  logTransitionSum() {
    let tCost = 0.0;
    for (let i = 0; i < VALID_TRANSITION_PAIRS.length; i++) {
      const [p, n] = VALID_TRANSITION_PAIRS[i];
      const count = this._transitionCounts[p * 5 + n];
      if (count > 0) {
        tCost += count * Math.log(count);
      }
    }
    return tCost;
  }

  getCost() {
    if (this.boundaries <= 0 || this.tokens <= 0) return 0.0;
    const n = this.tokens + this.boundaries;
    return (
      (this.tokens * Math.log(this.tokens) -
        this.logtokensum -
        this.logcondprobsum -
        this.logTransitionSum() +
        n * Math.log(n)) *
        this.weight +
      this.frequencyDistributionCost()
    );
  }
}

/**
 * Semi-supervised annotated corpus encoding for FlatCat.
 */
export class FlatcatAnnotatedCorpusEncoding {
  constructor(corpusCoding, weight = null) {
    this.corpusCoding = corpusCoding;
    if (weight == null) {
      this.weight = 1.0;
      this.doUpdateWeight = true;
    } else {
      this.weight = Number(weight);
      this.doUpdateWeight = false;
    }
    this.logemissionsum = 0.0;
    this.boundaries = 0;
    /** @type {Map<string, Float64Array>} */
    this._emissionCounts = new Map();
    this._transitionCounts = new Float64Array(25);
  }

  setCounts(changeCounts) {
    this._emissionCounts.clear();
    this._transitionCounts.fill(0);

    for (const [key, count] of changeCounts.emissions.entries()) {
      if (count <= 0) continue;
      const sep = key.lastIndexOf('\u0001');
      const morph = key.slice(0, sep);
      const catIdx = CAT_INDEX[key.slice(sep + 1)];
      let arr = this._emissionCounts.get(morph);
      if (!arr) {
        arr = new Float64Array(4);
        this._emissionCounts.set(morph, arr);
      }
      arr[catIdx] = count;
    }

    for (let i = 0; i < 25; i++) {
      this._transitionCounts[i] = Math.max(0, changeCounts.transitions[i]);
    }
  }

  resetContributions() {
    this.logemissionsum = 0.0;
    for (const [morph, arr] of this._emissionCounts.entries()) {
      for (let c = 0; c < 4; c++) {
        if (arr[c] > 0) {
          this.logemissionsum +=
            arr[c] * this.corpusCoding.logEmissionProbIdx(c, morph, true);
        }
      }
    }
  }

  modifyContribution(morph, direction) {
    const arr = this._emissionCounts.get(morph);
    if (!arr) return;
    for (let c = 0; c < 4; c++) {
      if (arr[c] !== 0) {
        this.logemissionsum +=
          arr[c] *
          direction *
          this.corpusCoding.logEmissionProbIdx(c, morph, true);
      }
    }
  }

  transitionCost() {
    let cost = 0.0;
    for (let i = 0; i < VALID_TRANSITION_PAIRS.length; i++) {
      const [p, n] = VALID_TRANSITION_PAIRS[i];
      const count = this._transitionCounts[p * 5 + n];
      if (count > 0) {
        cost += count * this.corpusCoding.logTransitionProbIdx(p, n);
      }
    }
    return cost;
  }

  updateWeight() {
    if (!this.doUpdateWeight || this.boundaries <= 0) return;
    this.weight = this.corpusCoding.boundaries / this.boundaries;
  }

  getCost() {
    if (this.boundaries <= 0) return 0.0;
    return (
      (Math.max(0, this.logemissionsum) + this.transitionCost()) * this.weight
    );
  }
}

/**
 * Aggregated delta counts for fast revertible local-search transformations.
 */
class ChangeCounts {
  constructor() {
    /** @type {Map<string, number>} key = `${morph}\u0001${category}` */
    this.emissions = new Map();
    this.transitions = new Float64Array(25);
    /** @type {Map<string, Set<number>>} */
    this.backlinksRemove = new Map();
    /** @type {Map<string, Set<number>>} */
    this.backlinksAdd = new Map();
  }

  update(analysis, count, corpusIndex = null) {
    if (count === 0 || analysis.length === 0) return;

    let prevCatIdx = CAT_WB;
    for (let i = 0; i < analysis.length; i++) {
      const cmorph = analysis[i];
      const eKey = `${cmorph.morph}\u0001${cmorph.category}`;
      this.emissions.set(eKey, (this.emissions.get(eKey) || 0) + count);

      if (corpusIndex !== null) {
        if (count < 0) {
          let rm = this.backlinksRemove.get(cmorph.morph);
          if (!rm) {
            rm = new Set();
            this.backlinksRemove.set(cmorph.morph, rm);
          }
          rm.add(corpusIndex);
        } else if (count > 0) {
          let ad = this.backlinksAdd.get(cmorph.morph);
          if (!ad) {
            ad = new Set();
            this.backlinksAdd.set(cmorph.morph, ad);
          }
          ad.add(corpusIndex);
        }
      }

      const curCatIdx = CAT_INDEX[cmorph.category];
      this.transitions[prevCatIdx * 5 + curCatIdx] += count;
      prevCatIdx = curCatIdx;
    }
    this.transitions[prevCatIdx * 5 + CAT_WB] += count;

    if (corpusIndex !== null) {
      for (const [morph, addSet] of this.backlinksAdd.entries()) {
        const rmSet = this.backlinksRemove.get(morph);
        if (rmSet) {
          for (const idx of addSet) rmSet.delete(idx);
        }
      }
    }
  }
}

class TransformationRule {
  constructor(categorizedMorphs, contextType = null) {
    this.rule = Array.isArray(categorizedMorphs)
      ? categorizedMorphs
      : [categorizedMorphs];
    this.contextType = contextType;
  }

  get length() {
    return this.rule.length;
  }

  matchAt(analysis, idx) {
    const rLen = this.rule.length;
    if (idx + rLen > analysis.length) return false;
    for (let j = 0; j < rLen; j++) {
      const rItem = this.rule[j];
      const aItem = analysis[idx + j];
      if (rItem.category !== null && rItem.category !== aItem.category) {
        return false;
      }
      if (rItem.morph !== null && rItem.morph !== aItem.morph) {
        return false;
      }
    }
    if (this.contextType !== null) {
      const prevCat = idx <= 0 ? WORD_BOUNDARY : analysis[idx - 1].category;
      const nextCat =
        idx + rLen >= analysis.length
          ? WORD_BOUNDARY
          : analysis[idx + rLen].category;
      if (MorphUsageProperties.contextType(prevCat, nextCat) !== this.contextType) {
        return false;
      }
    }
    return true;
  }

  numMatches(analysis) {
    const rLen = this.rule.length;
    let i = 0;
    let matches = 0;
    while (i + rLen <= analysis.length) {
      if (this.matchAt(analysis, i)) {
        i += rLen;
        matches += 1;
      } else {
        i += 1;
      }
    }
    return matches;
  }
}

class Transformation {
  constructor(rule, result) {
    this.rule = rule;
    this.result = Array.isArray(result) ? result : [result];
    this.changeCounts = new ChangeCounts();
  }

  apply(word, model, corpusIndex = null) {
    const analysis = word.analysis;
    const rLen = this.rule.rule.length;
    let i = 0;
    let out = [];
    let matches = 0;

    while (i + rLen <= analysis.length) {
      if (this.rule.matchAt(analysis, i)) {
        for (let k = 0; k < this.result.length; k++) {
          out.push(this.result[k]);
        }
        i += rLen;
        matches += 1;
      } else {
        out.push(analysis[i]);
        i += 1;
      }
    }
    while (i < analysis.length) {
      out.push(analysis[i]);
      i += 1;
    }

    if (matches > 0) {
      out = model.fastTagGaps(out);
      this.changeCounts.update(analysis, -word.count, corpusIndex);
      this.changeCounts.update(out, word.count, corpusIndex);
    }

    return { count: word.count, analysis: out };
  }

  resetCounts() {
    this.changeCounts = new ChangeCounts();
  }
}

class ViterbiResegmentTransformation {
  constructor(word, model) {
    this.rule = new TransformationRule(word.analysis.slice());
    this.result = model.viterbiAnalyze(word.analysis).analysis;
    this.changeCounts = new ChangeCounts();
  }

  apply(word, _model, corpusIndex = null) {
    if (this.rule.numMatches(word.analysis) === 0) return word;
    this.changeCounts.update(word.analysis, -word.count, corpusIndex);
    this.changeCounts.update(this.result, word.count, corpusIndex);
    return { count: word.count, analysis: this.result };
  }

  resetCounts() {
    this.changeCounts = new ChangeCounts();
  }
}

/**
 * Heuristic post-processor (`--remove-nonmorphemes` in FlatCat) that merges or retags
 * residual `ZZZ` non-morpheme fragments so spurious 1-char splits (like `u-n`) disappear.
 */
export class HeuristicPostprocessor {
  constructor(maxJoinStemLen = 4) {
    this.maxJoinStemLen = maxJoinStemLen;
  }

  applyTo(analysis, model) {
    if (!analysis || analysis.length === 0) return analysis;
    if (analysis.every((m) => m.category !== 'ZZZ')) return analysis;
    if (analysis.length === 1) {
      return [new CategorizedMorph(analysis[0].morph, 'STM')];
    }

    const forceSplitSet = model.forceSplitSet;

    // 1. Join consecutive ZZZs
    let cur = this._joinSequences(analysis, forceSplitSet);

    // 2. Retag joined ZZZs of length >= 4 as STM
    cur = cur.map((m) =>
      m.category === 'ZZZ' && m.atomLength >= this.maxJoinStemLen
        ? new CategorizedMorph(m.morph, 'STM')
        : m,
    );

    if (cur.every((m) => m.category !== 'ZZZ')) return cur;

    // 3. Retag trailing ZZZs after SUF as SUF
    cur = cur.slice();
    for (let i = 1; i < cur.length; i++) {
      if (cur[i].category === 'ZZZ' && cur[i - 1].category === 'SUF') {
        let allTailSufOrZzz = true;
        for (let k = i + 1; k < cur.length; k++) {
          if (cur[k].category !== 'SUF' && cur[k].category !== 'ZZZ') {
            allTailSufOrZzz = false;
            break;
          }
        }
        if (allTailSufOrZzz) {
          cur[i] = new CategorizedMorph(cur[i].morph, 'SUF');
        }
      }
    }

    if (cur.every((m) => m.category !== 'ZZZ')) return cur;

    // 4. Force-join remaining ZZZs with adjacent morphs
    cur = this._forceJoin(cur, forceSplitSet);

    // 5. Retag with ZZZ forbidden (temporarily estimating contexts for newly joined morphs)
    const detagged = detagWord(cur);
    const temps = model._morphUsage.estimateContexts(
      [detagged[0], detagged[detagged.length - 1]],
      detagged,
    );
    try {
      return model.viterbiTag(detagged, { forbidZzz: true });
    } finally {
      model._morphUsage.removeTemporaries(temps);
    }
  }

  _joinAt(analysis, i) {
    let tag = analysis[i].category;
    if (analysis[i + 1].category !== 'ZZZ') tag = analysis[i + 1].category;
    if (tag === 'ZZZ') tag = 'STM';
    const joined = new CategorizedMorph(
      analysis[i].morph + analysis[i + 1].morph,
      tag,
    );
    return [...analysis.slice(0, i), joined, ...analysis.slice(i + 2)];
  }

  _joinSequences(analysis, forceSplitSet) {
    let prev = null;
    const out = [];
    for (let i = 0; i < analysis.length; i++) {
      const m = analysis[i];
      if (
        prev === null ||
        m.category !== 'ZZZ' ||
        prev.category !== 'ZZZ' ||
        forceSplitSet.has(m.morph) ||
        forceSplitSet.has(prev.morph)
      ) {
        if (prev !== null) out.push(prev);
        prev = m;
        continue;
      }
      prev = new CategorizedMorph(prev.morph + m.morph, 'ZZZ');
    }
    if (prev !== null) out.push(prev);
    return out;
  }

  _forceJoin(analysis, forceSplitSet) {
    if (analysis.length < 2) return analysis;
    let cur = analysis;
    if (
      cur[0].category === 'ZZZ' &&
      !forceSplitSet.has(cur[0].morph) &&
      !forceSplitSet.has(cur[1].morph)
    ) {
      cur = this._joinAt(cur, 0);
    }
    let prev = null;
    const out = [];
    for (let i = 0; i < cur.length; i++) {
      const m = cur[i];
      if (prev === null) {
        prev = m;
        continue;
      }
      if (
        m.category !== 'ZZZ' ||
        forceSplitSet.has(m.morph) ||
        forceSplitSet.has(prev.morph)
      ) {
        out.push(prev);
        prev = m;
        continue;
      }
      prev = new CategorizedMorph(prev.morph + m.morph, 'ZZZ');
    }
    if (prev !== null) out.push(prev);
    return out;
  }
}

/**
 * Morfessor FlatCat Model (`PRE` / `STM` / `SUF` / `ZZZ` HMM).
 */
export class MorfessorFlatcatModel {
  static DEFAULT_TRAIN_OPS = ['split', 'join', 'resegment'];

  constructor({
    morphUsage = null,
    forceSplit = [],
    noSplitRe = null,
    corpusWeight = 1.0,
    postprocessing = null,
  } = {}) {
    this._morphUsage = morphUsage || new MorphUsageProperties();
    this._lexiconCoding = new FlatcatLexiconEncoding(this._morphUsage);
    this._corpusCoding = new FlatcatEncoding(
      this._morphUsage,
      this._lexiconCoding,
      corpusWeight,
    );

    this.forceSplit = Array.isArray(forceSplit) ? forceSplit.slice() : [];
    this.forceSplitSet = new Set(this.forceSplit);
    this.noSplitRe = noSplitRe
      ? noSplitRe instanceof RegExp
        ? noSplitRe
        : new RegExp(noSplitRe, 'u')
      : null;

    this.postprocessing =
      postprocessing !== null ? postprocessing : [new HeuristicPostprocessor()];

    this._initialized = false;
    this._corpusTaggingLevel = null; // null | 'untagged' | 'partial' | 'full'
    this._segmentOnly = false;

    /** @type {Array<{ count: number, analysis: Array<CategorizedMorph> }>} */
    this.segmentations = [];
    /** @type {Map<string, Set<number>>} */
    this.morphBacklinks = new Map();

    this.trainingOperations = MorfessorFlatcatModel.DEFAULT_TRAIN_OPS.slice();
    this._epochNumber = 0;
    this._operationNumber = 0;
    this._maxEpochs = 5;
    this._minEpochCostGain = 0.005;
    this._minIterationCostGain = 0.0025;
    this._maxIterationsFirst = 1;
    this._maxIterations = 1;
    this._maxResegmentIterations = 1;

    this._supervised = false;
    this._annotCoding = null;
    /** @type {Map<string, { alternatives: Array<Array<CategorizedMorph>>, current: Array<CategorizedMorph>|null, iUnannot: number }>} */
    this.annotations = new Map();
    this._annotationsTagged = null;
  }

  get wordTokens() {
    return this._corpusCoding.boundaries;
  }

  getCorpusCodingWeight() {
    return this._corpusCoding.weight;
  }

  setCorpusCodingWeight(weight) {
    this._corpusCoding.weight = Math.max(1e-4, Number(weight) || 1.0);
  }

  has(morph) {
    return this._morphUsage.has(morph);
  }

  getCost() {
    let cost = this._corpusCoding.getCost() + this._lexiconCoding.getCost();
    if (this._supervised && this._annotCoding) {
      cost += this._annotCoding.getCost();
    }
    return cost;
  }

  getConstructions() {
    const out = [];
    for (const morph of this._morphUsage.seenMorphs()) {
      out.push([morph, this._morphUsage.count(morph)]);
    }
    out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    return out;
  }

  /**
   * Adds segmented corpus items `[count, ['walk', 'ing']]` (from Morfessor Baseline or file).
   */
  addCorpusData(
    segmentations,
    { freqThreshold = 1, countModifier = null } = {},
  ) {
    let idx = this.segmentations.length;
    for (const row of segmentations) {
      let [count, rawAnalysis] = row;
      count = Number(count) || 0;
      if (count < freqThreshold) continue;
      if (typeof countModifier === 'function') {
        count = Math.max(1, Number(countModifier(count)) || 1);
      }
      if (!rawAnalysis || rawAnalysis.length === 0) continue;

      let analysis;
      if (rawAnalysis[0] instanceof CategorizedMorph) {
        analysis = rawAnalysis.slice();
        const isTagged = analysis.every((cm) => cm.category !== null);
        if (this._corpusTaggingLevel === null) {
          this._corpusTaggingLevel = isTagged ? 'full' : 'untagged';
        } else if (!isTagged && this._corpusTaggingLevel === 'full') {
          this._corpusTaggingLevel = 'partial';
        } else if (isTagged && this._corpusTaggingLevel === 'untagged') {
          this._corpusTaggingLevel = 'partial';
        }
      } else {
        analysis = rawAnalysis.map((m) => new CategorizedMorph(String(m), null));
        if (this._corpusTaggingLevel === null) {
          this._corpusTaggingLevel = 'untagged';
        } else if (this._corpusTaggingLevel === 'full') {
          this._corpusTaggingLevel = 'partial';
        }
      }

      this.segmentations.push({ count, analysis });
      for (let k = 0; k < analysis.length; k++) {
        const m = analysis[k].morph;
        let set = this.morphBacklinks.get(m);
        if (!set) {
          set = new Set();
          this.morphBacklinks.set(m, set);
        }
        set.add(idx);
      }
      idx += 1;
      this._corpusCoding.boundaries += count;
    }
  }

  /**
   * Adds semi-supervised word annotations: Map or Object mapping word -> Array<Array<string|CategorizedMorph>>.
   */
  addAnnotations(annotations, annotatedCorpusWeight = null) {
    const entries =
      annotations instanceof Map
        ? annotations.entries()
        : Object.entries(annotations || {});

    const wordBacklinks = new Map();
    for (let i = 0; i < this.segmentations.length; i++) {
      const joined = detagWord(this.segmentations[i].analysis).join('');
      wordBacklinks.set(joined, i);
    }

    let addedAny = false;
    if (this._annotationsTagged === null) {
      this._annotationsTagged = true;
    }

    for (const [rawWord, rawAlts] of entries) {
      const word = splitGraphemes(rawWord).join('');
      if (!word || !Array.isArray(rawAlts) || rawAlts.length === 0) continue;

      const altList =
        typeof rawAlts[0] === 'string' || rawAlts[0] instanceof CategorizedMorph
          ? [rawAlts]
          : rawAlts;

      const normalizedAlts = [];
      for (const alt of altList) {
        if (!Array.isArray(alt) || alt.length === 0) continue;
        const cmAlt = alt.map((m) =>
          m instanceof CategorizedMorph
            ? m
            : new CategorizedMorph(splitGraphemes(m).join(''), null),
        );
        if (cmAlt[0].category === null) {
          this._annotationsTagged = false;
        }
        normalizedAlts.push(cmAlt);
      }
      if (normalizedAlts.length === 0) continue;

      let iUnannot = wordBacklinks.get(word);
      if (iUnannot === undefined) {
        iUnannot = this.segmentations.length;
        this.segmentations.push({ count: 1, analysis: normalizedAlts[0] });
        this._corpusCoding.boundaries += 1;
        wordBacklinks.set(word, iUnannot);
      }
      this.annotations.set(word, {
        alternatives: normalizedAlts,
        current: null,
        iUnannot,
      });
      addedAny = true;
    }

    if (!addedAny) return;
    this._supervised = true;
    this._calculateMorphBacklinks();
    this._annotCoding = new FlatcatAnnotatedCorpusEncoding(
      this._corpusCoding,
      annotatedCorpusWeight,
    );
    this._annotCoding.boundaries = this.annotations.size;
    if (!this._annotationsTagged && this._corpusTaggingLevel === 'full') {
      this._corpusTaggingLevel = 'partial';
    }
  }

  initializeBaseline(minDifferenceProportion = 0.005) {
    this._calculateUsageFeatures();
    this._unigramTransitionProbs();
    this.viterbiTagCorpus();
    this._calculateTransitionCounts();
    this._calculateEmissionCounts();

    const reestimateUnchanged = () => {
      this._calculateTransitionCounts();
      this._calculateEmissionCounts();
    };

    const tagAndCalculate = () => {
      const diff = this.viterbiTagCorpus();
      this._calculateTransitionCounts();
      this._calculateEmissionCounts();
      return diff;
    };

    this._convergenceOfAnalysis(reestimateUnchanged, tagAndCalculate, {
      minDifferenceProportion,
      minCostGain: -10.0,
      maxIterations: 15,
    });
  }

  initializeHmm(minDifferenceProportion = 0.005) {
    let mustTrain = false;
    this.reestimateProbabilities();

    if (this._corpusTaggingLevel === 'untagged') {
      mustTrain = true;
      this.initializeBaseline(minDifferenceProportion);
    } else if (this._corpusTaggingLevel === 'partial') {
      this.viterbiTagCorpus();
      this.reestimateProbabilities();
    }

    if (this._supervised) {
      this._updateAnnotationChoices();
    }

    this._epochNumber = 1;
    this._initialized = true;
    return mustTrain;
  }

  reestimateProbabilities() {
    this._calculateUsageFeatures();
    this._calculateTransitionCounts();
    this._calculateEmissionCounts();
    if (this._supervised && this._annotCoding) {
      this._annotCoding.resetContributions();
    }
    this._initialized = true;
  }

  _calculateUsageFeatures() {
    this._lexiconCoding.clear();
    const useAll = this._corpusTaggingLevel === 'untagged';
    const rows = [];
    for (let i = 0; i < this.segmentations.length; i++) {
      const seg = this.segmentations[i];
      if (!useAll && !seg.analysis.every((cm) => cm.category !== null)) {
        continue;
      }
      rows.push([seg.count, detagWord(seg.analysis)]);
    }

    this._morphUsage.calculateUsageFeatures(() => rows);
    for (const morph of this._morphUsage.seenMorphs()) {
      this._lexiconCoding.add(morph);
    }
  }

  _unigramTransitionProbs() {
    const catTotals = this._morphUsage.categoryTokenCount;
    const nclass = new Float64Array([
      catTotals[0],
      catTotals[1],
      catTotals[2],
      catTotals[3],
      this.wordTokens,
    ]);

    let numTokensTagged = 0.0;
    const transitions = new Float64Array(25);
    for (let i = 0; i < VALID_TRANSITION_PAIRS.length; i++) {
      const [c1, c2] = VALID_TRANSITION_PAIRS[i];
      numTokensTagged += nclass[c2];
      transitions[c1 * 5 + c2] = nclass[c2];
    }

    if (numTokensTagged <= 0) return;

    const sumNclass =
      nclass[0] + nclass[1] + nclass[2] + nclass[3] + nclass[4];
    const norm = sumNclass / numTokensTagged;

    this._corpusCoding.clearTransitionCounts();
    for (let c1 = 0; c1 < 5; c1++) {
      for (let c2 = 0; c2 < 5; c2++) {
        const val = transitions[c1 * 5 + c2];
        if (val > 0) {
          this._corpusCoding.updateTransitionCount(c1, c2, val * norm);
        }
      }
    }
    this._corpusCoding.clearTransitionCache();
  }

  _calculateTransitionCounts() {
    this._corpusCoding.clearTransitionCounts();
    for (let i = 0; i < this.segmentations.length; i++) {
      const seg = this.segmentations[i];
      const analysis = seg.analysis;
      if (!analysis.every((cm) => cm.category !== null)) continue;

      let prevIdx = CAT_WB;
      for (let k = 0; k < analysis.length; k++) {
        const curIdx = CAT_INDEX[analysis[k].category];
        this._corpusCoding.updateTransitionCount(prevIdx, curIdx, seg.count);
        prevIdx = curIdx;
      }
      this._corpusCoding.updateTransitionCount(prevIdx, CAT_WB, seg.count);
    }
    this._corpusCoding.clearTransitionCache();
  }

  _calculateEmissionCounts() {
    this._corpusCoding.clearEmissionCounts();
    for (let i = 0; i < this.segmentations.length; i++) {
      const seg = this.segmentations[i];
      const analysis = seg.analysis;
      if (!analysis.every((cm) => cm.category !== null)) continue;

      for (let k = 0; k < analysis.length; k++) {
        this._corpusCoding.updateEmissionCount(
          analysis[k].category,
          analysis[k].morph,
          seg.count,
        );
      }
    }
  }

  _calculateMorphBacklinks() {
    this.morphBacklinks.clear();
    for (let i = 0; i < this.segmentations.length; i++) {
      const analysis = this.segmentations[i].analysis;
      for (let k = 0; k < analysis.length; k++) {
        const m = analysis[k].morph;
        let set = this.morphBacklinks.get(m);
        if (!set) {
          set = new Set();
          this.morphBacklinks.set(m, set);
        }
        set.add(i);
      }
    }
  }

  /**
   * Viterbi tags a pre-segmented morph sequence into CategorizedMorphs.
   */
  viterbiTag(segments, { forbidZzz = false, constraint = null } = {}) {
    const len = segments.length;
    if (len === 0) return [];

    const forbidden = forbidZzz ? FORBIDDEN_WITH_NO_ZZZ : FORBIDDEN_TRANSITIONS;

    // gridCost[i * 5 + cat], gridBack[i * 5 + cat]
    const gridCost = new Float64Array((len + 1) * 5);
    const gridBack = new Int32Array((len + 1) * 5);
    gridCost.fill(TAG_EXTRA_ZERO);
    gridCost[CAT_WB] = 0.0;

    for (let i = 0; i < len; i++) {
      const morphStr = detagMorph(segments[i]);
      const baseNext = (i + 1) * 5;
      const basePrev = i * 5;

      for (let nextCat = 0; nextCat < 4; nextCat++) {
        if (constraint && constraint(i, CATEGORIES[nextCat])) {
          gridCost[baseNext + nextCat] = TAG_EXTRA_ZERO;
          gridBack[baseNext + nextCat] = 0;
          continue;
        }

        let bestCost = TAG_EXTRA_ZERO;
        let bestPrev = 0;

        for (let prevCat = 0; prevCat < 5; prevCat++) {
          if (forbidden[prevCat * 5 + nextCat]) continue;
          const prevCost = gridCost[basePrev + prevCat];
          if (prevCost >= TAG_EXTRA_ZERO) continue;

          const c =
            prevCost +
            this._corpusCoding.transitEmitCostIdx(prevCat, nextCat, morphStr);
          if (c < bestCost) {
            bestCost = c;
            bestPrev = prevCat;
          }
        }

        gridCost[baseNext + nextCat] = bestCost;
        gridBack[baseNext + nextCat] = bestPrev;
      }
    }

    // Final transition to WB
    const lastBase = len * 5;
    let bestEndCost = Infinity;
    let bestLastCat = CAT_STM;
    for (let prevCat = 0; prevCat < 4; prevCat++) {
      const c =
        gridCost[lastBase + prevCat] +
        this._corpusCoding.logTransitionProbIdx(prevCat, CAT_WB);
      if (c < bestEndCost) {
        bestEndCost = c;
        bestLastCat = prevCat;
      }
    }

    const result = new Array(len);
    let curCat = bestLastCat;
    for (let i = len - 1; i >= 0; i--) {
      result[i] = new CategorizedMorph(
        detagMorph(segments[i]),
        CATEGORIES[curCat],
      );
      curCat = gridBack[(i + 1) * 5 + curCat];
    }
    return result;
  }

  fastTagGaps(segments) {
    const constraint = (i, catLabel) => {
      const existing =
        segments[i] instanceof CategorizedMorph ? segments[i].category : null;
      if (existing === null) return false;
      return catLabel !== existing;
    };
    return this.viterbiTag(segments, { constraint });
  }

  viterbiTagCorpus() {
    let changed = 0;
    for (let i = 0; i < this.segmentations.length; i++) {
      const oldWord = this.segmentations[i];
      const newAnalysis = this.viterbiTag(oldWord.analysis);
      if (!analysesEqual(oldWord.analysis, newAnalysis)) {
        changed += 1;
      }
      this.segmentations[i] = { count: oldWord.count, analysis: newAnalysis };
    }
    this._corpusTaggingLevel = 'full';
    return changed;
  }

  costBreakdown(segmentation, penalty = 0.0) {
    let cost = penalty;
    let prevCatIdx = CAT_WB;
    for (let i = 0; i < segmentation.length; i++) {
      const cm = segmentation[i];
      const curCatIdx = CAT_INDEX[cm.category];
      cost += this._corpusCoding.logTransitionProbIdx(prevCatIdx, curCatIdx);
      cost += this._corpusCoding.logEmissionProbIdx(curCatIdx, cm.morph);
      prevCatIdx = curCatIdx;
    }
    cost += this._corpusCoding.logTransitionProbIdx(prevCatIdx, CAT_WB);
    return cost;
  }

  /**
   * Simultaneously segments and category-tags a word using the 3D semi-Markov Viterbi grid.
   *
   * When `allowUnseenStems` is enabled (with `addCount > 0`) and an OOV word cannot be
   * parsed from known morphs alone (or contains an unseen root between known affixes),
   * unseen substrings of length >= 2 can be emitted as `STM` using `FlatcatLexiconEncoding.getCodelength`.
   */
  viterbiAnalyze(
    segmentsOrWord,
    { strictAnnot = true, allowUnseenStems = false, addCount = 1.0 } = {},
  ) {
    let wordStr;
    if (typeof segmentsOrWord === 'string') {
      wordStr = segmentsOrWord;
    } else if (Array.isArray(segmentsOrWord)) {
      wordStr = detagWord(segmentsOrWord).join('');
    } else {
      wordStr = String(segmentsOrWord || '');
    }

    const atoms = splitGraphemes(wordStr);
    const L = atoms.length;
    if (L === 0) {
      return { analysis: [], cost: 0.0 };
    }

    const canonicalWord = atoms.join('');
    if (strictAnnot && this.annotations.has(canonicalWord)) {
      const anno = this.annotations.get(canonicalWord);
      let alts = anno.alternatives;
      if (!this._annotationsTagged) {
        alts = alts.map((alt) => this.viterbiTag(alt, { forbidZzz: true }));
      }
      let bestAlt = alts[0];
      let bestAltCost = Infinity;
      for (const alt of alts) {
        const c = this.costBreakdown(alt, 0.0);
        if (c < bestAltCost) {
          bestAltCost = c;
          bestAlt = alt;
        }
      }
      return { analysis: bestAlt, cost: bestAltCost };
    }

    const runGrid = (permitUnseenStm) => {
      // grid[pos][nextLen - 1] = { cost: Float64Array(5), backLen: Int32Array(5), backCat: Int32Array(5), morphStr: string }
      const grid = new Array(L + 1);
      {
        const c0 = new Float64Array(5).fill(EXTRA_ZERO);
        c0[CAT_WB] = 0.0;
        grid[0] = [
          {
            cost: c0,
            backLen: new Int32Array(5),
            backCat: new Int32Array(5),
            morphStr: '',
          },
        ];
      }

      const zlctc = this._morphUsage.zlogCategoryTokenCount();
      const corpusWeight = this._corpusCoding.weight || 1.0;

      for (let pos = 1; pos <= L; pos++) {
        const posArr = new Array(pos);
        grid[pos] = posArr;

        const splitForbiddenAfterPos =
          this.noSplitRe &&
          pos < L &&
          this.noSplitRe.test(atoms[pos - 1] + atoms[pos]);

        for (let nextLen = 1; nextLen <= pos; nextLen++) {
          const prevPos = pos - nextLen;
          const subAtoms = atoms.slice(prevPos, pos);
          const morph = subAtoms.join('');

          const cellCost = new Float64Array(5).fill(EXTRA_ZERO);
          const cellBackLen = new Int32Array(5);
          const cellBackCat = new Int32Array(5);
          posArr[nextLen - 1] = {
            cost: cellCost,
            backLen: cellBackLen,
            backCat: cellBackCat,
            morphStr: morph,
          };

          if (splitForbiddenAfterPos) continue;

          const isSeen = this.has(morph);
          if (!isSeen && !(permitUnseenStm && nextLen >= 2 && addCount > 0)) {
            continue;
          }

          // Compute unseen STM emission cost if needed
          let unseenStmEmitCost = EXTRA_ZERO;
          if (!isSeen && permitUnseenStm) {
            unseenStmEmitCost =
              zlog(addCount) -
              zlctc[CAT_STM] +
              this._lexiconCoding.getCodelength(morph) / corpusWeight;
          }

          for (let nextCat = 0; nextCat < 4; nextCat++) {
            if (!isSeen && nextCat !== CAT_STM) continue;

            let bestCost = EXTRA_ZERO;
            let bestPrevLen = 0;
            let bestPrevCat = CAT_WB;

            if (prevPos === 0) {
              if (!FORBIDDEN_TRANSITIONS[CAT_WB * 5 + nextCat]) {
                const emitCost = isSeen
                  ? this._corpusCoding.logEmissionProbIdx(nextCat, morph)
                  : unseenStmEmitCost;
                const cost =
                  this._corpusCoding.logTransitionProbIdx(CAT_WB, nextCat) +
                  emitCost;
                if (cost <= bestCost) {
                  bestCost = cost;
                  bestPrevLen = 0;
                  bestPrevCat = CAT_WB;
                }
              }
            } else {
              const prevSlice = grid[prevPos];
              const emitCost = isSeen
                ? this._corpusCoding.logEmissionProbIdx(nextCat, morph)
                : unseenStmEmitCost;

              for (let prevCat = 0; prevCat < 4; prevCat++) {
                if (FORBIDDEN_TRANSITIONS[prevCat * 5 + nextCat]) continue;
                const tECost =
                  this._corpusCoding.logTransitionProbIdx(prevCat, nextCat) +
                  emitCost;

                for (let prevLen = 1; prevLen <= prevPos; prevLen++) {
                  const cost =
                    tECost + prevSlice[prevLen - 1].cost[prevCat];
                  if (cost <= bestCost) {
                    bestCost = cost;
                    bestPrevLen = prevLen;
                    bestPrevCat = prevCat;
                  }
                }
              }
            }

            cellCost[nextCat] = bestCost;
            cellBackLen[nextCat] = bestPrevLen;
            cellBackCat[nextCat] = bestPrevCat;
          }
        }
      }

      // Final transition to WB
      let bestFinalCost = EXTRA_ZERO;
      let bestEndLen = 0;
      let bestEndCat = CAT_STM;

      const finalSlice = grid[L];
      for (let prevLen = 1; prevLen <= L; prevLen++) {
        const cell = finalSlice[prevLen - 1];
        for (let prevCat = 0; prevCat < 4; prevCat++) {
          const cost =
            cell.cost[prevCat] +
            this._corpusCoding.logTransitionProbIdx(prevCat, CAT_WB);
          if (cost <= bestFinalCost) {
            bestFinalCost = cost;
            bestEndLen = prevLen;
            bestEndCat = prevCat;
          }
        }
      }

      if (bestFinalCost >= LOGPROB_ZERO) {
        return null;
      }

      const result = [];
      let curPos = L;
      let btLen = bestEndLen;
      let btCat = bestEndCat;
      while (curPos > 0 && btLen > 0) {
        const cell = grid[curPos][btLen - 1];
        result.push(new CategorizedMorph(cell.morphStr, CATEGORIES[btCat]));
        const nextBtLen = cell.backLen[btCat];
        const nextBtCat = cell.backCat[btCat];
        curPos -= btLen;
        btLen = nextBtLen;
        btCat = nextBtCat;
      }
      result.reverse();
      return { analysis: result, cost: bestFinalCost };
    };

    // 1. Try exact seen-morph FlatCat Viterbi first (100% identical to upstream Python FlatCat)
    let decoded = runGrid(false);

    // 2. If word is OOV (no seen-morph parse, or forced to use ZZZ noise fragments) and unseen stem
    //    smoothing is enabled, also evaluate allowing unseen STM roots and keep lower-cost analysis.
    if (
      allowUnseenStems &&
      addCount > 0 &&
      (!decoded || decoded.analysis.some((m) => m.category === 'ZZZ'))
    ) {
      const smoothed = runGrid(true);
      if (smoothed && (!decoded || smoothed.cost < decoded.cost)) {
        decoded = smoothed;
      }
    }

    if (!decoded) {
      return {
        analysis: [new CategorizedMorph(canonicalWord, DEFAULT_CATEGORY)],
        cost: LOGPROB_ZERO,
      };
    }
    return decoded;
  }

  /**
   * Baseline-compatible segmentation method applying configured postprocessors (`HeuristicPostprocessor`).
   *
   * @param {string|Array<string>} compound
   * @param {number} [addCount=0] Set > 0 to allow smoothed unseen stems on OOV words
   * @returns {{ morphs: Array<string>, analysis: Array<CategorizedMorph>, cost: number }}
   */
  viterbiSegment(compound, addCount = 0.0) {
    const res = this.viterbiAnalyze(compound, {
      strictAnnot: true,
      allowUnseenStems: addCount > 0,
      addCount,
    });
    let analysis = res.analysis;
    for (const proc of this.postprocessing || []) {
      analysis = proc.applyTo(analysis, this);
    }
    return {
      morphs: detagWord(analysis),
      analysis,
      cost: res.cost,
    };
  }

  /**
   * Returns training segmentation (postprocessed) for a compound if present, else Viterbi segmentation.
   */
  segment(compound) {
    const target = splitGraphemes(compound).join('');
    for (let i = 0; i < this.segmentations.length; i++) {
      const w = this.segmentations[i];
      if (detagWord(w.analysis).join('') === target) {
        let analysis = w.analysis;
        for (const proc of this.postprocessing || []) {
          analysis = proc.applyTo(analysis, this);
        }
        return detagWord(analysis);
      }
    }
    return this.viterbiSegment(target, 1.0).morphs;
  }

  /**
   * Batch training over `['split', 'join', 'resegment']` operations.
   */
  trainBatch({
    minIterationCostGain = 0.0025,
    minEpochCostGain = 0.005,
    maxEpochs = 5,
    maxIterationsFirst = 1,
    maxIterations = 1,
    maxResegmentIterations = 1,
    onEpoch = null,
  } = {}) {
    if (this._corpusTaggingLevel !== 'full') {
      this.initializeHmm();
    }

    this._minIterationCostGain = minIterationCostGain;
    this._minEpochCostGain = minEpochCostGain;
    this._maxEpochs = maxEpochs;
    this._maxIterationsFirst = maxIterationsFirst;
    this._maxIterations = maxIterations;
    this._maxResegmentIterations = maxResegmentIterations;

    this._epochUpdate(true);
    let previousCost = this.getCost();
    let epochsCompleted = 0;

    for (let epoch = 0; epoch < this._maxEpochs; epoch++) {
      this._trainEpoch();
      epochsCompleted += 1;

      let cost = this.getCost();
      const costDiff = cost - previousCost;
      const limit =
        this._minEpochCostGain == null
          ? null
          : this._minEpochCostGain * this._corpusCoding.boundaries;

      const uForceAnother = this._epochUpdate(false);
      cost = this.getCost();

      if (typeof onEpoch === 'function') {
        onEpoch(epochsCompleted, cost);
      }

      let converged = limit !== null ? -costDiff <= limit : false;
      if (uForceAnother) converged = false;

      if (converged) break;
      previousCost = cost;
    }

    this.reestimateProbabilities();
    return { epochs: epochsCompleted, cost: this.getCost() };
  }

  _trainEpoch() {
    while (this._operationNumber < this.trainingOperations.length) {
      const opName = this.trainingOperations[this._operationNumber];
      const maxIters =
        opName === 'resegment'
          ? this._maxResegmentIterations
          : this._epochNumber === 1
            ? this._maxIterationsFirst
            : this._maxIterations;
      const updateFunc =
        opName === 'resegment' ? () => this.reestimateProbabilities() : null;

      this._convergenceOfCost(
        () => this._operationLoop(this._generateOperations(opName)),
        updateFunc,
        this._minIterationCostGain,
        maxIters,
      );

      this.reestimateProbabilities();
      this._operationNumber += 1;
    }
  }

  *_generateOperations(opName) {
    if (opName === 'split') {
      yield* this._opSplitGenerator();
    } else if (opName === 'join') {
      yield* this._opJoinGenerator();
    } else if (opName === 'resegment') {
      yield* this._opResegmentGenerator();
    } else {
      throw new Error(`Unsupported FlatCat training operation: ${opName}`);
    }
  }

  *_opSplitGenerator() {
    const seen = this._morphUsage.seenMorphs();
    // Sort by grapheme length ascending (stable with insertion order)
    seen.sort((a, b) => splitGraphemes(a).length - splitGraphemes(b).length);

    for (let mIdx = 0; mIdx < seen.length; mIdx++) {
      const morph = seen[mIdx];
      const mAtoms = splitGraphemes(morph);
      if (mAtoms.length <= 1) continue;
      if (this._morphUsage.count(morph) === 0) continue;

      const rule = new TransformationRule([new CategorizedMorph(morph, null)]);
      const transforms = [];
      const changedMorphs = new Set([morph]);
      const targets = this.morphBacklinks.get(morph) || new Set();
      const temporaries = new Set();

      for (let splitLoc = 1; splitLoc < mAtoms.length; splitLoc++) {
        if (
          this.noSplitRe &&
          this.noSplitRe.test(mAtoms[splitLoc - 1] + mAtoms[splitLoc])
        ) {
          continue;
        }
        const prefix = mAtoms.slice(0, splitLoc).join('');
        const suffix = mAtoms.slice(splitLoc).join('');
        changedMorphs.add(prefix);
        changedMorphs.add(suffix);

        const tmp = this._morphUsage.estimateContexts(
          morph,
          [prefix, suffix],
          targets.size,
        );
        for (const t of tmp) temporaries.add(t);

        transforms.push(
          new Transformation(rule, [
            new CategorizedMorph(prefix, null),
            new CategorizedMorph(suffix, null),
          ]),
        );
      }

      if (transforms.length > 0 && targets.size > 0) {
        yield [transforms, targets, changedMorphs, temporaries];
      } else if (temporaries.size > 0) {
        this._morphUsage.removeTemporaries(temporaries);
      }
    }
  }

  *_opJoinGenerator() {
    // Count context-sensitive bimorph frequencies
    /** @type {Map<string, { prefix: CategorizedMorph, suffix: CategorizedMorph, contextType: number, count: number }>} */
    const bigramFreqs = new Map();

    for (let i = 0; i < this.segmentations.length; i++) {
      const { count, analysis } = this.segmentations[i];
      if (analysis.length < 2) continue;

      for (let k = 0; k < analysis.length - 1; k++) {
        const prefix = analysis[k];
        const suffix = analysis[k + 1];
        if (
          this.forceSplitSet.has(prefix.morph) ||
          this.forceSplitSet.has(suffix.morph)
        ) {
          continue;
        }
        const prevCat = k === 0 ? WORD_BOUNDARY : analysis[k - 1].category;
        const nextCat =
          k + 2 >= analysis.length ? WORD_BOUNDARY : analysis[k + 2].category;
        const contextType = MorphUsageProperties.contextType(prevCat, nextCat);

        const bKey = `${prefix.morph}\u0001${prefix.category}\u0001${suffix.morph}\u0001${suffix.category}\u0001${contextType}`;
        const prev = bigramFreqs.get(bKey);
        if (prev) {
          prev.count += count;
        } else {
          bigramFreqs.set(bKey, { prefix, suffix, contextType, count });
        }
      }
    }

    const sortedBigrams = Array.from(bigramFreqs.values()).sort(
      (a, b) => b.count - a.count,
    );

    for (let b = 0; b < sortedBigrams.length; b++) {
      const { prefix, suffix, contextType } = sortedBigrams[b];
      const rule = new TransformationRule([prefix, suffix], contextType);
      const joined = prefix.morph + suffix.morph;

      const setA = this.morphBacklinks.get(prefix.morph);
      const setB = this.morphBacklinks.get(suffix.morph);
      if (!setA || !setB) continue;

      const targets = new Set();
      for (const idx of setA) {
        if (setB.has(idx)) targets.add(idx);
      }
      if (targets.size === 0) continue;

      const changedMorphs = new Set([prefix.morph, suffix.morph, joined]);
      const temporaries = new Set(
        this._morphUsage.estimateContexts(
          [prefix.morph, suffix.morph],
          [joined],
          targets.size,
        ),
      );
      const transforms = [
        new Transformation(rule, [new CategorizedMorph(joined, null)]),
      ];

      yield [transforms, targets, changedMorphs, temporaries];
    }
  }

  *_opResegmentGenerator() {
    const indices = [];
    for (let i = 0; i < this.segmentations.length; i++) {
      indices.push([this.segmentations[i].count, i]);
    }
    indices.sort((a, b) => a[0] - b[0] || a[1] - b[1]);

    for (let k = 0; k < indices.length; k++) {
      const idx = indices[k][1];
      const word = this.segmentations[idx];
      const vrt = new ViterbiResegmentTransformation(word, this);
      if (!analysesEqual(word.analysis, vrt.result)) {
        const changedMorphs = new Set(detagWord(word.analysis));
        for (const m of detagWord(vrt.result)) changedMorphs.add(m);
        yield [[vrt], new Set([idx]), changedMorphs, new Set()];
      }
    }
  }

  _operationLoop(generator) {
    for (const [
      transformGroup,
      targets,
      changedMorphs,
      temporaries,
    ] of generator) {
      if (transformGroup.length === 0) {
        this._morphUsage.removeTemporaries(temporaries);
        continue;
      }

      const oldCost = this.getCost();
      let bestCost = oldCost;
      let bestTransform = null;
      let bestTargets = null;

      const { matchedTargets, numMatches } = this._findInCorpus(
        transformGroup[0].rule,
        targets,
      );
      if (numMatches === 0) {
        this._morphUsage.removeTemporaries(temporaries);
        continue;
      }

      const ruleDetagged = detagWord(transformGroup[0].rule.rule);
      let logEmissionSumInitial = 0.0;
      if (this._supervised && this._annotCoding) {
        logEmissionSumInitial = this._annotCoding.logemissionsum;
        for (const m of changedMorphs) {
          this._annotCoding.modifyContribution(m, -1);
        }
      }

      for (const m of ruleDetagged) {
        this._modifyMorphCount(m, -numMatches);
      }

      for (let t = 0; t < transformGroup.length; t++) {
        const transform = transformGroup[t];
        const resDetagged = detagWord(transform.result);
        for (const m of resDetagged) {
          this._modifyMorphCount(m, numMatches);
        }
        for (const targetIdx of matchedTargets) {
          transform.apply(this.segmentations[targetIdx], this, null);
        }

        this._updateCounts(transform.changeCounts, 1);

        let logEmissionSumTmp = 0.0;
        if (this._supervised && this._annotCoding) {
          logEmissionSumTmp = this._annotCoding.logemissionsum;
          for (const m of changedMorphs) {
            this._annotCoding.modifyContribution(m, 1);
          }
        }

        const cost = this.getCost();
        if (cost < bestCost) {
          bestCost = cost;
          bestTransform = transform;
          bestTargets = matchedTargets;
        }

        // Revert candidate transform
        if (this._supervised && this._annotCoding) {
          this._annotCoding.logemissionsum = logEmissionSumTmp;
        }
        this._updateCounts(transform.changeCounts, -1);
        for (const m of resDetagged) {
          this._modifyMorphCount(m, -numMatches);
        }
        transform.resetCounts();
      }

      if (bestTransform === null) {
        for (const m of ruleDetagged) {
          this._modifyMorphCount(m, numMatches);
        }
        if (this._supervised && this._annotCoding) {
          this._annotCoding.logemissionsum = logEmissionSumInitial;
        }
      } else {
        bestTransform.resetCounts();
        const resDetagged = detagWord(bestTransform.result);
        for (const m of resDetagged) {
          this._modifyMorphCount(m, numMatches);
        }
        for (const targetIdx of bestTargets) {
          const newWord = bestTransform.apply(
            this.segmentations[targetIdx],
            this,
            targetIdx,
          );
          this.segmentations[targetIdx] = newWord;
          for (const cm of newWord.analysis) {
            temporaries.delete(cm.morph);
          }
        }
        this._updateCounts(bestTransform.changeCounts, 1);
        if (this._supervised && this._annotCoding) {
          for (const m of changedMorphs) {
            this._annotCoding.modifyContribution(m, 1);
          }
        }
      }

      this._morphUsage.removeTemporaries(temporaries);
    }
  }

  _findInCorpus(rule, targets) {
    const matchedTargets = new Set();
    let numMatches = 0;
    const iterable =
      targets !== null && targets !== undefined
        ? targets
        : this.segmentations.keys();

    for (const idx of iterable) {
      const seg = this.segmentations[idx];
      const m = seg.count * rule.numMatches(seg.analysis);
      if (m > 0) {
        matchedTargets.add(idx);
        numMatches += m;
      }
    }
    return { matchedTargets, numMatches };
  }

  _modifyMorphCount(morph, diffCount) {
    const oldCount = this._morphUsage.count(morph);
    const newCount = Math.max(0, oldCount + diffCount);
    this._morphUsage.setCount(morph, newCount);
    this._corpusCoding.clearEmissionCache();
    if (oldCount === 0 && newCount > 0) {
      this._lexiconCoding.add(morph);
    } else if (oldCount > 0 && newCount === 0) {
      this._lexiconCoding.remove(morph);
    }
  }

  _updateCounts(changeCounts, multiplier) {
    for (const [eKey, val] of changeCounts.emissions.entries()) {
      const sep = eKey.lastIndexOf('\u0001');
      const morph = eKey.slice(0, sep);
      const category = eKey.slice(sep + 1);
      this._corpusCoding.updateEmissionCount(category, morph, val * multiplier);
    }

    for (let p = 0; p < 5; p++) {
      for (let n = 0; n < 5; n++) {
        const delta = changeCounts.transitions[p * 5 + n];
        if (delta !== 0) {
          this._corpusCoding.updateTransitionCount(p, n, delta * multiplier);
        }
      }
    }
    this._corpusCoding.clearTransitionCache();

    const blRm =
      multiplier > 0 ? changeCounts.backlinksRemove : changeCounts.backlinksAdd;
    const blAdd =
      multiplier > 0 ? changeCounts.backlinksAdd : changeCounts.backlinksRemove;

    for (const [morph, rmSet] of blRm.entries()) {
      const set = this.morphBacklinks.get(morph);
      if (set) {
        for (const idx of rmSet) set.delete(idx);
      }
    }
    for (const [morph, addSet] of blAdd.entries()) {
      let set = this.morphBacklinks.get(morph);
      if (!set) {
        set = new Set();
        this.morphBacklinks.set(morph, set);
      }
      for (const idx of addSet) set.add(idx);
    }
  }

  _convergenceOfCost(trainFunc, updateFunc, minCostGain = 0.005, maxIters = 5) {
    let prevCost = this.getCost();
    for (let iter = 0; iter < maxIters; iter++) {
      trainFunc();
      const forceAnother = updateFunc ? Boolean(updateFunc()) : false;
      const cost = this.getCost();
      const costDiff = cost - prevCost;
      const limit =
        minCostGain == null
          ? null
          : minCostGain * this._corpusCoding.boundaries;

      let converged = limit !== null ? -costDiff <= limit : false;
      if (forceAnother) converged = false;
      if (converged) return;
      prevCost = cost;
    }
  }

  _convergenceOfAnalysis(
    trainFunc,
    resegmentFunc,
    {
      minDifferenceProportion = 0,
      minCostGain = 0,
      maxIterations = 15,
    } = {},
  ) {
    let prevCost = this.getCost();
    for (let iter = 0; iter < maxIterations; iter++) {
      trainFunc();
      const cost = this.getCost();
      const costDiff = cost - prevCost;
      const costLimit = minCostGain * this._corpusCoding.boundaries;
      if (-costDiff <= costLimit) break;

      const diffs = resegmentFunc();
      const limit = minDifferenceProportion * this.segmentations.length;
      if (diffs <= limit) break;
      prevCost = cost;
    }
  }

  _epochUpdate(noIncrement = false) {
    let forceAnother = false;
    if (this._supervised && this._annotCoding) {
      const oldCost = this.getCost();
      this._updateAnnotationChoices();
      const newCost = this.getCost();
      if (Math.abs(oldCost - newCost) > 1e-9) {
        forceAnother = true;
      }
      this._annotCoding.updateWeight();
    }

    this._operationNumber = 0;
    if (!noIncrement) {
      this._epochNumber += 1;
    }
    return forceAnother;
  }

  _updateAnnotationChoices() {
    if (!this._supervised || !this._annotCoding) return;

    const countDiff = new Map();
    const changesUnannot = new ChangeCounts();
    const changesAnnot = new ChangeCounts();

    for (const [word, anno] of this.annotations.entries()) {
      let alts = anno.alternatives;
      if (!this._annotationsTagged) {
        // Temporarily ensure any unseen annotation morphs have default context during tagging
        const allAltMorphs = [];
        for (const a of alts) {
          for (const cm of a) allAltMorphs.push(cm.morph);
        }
        const temps = this._morphUsage.estimateContexts([word], allAltMorphs);
        try {
          alts = alts.map((alt) => this.viterbiTag(alt, { forbidZzz: true }));
        } finally {
          this._morphUsage.removeTemporaries(temps);
        }
      }

      let bestAlt = alts[0];
      let bestCost = Infinity;
      for (const alt of alts) {
        const c = this.costBreakdown(alt, 0.0);
        if (c < bestCost) {
          bestCost = c;
          bestAlt = alt;
        }
      }

      const curUnannot = this.segmentations[anno.iUnannot].analysis;
      changesUnannot.update(curUnannot, -1, anno.iUnannot);
      changesUnannot.update(bestAlt, 1, anno.iUnannot);
      changesAnnot.update(bestAlt, 1, null);

      this.segmentations[anno.iUnannot] = { count: 1, analysis: bestAlt };
      anno.current = bestAlt;

      for (const m of detagWord(curUnannot)) {
        countDiff.set(m, (countDiff.get(m) || 0) - 1);
      }
      for (const m of detagWord(bestAlt)) {
        countDiff.set(m, (countDiff.get(m) || 0) + 1);
      }
    }

    for (const [morph, diff] of countDiff.entries()) {
      if (diff !== 0) this._modifyMorphCount(morph, diff);
    }
    this._updateCounts(changesUnannot, 1);
    this._annotCoding.setCounts(changesAnnot);
    this.reestimateProbabilities();
  }

  /**
   * Average morph length in graphemes across current corpus analyses.
   */
  calcMorphLength() {
    let totalMorphs = 0;
    let totalAtoms = 0;
    for (let i = 0; i < this.segmentations.length; i++) {
      let analysis = this.segmentations[i].analysis;
      for (const proc of this.postprocessing || []) {
        analysis = proc.applyTo(analysis, this);
      }
      for (let k = 0; k < analysis.length; k++) {
        totalMorphs += 1;
        totalAtoms += splitGraphemes(analysis[k].morph).length;
      }
    }
    return totalMorphs > 0 ? totalAtoms / totalMorphs : 0.0;
  }

  /**
   * Strips training corpus backlinks for compact inference-only usage.
   */
  makeSegmentOnly() {
    this._segmentOnly = true;
    this.segmentations = [];
    this.morphBacklinks.clear();
  }
}

/**
 * Serializes a trained `MorfessorFlatcatModel` into a `.morfessor.json` document.
 */
export function serializeFlatcatModel(model, metadata = {}, formatId = 'easper-morfessor-v1') {
  const morphContexts = {};
  for (const morph of model._morphUsage.seenMorphs().sort()) {
    const ctx = model._morphUsage._contexts.get(morph);
    if (ctx && ctx.count > 0) {
      morphContexts[morph] = [
        Number(ctx.count.toFixed(4)),
        Number(ctx.leftPerplexity.toFixed(6)),
        Number(ctx.rightPerplexity.toFixed(6)),
      ];
    }
  }

  const transitionCounts = Array.from(model._corpusCoding._transitionCounts).map(
    (v) => Number(v.toFixed(4)),
  );
  const catTagCount = Array.from(model._corpusCoding._catTagCount).map((v) =>
    Number(v.toFixed(4)),
  );

  const now = new Date().toISOString();
  return {
    id:
      metadata.id ||
      `morf_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    format: formatId,
    modelType: 'flatcat',
    title: String(metadata.title || 'Morfessor FlatCat Segmenter').trim(),
    corpusWeight: Number((model.getCorpusCodingWeight() || 1.0).toFixed(6)),
    corpusBoundaries: model._corpusCoding.boundaries || 1,
    corpusTokens: model._corpusCoding.tokens || 0,
    morphUsageParams: model._morphUsage.getParams(),
    removeNonmorphemes: Boolean(
      model.postprocessing && model.postprocessing.length > 0,
    ),
    transitionCounts,
    catTagCount,
    morphContexts,
    meta: {
      modelType: 'flatcat',
      morphTypesCount: Object.keys(morphContexts).length,
      ...(metadata.meta || {}),
    },
    createdAt: metadata.createdAt || now,
    updatedAt: now,
  };
}

/**
 * Deserializes a saved FlatCat `.morfessor.json` document into a runtime `MorfessorFlatcatModel`.
 */
export function deserializeFlatcatModel(doc) {
  if (!doc || typeof doc !== 'object' || !doc.morphContexts) return null;

  const usage = new MorphUsageProperties();
  if (doc.morphUsageParams) {
    usage.setParams(doc.morphUsageParams);
  }

  const postprocessing =
    doc.removeNonmorphemes === false ? [] : [new HeuristicPostprocessor()];

  const model = new MorfessorFlatcatModel({
    morphUsage: usage,
    corpusWeight: Number(doc.corpusWeight) || 1.0,
    postprocessing,
  });

  let totalTokens = 0;
  for (const [morph, tuple] of Object.entries(doc.morphContexts)) {
    if (!Array.isArray(tuple) || !(tuple[0] > 0)) continue;
    usage._contexts.set(morph, {
      count: Number(tuple[0]),
      leftPerplexity: Number(tuple[1]) || 1.0,
      rightPerplexity: Number(tuple[2]) || 1.0,
    });
    model._lexiconCoding.add(morph);
    totalTokens += Number(tuple[0]);
  }

  if (Array.isArray(doc.transitionCounts) && doc.transitionCounts.length === 25) {
    for (let i = 0; i < 25; i++) {
      model._corpusCoding._transitionCounts[i] = Number(doc.transitionCounts[i]) || 0;
    }
  }
  if (Array.isArray(doc.catTagCount) && doc.catTagCount.length === 5) {
    for (let i = 0; i < 5; i++) {
      model._corpusCoding._catTagCount[i] = Number(doc.catTagCount[i]) || 0;
    }
  }

  model._corpusCoding.boundaries = Math.max(1, Number(doc.corpusBoundaries) || 1);
  model._corpusCoding.tokens = Number(doc.corpusTokens) || totalTokens;
  model._corpusCoding.clearTransitionCache();
  model._corpusCoding.clearEmissionCache();
  model._initialized = true;
  model._corpusTaggingLevel = 'full';
  model._segmentOnly = true;

  return model;
}

/**
 * Two-stage Morfessor FlatCat trainer:
 *   Stage 1: Trains Morfessor 2.0 Baseline to obtain initial MDL segmentations.
 *   Stage 2: Initializes and trains Morfessor FlatCat (`PRE`/`STM`/`SUF`/`ZZZ` HMM)
 *            with context-perplexity affix priors and `HeuristicPostprocessor`.
 */
export async function trainFlatcatModel({
  id = null,
  title = 'Morfessor FlatCat Segmenter',
  projectSelections = [],
  lexicon = null,
  corpusWeight = 1.0,
  targetMorphLength = null,
  perplexityThreshold = 'auto', // 'auto' | number
  removeNonmorphemes = true,
  countDampening = 'ones', // 'ones' | 'log' | 'none'
  useExistingSplits = true,
  delimiter = DEFAULT_MORPHEME_DELIMITER,
  finishThreshold = 0.005,
  baselineMaxEpochs = 20,
  flatcatMaxEpochs = 5,
  seed = 42,
  createdAt = null,
  onProgress = null,
} = {}) {
  if (typeof onProgress === 'function') onProgress(5);

  const extracted = extractCorpusFromSources({
    projectSelections,
    lexicon,
    includeExistingSplits: useExistingSplits,
    delimiter,
  });

  if (extracted.wordCounts.size === 0) {
    return {
      success: false,
      error:
        'No words found in the selected source tier(s) or lexicon to train Morfessor FlatCat.',
    };
  }

  // Determine whether Target Morph Length mode or manual corpusWeight (α) mode is active
  const parsedTargetLen = Number(targetMorphLength);
  const hasTargetMorphLen =
    targetMorphLength != null &&
    Number.isFinite(parsedTargetLen) &&
    parsedTargetLen > 0;

  // FlatCat hits a well-known degenerate all-ZZZ phase collapse when corpusWeight < ~0.50
  // or when Stage 1 shatters stems below 3–4 chars (destroying neighbor perplexities).
  // Keep Stage 1 in a clean stem-preserving range and Stage 2 in FlatCat's productive regime.
  const initialFcWeight = hasTargetMorphLen
    ? Math.max(0.56, Math.min(2.0, 0.55 + (parsedTargetLen - 2.5) * 0.25))
    : Math.max(0.55, Number(corpusWeight) || 0.92);

  const stage1WeightController = hasTargetMorphLen
    ? new MorphLengthCorpusWeight(
        Math.max(3.3, Math.min(6.5, parsedTargetLen)),
      )
    : Math.max(0.84, 0.84 + (initialFcWeight - 0.55) * 0.85);

  const baseline = new MorfessorBaselineModel({
    corpusWeight: stage1WeightController,
    seed,
  });

  const dataPairs = [];
  for (const [word, count] of extracted.wordCounts.entries()) {
    dataPairs.push([count, word]);
  }

  baseline.loadData(dataPairs, {
    freqThreshold: 1,
    countModifier: getCountModifier(countDampening),
  });

  if (useExistingSplits && extracted.annotations.size > 0) {
    baseline.setAnnotations(extracted.annotations);
  }

  if (typeof onProgress === 'function') onProgress(12);
  if (typeof Promise !== 'undefined') {
    await Promise.resolve();
  }

  const capBaseEpochs = Math.max(1, Number(baselineMaxEpochs) || 20);
  const baseTrainRes = baseline.trainBatch({
    algorithm: 'recursive',
    finishThreshold: Number(finishThreshold) || 0.005,
    maxEpochs: capBaseEpochs,
    onEpoch: (ep) => {
      if (typeof onProgress === 'function') {
        const pct = Math.min(48, 12 + Math.round((ep / capBaseEpochs) * 36));
        onProgress(pct);
      }
    },
  });

  const initSegmentations = [];
  for (const compound of baseline.getCompounds()) {
    const rcount = baseline._analyses.get(compound)?.rcount || 1;
    initSegmentations.push([rcount, baseline.segment(compound)]);
  }

  // Stage 2: Morfessor FlatCat Category-HMM refinement
  const autoBasePpl = estimateAutoPerplexityThreshold(
    extracted.stats.uniqueWordTypes,
  );
  const PPL_PRESET_MULTIPLIERS = {
    permissive: 0.5,
    auto: 1.0,
    moderate: 1.75,
    strict: 3.0,
  };

  let resolvedPpl;
  let perplexityMode = 'manual';
  if (
    perplexityThreshold == null ||
    perplexityThreshold === '' ||
    typeof perplexityThreshold === 'string'
  ) {
    const key = String(perplexityThreshold || 'auto')
      .trim()
      .toLowerCase();
    if (key in PPL_PRESET_MULTIPLIERS) {
      perplexityMode = key;
      resolvedPpl = Math.max(
        2.5,
        Number((autoBasePpl * PPL_PRESET_MULTIPLIERS[key]).toFixed(2)),
      );
    } else {
      const parsedPpl = Number(key);
      resolvedPpl =
        Number.isFinite(parsedPpl) && parsedPpl > 0 ? parsedPpl : autoBasePpl;
    }
  } else {
    resolvedPpl = Math.max(1, Number(perplexityThreshold) || autoBasePpl);
  }

  const resolvedPrePpl =
    perplexityMode !== 'manual'
      ? Math.max(2.2, Number((resolvedPpl * 0.75).toFixed(2)))
      : resolvedPpl;

  const isFineGrained =
    (hasTargetMorphLen && parsedTargetLen < 3.6) ||
    (!hasTargetMorphLen && initialFcWeight <= 0.75);

  const morphUsage = new MorphUsageProperties({
    pplThreshold: resolvedPpl,
    prePplThreshold: resolvedPrePpl,
    minPerplexityLength: 3,
    lengthThreshold: isFineGrained ? 2.6 : 3.0,
  });

  const flatcat = new MorfessorFlatcatModel({
    morphUsage,
    corpusWeight: initialFcWeight,
    postprocessing: removeNonmorphemes ? [new HeuristicPostprocessor()] : [],
  });

  flatcat.addCorpusData(initSegmentations, { freqThreshold: 1 });

  if (useExistingSplits && extracted.annotations.size > 0) {
    flatcat.addAnnotations(extracted.annotations);
  }

  if (typeof onProgress === 'function') onProgress(55);
  if (typeof Promise !== 'undefined') {
    await Promise.resolve();
  }

  flatcat.initializeHmm();

  if (typeof onProgress === 'function') onProgress(65);
  if (typeof Promise !== 'undefined') {
    await Promise.resolve();
  }

  const capFcEpochs = Math.max(1, Number(flatcatMaxEpochs) || 5);
  const minGain = Number(finishThreshold) || 0.005;
  let epochsRun = 0;

  const calcZzzRatio = () => {
    const tagCounts = flatcat._corpusCoding._catTagCount;
    const totalMorphTokens =
      tagCounts[0] + tagCounts[1] + tagCounts[2] + tagCounts[3];
    return totalMorphTokens > 0 ? tagCounts[3] / totalMorphTokens : 0;
  };

  for (let ep = 0; ep < capFcEpochs; ep++) {
    const prevWeight = flatcat.getCorpusCodingWeight();
    const prevCost = flatcat.getCost();
    const prevSegSnapshot = flatcat.segmentations.map((s) => ({
      count: s.count,
      analysis: s.analysis.slice(),
    }));

    flatcat.trainBatch({
      minEpochCostGain: minGain,
      maxEpochs: 1,
    });
    epochsRun += 1;

    if (typeof onProgress === 'function') {
      const pct = Math.min(96, 65 + Math.round((epochsRun / capFcEpochs) * 31));
      onProgress(pct);
    }

    // Guard against FlatCat's degenerate all-ZZZ phase cliff
    if (calcZzzRatio() > 0.45 && flatcat.segmentations.length > 0) {
      flatcat.segmentations = prevSegSnapshot;
      flatcat.setCorpusCodingWeight(Math.max(0.62, prevWeight * 1.15));
      flatcat._calculateMorphBacklinks();
      flatcat.reestimateProbabilities();
      break;
    }

    if (hasTargetMorphLen && ep < capFcEpochs - 1) {
      const curLen = flatcat.calcMorphLength();
      if (curLen > 0 && Math.abs(curLen - parsedTargetLen) > 0.12) {
        const relErr = (parsedTargetLen - curLen) / parsedTargetLen;
        const stepRate = 1.6 / (ep + 2);
        const nextCw = Math.max(
          0.56,
          Math.min(2.2, prevWeight * (1 + stepRate * relErr)),
        );
        flatcat.setCorpusCodingWeight(nextCw);
        continue;
      }
    }

    const costGain = prevCost - flatcat.getCost();
    const limit = minGain * flatcat._corpusCoding.boundaries;
    if (costGain <= limit) {
      break;
    }
  }

  flatcat.reestimateProbabilities();
  const fcTrainRes = { epochs: epochsRun, cost: flatcat.getCost() };

  const avgMorphLength = flatcat.calcMorphLength();
  const morphTypesCount = flatcat.getConstructions().length;

  const modelDoc = serializeFlatcatModel(
    flatcat,
    {
      id,
      title,
      createdAt,
      meta: {
        modelType: 'flatcat',
        uniqueWordTypes: extracted.stats.uniqueWordTypes,
        totalWordTokens: extracted.stats.totalWordTokens,
        annotatedTypesCount: extracted.stats.annotatedTypesCount,
        lexiconWordsAdded: extracted.stats.lexiconWordsAdded,
        morphTypesCount,
        avgMorphLength: Number(avgMorphLength.toFixed(2)),
        baselineEpochs: baseTrainRes.epochs,
        epochsTrained: fcTrainRes.epochs,
        finalCost: Number(fcTrainRes.cost.toFixed(2)),
        corpusWeight: Number((flatcat.getCorpusCodingWeight() || 1.0).toFixed(4)),
        perplexityThreshold: resolvedPpl,
        perplexityMode,
        removeNonmorphemes: Boolean(removeNonmorphemes),
        targetMorphLength:
          targetMorphLength != null &&
          Number.isFinite(parsedTargetLen) &&
          parsedTargetLen > 0
            ? Number(parsedTargetLen.toFixed(2))
            : null,
        countDampening,
        delimiter,
      },
    },
    MORFESSOR_FORMAT_ID,
  );

  if (typeof onProgress === 'function') onProgress(100);

  return {
    success: true,
    runtimeModel: flatcat,
    model: modelDoc,
    stats: modelDoc.meta,
  };
}
