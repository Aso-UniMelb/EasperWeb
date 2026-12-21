/**
 * Pure-JS Port of Morfessor 2.0 Baseline (Unsupervised & Semi-Supervised Morphological Segmentation)
 *
 * Adapted from `aalto-speech/morfessor` (`morfessor/baseline.py`):
 *   Copyright (c) 2012–2013, Sami Virpioja, Peter Smit, Stig-Arne Grönroos, Mikko Kurimo
 *   Aalto University — Licensed under the Simplified 2-Clause BSD License.
 *
 * Key Adaptations for Field Linguistics & Browser/Bun Execution:
 *  - Unicode grapheme-cluster atomization (`Intl.Segmenter`) so IPA combining diacritics,
 *    tonal marks, and astral codepoints are never split mid-character.
 *  - Exact Minimum Description Length (MDL / MAP) objective matching `morfessor/baseline.py`:
 *    `LexiconEncoding`, `CorpusEncoding`, `AnnotatedCorpusEncoding`, recursive local search,
 *    and `viterbiSegment` / `viterbiNBest` OOV decoding.
 *  - Utterance-level segmentation preserving markup spans (`<...>`, `[...]`, `((...))`),
 *    punctuation, whitespace, capitalization, and optional existing `-` / `=` boundaries.
 */

import {
  getSubText,
  tokenizeWords,
  getWordAnnotations,
  SUB_TIER_TYPE_WORD,
} from './subTiers.js';
import { isNoteTierSegment } from './speakers.js';
import { getEntryFieldValue } from './lexiconTsv.js';
import { getLexiconHeadwordField } from './autoTagging.js';

export const MORFESSOR_FORMAT_ID = 'easper-morfessor-v1';
export const DEFAULT_MORPHEME_DELIMITER = '-';

const LOG_2PI = Math.log(2 * Math.PI);
const PENALTY = -9999.9;

// Exact precomputed ln(n!) for 0 <= n < 20
const LOG_FACTORIAL_TABLE = new Float64Array(20);
{
  let acc = 0.0;
  for (let i = 2; i < 20; i++) {
    acc += Math.log(i);
    LOG_FACTORIAL_TABLE[i] = acc;
  }
}

/**
 * Logarithm of n! matching Morfessor 2.0 (`Encoding._logfactorial`).
 * Exact for integers < 20; Stirling's approximation for n >= 20 (and non-integers >= 2).
 *
 * @param {number} n
 * @returns {number}
 */
export function logFactorial(n) {
  if (!(n >= 2)) return 0.0;
  if (n < 20 && Number.isInteger(n)) {
    return LOG_FACTORIAL_TABLE[n];
  }
  const logn = Math.log(n);
  return n * logn - n + 0.5 * (logn + LOG_2PI);
}

const graphemeSegmenter =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null;

/**
 * Splits a string into NFC-normalized Unicode grapheme clusters so combining
 * diacritics and multi-codepoint characters stay attached as single atoms.
 *
 * @param {string|Array<string>} input
 * @returns {Array<string>}
 */
export function splitGraphemes(input) {
  if (Array.isArray(input)) return input;
  if (!input) return [];
  const normalized = String(input).normalize('NFC');
  if (!normalized) return [];
  if (graphemeSegmenter) {
    const out = [];
    for (const seg of graphemeSegmenter.segment(normalized)) {
      out.push(seg.segment);
    }
    return out;
  }
  return Array.from(normalized);
}

/**
 * Deterministic Mulberry32 PRNG for reproducible epoch shuffling and random split initialization.
 *
 * @param {number} [seed=42]
 * @returns {() => number}
 */
