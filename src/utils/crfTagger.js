/**
 * Pure-JS Incremental Linear-Chain Conditional Random Field (CRF) Tagger
 * with Token/Type Constraints (Täckström et al., 2013) and Coupled Lexicon/Fuzzy Potentials.
 *
 * Key Properties:
 *  - Unified log-linear probabilistic model producing calibrated marginal posteriors
 *    P(y_t = k | x) in [0, 1] via exact log-space Forward-Backward and optimal paths via Viterbi.
 *  - Token, context, orthographic, and boundary delimiter features (preserving `-` and `=`
 *    morpheme/clitic boundaries when present).
 *  - Coupled observation-label features (`in_lexicon`, `corpus_prob`, `fuzzy_prob`) learned
 *    via leave-one-out statistics during CRF training—eliminating ad-hoc heuristic weights.
 *  - Type-level dictionary constraints (Täckström et al., 2013) restricting candidate states
 *    Y_t to attested tags for curated lexicon entries and recurring corpus words.
 *  - Clamped Forward-Backward supporting partial-segment training (Marginal CRF) and live
 *    conditioned interactive suggestions.
 */

import {
  buildSplitterRegex,
  tokenizeWords,
  getWordAnnotations,
  DEFAULT_SPLITTERS,
} from './subTiers.js';
import { isNoteTierSegment } from './speakers.js';
import { getEntryFieldValue } from './lexiconTsv.js';
import { cleanWordForLookup } from './autoTagging.js';
import {
  buildSymSpellIndex,
  findSymSpellDistanceOne,
} from './symSpell.js';

export const CRF_FORMAT_ID = 'easper-crf-tagger-v1';
export const MAX_RECOMMENDED_CRF_TAGS = 160;

// Indices into the 3-element coupled feature weight vector `coupled`:
//   [0]: indicator I[tag in Lexicon(x_t)]
//   [1]: smoothed log-odds / empirical probability P_corpus(tag | x_t)
//   [2]: SymSpell distance-1 neighbor tag probability P_fuzzy(tag | x_t)
export const COUPLED_LEXICON_IDX = 0;
export const COUPLED_CORPUS_IDX = 1;
export const COUPLED_FUZZY_IDX = 2;
export const NUM_COUPLED_FEATURES = 3;

const NEG_INF = -1e30;
const PRUNE_THRESHOLD = 5e-4;

export function logSumExp(arr, len) {
  let maxVal = NEG_INF;
  for (let i = 0; i < len; i++) {
    if (arr[i] > maxVal) maxVal = arr[i];
  }
  if (maxVal <= NEG_INF / 2) return NEG_INF;
  let sum = 0;
  for (let i = 0; i < len; i++) {
    const d = arr[i] - maxVal;
    if (d > -36) sum += Math.exp(d);
  }
  return maxVal + Math.log(sum);
}

function normalizeToken(raw) {
  if (!raw) return '';
  const cleaned = cleanWordForLookup(String(raw));
  return (cleaned || String(raw).trim()).toLowerCase();
}

function classifyDelimiter(rawDelim, fallback) {
  if (!rawDelim) return fallback;
  if (/\s/u.test(rawDelim)) return '_';
  return rawDelim.trim() || fallback;
}

function computeCollapsedShape(raw) {
  if (!raw) return '';
  let out = '';
  let lastCh = '';
  for (const ch of String(raw)) {
    let mapped = 's';
    if (/\p{Lu}/u.test(ch)) mapped = 'X';
    else if (/\p{Ll}|\p{Lo}/u.test(ch)) mapped = 'x';
    else if (/\p{N}/u.test(ch)) mapped = '9';
    else if (ch === '-' || ch === '=') mapped = ch;
    if (mapped !== lastCh) {
      out += mapped;
      lastCh = mapped;
    }
    if (out.length >= 6) break;
  }
  return out;
}

/**
 * Tokenizes `segmentText` using the exact same splitter rules as `tokenizeWords(text, splitters)`,
 * while preserving exact left/right boundary delimiters (`-`, `=`, `_` space) and grouping
 * bound tokens into phonological words.
 */
export function tokenizeMorphemesWithContext(
  segmentText,
  splitters = DEFAULT_SPLITTERS,
  expectedRawWords = null,
) {
  const text = String(segmentText || '');
  if (!text.trim()) {
    if (Array.isArray(expectedRawWords) && expectedRawWords.length > 0) {
      return tokenizeMorphemesWithContext(expectedRawWords.join(' '), splitters, null);
    }
    return [];
  }

  const baseRegex = buildSplitterRegex(splitters);
  const globalRegex = new RegExp(baseRegex.source, 'gu');

  const rawPieces = [];
  const delims = [];
  let lastIndex = 0;
  let pendingLeadingDelim = '';
  let match;

  while ((match = globalRegex.exec(text)) !== null) {
    const piece = text.slice(lastIndex, match.index).trim();
    const delimStr = match[0];
    if (piece) {
      rawPieces.push(piece);
      delims.push(pendingLeadingDelim);
      pendingLeadingDelim = delimStr;
    } else {
      pendingLeadingDelim += delimStr;
    }
    lastIndex = match.index + delimStr.length;
    if (match[0].length === 0) globalRegex.lastIndex++;
  }

  const tail = text.slice(lastIndex).trim();
  if (tail) {
    rawPieces.push(tail);
    delims.push(pendingLeadingDelim);
    delims.push('');
  } else {
    delims.push(pendingLeadingDelim);
  }

  if (
    Array.isArray(expectedRawWords) &&
    expectedRawWords.length > 0 &&
    rawPieces.length !== expectedRawWords.length
  ) {
    return tokenizeMorphemesWithContext(expectedRawWords.join(' '), '', null);
  }

  const N = rawPieces.length;
  if (N === 0) return [];

  const tokens = new Array(N);
  let currentWordIdx = 0;

  for (let i = 0; i < N; i++) {
    const raw = rawPieces[i];
    const norm = normalizeToken(raw);

    const rawLeft = delims[i] || '';
    const rawRight = delims[i + 1] || '';

    const leftDelim =
      i === 0
        ? rawLeft && !/\s/u.test(rawLeft)
          ? rawLeft.trim()
          : '^'
        : classifyDelimiter(rawLeft, '_');

    const rightDelim =
      i === N - 1
        ? rawRight && !/\s/u.test(rawRight)
          ? rawRight.trim()
          : '$'
        : classifyDelimiter(rawRight, '_');

    const boundLeft = leftDelim !== '^' && leftDelim !== '_';
    const boundRight = rightDelim !== '$' && rightDelim !== '_';

    if (i > 0 && !boundLeft) {
      currentWordIdx++;
    }

    let morphRole = 'free';
    if (boundLeft && boundRight) morphRole = 'medial';
    else if (!boundLeft && boundRight) morphRole = 'initial';
    else if (boundLeft && !boundRight) morphRole = 'final';

    const leftMark = boundLeft ? leftDelim : '';
    const rightMark = boundRight ? rightDelim : '';
    const boundForm = `${leftMark}${norm}${rightMark}`;

    tokens[i] = {
      raw,
      norm,
      leftDelim,
      rightDelim,
      boundLeft,
      boundRight,
      morphRole,
      boundForm,
      wordIdx: currentWordIdx,
      indexInWord: 0,
      wordMorphLen: 1,
    };
  }

  const wordsMeta = [];
  let wStart = 0;
  while (wStart < N) {
    const wIdx = tokens[wStart].wordIdx;
    let wEnd = wStart;
    while (wEnd + 1 < N && tokens[wEnd + 1].wordIdx === wIdx) {
      wEnd++;
    }
    const wLen = wEnd - wStart + 1;
    let longestNorm = tokens[wStart].norm;
    for (let k = wStart; k <= wEnd; k++) {
      tokens[k].indexInWord = k - wStart;
      tokens[k].wordMorphLen = wLen;
      if (tokens[k].norm.length > longestNorm.length) {
        longestNorm = tokens[k].norm;
      }
    }
    wordsMeta.push({
      firstNorm: tokens[wStart].norm,
      lastNorm: tokens[wEnd].norm,
      longestNorm,
      morphLen: wLen,
    });
    wStart = wEnd + 1;
  }

  for (let i = 0; i < N; i++) {
    const wIdx = tokens[i].wordIdx;
    tokens[i].curWordMeta = wordsMeta[wIdx];
    tokens[i].prevWordMeta = wIdx > 0 ? wordsMeta[wIdx - 1] : null;
    tokens[i].nextWordMeta =
      wIdx < wordsMeta.length - 1 ? wordsMeta[wIdx + 1] : null;
  }

  return tokens;
}

export function extractMorphemeSequenceFeatures(morphTokens, i) {
  const N = morphTokens.length;
  const cur = morphTokens[i];
  const {
    raw,
    norm,
    leftDelim,
    rightDelim,
    boundLeft,
    boundRight,
    morphRole,
    boundForm,
    indexInWord,
    wordMorphLen,
    curWordMeta,
    prevWordMeta,
    nextWordMeta,
  } = cur;

  const feats = ['bias'];
  if (!norm) return feats;

  feats.push(`m0=${norm}`);
  feats.push(`bf0=${boundForm}`);
  feats.push(`role=${morphRole}`);
  feats.push(`ld=${leftDelim}`);
  feats.push(`rd=${rightDelim}`);
  feats.push(`ld_rd=${leftDelim}|${rightDelim}`);

  if (wordMorphLen > 1) {
    feats.push(`wIdx=${Math.min(indexInWord, 4)}`);
    feats.push(`wRevIdx=${Math.min(wordMorphLen - 1 - indexInWord, 4)}`);
    feats.push(`wLen=${Math.min(wordMorphLen, 5)}`);
    if (curWordMeta) {
      feats.push(`wFirst=${curWordMeta.firstNorm}`);
      feats.push(`wStem=${curWordMeta.longestNorm}`);
    }
  } else {
    feats.push('wLen=1');
  }

  const chars = Array.from(norm);
  const cLen = chars.length;
  const lenBucket =
    cLen <= 1 ? '1' : cLen === 2 ? '2' : cLen <= 4 ? '3-4' : cLen <= 7 ? '5-7' : '8+';
  feats.push(`cLen=${lenBucket}`);

  if (cLen >= 5) {
    feats.push(`rPre2=${chars.slice(0, 2).join('')}`);
    feats.push(`rSuf2=${chars.slice(cLen - 2).join('')}`);
    feats.push(`rSuf1=${chars[cLen - 1]}`);
  }

  const shape = computeCollapsedShape(raw);
  if (shape) feats.push(`shape=${shape}`);
  if (/^<[^<>]+>$/.test(raw)) feats.push('isAngleTag');

  if (i > 0 && morphTokens[i - 1].norm === norm) {
    feats.push(boundLeft ? 'redup=bound' : 'redup=adj');
  } else if (i < N - 1 && morphTokens[i + 1].norm === norm && boundRight) {
    feats.push('redup=boundInit');
  }

  if (i === 0) feats.push('utt=BOS');
  if (i === N - 1) feats.push('utt=EOS');

  const prev1 = i > 0 ? morphTokens[i - 1] : null;
  const next1 = i < N - 1 ? morphTokens[i + 1] : null;
  const prev2 = i > 1 ? morphTokens[i - 2] : null;
  const next2 = i < N - 2 ? morphTokens[i + 2] : null;

  const bfPrev1 = prev1 ? prev1.boundForm : '^';
  const bfNext1 = next1 ? next1.boundForm : '$';
  const rolePrev1 = prev1 ? prev1.morphRole : '^';
  const roleNext1 = next1 ? next1.morphRole : '$';

  feats.push(`bf-1=${bfPrev1}`);
  feats.push(`bf+1=${bfNext1}`);
  feats.push(`m-1=${prev1 ? prev1.norm : '^'}`);
  feats.push(`m+1=${next1 ? next1.norm : '$'}`);
  feats.push(`role-1,0=${rolePrev1}|${morphRole}`);
  feats.push(`role0,+1=${morphRole}|${roleNext1}`);

  feats.push(`bg:bf-1,0=${bfPrev1}|${boundForm}`);
  feats.push(`bg:bf0,+1=${boundForm}|${bfNext1}`);
  feats.push(`bg:bf-1,+1=${bfPrev1}|${bfNext1}`);

  if (prev2) feats.push(`bf-2=${prev2.boundForm}`);
  if (next2) feats.push(`bf+2=${next2.boundForm}`);

  const pwFirst = prevWordMeta ? prevWordMeta.firstNorm : '^';
  const pwLast = prevWordMeta ? prevWordMeta.lastNorm : '^';
  const nwFirst = nextWordMeta ? nextWordMeta.firstNorm : '$';
  feats.push(`pwFirst=${pwFirst}`);
  feats.push(`pwLast=${pwLast}`);
  feats.push(`nwFirst=${nwFirst}`);

  return feats;
}

export function extractLexicalHeadwordFeatures(rawHeadword) {
  const trimmed = String(rawHeadword || '').trim();
  if (!trimmed) return ['bias'];

  const leadMatch = trimmed.match(/^[-=]+/);
  const trailMatch = trimmed.match(/[-=]+$/);
  const boundLeft = Boolean(leadMatch);
  const boundRight = Boolean(trailMatch);
  const leftDelim = boundLeft ? leadMatch[0][0] : '_';
  const rightDelim = boundRight ? trailMatch[0][0] : '_';

  const core = trimmed.replace(/^[-=]+|[-=]+$/g, '');
  const norm = normalizeToken(core);
  if (!norm) return ['bias'];

  let morphRole = 'free';
  if (boundLeft && boundRight) morphRole = 'medial';
  else if (!boundLeft && boundRight) morphRole = 'initial';
  else if (boundLeft && !boundRight) morphRole = 'final';

  const boundForm = `${boundLeft ? leftDelim : ''}${norm}${boundRight ? rightDelim : ''}`;
  const chars = Array.from(norm);
  const cLen = chars.length;
  const lenBucket =
    cLen <= 1 ? '1' : cLen === 2 ? '2' : cLen <= 4 ? '3-4' : cLen <= 7 ? '5-7' : '8+';

  const feats = [
    'bias',
    `m0=${norm}`,
    `bf0=${boundForm}`,
    `role=${morphRole}`,
    `cLen=${lenBucket}`,
  ];
  if (boundLeft) feats.push(`ld=${leftDelim}`);
  if (boundRight) feats.push(`rd=${rightDelim}`);
  if (cLen >= 5) {
    feats.push(`rPre2=${chars.slice(0, 2).join('')}`);
    feats.push(`rSuf2=${chars.slice(cLen - 2).join('')}`);
    feats.push(`rSuf1=${chars[cLen - 1]}`);
  }
  return feats;
}

/**
 * Compiles a serialized CRF model into fast Float64Array runtime structures.
 */
export function compileCrfModel(modelDoc) {
  if (!modelDoc || !Array.isArray(modelDoc.tags) || modelDoc.tags.length === 0) {
    return null;
  }
  const tags = modelDoc.tags.map(String);
  const K = tags.length;
  const tagToIdx = new Map();
  for (let k = 0; k < K; k++) tagToIdx.set(tags[k], k);

  const bos = new Float64Array(K);
  const eos = new Float64Array(K);
  const trans = new Float64Array(K * K);
  // Sensible MLE-initialized defaults for older `.tagger.json` files without `coupled`
  const coupled = new Float64Array([1.8, 2.2, 1.4]);

  if (Array.isArray(modelDoc.bos)) {
    for (let k = 0; k < Math.min(K, modelDoc.bos.length); k++) {
      bos[k] = Number(modelDoc.bos[k]) || 0;
    }
  }
  if (Array.isArray(modelDoc.eos)) {
    for (let k = 0; k < Math.min(K, modelDoc.eos.length); k++) {
      eos[k] = Number(modelDoc.eos[k]) || 0;
    }
  }
  if (Array.isArray(modelDoc.transitions)) {
    for (let j = 0; j < Math.min(K, modelDoc.transitions.length); j++) {
      const row = modelDoc.transitions[j];
      if (Array.isArray(row)) {
        for (let k = 0; k < Math.min(K, row.length); k++) {
          trans[j * K + k] = Number(row[k]) || 0;
        }
      }
    }
  }
  if (Array.isArray(modelDoc.coupled)) {
    for (let c = 0; c < Math.min(NUM_COUPLED_FEATURES, modelDoc.coupled.length); c++) {
      const val = Number(modelDoc.coupled[c]);
      if (Number.isFinite(val)) coupled[c] = val;
    }
  }

  const weights = new Map();
  const rawFeatures = modelDoc.features || {};
  for (const [feat, pairs] of Object.entries(rawFeatures)) {
    if (!Array.isArray(pairs)) continue;
    const vec = new Float64Array(K);
    if (pairs.length > 0 && Array.isArray(pairs[0])) {
      for (const pair of pairs) {
        const idx = Number(pair[0]);
        const val = Number(pair[1]);
        if (idx >= 0 && idx < K && Number.isFinite(val)) {
          vec[idx] = val;
        }
      }
    } else {
      for (let k = 0; k < Math.min(K, pairs.length); k++) {
        vec[k] = Number(pairs[k]) || 0;
      }
    }
    weights.set(feat, vec);
  }

  return {
    id: modelDoc.id || '',
    meta: modelDoc.meta || {},
    tags,
    K,
    tagToIdx,
    bos,
    eos,
    trans,
    coupled,
    weights,
  };
}