function createSeededRng(seed = 42) {
  let state = (Number(seed) || 42) >>> 0;
  return function nextRandom() {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffleInPlace(arr, rng) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
}

// Min-heap helpers for viterbiNBest (comparing tuple[0] = cost)
function heapLess(a, b) {
  if (a.cost !== b.cost) return a.cost < b.cost;
  if (a.pt !== b.pt) return a.pt < b.pt;
  return a.k < b.k;
}

function heapPush(heap, item) {
  heap.push(item);
  let idx = heap.length - 1;
  while (idx > 0) {
    const parent = (idx - 1) >> 1;
    if (!heapLess(heap[idx], heap[parent])) break;
    const tmp = heap[parent];
    heap[parent] = heap[idx];
    heap[idx] = tmp;
    idx = parent;
  }
}

function heapPushPop(heap, item) {
  if (heap.length > 0 && heapLess(heap[0], item)) {
    const popped = heap[0];
    heap[0] = item;
    const len = heap.length;
    let idx = 0;
    while (true) {
      const left = (idx << 1) + 1;
      const right = left + 1;
      let smallest = idx;
      if (left < len && heapLess(heap[left], heap[smallest])) smallest = left;
      if (right < len && heapLess(heap[right], heap[smallest])) smallest = right;
      if (smallest === idx) break;
      const tmp = heap[idx];
      heap[idx] = heap[smallest];
      heap[smallest] = tmp;
      idx = smallest;
    }
    return popped;
  }
  return item;
}

/**
 * Base class for calculating MDL encoding cost (entropy) of a corpus or lexicon.
 */
export class Encoding {
  constructor(weight = 1.0) {
    this.logtokensum = 0.0;
    this.tokens = 0;
    this.boundaries = 0;
    this.weight = weight;
  }

  get types() {
    return 0;
  }

  frequencyDistributionCost() {
    const u = this.types;
    if (u < 2) return 0.0;
    const v = this.tokens + this.boundaries;
    if (v < u) return 0.0;
    return logFactorial(v - 1) - logFactorial(u - 1) - logFactorial(v - u);
  }

  permutationsCost() {
    return -logFactorial(this.boundaries);
  }

  updateCount(_construction, oldCount, newCount) {
    this.tokens += newCount - oldCount;
    if (oldCount > 1) {
      this.logtokensum -= oldCount * Math.log(oldCount);
    }
    if (newCount > 1) {
      this.logtokensum += newCount * Math.log(newCount);
    }
  }

  getCost() {
    if (this.boundaries === 0) return 0.0;
    const n = this.tokens + this.boundaries;
    if (n <= 0) return 0.0;
    return (
      (n * Math.log(n) -
        this.boundaries * Math.log(this.boundaries) -
        this.logtokensum +
        this.permutationsCost()) *
        this.weight +
      this.frequencyDistributionCost()
    );
  }
}

/**
 * MDL encoding cost of the morph lexicon (atoms + morph boundaries).
 */
export class LexiconEncoding extends Encoding {
  constructor() {
    super(1.0);
    /** @type {Map<string, number>} */
    this.atoms = new Map();
  }

  get types() {
    return this.atoms.size + 1;
  }

  /**
   * @param {Array<string>} atoms
   */
  add(atoms) {
    this.boundaries += 1;
    for (let i = 0; i < atoms.length; i++) {
      const atom = atoms[i];
      const c = this.atoms.get(atom) || 0;
      const next = c + 1;
      this.atoms.set(atom, next);
      this.updateCount(atom, c, next);
    }
  }

  /**
   * @param {Array<string>} atoms
   */
  remove(atoms) {
    this.boundaries -= 1;
    for (let i = 0; i < atoms.length; i++) {
      const atom = atoms[i];
      const c = this.atoms.get(atom) || 0;
      const next = c - 1;
      if (next <= 0) {
        this.atoms.delete(atom);
      } else {
        this.atoms.set(atom, next);
      }
      this.updateCount(atom, c, Math.max(0, next));
    }
  }

  /**
   * Approximate codelength for an unseen construction during smoothed Viterbi decoding.
   * @param {Array<string>} atoms
   * @returns {number}
   */
  getCodelength(atoms) {
    const l = atoms.length + 1;
    let cost = l * Math.log(Math.max(1, this.tokens + l));
    cost -= Math.log(this.boundaries + 1);
    for (let i = 0; i < atoms.length; i++) {
      const c = this.atoms.get(atoms[i]) || 1;
      cost -= Math.log(c);
    }
    return cost;
  }
}

/**
 * MDL encoding cost of the corpus given the morph lexicon.
 */
export class CorpusEncoding extends Encoding {
  constructor(lexiconEncoding, weight = 1.0) {
    super(weight);
    this.lexiconEncoding = lexiconEncoding;
  }

  get types() {
    return this.lexiconEncoding.boundaries + 1;
  }

  frequencyDistributionCost() {
    const m = this.types;
    if (m < 2) return 0.0;
    const n = this.tokens;
    if (n < m - 1 || n < 1) return 0.0;
    return logFactorial(n - 1) - logFactorial(m - 2) - logFactorial(n - m + 1);
  }

  getCost() {
    if (this.boundaries === 0) return 0.0;
    const n = this.tokens + this.boundaries;
    if (n <= 0) return 0.0;
    return (
      (n * Math.log(n) -
        this.boundaries * Math.log(this.boundaries) -
        this.logtokensum) *
        this.weight +
      this.frequencyDistributionCost()
    );
  }
}

/**
 * Semi-supervised annotated corpus encoding cost (penalizing missing gold morphs).
 */
export class AnnotatedCorpusEncoding extends Encoding {
  constructor(corpusCoding, weight = null, penalty = PENALTY) {
    super(1.0);
    this.doUpdateWeight = weight === null || weight === undefined;
    this.weight = this.doUpdateWeight ? 1.0 : Number(weight);
    this.corpusCoding = corpusCoding;
    this.penalty = penalty;
    /** @type {Map<string, number>} */
    this.constructions = new Map();
  }

  /**
   * @param {Map<string, number>} constructions
   */
  setConstructions(constructions) {
    this.constructions = constructions;
    let sum = 0;
    for (const v of constructions.values()) sum += v;
    this.tokens = sum;
    this.logtokensum = 0.0;
  }

  setCount(constructionKey, count) {
    const annotCount = this.constructions.get(constructionKey) || 0;
    if (annotCount === 0) return;
    if (count > 0) {
      this.logtokensum += annotCount * Math.log(count);
    } else {
      this.logtokensum += annotCount * this.penalty;
    }
  }

  updateCount(constructionKey, oldCount, newCount) {
    const annotCount = this.constructions.get(constructionKey);
    if (!annotCount) return;
    if (oldCount > 0) {
      this.logtokensum -= annotCount * Math.log(oldCount);
    } else {
      this.logtokensum -= annotCount * this.penalty;
    }
    if (newCount > 0) {
      this.logtokensum += annotCount * Math.log(newCount);
    } else {
      this.logtokensum += annotCount * this.penalty;
    }
  }

  updateWeight() {
    if (!this.doUpdateWeight || this.boundaries <= 0) return;
    this.weight =
      (this.corpusCoding.weight * this.corpusCoding.boundaries) /
      this.boundaries;
  }

  getCost() {
    if (this.boundaries === 0 || this.corpusCoding.boundaries === 0) return 0.0;
    const n = this.tokens + this.boundaries;
    const totalCorpus = this.corpusCoding.tokens + this.corpusCoding.boundaries;
    if (totalCorpus <= 0) return 0.0;
    return (
      (n * Math.log(totalCorpus) -
        this.boundaries * Math.log(this.corpusCoding.boundaries) -
        this.logtokensum) *
      this.weight
    );
  }
}

/**
 * Corpus weight controllers matching Morfessor 2.0.
 */
export class FixedCorpusWeight {
  constructor(weight = 1.0) {
    this.weight = Math.max(1e-4, Number(weight) || 1.0);
  }

  update(model, _epoch) {
    model.setCorpusCodingWeight(this.weight);
    return false;
  }
}

export class MorphLengthCorpusWeight {
  constructor(morphLength, threshold = 0.01) {
    this.morphLength = Math.max(1.0, Number(morphLength) || 4.0);
    this.threshold = threshold;
  }

  update(model, epoch) {
    if (epoch < 1) return false;
    const curLength = MorphLengthCorpusWeight.calcMorphLength(model);
    if (curLength <= 0) return false;
    const diff = this.morphLength - curLength;
    if (Math.abs(diff) / this.morphLength > this.threshold) {
      const direction = diff > 0 ? 1 : -1;
      return moveCorpusWeightDirection(model, direction, epoch);
    }
    return false;
  }

  static calcMorphLength(model) {
    let totalConstructions = 0;
    let totalAtoms = 0;
    for (const compoundKey of model.getCompounds()) {
      const morphs = model.segment(compoundKey);
      for (const m of morphs) {
        totalConstructions += 1;
        totalAtoms += splitGraphemes(m).length;
      }
    }
    return totalConstructions > 0 ? totalAtoms / totalConstructions : 0.0;
  }
}

export class NumMorphCorpusWeight {
  constructor(numMorphTypes, threshold = 0.01) {
    this.numMorphTypes = Math.max(1, Number(numMorphTypes) || 100);
    this.threshold = threshold;
  }

  update(model, epoch) {
    if (epoch < 1) return false;
    const curTypes = model._lexiconCoding.boundaries;
    const diff = this.numMorphTypes - curTypes;
    if (Math.abs(diff) / this.numMorphTypes > this.threshold) {
      const direction = diff > 0 ? 1 : -1;
      return moveCorpusWeightDirection(model, direction, epoch);
    }
    return false;
  }
}

function moveCorpusWeightDirection(model, direction, epoch) {
  if (direction === 0) return false;
  let weight = model.getCorpusCodingWeight();
  if (direction > 0) {
    weight *= 1.0 + 2.0 / epoch;
  } else {
    weight *= 1.0 / (1.0 + 2.0 / epoch);
  }
  weight = Math.min(100.0, Math.max(1e-3, weight));
  const changed = Math.abs(weight - model.getCorpusCodingWeight()) > 1e-9;
  model.setCorpusCodingWeight(weight);
  return changed;
}

function hasSplitLoc(splitloc) {
  if (!splitloc) return false;
  if (typeof splitloc === 'number') return splitloc > 0;
  return Array.isArray(splitloc) && splitloc.length > 0;
}

/**
 * Morfessor 2.0 Baseline Model.
 */
export class MorfessorBaselineModel {
  /**
   * @param {Object} [options]
   * @param {Array<string>} [options.forceSplitList=[]]
   * @param {number|Object|null} [options.corpusWeight=1.0]
   * @param {boolean} [options.useSkips=false]
   * @param {RegExp|string|null} [options.noSplitRe=null]
   * @param {number} [options.seed=42]
   */
  constructor({
    forceSplitList = [],
    corpusWeight = 1.0,
    useSkips = false,
    noSplitRe = null,
    seed = 42,
  } = {}) {
    /**
     * Map from surface string key -> { rcount: number, count: number, splitloc: null|number|Array<number>, atoms: Array<string> }
     */
    this._analyses = new Map();
    this._segmentOnly = false;
    this.penalty = PENALTY;

    this._lexiconCoding = new LexiconEncoding();
    this._corpusCoding = new CorpusEncoding(this._lexiconCoding);
    this._annotCoding = null;

    this._useSkips = Boolean(useSkips);
    this._supervised = false;
    this._counter = new Map();
    this._rng = createSeededRng(seed);

    this.forceSplitSet = new Set(forceSplitList || []);
    this.noSplitRe = noSplitRe
      ? noSplitRe instanceof RegExp
        ? noSplitRe
        : new RegExp(noSplitRe, 'u')
      : null;

    /** @type {Map<string, Array<Array<Array<string>>>>|null} */
    this.annotations = null;

    this.setCorpusWeightUpdater(corpusWeight);
  }

  setCorpusWeightUpdater(corpusWeight) {
    if (corpusWeight == null) {
      this._corpusWeightUpdater = new FixedCorpusWeight(1.0);
    } else if (typeof corpusWeight === 'number') {
      this._corpusWeightUpdater = new FixedCorpusWeight(corpusWeight);
    } else if (typeof corpusWeight.update === 'function') {
      this._corpusWeightUpdater = corpusWeight;
    } else {
      this._corpusWeightUpdater = new FixedCorpusWeight(1.0);
    }
    this._corpusWeightUpdater.update(this, 0);
  }

  _checkSegmentOnly() {
    if (this._segmentOnly) {
      throw new Error(
        'Cannot modify or retrain a segment-only Morfessor model.',
      );
    }
  }

  get tokens() {
    return this._corpusCoding.tokens;
  }

  get types() {
    return Math.max(0, this._corpusCoding.types - 1);
  }

  getCorpusCodingWeight() {
    return this._corpusCoding.weight;
  }

  setCorpusCodingWeight(weight) {
    this._checkSegmentOnly();
    this._corpusCoding.weight = Math.max(1e-4, Number(weight) || 1.0);
  }

  getCost() {
    let cost = this._corpusCoding.getCost() + this._lexiconCoding.getCost();
    if (this._supervised && this._annotCoding) {
      cost += this._annotCoding.getCost();
    }
    return cost;
  }

  /**
   * @param {Array<string>} atoms
   * @param {number} c
   */
  _addCompoundAtoms(atoms, c) {
    if (atoms.length === 0 || c <= 0) return;
    const key = atoms.join('');
    this._corpusCoding.boundaries += c;
    this._modifyConstructionCount(atoms, key, c);
    const node = this._analyses.get(key);
    if (node) {
      node.rcount += c;
    }
  }

  /**
   * @param {Array<string>} atoms
   * @param {string} key
   * @returns {{ rcount: number, count: number }}
   */
  _remove(atoms, key) {
    const node = this._analyses.get(key);
    if (!node) return { rcount: 0, count: 0 };
    const { rcount, count } = node;
    this._modifyConstructionCount(atoms, key, -count);
    return { rcount, count };
  }

  /**
   * @param {Array<string>} atoms
   * @param {number} threshold
   * @returns {Array<Array<string>>}
   */
  _randomSplit(atoms, threshold) {
    const splitloc = [];
    for (let i = 1; i < atoms.length; i++) {
      if (this._rng() < threshold) splitloc.push(i);
    }
    return MorfessorBaselineModel._splitlocToSegmentation(atoms, splitloc);
  }

  /**
   * @param {Array<Array<string>>} parts
   * @returns {Array<number>}
   */
  static segmentationToSplitloc(parts) {
    const splitloc = [];
    let pos = 0;
    for (let i = 0; i < parts.length - 1; i++) {
      pos += parts[i].length;
      splitloc.push(pos);
    }
    return splitloc;
  }

  /**
   * @param {Array<string>} atoms
   * @param {number|Array<number>|null} splitloc
   * @returns {Array<Array<string>>}
   */
  static _splitlocToSegmentation(atoms, splitloc) {
    if (!hasSplitLoc(splitloc)) return [atoms];
    if (typeof splitloc === 'number') {
      return [atoms.slice(0, splitloc), atoms.slice(splitloc)];
    }
    const parts = [];
    let start = 0;
    for (let i = 0; i < splitloc.length; i++) {
      const end = splitloc[i];
      parts.push(atoms.slice(start, end));
      start = end;
    }
    parts.push(atoms.slice(start));
    return parts;
  }

  /**
   * @param {Array<string>} compoundAtoms
   * @param {Array<Array<string>>} parts
   * @param {'rbranch'|'flat'} [ptype='rbranch']
   */
  _setCompoundAnalysis(compoundAtoms, parts, ptype = 'rbranch') {
    const compoundKey = compoundAtoms.join('');
    if (parts.length <= 1) {
      const { rcount, count } = this._remove(compoundAtoms, compoundKey);
      this._analyses.set(compoundKey, {
        rcount,
        count: 0,
        splitloc: null,
        atoms: compoundAtoms,
      });
      this._modifyConstructionCount(compoundAtoms, compoundKey, count);
      return;
    }

    if (ptype === 'flat') {
      const { rcount, count } = this._remove(compoundAtoms, compoundKey);
      const splitloc = MorfessorBaselineModel.segmentationToSplitloc(parts);
      this._analyses.set(compoundKey, {
        rcount,
        count,
        splitloc,
        atoms: compoundAtoms,
      });
      for (const partAtoms of parts) {
        this._modifyConstructionCount(partAtoms, partAtoms.join(''), count);
      }
      return;
    }

    // 'rbranch' (right-branching binary parse tree)
    let curAtoms = compoundAtoms;
    let curKey = compoundKey;
    for (let p = 0; p < parts.length; p++) {
      const { rcount, count } = this._remove(curAtoms, curKey);
      const prefixAtoms = parts[p];
      if (p === parts.length - 1) {
        this._analyses.set(curKey, {
          rcount,
          count: 0,
          splitloc: null,
          atoms: curAtoms,
        });
        this._modifyConstructionCount(curAtoms, curKey, count);
      } else {
        const suffixAtoms = curAtoms.slice(prefixAtoms.length);
        const suffixKey = suffixAtoms.join('');
        this._analyses.set(curKey, {
          rcount,
          count,
          splitloc: prefixAtoms.length,
          atoms: curAtoms,
        });
        this._modifyConstructionCount(
          prefixAtoms,
          prefixAtoms.join(''),
          count,
        );
        this._modifyConstructionCount(suffixAtoms, suffixKey, count);
        curAtoms = suffixAtoms;
        curKey = suffixKey;
      }
    }
  }

  /**
   * @param {Array<string>} atoms
   * @param {string} key
   * @param {number} dcount
   */
  _modifyConstructionCount(atoms, key, dcount) {
    if (dcount === 0) return;
    const existing = this._analyses.get(key);
    const rcount = existing ? existing.rcount : 0;
    const count = existing ? existing.count : 0;
    const splitloc = existing ? existing.splitloc : null;
    const storedAtoms = existing ? existing.atoms : atoms;

    const newCount = count + dcount;
    if (newCount === 0) {
      this._analyses.delete(key);
    } else {
      this._analyses.set(key, {
        rcount,
        count: newCount,
        splitloc,
        atoms: storedAtoms,
      });
    }

    if (hasSplitLoc(splitloc)) {
      const children = MorfessorBaselineModel._splitlocToSegmentation(
        storedAtoms,
        splitloc,
      );
      for (let i = 0; i < children.length; i++) {
        const childAtoms = children[i];
        this._modifyConstructionCount(childAtoms, childAtoms.join(''), dcount);
      }
    } else {
      this._corpusCoding.updateCount(key, count, newCount);
      if (this._supervised && this._annotCoding) {
        this._annotCoding.updateCount(key, count, newCount);
      }
      if (count === 0 && newCount > 0) {
        this._lexiconCoding.add(storedAtoms);
      } else if (count > 0 && newCount === 0) {
        this._lexiconCoding.remove(storedAtoms);
      }
    }
  }

  _forceSplit(atoms) {
    if (this.forceSplitSet.size === 0) return [atoms];
    const parts = [];
    let start = 0;
    for (let i = 0; i < atoms.length; i++) {
      if (this.forceSplitSet.has(atoms[i])) {
        if (i > start) parts.push(atoms.slice(start, i));
        parts.push(atoms.slice(i, i + 1));
        start = i + 1;
      }
    }
    if (start < atoms.length) {
      parts.push(atoms.slice(start));
    }
    return parts.filter((p) => p.length > 0);
  }

  _testSkip(key) {
    const t = this._counter.get(key) || 0;
    if (t > 0) {
      if (this._rng() > 1.0 / Math.max(1, t)) {
        return true;
      }
    }
    this._counter.set(key, t + 1);
    return false;
  }

  _recursiveOptimize(atoms) {
    if (atoms.length <= 1) return [atoms];
    const key = atoms.join('');
    if (this._useSkips && this._testSkip(key)) {
      return this._segmentAtoms(atoms, key);
    }
    const parts = this._forceSplit(atoms);
    if (parts.length === 1) {
      return this._recursiveSplit(atoms, key);
    }
    this._setCompoundAnalysis(atoms, parts);
    const out = [];
    for (const part of parts) {
      const sub = this._recursiveSplit(part, part.join(''));
      for (const s of sub) out.push(s);
    }
    return out;
  }

  _recursiveSplit(atoms, key) {
    if (atoms.length <= 1) return [atoms];
    if (this._useSkips && this._testSkip(key)) {
      return this._segmentAtoms(atoms, key);
    }

    const { rcount, count } = this._remove(atoms, key);

    // Evaluate unsplit hypothesis
    this._modifyConstructionCount(atoms, key, count);
    let minCost = this.getCost();
    this._modifyConstructionCount(atoms, key, -count);

    let bestSplitLoc = 0;
    for (let i = 1; i < atoms.length; i++) {
      if (this.noSplitRe) {
        const pairStr = atoms[i - 1] + atoms[i];
        if (this.noSplitRe.test(pairStr)) continue;
      }
      const prefixAtoms = atoms.slice(0, i);
      const suffixAtoms = atoms.slice(i);
      const prefixKey = prefixAtoms.join('');
      const suffixKey = suffixAtoms.join('');

      this._modifyConstructionCount(prefixAtoms, prefixKey, count);
      this._modifyConstructionCount(suffixAtoms, suffixKey, count);
      const cost = this.getCost();
      this._modifyConstructionCount(prefixAtoms, prefixKey, -count);
      this._modifyConstructionCount(suffixAtoms, suffixKey, -count);

      if (cost <= minCost) {
        minCost = cost;
        bestSplitLoc = i;
      }
    }

    if (bestSplitLoc > 0) {
      // Virtual construction (binary split)
      this._analyses.set(key, {
        rcount,
        count,
        splitloc: bestSplitLoc,
        atoms,
      });
      const prefixAtoms = atoms.slice(0, bestSplitLoc);
      const suffixAtoms = atoms.slice(bestSplitLoc);
      const prefixKey = prefixAtoms.join('');
      const suffixKey = suffixAtoms.join('');

      this._modifyConstructionCount(prefixAtoms, prefixKey, count);
      this._modifyConstructionCount(suffixAtoms, suffixKey, count);

      const leftParts = this._recursiveSplit(prefixAtoms, prefixKey);
      if (suffixKey !== prefixKey) {
        const rightParts = this._recursiveSplit(suffixAtoms, suffixKey);
        return leftParts.concat(rightParts);
      }
      return leftParts.concat(leftParts);
    }

    // Real (atomic) morph construction
    this._analyses.set(key, {
      rcount,
      count: 0,
      splitloc: null,
      atoms,
    });
    this._modifyConstructionCount(atoms, key, count);
    return [atoms];
  }

  _viterbiOptimize(atoms, addCount = 0, maxLen = 30) {
    if (atoms.length <= 1) return [atoms];
    const key = atoms.join('');
    if (this._useSkips && this._testSkip(key)) {
      return this._segmentAtoms(atoms, key);
    }
    const parts = this._forceSplit(atoms);
    const constructions = [];
    for (const part of parts) {
      const segRes = this._viterbiSegmentAtoms(part, addCount, maxLen);
      for (const m of segRes.morphAtoms) constructions.push(m);
    }
    this._setCompoundAnalysis(atoms, constructions, 'flat');
    return constructions;
  }

  _bestAnnotationAnalysis(alternatives) {
    let bestCost = Infinity;
    let bestAnalysis = alternatives[0];
    const logTokens =
      this._corpusCoding.tokens > 0 ? Math.log(this._corpusCoding.tokens) : 0;

    for (const analysis of alternatives) {
      let cost = 0.0;
      for (const morphAtoms of analysis) {
        const mKey = morphAtoms.join('');
        const node = this._analyses.get(mKey);
        if (node && !hasSplitLoc(node.splitloc) && node.count > 0) {
          cost += logTokens - Math.log(node.count);
        } else {
          cost -= this.penalty; // penalty is negative
        }
      }
      if (cost < bestCost) {
        bestCost = cost;
        bestAnalysis = analysis;
      }
    }
    return { analysis: bestAnalysis, cost: bestCost };
  }

  _updateAnnotationChoices() {
    if (!this._supervised || !this.annotations || !this._annotCoding) return;

    const constructions = new Map();
    for (const [compoundKey, entry] of this.annotations.entries()) {
      if (!this._analyses.has(compoundKey)) {
        this._addCompoundAtoms(entry.compoundAtoms, 1);
      }
      const { analysis } = this._bestAnnotationAnalysis(entry.alternatives);
      const rcount = this._analyses.get(compoundKey)?.rcount || 1;
      for (const morphAtoms of analysis) {
        const mKey = morphAtoms.join('');
        constructions.set(mKey, (constructions.get(mKey) || 0) + rcount);
      }
    }

    this._annotCoding.setConstructions(constructions);
    for (const mKey of constructions.keys()) {
      const node = this._analyses.get(mKey);
      const count = node && !hasSplitLoc(node.splitloc) ? node.count : 0;
      this._annotCoding.setCount(mKey, count);
    }
  }

  _epochUpdate(epochNum) {
    let forcedEpochs = 0;
    if (this._corpusWeightUpdater.update(this, epochNum)) {
      forcedEpochs += 2;
    }
    if (this._useSkips) {
      this._counter.clear();
    }
    if (this._supervised && this._annotCoding) {
      this._updateAnnotationChoices();
      this._annotCoding.updateWeight();
    }
    return forcedEpochs;
  }

  /**
   * Loads corpus word counts into the model for batch training.
   *
   * @param {Iterable<[number, string|Array<string>]>|Array<{ count: number, word: string }>} data
   * @param {Object} [options]
   * @param {number} [options.freqThreshold=1]
   * @param {((count: number) => number)|null} [options.countModifier=null]
   * @param {number|null} [options.initRandSplit=null]
   * @returns {number} Initial model MDL cost
   */
  loadData(
    data,
    { freqThreshold = 1, countModifier = null, initRandSplit = null } = {},
  ) {
    this._checkSegmentOnly();
    /** @type {Map<string, { count: number, atoms: Array<string> }>} */
    const totalCount = new Map();

    for (const item of data) {
      let count;
      let rawWord;
      if (Array.isArray(item)) {
        [count, rawWord] = item;
      } else if (item && typeof item === 'object') {
        count = item.count ?? 1;
        rawWord = item.word ?? item.atoms ?? '';
      } else {
        continue;
      }
      const numCount = Number(count) || 0;
      if (numCount <= 0) continue;
      const atoms = splitGraphemes(rawWord);
      if (atoms.length === 0) continue;
      const key = atoms.join('');
      const prev = totalCount.get(key);
      if (prev) {
        prev.count += numCount;
      } else {
        totalCount.set(key, { count: numCount, atoms });
      }
    }

    for (const { count, atoms } of totalCount.values()) {
      if (count < freqThreshold) continue;
      const effectiveCount =
        typeof countModifier === 'function'
          ? Math.max(1, Number(countModifier(count)) || 1)
          : count;
      this._addCompoundAtoms(atoms, effectiveCount);
      if (initRandSplit && initRandSplit > 0) {
        const parts = this._randomSplit(atoms, initRandSplit);
        this._setCompoundAnalysis(atoms, parts);
      }
    }

    return this.getCost();
  }

  /**
   * Loads pre-segmented compounds directly into the model.
   * @param {Iterable<[number, string, Array<string>]>} segmentations
   */
  loadSegmentations(segmentations) {
    this._checkSegmentOnly();
    for (const [count, compound, morphList] of segmentations) {
      const c = Number(count) || 0;
      if (c <= 0) continue;
      const compoundAtoms = splitGraphemes(compound);
      const partAtoms = (morphList || [])
        .map((m) => splitGraphemes(m))
        .filter((a) => a.length > 0);
      if (compoundAtoms.length === 0 || partAtoms.length === 0) continue;
      this._addCompoundAtoms(compoundAtoms, c);
      this._setCompoundAnalysis(compoundAtoms, partAtoms);
    }
  }

  /**
   * Configures semi-supervised annotations: Map or Object mapping compound -> Array<Array<string>>
   * (one or more valid morph segmentations per annotated word).
   *
   * @param {Map<string, Array<Array<string>>>|Object<string, Array<Array<string>>>} annotations
   * @param {number|null} [annotatedCorpusWeight=null]
   */
  setAnnotations(annotations, annotatedCorpusWeight = null) {
    this._checkSegmentOnly();
    const parsed = new Map();
    const entries =
      annotations instanceof Map
        ? annotations.entries()
        : Object.entries(annotations || {});

    for (const [rawWord, rawAlts] of entries) {
      const compoundAtoms = splitGraphemes(rawWord);
      if (compoundAtoms.length === 0 || !Array.isArray(rawAlts)) continue;
      const normalizedAlts = [];
      // Support both `['walk', 'ing']` and `[['walk', 'ing'], ['walk', 'in', 'g']]`
      const altList =
        rawAlts.length > 0 && typeof rawAlts[0] === 'string'
          ? [rawAlts]
          : rawAlts;
      for (const alt of altList) {
        if (!Array.isArray(alt) || alt.length === 0) continue;
        const morphAtomsList = alt
          .map((m) => splitGraphemes(m))
          .filter((a) => a.length > 0);
        if (morphAtomsList.length > 0) {
          normalizedAlts.push(morphAtomsList);
        }
      }
      if (normalizedAlts.length > 0) {
        parsed.set(compoundAtoms.join(''), {
          compoundAtoms,
          alternatives: normalizedAlts,
        });
      }
    }

    if (parsed.size === 0) return;
    this._supervised = true;
    this.annotations = parsed;
    this._annotCoding = new AnnotatedCorpusEncoding(
      this._corpusCoding,
      annotatedCorpusWeight,
    );
    this._annotCoding.boundaries = parsed.size;
  }

  /**
   * Batch training via greedy local search (`recursive` or `viterbi`).
   *
   * @param {Object} [options]
   * @param {'recursive'|'viterbi'} [options.algorithm='recursive']
   * @param {Array} [options.algorithmParams=[]]
   * @param {number} [options.finishThreshold=0.005]
   * @param {number|null} [options.maxEpochs=null]
   * @param {((epoch: number, cost: number) => void)|null} [options.onEpoch=null]
   * @returns {{ epochs: number, cost: number }}
   */
  trainBatch({
    algorithm = 'recursive',
    algorithmParams = [],
    finishThreshold = 0.005,
    maxEpochs = null,
    onEpoch = null,
  } = {}) {
    this._checkSegmentOnly();
    let epochs = 0;
    let forcedEpochs = Math.max(1, this._epochUpdate(epochs));
    let newCost = this.getCost();

    const compounds = [];
    for (const [, node] of this._analyses.entries()) {
      if (node.rcount > 0) {
        compounds.push(node.atoms);
      }
    }

    if (compounds.length === 0) {
      return { epochs: 0, cost: newCost };
    }

    while (true) {
      shuffleInPlace(compounds, this._rng);

      for (let i = 0; i < compounds.length; i++) {
        const wAtoms = compounds[i];
        if (algorithm === 'recursive') {
          this._recursiveOptimize(wAtoms);
        } else if (algorithm === 'viterbi') {
          this._viterbiOptimize(wAtoms, ...algorithmParams);
        } else {
          throw new Error(`Unknown Morfessor training algorithm: ${algorithm}`);
        }
      }

      epochs += 1;
      forcedEpochs = Math.max(forcedEpochs, this._epochUpdate(epochs));
      const oldCost = newCost;
      newCost = this.getCost();

      if (typeof onEpoch === 'function') {
        onEpoch(epochs, newCost);
      }

      if (
        forcedEpochs === 0 &&
        newCost >= oldCost - finishThreshold * this._corpusCoding.boundaries
      ) {
        break;
      }
      if (forcedEpochs > 0) {
        forcedEpochs -= 1;
      }
      if (maxEpochs !== null && epochs >= maxEpochs) {
        break;
      }
    }

    return { epochs, cost: newCost };
  }

  /**
   * Online incremental training on a stream of words.
   */
  trainOnline(
    data,
    {
      countModifier = null,
      epochInterval = 10000,
      algorithm = 'recursive',
      algorithmParams = [],
      initRandSplit = null,
      maxEpochs = null,
    } = {},
  ) {
    this._checkSegmentOnly();
    const counts = countModifier ? new Map() : null;
    const iterator = data[Symbol.iterator]();
    let epochs = 0;
    let moreTokens = true;

    while (moreTokens) {
      this._epochUpdate(epochs);
      for (let step = 0; step < epochInterval; step++) {
        const nextItem = iterator.next();
        if (nextItem.done) {
          moreTokens = false;
          break;
        }
        const raw = Array.isArray(nextItem.value)
          ? nextItem.value[1]
          : nextItem.value;
        const wAtoms = splitGraphemes(raw);
        if (wAtoms.length === 0) continue;
        const wKey = wAtoms.join('');

        if (countModifier) {
          const prevC = counts.get(wKey) || 0;
          counts.set(wKey, prevC + 1);
          const addC =
            prevC === 0
              ? 1
              : countModifier(prevC + 1) - countModifier(prevC);
          if (addC > 0) {
            this._addCompoundAtoms(wAtoms, addC);
          }
        } else {
          this._addCompoundAtoms(wAtoms, 1);
        }

        if (initRandSplit && initRandSplit > 0) {
          const parts = this._randomSplit(wAtoms, initRandSplit);
          this._setCompoundAnalysis(wAtoms, parts);
        }

        if (algorithm === 'recursive') {
          this._recursiveOptimize(wAtoms);
        } else {
          this._viterbiOptimize(wAtoms, ...algorithmParams);
        }
      }

      epochs += 1;
      if (maxEpochs !== null && epochs >= maxEpochs) break;
    }

    this._epochUpdate(epochs);
    return { epochs, cost: this.getCost() };
  }

  _segmentAtoms(atoms, key) {
    const node = this._analyses.get(key);
    if (!node) {
      throw new Error(`Compound "${key}" is not present in training data.`);
    }
    if (hasSplitLoc(node.splitloc)) {
      const out = [];
      const children = MorfessorBaselineModel._splitlocToSegmentation(
        node.atoms,
        node.splitloc,
      );
      for (const childAtoms of children) {
        const sub = this._segmentAtoms(childAtoms, childAtoms.join(''));
        for (const s of sub) out.push(s);
      }
      return out;
    }
    return [node.atoms];
  }

  /**
   * Looks up the exact training-set segmentation for a seen compound.
   * @param {string|Array<string>} compound
   * @returns {Array<string>}
   */
  segment(compound) {
    this._checkSegmentOnly();
    const atoms = splitGraphemes(compound);
    if (atoms.length === 0) return [];
    const key = atoms.join('');
    return this._segmentAtoms(atoms, key).map((a) => a.join(''));
  }

  /**
   * Internal Viterbi segmentation on grapheme atoms.
   *
   * @param {Array<string>} atoms
   * @param {number} [addCount=1.0]
   * @param {number} [maxLen=30]
   * @returns {{ morphAtoms: Array<Array<string>>, morphs: Array<string>, cost: number }}
   */
  _viterbiSegmentAtoms(atoms, addCount = 1.0, maxLen = 30) {
    const clen = atoms.length;
    if (clen === 0) {
      return { morphAtoms: [], morphs: [], cost: 0.0 };
    }

    const gridCost = new Float64Array(clen + 1);
    const gridBack = new Int32Array(clen + 1);
    gridCost[0] = 0.0;
    gridBack[0] = -1;

    const totalDenom =
      this._corpusCoding.tokens + this._corpusCoding.boundaries + addCount;
    const logTokens = totalDenom > 0 ? Math.log(totalDenom) : 0.0;
    const badLikelihood = clen * logTokens + 1.0;
    const lexB = this._lexiconCoding.boundaries;
    const lexBTerm = lexB > 0 ? lexB * Math.log(lexB) : 0.0;
    const corpusWeight = this._corpusCoding.weight || 1.0;

    for (let t = 1; t <= clen; t++) {
      if (this.noSplitRe && t < clen) {
        const pairStr = atoms[t - 1] + atoms[t];
        if (this.noSplitRe.test(pairStr)) {
          gridCost[t] = clen * badLikelihood;
          gridBack[t] = t - 1;
          continue;
        }
      }

      let bestCost = Infinity;
      let bestPath = 0;
      const minPt = Math.max(0, t - maxLen);

      for (let pt = minPt; pt < t; pt++) {
        if (!Number.isFinite(gridCost[pt])) continue;
        let cost = gridCost[pt];
        const subAtoms = atoms.slice(pt, t);
        const subKey = subAtoms.join('');
        const node = this._analyses.get(subKey);

        if (node && !hasSplitLoc(node.splitloc) && node.count > 0) {
          cost += logTokens - Math.log(node.count + addCount);
        } else if (addCount > 0) {
          if (this._corpusCoding.tokens === 0) {
            cost +=
              addCount * Math.log(addCount) +
              this._lexiconCoding.getCodelength(subAtoms) / corpusWeight;
          } else {
            cost +=
              logTokens -
              Math.log(addCount) +
              ((lexB + addCount) * Math.log(lexB + addCount) -
                lexBTerm +
                this._lexiconCoding.getCodelength(subAtoms)) /
                corpusWeight;
          }
        } else if (subAtoms.length === 1) {
          cost += badLikelihood;
        } else if (this.noSplitRe) {
          cost += subAtoms.length * badLikelihood;
        } else {
          continue;
        }

        if (cost < bestCost) {
          bestCost = cost;
          bestPath = pt;
        }
      }

      gridCost[t] = bestCost;
      gridBack[t] = bestPath;
    }

    const morphAtoms = [];
    let cur = clen;
    while (cur > 0) {
      const prev = gridBack[cur] >= 0 ? gridBack[cur] : 0;
      morphAtoms.push(atoms.slice(prev, cur));
      cur = prev;
    }
    morphAtoms.reverse();

    let finalCost = gridCost[clen];
    if (this._corpusCoding.boundaries > 0) {
      finalCost +=
        Math.log(this._corpusCoding.tokens + this._corpusCoding.boundaries) -
        Math.log(this._corpusCoding.boundaries);
    }

    return {
      morphAtoms,
      morphs: morphAtoms.map((a) => a.join('')),
      cost: finalCost,
    };
  }

  /**
   * Finds the optimal morphological segmentation for any word (seen or unseen)
   * using the Viterbi algorithm.
   *
   * @param {string|Array<string>} compound
   * @param {number} [addCount=1.0] Additive smoothing parameter (0 = no new multi-atom morphs)
   * @param {number} [maxLen=30] Maximum morph length in graphemes
   * @returns {{ morphs: Array<string>, cost: number }}
   */
  viterbiSegment(compound, addCount = 1.0, maxLen = 30) {
    const atoms = splitGraphemes(compound);
    const { morphs, cost } = this._viterbiSegmentAtoms(atoms, addCount, maxLen);
    return { morphs, cost };
  }

  /**
   * Finds the top-N optimal segmentations for a word using N-best Viterbi search.
   *
   * @param {string|Array<string>} compound
   * @param {number} [n=5]
   * @param {number} [addCount=1.0]
   * @param {number} [maxLen=30]
   * @returns {Array<{ morphs: Array<string>, cost: number }>}
   */
  viterbiNBest(compound, n = 5, addCount = 1.0, maxLen = 30) {
    const atoms = splitGraphemes(compound);
    const clen = atoms.length;
    if (clen === 0 || n <= 0) return [];

    // Note: matching Python Morfessor, heap stores negative cost so min-heap evicts worst (most negative) path
    const grid = [[{ cost: 0.0, pt: null, k: null }]];
    const totalDenom =
      this._corpusCoding.tokens + this._corpusCoding.boundaries + addCount;
    const logTokens = totalDenom > 0 ? Math.log(totalDenom) : 0.0;
    const badLikelihood = clen * logTokens + 1.0;
    const lexB = this._lexiconCoding.boundaries;
    const lexBTerm = lexB > 0 ? lexB * Math.log(lexB) : 0.0;
    const corpusWeight = this._corpusCoding.weight || 1.0;

    for (let t = 1; t <= clen; t++) {
      const bestN = [];
      if (this.noSplitRe && t < clen) {
        const pairStr = atoms[t - 1] + atoms[t];
        if (this.noSplitRe.test(pairStr)) {
          grid.push([{ cost: -clen * badLikelihood, pt: t - 1, k: 0 }]);
          continue;
        }
      }

      const minPt = Math.max(0, t - maxLen);
      for (let pt = minPt; pt < t; pt++) {
        const prevList = grid[pt];
        const subAtoms = atoms.slice(pt, t);
        const subKey = subAtoms.join('');
        const node = this._analyses.get(subKey);

        let stepCost;
        if (node && !hasSplitLoc(node.splitloc) && node.count > 0) {
          stepCost = logTokens - Math.log(node.count + addCount);
        } else if (addCount > 0) {
          if (this._corpusCoding.tokens === 0) {
            stepCost =
              addCount * Math.log(addCount) +
              this._lexiconCoding.getCodelength(subAtoms) / corpusWeight;
          } else {
            stepCost =
              logTokens -
              Math.log(addCount) +
              ((lexB + addCount) * Math.log(lexB + addCount) -
                lexBTerm +
                this._lexiconCoding.getCodelength(subAtoms)) /
                corpusWeight;
          }
        } else if (subAtoms.length === 1) {
          stepCost = badLikelihood;
        } else if (this.noSplitRe) {
          stepCost = subAtoms.length * badLikelihood;
        } else {
          continue;
        }

        for (let k = 0; k < prevList.length; k++) {
          const prevEntry = prevList[k];
          if (prevEntry.cost === null) continue;
          const negCost = prevEntry.cost - stepCost;
          const candidate = { cost: negCost, pt, k };
          if (bestN.length < n) {
            heapPush(bestN, candidate);
          } else {
            heapPushPop(bestN, candidate);
          }
        }
      }
      grid.push(bestN);
    }

    const boundaryCost =
      this._corpusCoding.boundaries > 0
        ? Math.log(this._corpusCoding.tokens + this._corpusCoding.boundaries) -
          Math.log(this._corpusCoding.boundaries)
        : 0.0;

    const results = [];
    const finalEntries = grid[clen];
    for (let k = 0; k < finalEntries.length; k++) {
      const entry = finalEntries[k];
      let negCost = entry.cost - boundaryCost;
      let path = entry.pt;
      let ki = entry.k;
      let lt = clen;
      const parts = [];
      while (path !== null && path !== undefined) {
        parts.push(atoms.slice(path, lt).join(''));
        const nextNode = grid[path][ki];
        lt = path;
        path = nextNode ? nextNode.pt : null;
        ki = nextNode ? nextNode.k : null;
      }
      parts.reverse();
      results.push({ morphs: parts, cost: -negCost });
    }

    results.sort((a, b) => a.cost - b.cost);
    return results;
  }

  /**
   * Computes negative log-probability of a word summing over all morph paths (Forward algorithm).
   */
  forwardLogProb(compound) {
    const atoms = splitGraphemes(compound);
    const clen = atoms.length;
    if (clen === 0) return 0.0;

    const grid = new Float64Array(clen + 1);
    grid[0] = 0.0;
    const denom = this._corpusCoding.tokens + this._corpusCoding.boundaries;
    const logTokens = denom > 0 ? Math.log(denom) : 0.0;

    for (let t = 1; t <= clen; t++) {
      // Log-sum-exp for numerical stability
      let maxNegCost = -Infinity;
      const negCosts = [];
      for (let pt = 0; pt < t; pt++) {
        const subKey = atoms.slice(pt, t).join('');
        const node = this._analyses.get(subKey);
        if (!node || hasSplitLoc(node.splitloc) || node.count <= 0) continue;
        const pathCost = grid[pt] + (logTokens - Math.log(node.count));
        const neg = -pathCost;
        negCosts.push(neg);
        if (neg > maxNegCost) maxNegCost = neg;
      }
      if (negCosts.length === 0) {
        grid[t] = -this.penalty;
      } else {
        let sumExp = 0.0;
        for (let i = 0; i < negCosts.length; i++) {
          sumExp += Math.exp(negCosts[i] - maxNegCost);
        }
        grid[t] = -(maxNegCost + Math.log(sumExp));
      }
    }

    let cost = grid[clen];
    if (this._corpusCoding.boundaries > 0) {
      cost +=
        Math.log(this._corpusCoding.tokens + this._corpusCoding.boundaries) -
        Math.log(this._corpusCoding.boundaries);
    }
    return cost;
  }

  getCompounds() {
    this._checkSegmentOnly();
    const out = [];
    for (const [key, node] of this._analyses.entries()) {
      if (node.rcount > 0) out.push(key);
    }
    return out;
  }

  getConstructions() {
    const out = [];
    for (const [key, node] of this._analyses.entries()) {
      if (!hasSplitLoc(node.splitloc) && node.count > 0) {
        out.push([key, node.count]);
      }
    }
    out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    return out;
  }

  getSegmentations() {
    this._checkSegmentOnly();
    const keys = this.getCompounds().sort();
    return keys.map((w) => ({
      count: this._analyses.get(w).rcount,
      word: w,
      morphs: this.segment(w),
    }));
  }

  /**
   * Strips virtual compound parse nodes, leaving only real morphs for fast inference.
   */
  makeSegmentOnly() {
    this._segmentOnly = true;
    for (const [key, node] of this._analyses.entries()) {
      if (hasSplitLoc(node.splitloc) || node.count <= 0) {
        this._analyses.delete(key);
      }
    }
  }
}

// ============================================================================
// Corpus Extraction, Serialization & Utterance Segmentation Helpers
// ============================================================================

export const COUNT_MODIFIERS = Object.freeze({
  ones: () => 1,
  log: (c) => Math.max(1, Math.round(1 + Math.log(Math.max(1, c)))),
  none: (c) => c,
});

export function getCountModifier(dampening = 'ones') {
  if (dampening === 'none') return COUNT_MODIFIERS.none;
  if (dampening === 'log') return COUNT_MODIFIERS.log;
  return COUNT_MODIFIERS.ones;
}

/**
 * Matches markup spans (`((...))`, `<...>`, `[...]`) OR word-like letter sequences
 * (including combining marks, internal apostrophes, and internal `-` / `=`).
 */
const UTTERANCE_SPAN_REGEX =
  /(\(\([\s\S]*?\)\)|<[^>\r\n]+>|\[[^\]\r\n]+\])|([\p{L}\p{M}]+(?:['’ʼ\-=][\p{L}\p{M}]+)*)/gu;

/**
 * Extracts word frequency counts and optional semi-supervised morph annotations
 * from selected projects' tiers and/or an Active Lexicon.
 */
export function extractCorpusFromSources({
  projectSelections = [],
  lexicon = null,
  includeExistingSplits = true,
  delimiter = DEFAULT_MORPHEME_DELIMITER,
} = {}) {
  /** @type {Map<string, number>} */
  const wordCounts = new Map();
  /** @type {Map<string, Map<string, Array<string>>>} */
  const annotationMap = new Map();

  let totalUtterances = 0;
  let totalWordTokens = 0;

  const delimChars = new Set([delimiter || '-', '-', '=']);
  const splitDelimRegex = new RegExp(
    `[${Array.from(delimChars)
      .map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('')}]+`,
    'gu',
  );

  function recordToken(rawWord, weight = 1) {
    if (!rawWord) return;
    const normalized = String(rawWord)
      .normalize('NFC')
      .toLowerCase()
      .replace(/i\u0307/gu, 'i');
    const parts = normalized
      .split(splitDelimRegex)
      .map((p) => p.replace(/^['’ʼ]+|['’ʼ]+$/gu, ''))
      .filter(Boolean);
    if (parts.length === 0) return;

    const joinedWord = parts.join('');
    const graphemes = splitGraphemes(joinedWord);
    if (graphemes.length === 0) return;

    wordCounts.set(joinedWord, (wordCounts.get(joinedWord) || 0) + weight);
    totalWordTokens += weight;

    if (includeExistingSplits && parts.length >= 2) {
      let alts = annotationMap.get(joinedWord);
      if (!alts) {
        alts = new Map();
        annotationMap.set(joinedWord, alts);
      }
      const sig = parts.join('\u0001');
      if (!alts.has(sig)) {
        alts.set(sig, parts);
      }
    }
  }

  for (const sel of projectSelections) {
    const proj = sel?.project;
    if (!proj || !Array.isArray(proj.segments)) continue;
    const tierKey = sel.tierKey || 'main';
    const speakers = proj.speakers || [];

    for (const seg of proj.segments) {
      if (!seg || isNoteTierSegment(seg, speakers)) continue;
      const text =
        tierKey === 'main' ? String(seg.text || '') : getSubText(seg, tierKey);
      if (!text || !text.trim()) continue;
      totalUtterances += 1;

      UTTERANCE_SPAN_REGEX.lastIndex = 0;
      let match;
      while ((match = UTTERANCE_SPAN_REGEX.exec(text)) !== null) {
        if (match[1]) continue; // Skip markup tags
        if (match[2]) {
          recordToken(match[2], 1);
        }
      }
    }
  }

  let lexiconWordsAdded = 0;
  if (lexicon && Array.isArray(lexicon.entries) && lexicon.entries.length > 0) {
    const hwField = getLexiconHeadwordField(lexicon);
    if (hwField) {
      for (const entry of lexicon.entries) {
        const rawHw = getEntryFieldValue(entry, hwField).trim();
        if (!rawHw) continue;
        // Strip leading/trailing affix hyphens (e.g. "-ing", "un-") when recording lexicon entries
        const stripped = rawHw.replace(/^[\-=]+|[\-=]+$/gu, '').trim();
        if (!stripped) continue;
        // Multi-word lexicon entries: process each word
        const subWords = stripped.split(/\s+/u);
        for (const sw of subWords) {
          const cleaned = sw.replace(/^[^\p{L}\p{M}]+|[^\p{L}\p{M}]+$/gu, '');
          if (cleaned) {
            recordToken(cleaned, 1);
            lexiconWordsAdded += 1;
          }
        }
      }
    }
  }

  const annotations = new Map();
  for (const [compound, altsMap] of annotationMap.entries()) {
    annotations.set(compound, Array.from(altsMap.values()));
  }

  return {
    wordCounts,
    annotations,
    stats: {
      totalUtterances,
      totalWordTokens,
      uniqueWordTypes: wordCounts.size,
      annotatedTypesCount: annotations.size,
      lexiconWordsAdded,
    },
  };
}

/**
 * Serializes a trained `MorfessorBaselineModel` into a portable JSON document (`.morfessor.json`).
 */
export function serializeMorfessorModel(model, metadata = {}) {
  const constructions = {};
  for (const [morph, count] of model.getConstructions()) {
    constructions[morph] = Number(count.toFixed(4));
  }

  const now = new Date().toISOString();
  return {
    id:
      metadata.id ||
      `morf_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    format: MORFESSOR_FORMAT_ID,
    modelType: 'baseline',
    title: String(metadata.title || 'Morfessor Segmenter').trim(),
    corpusWeight: Number((model.getCorpusCodingWeight() || 1.0).toFixed(6)),
    corpusBoundaries: model._corpusCoding.boundaries || 1,
    constructions,
    meta: {
      modelType: 'baseline',
      morphTypesCount: Object.keys(constructions).length,
      ...(metadata.meta || {}),
    },
    createdAt: metadata.createdAt || now,
    updatedAt: now,
  };
}

/**
 * Compiles a serialized `.morfessor.json` document into a ready-to-segment `MorfessorBaselineModel`.
 */
export function deserializeMorfessorModel(doc) {
  if (!doc || typeof doc !== 'object' || !doc.constructions) return null;

  const model = new MorfessorBaselineModel({
    corpusWeight: Number(doc.corpusWeight) || 1.0,
  });

  const entries = Object.entries(doc.constructions);
  for (let i = 0; i < entries.length; i++) {
    const [morph, rawCount] = entries[i];
    const count = Number(rawCount);
    if (!morph || !(count > 0)) continue;
    const atoms = splitGraphemes(morph);
    if (atoms.length === 0) continue;
    const key = atoms.join('');
    model._analyses.set(key, {
      rcount: 0,
      count,
      splitloc: null,
      atoms,
    });
    model._lexiconCoding.add(atoms);
    model._corpusCoding.updateCount(key, 0, count);
  }

  model._corpusCoding.boundaries = Math.max(
    1,
    Number(doc.corpusBoundaries) || entries.length || 1,
  );
  model._segmentOnly = true;
  return model;
}

/**
 * Validates and normalizes an imported `.morfessor.json` file payload.
 */
export function parseImportedMorfessorModel(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Invalid JSON: expected a Morfessor model object.');
  }
  if (raw.format && raw.format !== MORFESSOR_FORMAT_ID) {
    throw new Error(
      `Unsupported model format "${raw.format}" (expected "${MORFESSOR_FORMAT_ID}").`,
    );
  }

  const now = new Date().toISOString();
  const isFlatcat =
    raw.modelType === 'flatcat' ||
    (!raw.constructions &&
      raw.morphContexts &&
      typeof raw.morphContexts === 'object');

  if (isFlatcat) {
    if (!raw.morphContexts || typeof raw.morphContexts !== 'object') {
      throw new Error(
        'Invalid Morfessor FlatCat model: missing "morphContexts" table.',
      );
    }
    const morphKeys = Object.keys(raw.morphContexts);
    if (morphKeys.length === 0) {
      throw new Error('Imported Morfessor FlatCat model contains zero morphs.');
    }
    if (
      !Array.isArray(raw.transitionCounts) ||
      raw.transitionCounts.length !== 25 ||
      !Array.isArray(raw.catTagCount) ||
      raw.catTagCount.length !== 5
    ) {
      throw new Error(
        'Invalid Morfessor FlatCat model: missing HMM transition or category counts.',
      );
    }

    return {
      id: `morf_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      format: MORFESSOR_FORMAT_ID,
      modelType: 'flatcat',
      title: String(raw.title || 'Imported FlatCat Model').trim(),
      corpusWeight: Number(raw.corpusWeight) || 1.0,
      corpusBoundaries: Math.max(
        1,
        Number(raw.corpusBoundaries) || morphKeys.length,
      ),
      corpusTokens: Number(raw.corpusTokens) || 0,
      morphUsageParams: raw.morphUsageParams || null,
      removeNonmorphemes: raw.removeNonmorphemes !== false,
      transitionCounts: raw.transitionCounts.map((v) => Number(v) || 0),
      catTagCount: raw.catTagCount.map((v) => Number(v) || 0),
      morphContexts: raw.morphContexts,
      meta: {
        ...(raw.meta || {}),
        modelType: 'flatcat',
        morphTypesCount: morphKeys.length,
      },
      createdAt: raw.createdAt || now,
      updatedAt: now,
    };
  }

  if (!raw.constructions || typeof raw.constructions !== 'object') {
    throw new Error('Invalid Morfessor model: missing "constructions" table.');
  }
  const morphKeys = Object.keys(raw.constructions);
  if (morphKeys.length === 0) {
    throw new Error('Imported Morfessor model contains zero morphs.');
  }

  return {
    id: `morf_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    format: MORFESSOR_FORMAT_ID,
    modelType: 'baseline',
    title: String(raw.title || 'Imported Morfessor Model').trim(),
    corpusWeight: Number(raw.corpusWeight) || 1.0,
    corpusBoundaries: Math.max(
      1,
      Number(raw.corpusBoundaries) || morphKeys.length,
    ),
    constructions: raw.constructions,
    meta: {
      ...(raw.meta || {}),
      modelType: 'baseline',
      morphTypesCount: morphKeys.length,
    },
    createdAt: raw.createdAt || now,
    updatedAt: now,
  };
}

/**
 * High-level trainer building a `MorfessorBaselineModel` + serialized JSON document
 * from selected Easper projects and/or Active Lexicon.
 */
export async function trainMorfessorModel({
  id = null,
  title = 'Morfessor Segmenter',
  projectSelections = [],
  lexicon = null,
  corpusWeight = 1.0,
  targetMorphLength = null,
  countDampening = 'ones', // 'ones' | 'log' | 'none'
  useExistingSplits = true,
  delimiter = DEFAULT_MORPHEME_DELIMITER,
  finishThreshold = 0.005,
  maxEpochs = 25,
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
        'No words found in the selected source tier(s) or lexicon to train Morfessor.',
    };
  }

  const parsedTargetLen = Number(targetMorphLength);
  const weightController =
    targetMorphLength != null &&
    Number.isFinite(parsedTargetLen) &&
    parsedTargetLen > 0
      ? new MorphLengthCorpusWeight(parsedTargetLen)
      : Number(corpusWeight) || 1.0;

  const model = new MorfessorBaselineModel({
    corpusWeight: weightController,
    seed,
  });

  const dataPairs = [];
  for (const [word, count] of extracted.wordCounts.entries()) {
    dataPairs.push([count, word]);
  }

  model.loadData(dataPairs, {
    freqThreshold: 1,
    countModifier: getCountModifier(countDampening),
  });

  if (useExistingSplits && extracted.annotations.size > 0) {
    model.setAnnotations(extracted.annotations);
  }

  if (typeof onProgress === 'function') onProgress(15);

  // Yield briefly when invoked from browser UI
  if (typeof Promise !== 'undefined') {
    await Promise.resolve();
  }

  const capEpochs = Math.max(1, Number(maxEpochs) || 25);
  const { epochs, cost } = model.trainBatch({
    algorithm: 'recursive',
    finishThreshold: Number(finishThreshold) || 0.005,
    maxEpochs: capEpochs,
    onEpoch: (ep) => {
      if (typeof onProgress === 'function') {
        const pct = Math.min(95, 15 + Math.round((ep / capEpochs) * 80));
        onProgress(pct);
      }
    },
  });

  const avgMorphLength = MorphLengthCorpusWeight.calcMorphLength(model);
  const morphTypesCount = model.getConstructions().length;

  const modelDoc = serializeMorfessorModel(model, {
    id,
    title,
    createdAt,
    meta: {
      uniqueWordTypes: extracted.stats.uniqueWordTypes,
      totalWordTokens: extracted.stats.totalWordTokens,
      annotatedTypesCount: extracted.stats.annotatedTypesCount,
      lexiconWordsAdded: extracted.stats.lexiconWordsAdded,
      morphTypesCount,
      avgMorphLength: Number(avgMorphLength.toFixed(2)),
      epochsTrained: epochs,
      finalCost: Number(cost.toFixed(2)),
      corpusWeight: Number((model.getCorpusCodingWeight() || 1.0).toFixed(4)),
      targetMorphLength:
        targetMorphLength != null &&
        Number.isFinite(parsedTargetLen) &&
        parsedTargetLen > 0
          ? Number(parsedTargetLen.toFixed(2))
          : null,
      countDampening,
      delimiter,
    },
  });

  if (typeof onProgress === 'function') onProgress(100);

  return {
    success: true,
    runtimeModel: model,
    model: modelDoc,
    stats: modelDoc.meta,
  };
}

/**
 * Segments a single word token while preserving original uppercase/lowercase casing
 * and respecting existing delimiters when `preserveExistingSplits` is enabled.
 *
 * @param {MorfessorBaselineModel} model
 * @param {string} rawWord
 * @param {Object} [options]
 * @param {string} [options.delimiter='-']
 * @param {boolean} [options.preserveExistingSplits=true]
 * @param {number} [options.addCount=1.0]
 * @returns {{ segmented: string, morphs: Array<string>, wasSplit: boolean }}
 */
export function segmentWordWithModel(
  model,
  rawWord,
  {
    delimiter = DEFAULT_MORPHEME_DELIMITER,
    preserveExistingSplits = true,
    addCount = 1.0,
  } = {},
) {
  const str = String(rawWord || '');
  if (!str || !model) {
    return { segmented: str, morphs: str ? [str] : [], wasSplit: false };
  }

  const delim = delimiter || DEFAULT_MORPHEME_DELIMITER;
  const hasExistingDelim =
    str.includes(delim) || str.includes('-') || str.includes('=');

  if (hasExistingDelim && preserveExistingSplits) {
    const parts = str.split(/[\-=]+/u).filter(Boolean);
    return { segmented: str, morphs: parts, wasSplit: false };
  }

  // Strip existing internal hyphens if re-segmenting from scratch (`preserveExistingSplits = false`)
  const cleanSurface = hasExistingDelim ? str.replace(/[\-=]+/gu, '') : str;
  const origGraphemes = splitGraphemes(cleanSurface);

  if (origGraphemes.length <= 1) {
    return {
      segmented: cleanSurface,
      morphs: [cleanSurface],
      wasSplit: false,
    };
  }

  const lowerGraphemes = origGraphemes.map((g) =>
    g.toLowerCase().replace(/i\u0307/gu, 'i'),
  );
  const lowerJoined = lowerGraphemes.join('');

  // Use exact training segmentation if compound is in Baseline training analyses (and model is not segment-only),
  // otherwise decode with Viterbi (handles OOV words and Morfessor FlatCat models).
  let predictedMorphs;
  if (
    !model._segmentOnly &&
    model._analyses instanceof Map &&
    model._analyses.has(lowerJoined)
  ) {
    predictedMorphs = model.segment(lowerGraphemes);
  } else {
    predictedMorphs = model.viterbiSegment(lowerGraphemes, addCount).morphs;
  }

  if (!predictedMorphs || predictedMorphs.length <= 1) {
    return {
      segmented: cleanSurface,
      morphs: [cleanSurface],
      wasSplit: false,
    };
  }

  // Project morph boundaries back onto original-case grapheme clusters
  const morphGraphemeCounts = predictedMorphs.map((m) => splitGraphemes(m).length);
  const totalPredLen = morphGraphemeCounts.reduce((a, b) => a + b, 0);

  let casedMorphs;
  if (totalPredLen === origGraphemes.length) {
    casedMorphs = [];
    let offset = 0;
    for (let i = 0; i < morphGraphemeCounts.length; i++) {
      const len = morphGraphemeCounts[i];
      casedMorphs.push(origGraphemes.slice(offset, offset + len).join(''));
      offset += len;
    }
  } else {
    // Fallback for rare locale-dependent 1-to-many lowercase expansions (e.g. 'İ')
    casedMorphs = predictedMorphs;
  }

  const segmented = casedMorphs.join(delim);
  return {
    segmented,
    morphs: casedMorphs,
    wasSplit: casedMorphs.length > 1 && segmented !== str,
  };
}

/**
 * Segments all linguistic words in an utterance string while preserving markup tags
 * (`<laugh>`, `[noise]`, `((...))`), punctuation, numbers, casing, and whitespace.
 *
 * @param {MorfessorBaselineModel} model
 * @param {string} text
 * @param {Object} [options]
 * @returns {{ text: string, totalWords: number, segmentedWords: number, totalMorphs: number }}
 */
export function segmentUtteranceText(model, text, options = {}) {
  const input = String(text || '');
  if (!input.trim() || !model) {
    return {
      text: input,
      totalWords: 0,
      segmentedWords: 0,
      totalMorphs: 0,
    };
  }

  let totalWords = 0;
  let segmentedWords = 0;
  let totalMorphs = 0;

  const outText = input.replace(UTTERANCE_SPAN_REGEX, (fullMatch, markup, word) => {
    if (markup) return fullMatch;
    if (!word) return fullMatch;
    totalWords += 1;
    const res = segmentWordWithModel(model, word, options);
    totalMorphs += res.morphs.length;
    if (res.wasSplit) segmentedWords += 1;
    return res.segmented;
  });

  return {
    text: outText,
    totalWords,
    segmentedWords,
    totalMorphs,
  };
}

/**
 * Realigns existing word-level sub-tier annotations when overwriting `main` transcription
 * introduces new morpheme splits on a delimiter used by that sub-tier.
 */
function realignWordSubTiersOnMainUpdate(
  seg,
  oldText,
  newText,
  wordSubTiers,
  delimiter,
) {
  if (!seg?.subTexts || !wordSubTiers || wordSubTiers.length === 0) {
    return seg?.subTexts || {};
  }

  let nextSubTexts = null;
  for (const wt of wordSubTiers) {
    const key = String(wt.id);
    const rawVal = seg.subTexts[key] ?? seg.subTexts[wt.id];
    if (!rawVal || (Array.isArray(rawVal) && rawVal.every((v) => !v))) continue;

    const splitters = wt.splitters ?? '';
    if (!String(splitters).includes(delimiter)) continue;

    const oldTokens = tokenizeWords(oldText, splitters);
    const newTokens = tokenizeWords(newText, splitters);
    if (oldTokens.length === 0 || oldTokens.length === newTokens.length) {
      continue;
    }

    const oldAnns = getWordAnnotations(seg, wt.id, oldTokens.length);
    if (oldAnns.every((a) => !a || !String(a).trim())) continue;

    // Greedily align each old token (with delimiters stripped) against one or more new morph tokens
    const newAnns = new Array(newTokens.length).fill('');
    let newIdx = 0;
    let alignedCleanly = true;

    for (let oldIdx = 0; oldIdx < oldTokens.length; oldIdx++) {
      if (newIdx >= newTokens.length) {
        alignedCleanly = false;
        break;
      }
      const oldClean = oldTokens[oldIdx].replace(/[\-=]+/gu, '').toLowerCase();
      let acc = '';
      const startNewIdx = newIdx;
      while (newIdx < newTokens.length && acc.length < oldClean.length) {
        acc += newTokens[newIdx].replace(/[\-=]+/gu, '').toLowerCase();
        newIdx++;
      }
      if (acc !== oldClean) {
        alignedCleanly = false;
        break;
      }
      newAnns[startNewIdx] = oldAnns[oldIdx];
    }

    if (alignedCleanly && newIdx === newTokens.length) {
      if (!nextSubTexts) nextSubTexts = { ...seg.subTexts };
      nextSubTexts[key] = newAnns;
    }
  }

  return nextSubTexts || seg.subTexts;
}

/**
 * Applies Morfessor morpheme segmentation across a collection of segments, reading from
 * `sourceTier` ('main' or sentence sub-tier ID) and writing to `targetTier` ('main' or sentence sub-tier ID).
 *
 * @param {Object} params
 * @param {Array<Object>} params.segments
 * @param {MorfessorBaselineModel} params.model
 * @param {string} [params.sourceTier='main']
 * @param {string} [params.targetTier='main']
 * @param {boolean} [params.overwriteTarget=true] When writing to a different tier, whether to overwrite non-empty target segments
 * @param {string} [params.delimiter='-']
 * @param {boolean} [params.preserveExistingSplits=true]
 * @param {number} [params.addCount=1.0]
 * @param {Array<Object>} [params.speakers=[]]
 * @param {Array<Object>} [params.subTiers=[]]
 */
export function segmentSegmentsWithMorfessor({
  segments = [],
  model,
  sourceTier = 'main',
  targetTier = 'main',
  overwriteTarget = true,
  delimiter = DEFAULT_MORPHEME_DELIMITER,
  preserveExistingSplits = true,
  addCount = 1.0,
  speakers = [],
  subTiers = [],
} = {}) {
  if (!model) {
    return {
      success: false,
      error: 'No Morfessor model provided for segmentation.',
    };
  }
  if (!Array.isArray(segments) || segments.length === 0) {
    return {
      success: false,
      error: 'No segments available to segment.',
    };
  }

  const srcKey = String(sourceTier || 'main');
  const dstKey = String(targetTier || 'main');
  const isInPlaceOverwrite = srcKey === dstKey;

  const wordSubTiers = (subTiers || []).filter(
    (t) => t && (t.type === SUB_TIER_TYPE_WORD || t.type === 'morpheme'),
  );

  let processedSegments = 0;
  let modifiedSegmentsCount = 0;
  let skippedExistingTargetCount = 0;
  let totalWords = 0;
  let segmentedWordsCount = 0;
  let totalMorphsCount = 0;

  const updatedSegments = segments.map((seg) => {
    if (!seg || isNoteTierSegment(seg, speakers)) return seg;

    const srcText =
      srcKey === 'main' ? String(seg.text || '') : getSubText(seg, srcKey);
    if (!srcText || !srcText.trim()) return seg;

    if (!isInPlaceOverwrite && !overwriteTarget) {
      const existingDst =
        dstKey === 'main' ? String(seg.text || '') : getSubText(seg, dstKey);
      if (existingDst && existingDst.trim()) {
        skippedExistingTargetCount += 1;
        return seg;
      }
    }

    processedSegments += 1;
    const res = segmentUtteranceText(model, srcText, {
      delimiter,
      preserveExistingSplits,
      addCount,
    });

    totalWords += res.totalWords;
    segmentedWordsCount += res.segmentedWords;
    totalMorphsCount += res.totalMorphs;

    const currentDstText =
      dstKey === 'main' ? String(seg.text || '') : getSubText(seg, dstKey);

    if (res.text === currentDstText) {
      return seg;
    }

    modifiedSegmentsCount += 1;

    if (dstKey === 'main') {
      const updatedSubTexts = realignWordSubTiersOnMainUpdate(
        seg,
        seg.text || '',
        res.text,
        wordSubTiers,
        delimiter || DEFAULT_MORPHEME_DELIMITER,
      );
      return {
        ...seg,
        text: res.text,
        subTexts: updatedSubTexts,
      };
    }

    return {
      ...seg,
      subTexts: {
        ...(seg.subTexts || {}),
        [dstKey]: res.text,
      },
    };
  });

  return {
    success: true,
    updatedSegments,
    stats: {
      totalSegments: segments.length,
      processedSegments,
      modifiedSegmentsCount,
      skippedExistingTargetCount,
      totalWords,
      segmentedWordsCount,
      totalMorphsCount,
    },
  };
}