function serializeRuntimeModel({
  id,
  meta,
  tags,
  bos,
  eos,
  trans,
  coupled,
  weights,
}) {
  const K = tags.length;
  const round4 = (x) => Math.round(x * 10000) / 10000;

  const bosArr = Array.from(bos, round4);
  const eosArr = Array.from(eos, round4);
  const coupledArr = Array.from(coupled, round4);
  const transArr = [];
  for (let j = 0; j < K; j++) {
    const row = [];
    for (let k = 0; k < K; k++) {
      row.push(round4(trans[j * K + k]));
    }
    transArr.push(row);
  }

  const featuresObj = {};
  let activeWeightsCount = 0;
  for (const [feat, vec] of weights.entries()) {
    const sparse = [];
    for (let k = 0; k < K; k++) {
      const v = vec[k];
      if (Math.abs(v) >= PRUNE_THRESHOLD) {
        sparse.push([k, round4(v)]);
        activeWeightsCount++;
      }
    }
    if (sparse.length > 0) {
      featuresObj[feat] = sparse;
    }
  }

  return {
    id,
    format: CRF_FORMAT_ID,
    title: meta.title || 'CRF Tagger',
    meta: {
      ...meta,
      featureCount: Object.keys(featuresObj).length,
      activeWeightsCount,
    },
    tags,
    bos: bosArr,
    eos: eosArr,
    coupled: coupledArr,
    transitions: transArr,
    features: featuresObj,
  };
}

/**
 * Computes emission matrix `emit` of shape (N * K), combining uncoupled observation
 * features `weights` and coupled external-source features (`in_lexicon`, `corpus_prob`, `fuzzy_prob`).
 *
 * `seqCoupled`: optional Float64Array(N * K * NUM_COUPLED_FEATURES)
 */
function computeEmissions(
  seqFeatures,
  weights,
  K,
  useTransitions,
  bos,
  eos,
  coupled = null,
  seqCoupled = null,
) {
  const N = seqFeatures.length;
  const emit = new Float64Array(N * K);
  for (let t = 0; t < N; t++) {
    const feats = seqFeatures[t];
    const offset = t * K;
    if (useTransitions) {
      if (t === 0) {
        for (let k = 0; k < K; k++) emit[offset + k] += bos[k];
      }
      if (t === N - 1) {
        for (let k = 0; k < K; k++) emit[offset + k] += eos[k];
      }
    }
    for (let f = 0; f < feats.length; f++) {
      const vec = weights.get(feats[f]);
      if (vec) {
        const lim = Math.min(K, vec.length);
        for (let k = 0; k < lim; k++) {
          emit[offset + k] += vec[k];
        }
      }
    }
    if (coupled && seqCoupled) {
      const cBase = t * K * NUM_COUPLED_FEATURES;
      const w0 = coupled[0];
      const w1 = coupled[1];
      const w2 = coupled[2];
      for (let k = 0; k < K; k++) {
        const ck = cBase + k * NUM_COUPLED_FEATURES;
        emit[offset + k] +=
          w0 * seqCoupled[ck] +
          w1 * seqCoupled[ck + 1] +
          w2 * seqCoupled[ck + 2];
      }
    }
  }
  return emit;
}

/**
 * Exact Log-Space Forward-Backward supporting BOTH:
 *  - Token-level clamping (`clampedLabels`: Int32Array(N), `-1` = unclamped, `0..K-1` = clamped)
 *  - Type-level dictionary constraints (Täckström et al., 2013):
 *    `allowedMasks`: optional Array<Uint8Array(K) | null> where `mask[k] === 1` means allowed.
 */
export function forwardBackward(
  emit,
  trans,
  N,
  K,
  clampedLabels = null,
  computeEdges = true,
  allowedMasks = null,
) {
  const alpha = new Float64Array(N * K);
  const beta = new Float64Array(N * K);
  const scratch = new Float64Array(K);

  const isAllowed = (t, k) => {
    if (clampedLabels) {
      const ct = clampedLabels[t];
      if (ct !== -1) return ct === k;
    }
    const mask = allowedMasks ? allowedMasks[t] : null;
    if (mask) return mask[k] === 1;
    return true;
  };

  // Forward pass
  for (let k = 0; k < K; k++) {
    alpha[k] = isAllowed(0, k) ? emit[k] : NEG_INF;
  }

  for (let t = 1; t < N; t++) {
    const prevOff = (t - 1) * K;
    const curOff = t * K;
    for (let k = 0; k < K; k++) {
      if (!isAllowed(t, k)) {
        alpha[curOff + k] = NEG_INF;
        continue;
      }
      for (let j = 0; j < K; j++) {
        const prevA = alpha[prevOff + j];
        scratch[j] = prevA <= NEG_INF / 2 ? NEG_INF : prevA + trans[j * K + k];
      }
      const lse = logSumExp(scratch, K);
      alpha[curOff + k] = lse <= NEG_INF / 2 ? NEG_INF : emit[curOff + k] + lse;
    }
  }

  const lastOff = (N - 1) * K;
  for (let k = 0; k < K; k++) scratch[k] = alpha[lastOff + k];
  const logZ = logSumExp(scratch, K);

  // Backward pass
  for (let k = 0; k < K; k++) {
    beta[lastOff + k] = isAllowed(N - 1, k) ? 0 : NEG_INF;
  }

  for (let t = N - 2; t >= 0; t--) {
    const curOff = t * K;
    const nextOff = (t + 1) * K;
    for (let j = 0; j < K; j++) {
      if (!isAllowed(t, j)) {
        beta[curOff + j] = NEG_INF;
        continue;
      }
      for (let k = 0; k < K; k++) {
        if (!isAllowed(t + 1, k)) {
          scratch[k] = NEG_INF;
        } else {
          const nextB = beta[nextOff + k];
          scratch[k] =
            nextB <= NEG_INF / 2
              ? NEG_INF
              : trans[j * K + k] + emit[nextOff + k] + nextB;
        }
      }
      beta[curOff + j] = logSumExp(scratch, K);
    }
  }

  // Node marginals
  const nodeMarg = new Float64Array(N * K);
  for (let t = 0; t < N; t++) {
    const off = t * K;
    let rowSum = 0;
    for (let k = 0; k < K; k++) {
      const a = alpha[off + k];
      const b = beta[off + k];
      if (a <= NEG_INF / 2 || b <= NEG_INF / 2 || logZ <= NEG_INF / 2) {
        nodeMarg[off + k] = 0;
      } else {
        const p = Math.exp(Math.min(0, a + b - logZ));
        nodeMarg[off + k] = p;
        rowSum += p;
      }
    }
    if (rowSum > 0) {
      for (let k = 0; k < K; k++) nodeMarg[off + k] /= rowSum;
    }
  }

  // Edge marginals
  let edgeMarg = null;
  if (computeEdges && N > 1) {
    edgeMarg = new Float64Array((N - 1) * K * K);
    for (let t = 0; t < N - 1; t++) {
      const prevOff = t * K;
      const nextOff = (t + 1) * K;
      const edgeOff = t * K * K;
      let edgeSum = 0;
      for (let j = 0; j < K; j++) {
        const a = alpha[prevOff + j];
        if (a <= NEG_INF / 2) continue;
        for (let k = 0; k < K; k++) {
          if (!isAllowed(t + 1, k)) continue;
          const b = beta[nextOff + k];
          if (b <= NEG_INF / 2) continue;
          const logP = a + trans[j * K + k] + emit[nextOff + k] + b - logZ;
          const p = Math.exp(Math.min(0, logP));
          edgeMarg[edgeOff + j * K + k] = p;
          edgeSum += p;
        }
      }
      if (edgeSum > 0) {
        for (let idx = 0; idx < K * K; idx++) {
          edgeMarg[edgeOff + idx] /= edgeSum;
        }
      }
    }
  }

  return { logZ, nodeMarg, edgeMarg };
}

/**
 * Viterbi sequence decoder respecting both `clampedLabels` and `allowedMasks`.
 */
export function viterbiDecode(
  emit,
  trans,
  N,
  K,
  clampedLabels = null,
  allowedMasks = null,
) {
  const dp = new Float64Array(N * K);
  const backptr = new Int32Array(N * K);

  const isAllowed = (t, k) => {
    if (clampedLabels) {
      const ct = clampedLabels[t];
      if (ct !== -1) return ct === k;
    }
    const mask = allowedMasks ? allowedMasks[t] : null;
    if (mask) return mask[k] === 1;
    return true;
  };

  for (let k = 0; k < K; k++) {
    dp[k] = isAllowed(0, k) ? emit[k] : NEG_INF;
  }

  for (let t = 1; t < N; t++) {
    const prevOff = (t - 1) * K;
    const curOff = t * K;
    for (let k = 0; k < K; k++) {
      if (!isAllowed(t, k)) {
        dp[curOff + k] = NEG_INF;
        backptr[curOff + k] = 0;
        continue;
      }
      let bestScore = NEG_INF;
      let bestPrev = 0;
      for (let j = 0; j < K; j++) {
        const prevScore = dp[prevOff + j];
        if (prevScore <= NEG_INF / 2) continue;
        const s = prevScore + trans[j * K + k];
        if (s > bestScore) {
          bestScore = s;
          bestPrev = j;
        }
      }
      dp[curOff + k] = bestScore <= NEG_INF / 2 ? NEG_INF : bestScore + emit[curOff + k];
      backptr[curOff + k] = bestPrev;
    }
  }

  const bestPath = new Int32Array(N);
  let bestLastScore = NEG_INF;
  let bestLastIdx = 0;
  const lastOff = (N - 1) * K;
  for (let k = 0; k < K; k++) {
    if (dp[lastOff + k] > bestLastScore) {
      bestLastScore = dp[lastOff + k];
      bestLastIdx = k;
    }
  }
  bestPath[N - 1] = bestLastIdx;
  for (let t = N - 1; t >= 1; t--) {
    bestPath[t - 1] = backptr[t * K + bestPath[t]];
  }
  return bestPath;
}

/**
 * Predicts optimal sequence via Viterbi + calibrated per-token marginal probabilities
 * via Forward-Backward, optionally incorporating external dictionary/corpus Type Constraints
 * (Täckström et al., 2013) and coupled lexicon/corpus/fuzzy CRF features!
 *
 * @param {Object} compiledModel
 * @param {string[]} rawWords
 * @param {string[]|null} [clampedTags=null]
 * @param {Object} [options]
 * @param {string} [options.segmentText='']
 * @param {string} [options.splitters]
 * @param {Array<{
 *   allowedTags?: Set<string>|null,
 *   lexiconTags?: Set<string>|null,
 *   corpusProbs?: Map<string, number>|null,
 *   fuzzyProbs?: Map<string, number>|null
 * }>|null} [options.externalTokenEvidence=null]
 */
export function predictCrfSequence(
  compiledModel,
  rawWords,
  clampedTags = null,
  options = {},
) {
  if (!compiledModel || !Array.isArray(rawWords) || rawWords.length === 0) {
    return { predictedTags: [], confidences: [], marginals: [] };
  }

  const splitters =
    options.splitters != null
      ? options.splitters
      : compiledModel.meta?.splitters ?? DEFAULT_SPLITTERS;
  const segText = options.segmentText || rawWords.join(' ');
  const extEvidence = options.externalTokenEvidence || null;

  const morphTokens = tokenizeMorphemesWithContext(
    segText,
    splitters,
    rawWords,
  );
  const N = morphTokens.length;
  if (N === 0) {
    return { predictedTags: [], confidences: [], marginals: [] };
  }

  // Dynamically expand tag vocabulary if external Lexicon/Corpus evidence introduces new tags
  // not present when the CRF model was originally trained!
  let tags = compiledModel.tags;
  let K = compiledModel.K;
  let tagToIdx = compiledModel.tagToIdx;
  let bos = compiledModel.bos;
  let eos = compiledModel.eos;
  let trans = compiledModel.trans;

  let extraStartIdx = K;
  if (extEvidence || clampedTags) {
    const extraTags = [];
    const checkTag = (t) => {
      if (t && !tagToIdx.has(t) && !extraTags.includes(t)) {
        extraTags.push(t);
      }
    };
    if (Array.isArray(clampedTags)) {
      for (const ct of clampedTags) {
        if (ct) checkTag(String(ct).trim());
      }
    }
    if (Array.isArray(extEvidence)) {
      for (const ev of extEvidence) {
        if (!ev) continue;
        if (ev.allowedTags) for (const t of ev.allowedTags) checkTag(t);
        if (ev.lexiconTags) for (const t of ev.lexiconTags) checkTag(t);
        if (ev.corpusProbs) for (const t of ev.corpusProbs.keys()) checkTag(t);
        if (ev.fuzzyProbs) for (const t of ev.fuzzyProbs.keys()) checkTag(t);
      }
    }
    if (extraTags.length > 0) {
      const baseK = K;
      extraStartIdx = baseK;
      tags = [...tags, ...extraTags];
      K = tags.length;
      tagToIdx = new Map();
      for (let k = 0; k < K; k++) tagToIdx.set(tags[k], k);

      const extBos = new Float64Array(K);
      const extEos = new Float64Array(K);
      extBos.set(bos);
      extEos.set(eos);
      const extTrans = new Float64Array(K * K);
      for (let j = 0; j < baseK; j++) {
        for (let k = 0; k < baseK; k++) {
          extTrans[j * K + k] = trans[j * baseK + k];
        }
      }
      bos = extBos;
      eos = extEos;
      trans = extTrans;
    }
  }

  const seqFeatures = new Array(N);
  for (let i = 0; i < N; i++) {
    seqFeatures[i] = extractMorphemeSequenceFeatures(morphTokens, i);
  }

  // Build coupled feature tensor & Täckström type-constraint masks if external evidence is supplied
  let seqCoupled = null;
  let allowedMasks = null;

  if (Array.isArray(extEvidence) && extEvidence.length > 0) {
    seqCoupled = new Float64Array(N * K * NUM_COUPLED_FEATURES);
    allowedMasks = new Array(N).fill(null);

    for (let t = 0; t < N; t++) {
      const ev = extEvidence[t];
      if (!ev) continue;

      if (ev.allowedTags && ev.allowedTags.size > 0) {
        const mask = new Uint8Array(K);
        let anyValid = false;
        for (const allowedTag of ev.allowedTags) {
          const idx = tagToIdx.get(allowedTag);
          if (idx !== undefined) {
            mask[idx] = 1;
            anyValid = true;
          }
        }
        if (anyValid) allowedMasks[t] = mask;
      }

      const cBase = t * K * NUM_COUPLED_FEATURES;
      if (ev.lexiconTags) {
        for (const tag of ev.lexiconTags) {
          const idx = tagToIdx.get(tag);
          if (idx !== undefined) {
            seqCoupled[cBase + idx * NUM_COUPLED_FEATURES + COUPLED_LEXICON_IDX] = 1;
          }
        }
      }
      if (ev.corpusProbs) {
        for (const [tag, prob] of ev.corpusProbs.entries()) {
          const idx = tagToIdx.get(tag);
          if (idx !== undefined) {
            seqCoupled[cBase + idx * NUM_COUPLED_FEATURES + COUPLED_CORPUS_IDX] = prob;
          }
        }
      }
      if (ev.fuzzyProbs) {
        for (const [tag, prob] of ev.fuzzyProbs.entries()) {
          const idx = tagToIdx.get(tag);
          if (idx !== undefined) {
            seqCoupled[cBase + idx * NUM_COUPLED_FEATURES + COUPLED_FUZZY_IDX] = prob;
          }
        }
      }
    }
  }

  let clampedArr = null;
  if (Array.isArray(clampedTags)) {
    clampedArr = new Int32Array(N).fill(-1);
    for (let i = 0; i < Math.min(N, clampedTags.length); i++) {
      const ct = clampedTags[i] ? String(clampedTags[i]).trim() : '';
      if (ct && tagToIdx.has(ct)) {
        clampedArr[i] = tagToIdx.get(ct);
      }
    }
  }

  const emit = computeEmissions(
    seqFeatures,
    compiledModel.weights,
    K,
    true,
    bos,
    eos,
    compiledModel.coupled,
    seqCoupled,
  );

  // Give dynamically appended out-of-training tags a low baseline prior on unconstrained tokens
  // so they only activate when supported by Lexicon/Corpus/Fuzzy evidence or clamping
  if (extraStartIdx < K) {
    for (let t = 0; t < N; t++) {
      const off = t * K;
      for (let k = extraStartIdx; k < K; k++) {
        emit[off + k] -= 3.5;
      }
    }
  }

  const bestPath = viterbiDecode(emit, trans, N, K, clampedArr, allowedMasks);
  const { nodeMarg } = forwardBackward(
    emit,
    trans,
    N,
    K,
    clampedArr,
    false,
    allowedMasks,
  );

  const predictedTags = new Array(N);
  const confidences = new Array(N);
  const marginals = new Array(N);

  for (let t = 0; t < N; t++) {
    const off = t * K;
    const chosenIdx = bestPath[t];
    predictedTags[t] = tags[chosenIdx];
    confidences[t] = nodeMarg[off + chosenIdx] || 0;

    const tokenProbs = [];
    for (let k = 0; k < K; k++) {
      tokenProbs.push({ tag: tags[k], prob: nodeMarg[off + k] || 0 });
    }
    tokenProbs.sort((a, b) => b.prob - a.prob);
    marginals[t] = tokenProbs;
  }

  return { predictedTags, confidences, marginals };
}

/**
 * Extracts training sequences + leave-one-out dictionary & SymSpell fuzzy features
 * so the CRF learns calibrated MLE weights for `coupled` (`in_lexicon`, `corpus_prob`, `fuzzy_prob`).
 */
export function collectTrainingDataset({
  projectSelections = [],
  lexicon = null,
  lexiconField = null,
  headwordField = null,
}) {
  const rawSequences = [];
  const tagSet = new Set();
  const bigramCounts = new Map();
  const corpusWordTagCounts = new Map(); // norm -> Map<tag, count>
  const lexiconWordTags = new Map(); // norm -> Set<tag>

  let annotatedSegmentsCount = 0;
  let annotatedTokensCount = 0;
  let lexiconItemsCount = 0;

  // 1. Index optional Lexicon entries first
  const lexicalSamples = [];
  if (lexicon && Array.isArray(lexicon.entries) && lexiconField && headwordField) {
    for (const entry of lexicon.entries) {
      const hw = getEntryFieldValue(entry, headwordField).trim();
      const val = getEntryFieldValue(entry, lexiconField).trim();
      if (!hw || !val) continue;

      const normHw = normalizeToken(hw.replace(/^[-=]+|[-=]+$/g, ''));
      if (normHw) {
        let s = lexiconWordTags.get(normHw);
        if (!s) {
          s = new Set();
          lexiconWordTags.set(normHw, s);
        }
        s.add(val);
      }

      const feats = extractLexicalHeadwordFeatures(hw);
      if (feats.length <= 1) continue;

      tagSet.add(val);
      lexicalSamples.push({
        normWords: [normHw],
        seqFeatures: [feats],
        tagStrings: [val],
        sampleWeight: 0.5,
        isLexical: true,
      });
      lexiconItemsCount++;
    }
  }

  // 2. Collect corpus sequences and aggregate global word->tag counts
  for (const sel of projectSelections) {
    const { project, tier } = sel;
    if (!project || !tier || !Array.isArray(project.segments)) continue;
    const speakers = project.speakers || [];
    const tierKey = String(tier.key ?? tier.id ?? '');
    const splitters = tier.splitters ?? DEFAULT_SPLITTERS;

    for (const seg of project.segments) {
      if (!seg || !seg.text || isNoteTierSegment(seg, speakers)) continue;
      const rawWords = tokenizeWords(seg.text, splitters);
      if (rawWords.length === 0) continue;

      const anns = getWordAnnotations(seg, tierKey, rawWords.length).map((a) =>
        a != null ? String(a).trim() : '',
      );
      const taggedCount = anns.filter(Boolean).length;
      if (taggedCount === 0) continue;

      const morphTokens = tokenizeMorphemesWithContext(
        seg.text,
        splitters,
        rawWords,
      );
      if (morphTokens.length !== rawWords.length) continue;

      const normWords = morphTokens.map((mt) => mt.norm);
      const seqFeatures = morphTokens.map((_, idx) =>
        extractMorphemeSequenceFeatures(morphTokens, idx),
      );

      for (const feats of seqFeatures) {
        for (const f of feats) {
          if (f.startsWith('bg:')) {
            bigramCounts.set(f, (bigramCounts.get(f) || 0) + 1);
          }
        }
      }

      for (let i = 0; i < normWords.length; i++) {
        const t = anns[i];
        const nw = normWords[i];
        if (!t) continue;
        tagSet.add(t);
        if (nw) {
          let m = corpusWordTagCounts.get(nw);
          if (!m) {
            m = new Map();
            corpusWordTagCounts.set(nw, m);
          }
          m.set(t, (m.get(t) || 0) + 1);
        }
      }

      rawSequences.push({
        normWords,
        seqFeatures,
        tagStrings: anns,
        sampleWeight: 1.0,
        isLexical: false,
      });
      annotatedSegmentsCount++;
      annotatedTokensCount += taggedCount;
    }
  }

  const filterSingletonBigrams = annotatedSegmentsCount >= 20;
  const sequences = filterSingletonBigrams
    ? rawSequences.map((s) => ({
        ...s,
        seqFeatures: s.seqFeatures.map((feats) =>
          feats.filter(
            (f) => !f.startsWith('bg:') || (bigramCounts.get(f) || 0) >= 2,
          ),
        ),
      }))
    : rawSequences;

  // Build SymSpell index over training vocabulary for leave-one-out fuzzy feature calibration
  const allVocab = new Set([
    ...corpusWordTagCounts.keys(),
    ...lexiconWordTags.keys(),
  ]);
  const symSpell = buildSymSpellIndex(allVocab);

  return {
    sequences,
    lexicalSamples,
    tags: Array.from(tagSet),
    corpusWordTagCounts,
    lexiconWordTags,
    symSpell,
    annotatedSegmentsCount,
    annotatedTokensCount,
    lexiconItemsCount,
  };
}

function deterministicShuffle(arr, seed = 42) {
  const out = [...arr];
  let s = seed | 0;
  for (let i = out.length - 1; i > 0; i--) {
    s = (Math.imul(s, 1664525) + 1013904223) | 0;
    const j = Math.abs(s) % (i + 1);
    const tmp = out[i];
    out[i] = out[j];
    out[j] = tmp;
  }
  return out;
}

export function resolveRecommendedEpochs(numSegments, isFineTune = false) {
  let base;
  if (numSegments < 40) base = 36;
  else if (numSegments < 120) base = 28;
  else if (numSegments < 350) base = 22;
  else if (numSegments < 800) base = 16;
  else base = 12;
  return isFineTune ? Math.max(12, Math.round(base * 0.75)) : base;
}

function proximalElasticStep(val, anchor, l1Step, l2Denom) {
  const d = (val - anchor) / l2Denom;
  if (d > l1Step) return anchor + (d - l1Step);
  if (d < -l1Step) return anchor + (d + l1Step);
  return anchor;
}

function evaluateValidationSet(valSet, params, K) {
  let correct = 0;
  let total = 0;
  for (const seq of valSet) {
    const N = seq.seqFeatures.length;
    const emit = computeEmissions(
      seq.seqFeatures,
      params.weights,
      K,
      true,
      params.bos,
      params.eos,
      params.coupled,
      seq.seqCoupled,
    );
    const { nodeMarg } = forwardBackward(emit, params.trans, N, K, null, false);
    for (let t = 0; t < N; t++) {
      const gold = seq.labels[t];
      if (gold === -1) continue;
      let bestK = 0;
      let bestP = -1;
      for (let k = 0; k < K; k++) {
        if (nodeMarg[t * K + k] > bestP) {
          bestP = nodeMarg[t * K + k];
          bestK = k;
        }
      }
      if (bestK === gold) correct++;
      total++;
    }
  }
  return { correct, total, accuracy: total > 0 ? correct / total : 0 };
}

/**
 * Trains a new Linear-Chain CRF model or incrementally fine-tunes `baseModel`.
 */
export async function trainOrUpdateCrfModel({
  title,
  language = '',
  tierName = '',
  splitters = DEFAULT_SPLITTERS,
  projectSelections = [],
  lexicon = null,
  lexiconField = null,
  headwordField = null,
  baseModel = null,
  epochs = 'auto',
  onProgress = null,
}) {
  const dataset = collectTrainingDataset({
    projectSelections,
    lexicon,
    lexiconField,
    headwordField,
  });

  if (dataset.sequences.length === 0 && dataset.lexicalSamples.length === 0) {
    return {
      success: false,
      error:
        'No tagged tokens found in the selected project(s) or lexicon. Annotate some segments first before training.',
    };
  }

  const mergedTags = [];
  const tagToIdx = new Map();
  if (baseModel && Array.isArray(baseModel.tags)) {
    for (const t of baseModel.tags) {
      const s = String(t);
      if (!tagToIdx.has(s)) {
        tagToIdx.set(s, mergedTags.length);
        mergedTags.push(s);
      }
    }
  }
  for (const t of dataset.tags) {
    if (!tagToIdx.has(t)) {
      tagToIdx.set(t, mergedTags.length);
      mergedTags.push(t);
    }
  }

  const K = mergedTags.length;
  if (K < 2) {
    return {
      success: false,
      error: `At least 2 distinct tags are needed to train a CRF tagger (found ${K}).`,
    };
  }

  if (K > MAX_RECOMMENDED_CRF_TAGS) {
    return {
      success: false,
      error: `Found ${K} unique tags (limit: ${MAX_RECOMMENDED_CRF_TAGS}). CRF models are designed for closed/semi-closed tagsets like POS or morphological classes rather than open free-text translations.`,
    };
  }

  const isFineTune = Boolean(baseModel);
  const resolvedEpochs =
    epochs === 'auto' || !Number.isFinite(Number(epochs)) || Number(epochs) < 1
      ? resolveRecommendedEpochs(dataset.annotatedSegmentsCount, isFineTune)
      : Math.min(120, Math.max(4, Math.round(Number(epochs))));

  // Build leave-one-out coupled feature tensors for each training item so
  // `coupled` (`[in_lexicon, corpus_prob, fuzzy_prob]`) is learned by MLE without overfitting!
  const encodeItem = (item) => {
    const N = item.tagStrings.length;
    const labels = new Int32Array(N);
    const seqCoupled = new Float64Array(N * K * NUM_COUPLED_FEATURES);

    for (let t = 0; t < N; t++) {
      const ts = item.tagStrings[t];
      const goldIdx = ts && tagToIdx.has(ts) ? tagToIdx.get(ts) : -1;
      labels[t] = goldIdx;

      const nw = item.normWords?.[t] || '';
      if (!nw || item.isLexical) continue;

      const cBase = t * K * NUM_COUPLED_FEATURES;

      // 1. Lexicon indicator
      const lexSet = dataset.lexiconWordTags.get(nw);
      let hasExact = false;
      if (lexSet && lexSet.size > 0) {
        hasExact = true;
        for (const tag of lexSet) {
          const idx = tagToIdx.get(tag);
          if (idx !== undefined) {
            seqCoupled[cBase + idx * NUM_COUPLED_FEATURES + COUPLED_LEXICON_IDX] = 1;
          }
        }
      }

      // 2. Leave-one-occurrence-out corpus empirical probability P_loo(tag | nw)
      const cMap = dataset.corpusWordTagCounts.get(nw);
      if (cMap) {
        let looTotal = 0;
        for (const [tag, cnt] of cMap.entries()) {
          const adj = tag === ts ? Math.max(0, cnt - 1) : cnt;
          looTotal += adj;
        }
        if (looTotal > 0) {
          hasExact = true;
          for (const [tag, cnt] of cMap.entries()) {
            const adj = tag === ts ? Math.max(0, cnt - 1) : cnt;
            if (adj <= 0) continue;
            const idx = tagToIdx.get(tag);
            if (idx !== undefined) {
              seqCoupled[cBase + idx * NUM_COUPLED_FEATURES + COUPLED_CORPUS_IDX] =
                adj / looTotal;
            }
          }
        }
      }

      // 3. SymSpell distance-1 neighbor distribution when `nw` is unseen in leave-one-out
      if (!hasExact && nw.length >= 3) {
        const neighbors = findSymSpellDistanceOne(dataset.symSpell, nw);
        if (neighbors.length > 0) {
          const fCounts = new Float64Array(K);
          let fTotal = 0;
          for (const nb of neighbors) {
            const nbMap = dataset.corpusWordTagCounts.get(nb);
            if (nbMap) {
              for (const [tag, cnt] of nbMap.entries()) {
                const idx = tagToIdx.get(tag);
                if (idx !== undefined) {
                  fCounts[idx] += cnt;
                  fTotal += cnt;
                }
              }
            }
            const nbLex = dataset.lexiconWordTags.get(nb);
            if (nbLex) {
              for (const tag of nbLex) {
                const idx = tagToIdx.get(tag);
                if (idx !== undefined) {
                  fCounts[idx] += 1;
                  fTotal += 1;
                }
              }
            }
          }
          if (fTotal > 0) {
            for (let k = 0; k < K; k++) {
              if (fCounts[k] > 0) {
                seqCoupled[cBase + k * NUM_COUPLED_FEATURES + COUPLED_FUZZY_IDX] =
                  fCounts[k] / fTotal;
              }
            }
          }
        }
      }
    }

    return { ...item, labels, seqCoupled };
  };

  const encodedSeqs = dataset.sequences.map(encodeItem);
  const encodedLex = dataset.lexicalSamples.map(encodeItem);

  const initParams = () => {
    const bos = new Float64Array(K);
    const eos = new Float64Array(K);
    const trans = new Float64Array(K * K);
    // Non-negative prior anchor for coupled dictionary/corpus/fuzzy potentials so even
    // if no external lexicon was present during training, attaching one at inference works!
    const coupled = new Float64Array([2.0, 2.2, 1.8]);
    const weights = new Map();

    const priorBos = new Float64Array(K);
    const priorEos = new Float64Array(K);
    const priorTrans = new Float64Array(K * K);
    const priorCoupled = new Float64Array([2.0, 2.2, 1.8]);
    const priorWeights = new Map();

    if (baseModel) {
      const compiledBase = compileCrfModel(baseModel);
      if (compiledBase) {
        const baseK = compiledBase.K;
        for (let k = 0; k < baseK; k++) {
          bos[k] = priorBos[k] = compiledBase.bos[k];
          eos[k] = priorEos[k] = compiledBase.eos[k];
        }
        for (let j = 0; j < baseK; j++) {
          for (let k = 0; k < baseK; k++) {
            const v = compiledBase.trans[j * baseK + k];
            trans[j * K + k] = priorTrans[j * K + k] = v;
          }
        }
        for (let c = 0; c < NUM_COUPLED_FEATURES; c++) {
          coupled[c] = priorCoupled[c] = compiledBase.coupled[c];
        }
        for (const [feat, bVec] of compiledBase.weights.entries()) {
          const vec = new Float64Array(K);
          const pVec = new Float64Array(K);
          for (let k = 0; k < baseK; k++) {
            vec[k] = pVec[k] = bVec[k];
          }
          weights.set(feat, vec);
          priorWeights.set(feat, pVec);
        }
      }
    }

    return {
      bos,
      eos,
      trans,
      coupled,
      weights,
      priorBos,
      priorEos,
      priorTrans,
      priorCoupled,
      priorWeights,
    };
  };

  const runTrainingPass = async (
    trainItems,
    numEpochs,
    progressBase,
    progressSpan,
    valSetForEarlyStop = null,
  ) => {
    const p = initParams();
    const gBos = new Float64Array(K).fill(1e-2);
    const gEos = new Float64Array(K).fill(1e-2);
    const gTrans = new Float64Array(K * K).fill(1e-2);
    const gCoupled = new Float64Array(NUM_COUPLED_FEATURES).fill(1e-2);
    const gWeights = new Map();

    const avgStartEpoch = Math.floor(numEpochs * 0.5);
    let avgCount = 0;
    const sumBos = new Float64Array(K);
    const sumEos = new Float64Array(K);
    const sumTrans = new Float64Array(K * K);
    const sumCoupled = new Float64Array(NUM_COUPLED_FEATURES);
    const sumWeights = new Map();

    const lrBase = isFineTune ? 0.28 : 0.5;
    const c1 = isFineTune ? 0.0015 : 0.003;
    const c2 = isFineTune ? 0.025 : 0.006;

    let bestValAcc = -1;
    let bestEpoch = numEpochs;

    for (let ep = 0; ep < numEpochs; ep++) {
      const progress = numEpochs > 1 ? ep / (numEpochs - 1) : 0;
      const cosineScale = 0.25 + 0.75 * 0.5 * (1 + Math.cos(Math.PI * progress));
      const lr = lrBase * cosineScale;

      const shuffled = deterministicShuffle(trainItems, 100 + ep * 37);

      for (let idx = 0; idx < shuffled.length; idx++) {
        const sample = shuffled[idx];
        const { seqFeatures, seqCoupled, labels, sampleWeight, isLexical } = sample;
        const N = seqFeatures.length;

        const emit = computeEmissions(
          seqFeatures,
          p.weights,
          K,
          !isLexical,
          p.bos,
          p.eos,
          p.coupled,
          seqCoupled,
        );

        const unclamped = forwardBackward(
          emit,
          p.trans,
          N,
          K,
          null,
          !isLexical && N > 1,
        );

        let allAnnotated = true;
        for (let t = 0; t < N; t++) {
          if (labels[t] === -1) {
            allAnnotated = false;
            break;
          }
        }

        let clampedNodeMarg = null;
        let clampedEdgeMarg = null;
        if (!allAnnotated) {
          const clamped = forwardBackward(
            emit,
            p.trans,
            N,
            K,
            labels,
            !isLexical && N > 1,
          );
          clampedNodeMarg = clamped.nodeMarg;
          clampedEdgeMarg = clamped.edgeMarg;
        }

        for (let t = 0; t < N; t++) {
          const off = t * K;
          const obsLabel = labels[t];

          if (!isLexical) {
            if (t === 0) {
              for (let k = 0; k < K; k++) {
                const target = allAnnotated
                  ? k === obsLabel
                    ? 1
                    : 0
                  : clampedNodeMarg[off + k];
                const grad = sampleWeight * (target - unclamped.nodeMarg[off + k]);
                gBos[k] += grad * grad;
                p.bos[k] += (lr / Math.sqrt(gBos[k])) * grad;
              }
            }
            if (t === N - 1) {
              for (let k = 0; k < K; k++) {
                const target = allAnnotated
                  ? k === obsLabel
                    ? 1
                    : 0
                  : clampedNodeMarg[off + k];
                const grad = sampleWeight * (target - unclamped.nodeMarg[off + k]);
                gEos[k] += grad * grad;
                p.eos[k] += (lr / Math.sqrt(gEos[k])) * grad;
              }
            }

            // Coupled observation-label feature gradients (lexicon, corpus_prob, fuzzy_prob)
            if (seqCoupled) {
              const cBase = t * K * NUM_COUPLED_FEATURES;
              for (let c = 0; c < NUM_COUPLED_FEATURES; c++) {
                let cGrad = 0;
                for (let k = 0; k < K; k++) {
                  const fVal = seqCoupled[cBase + k * NUM_COUPLED_FEATURES + c];
                  if (fVal === 0) continue;
                  const target = allAnnotated
                    ? k === obsLabel
                      ? 1
                      : 0
                    : clampedNodeMarg[off + k];
                  cGrad += sampleWeight * (target - unclamped.nodeMarg[off + k]) * fVal;
                }
                if (Math.abs(cGrad) > 1e-9) {
                  gCoupled[c] += cGrad * cGrad;
                  // Keep coupled agreement weights non-negative
                  p.coupled[c] = Math.max(
                    0,
                    p.coupled[c] + (lr / Math.sqrt(gCoupled[c])) * cGrad,
                  );
                }
              }
            }
          }

          const feats = seqFeatures[t];
          for (let f = 0; f < feats.length; f++) {
            const feat = feats[f];
            let wVec = p.weights.get(feat);
            if (!wVec) {
              wVec = new Float64Array(K);
              p.weights.set(feat, wVec);
            }
            let gVec = gWeights.get(feat);
            if (!gVec) {
              gVec = new Float64Array(K).fill(1e-2);
              gWeights.set(feat, gVec);
            }

            for (let k = 0; k < K; k++) {
              const target = allAnnotated
                ? k === obsLabel
                  ? 1
                  : 0
                : clampedNodeMarg[off + k];
              const grad = sampleWeight * (target - unclamped.nodeMarg[off + k]);
              if (Math.abs(grad) < 1e-9) continue;
              gVec[k] += grad * grad;
              wVec[k] += (lr / Math.sqrt(gVec[k])) * grad;
            }
          }
        }

        if (!isLexical && N > 1 && unclamped.edgeMarg) {
          for (let t = 0; t < N - 1; t++) {
            const edgeOff = t * K * K;
            const prevObs = labels[t];
            const nextObs = labels[t + 1];

            for (let j = 0; j < K; j++) {
              for (let k = 0; k < K; k++) {
                const tk = j * K + k;
                const target = allAnnotated
                  ? j === prevObs && k === nextObs
                    ? 1
                    : 0
                  : clampedEdgeMarg[edgeOff + tk];
                const grad = sampleWeight * (target - unclamped.edgeMarg[edgeOff + tk]);
                if (Math.abs(grad) < 1e-9) continue;
                gTrans[tk] += grad * grad;
                p.trans[tk] += (lr / Math.sqrt(gTrans[tk])) * grad;
              }
            }
          }
        }
      }

      // End-of-epoch Global Proximal Elastic Net (L1 + L2)
      const l1Step = cosineScale * c1;
      const l2Denom = 1 + cosineScale * c2;

      for (let k = 0; k < K; k++) {
        p.bos[k] = proximalElasticStep(
          p.bos[k],
          isFineTune ? p.priorBos[k] : 0,
          0,
          l2Denom,
        );
        p.eos[k] = proximalElasticStep(
          p.eos[k],
          isFineTune ? p.priorEos[k] : 0,
          0,
          l2Denom,
        );
      }
      for (let c = 0; c < NUM_COUPLED_FEATURES; c++) {
        p.coupled[c] = Math.max(
          0,
          proximalElasticStep(p.coupled[c], p.priorCoupled[c], 0, l2Denom),
        );
      }
      for (let tk = 0; tk < K * K; tk++) {
        p.trans[tk] = proximalElasticStep(
          p.trans[tk],
          isFineTune ? p.priorTrans[tk] : 0,
          l1Step * 0.5,
          l2Denom,
        );
      }
      for (const [feat, wVec] of p.weights.entries()) {
        const featL1 = feat === 'bias' ? 0 : l1Step;
        const pVec = isFineTune ? p.priorWeights.get(feat) : null;
        let hasNonZero = false;
        for (let k = 0; k < K; k++) {
          const anchor = pVec ? pVec[k] : 0;
          const updated = proximalElasticStep(wVec[k], anchor, featL1, l2Denom);
          wVec[k] = updated;
          if (updated !== 0) hasNonZero = true;
        }
        if (!hasNonZero && !pVec) {
          p.weights.delete(feat);
        }
      }

      if (valSetForEarlyStop && ep >= 3) {
        const evalRes = evaluateValidationSet(valSetForEarlyStop, p, K);
        if (evalRes.accuracy >= bestValAcc) {
          bestValAcc = evalRes.accuracy;
          bestEpoch = ep + 1;
        }
      }

      if (ep >= avgStartEpoch) {
        avgCount++;
        for (let k = 0; k < K; k++) {
          sumBos[k] += p.bos[k];
          sumEos[k] += p.eos[k];
        }
        for (let c = 0; c < NUM_COUPLED_FEATURES; c++) {
          sumCoupled[c] += p.coupled[c];
        }
        for (let tk = 0; tk < K * K; tk++) {
          sumTrans[tk] += p.trans[tk];
        }
        for (const [feat, wVec] of p.weights.entries()) {
          let sVec = sumWeights.get(feat);
          if (!sVec) {
            sVec = new Float64Array(K);
            sumWeights.set(feat, sVec);
          }
          for (let k = 0; k < K; k++) {
            sVec[k] += wVec[k];
          }
        }
      }

      if (typeof onProgress === 'function') {
        onProgress(
          Math.min(
            99,
            Math.round(progressBase + ((ep + 1) / numEpochs) * progressSpan),
          ),
        );
      }
      await new Promise((r) => setTimeout(r, 0));
    }

    if (avgCount > 0) {
      for (let k = 0; k < K; k++) {
        p.bos[k] = sumBos[k] / avgCount;
        p.eos[k] = sumEos[k] / avgCount;
      }
      for (let c = 0; c < NUM_COUPLED_FEATURES; c++) {
        p.coupled[c] = sumCoupled[c] / avgCount;
      }
      for (let tk = 0; tk < K * K; tk++) {
        p.trans[tk] = sumTrans[tk] / avgCount;
      }
      p.weights.clear();
      for (const [feat, sVec] of sumWeights.entries()) {
        const avgVec = new Float64Array(K);
        for (let k = 0; k < K; k++) {
          avgVec[k] = sVec[k] / avgCount;
        }
        p.weights.set(feat, avgVec);
      }
    }

    // If no external lexicon was supplied during training, tie `coupled[0]` (`in_lexicon`)
    // to `coupled[1]` (`corpus_prob`) so attaching a lexicon later at test time works seamlessly
    if (dataset.lexiconItemsCount === 0 && !baseModel) {
      p.coupled[COUPLED_LEXICON_IDX] = p.coupled[COUPLED_CORPUS_IDX];
    }

    return { params: p, bestValAcc, bestEpoch };
  };

  let valAccuracy = null;
  let valTokensEvaluated = 0;
  let finalEpochsToRun = resolvedEpochs;

  if (encodedSeqs.length >= 8) {
    const shuffledForVal = deterministicShuffle(encodedSeqs, 777);
    const valCount = Math.max(2, Math.min(60, Math.round(encodedSeqs.length * 0.15)));
    const valSet = shuffledForVal.slice(0, valCount);
    const trainSplit = [...shuffledForVal.slice(valCount), ...encodedLex];

    const valRun = await runTrainingPass(
      trainSplit,
      resolvedEpochs,
      0,
      40,
      valSet,
    );
    const evalFinal = evaluateValidationSet(valSet, valRun.params, K);
    if (evalFinal.total > 0) {
      const bestAcc = Math.max(evalFinal.accuracy, valRun.bestValAcc);
      valAccuracy = Math.round(bestAcc * 1000) / 1000;
      valTokensEvaluated = evalFinal.total;
    }
    if (epochs === 'auto' && valRun.bestEpoch >= 6) {
      finalEpochsToRun = Math.max(8, valRun.bestEpoch + 2);
    }
  }

  const allTrainItems = [...encodedSeqs, ...encodedLex];
  const finalRun = await runTrainingPass(
    allTrainItems,
    finalEpochsToRun,
    valAccuracy !== null ? 40 : 0,
    valAccuracy !== null ? 60 : 100,
    null,
  );
  const finalParams = finalRun.params;

  const prevRuns = Number(baseModel?.meta?.updateCount || 0);
  const prevSegs = Number(baseModel?.meta?.trainedSegments || 0);
  const prevToks = Number(baseModel?.meta?.trainedTokens || 0);
  const nowIso = new Date().toISOString();

  const modelId =
    baseModel?.id ||
    `crf_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  const serialized = serializeRuntimeModel({
    id: modelId,
    meta: {
      title: (title || baseModel?.title || 'CRF Tagger').trim(),
      language: (language || baseModel?.meta?.language || '').trim(),
      tierName: (tierName || baseModel?.meta?.tierName || '').trim(),
      splitters: splitters ?? baseModel?.meta?.splitters ?? DEFAULT_SPLITTERS,
      trainedSegments: prevSegs + dataset.annotatedSegmentsCount,
      lastRunSegments: dataset.annotatedSegmentsCount,
      trainedTokens: prevToks + dataset.annotatedTokensCount,
      lastRunTokens: dataset.annotatedTokensCount,
      lexiconItemsUsed: dataset.lexiconItemsCount,
      epochsTrained: finalEpochsToRun,
      valAccuracy,
      valTokensEvaluated,
      updateCount: prevRuns + 1,
      createdAt: baseModel?.createdAt || baseModel?.meta?.createdAt || nowIso,
      updatedAt: nowIso,
    },
    tags: mergedTags,
    bos: finalParams.bos,
    eos: finalParams.eos,
    trans: finalParams.trans,
    coupled: finalParams.coupled,
    weights: finalParams.weights,
  });

  serialized.createdAt = serialized.meta.createdAt;
  serialized.updatedAt = nowIso;

  return {
    success: true,
    model: serialized,
    stats: {
      tagsCount: mergedTags.length,
      annotatedSegmentsCount: dataset.annotatedSegmentsCount,
      annotatedTokensCount: dataset.annotatedTokensCount,
      lexiconItemsCount: dataset.lexiconItemsCount,
      epochsTrained: finalEpochsToRun,
      valAccuracy,
      valTokensEvaluated,
      featureCount: serialized.meta.featureCount,
    },
  };
}

export function parseImportedCrfModel(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Invalid JSON object.');
  }
  if (!Array.isArray(raw.tags) || raw.tags.length < 2) {
    throw new Error('Invalid CRF model file: missing or invalid "tags" array.');
  }
  if (!raw.features || typeof raw.features !== 'object') {
    throw new Error('Invalid CRF model file: missing "features" weights.');
  }

  const nowIso = new Date().toISOString();
  const title = String(raw.title || raw.meta?.title || 'Imported CRF Tagger').trim();

  const compiled = compileCrfModel(raw);
  if (!compiled) {
    throw new Error('Could not compile imported CRF model weights.');
  }

  return {
    id: `crf_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    format: CRF_FORMAT_ID,
    title,
    meta: {
      ...(raw.meta || {}),
      title,
      importedAt: nowIso,
      updatedAt: nowIso,
    },
    tags: raw.tags.map(String),
    bos: Array.isArray(raw.bos) ? raw.bos : new Array(raw.tags.length).fill(0),
    eos: Array.isArray(raw.eos) ? raw.eos : new Array(raw.tags.length).fill(0),
    coupled: Array.isArray(raw.coupled) ? raw.coupled : [1.8, 2.2, 1.4],
    transitions: Array.isArray(raw.transitions) ? raw.transitions : [],
    features: raw.features,
    createdAt: raw.createdAt || raw.meta?.createdAt || nowIso,
    updatedAt: nowIso,
  };
}

/**
 * Returns a shallow copy of a serialized CRF model with word-pair bigram features (`bg:*`)
 * removed, reducing local collocation reconstruction in exported `.tagger.json` files
 * (note: single-token word features such as `m0=...` remain so lexical emissions still work).
 *
 * @param {Object} modelDoc
 * @returns {Object}
 */
export function stripBigramFeaturesFromModel(modelDoc) {
  if (!modelDoc || !modelDoc.features || typeof modelDoc.features !== 'object') {
    return modelDoc;
  }
  const filteredFeatures = {};
  let keptCount = 0;
  for (const [featKey, pairs] of Object.entries(modelDoc.features)) {
    if (featKey.startsWith('bg:')) continue;
    filteredFeatures[featKey] = pairs;
    keptCount++;
  }
  return {
    ...modelDoc,
    meta: {
      ...(modelDoc.meta || {}),
      featureCount: keptCount,
      bigramsStripped: true,
    },
    features: filteredFeatures,
  };
}
