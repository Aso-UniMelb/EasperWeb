/**
 * Unified Probabilistic Tag Suggestion & Sequence Inference Engine.
 *
 * Replaces heuristic additive constants with a single calibrated probability
 * distribution P(y_t = k | x) in [0, 1] across all sources:
 *  - When a CRF model is active: runs Type-Constrained & Clamped Linear-Chain CRF
 *    (Täckström et al., 2013) incorporating `in_lexicon`, `corpus_prob`, and SymSpell
 *    `fuzzy_prob` as MLE-learned CRF features.
 *  - When no CRF model is active: runs exact Forward-Backward & Viterbi over a
 *    Dirichlet-smoothed First-Order HMM using Bayes scaled likelihoods
 *    log(P(y_t | x_t) / P_0(y_t)) and the same Type/Token constraints.
 */

import { tokenizeWords, getWordAnnotations } from './subTiers.js';
import { isNoteTierSegment } from './speakers.js';
import { getEntryFieldValue } from './lexiconTsv.js';
import {
  cleanWordForLookup,
  getLexiconHeadwordField,
  resolveLexiconField,
} from './autoTagging.js';
import {
  MIN_FUZZY_WORD_LEN,
  isDamerauDistanceOne,
  buildSymSpellIndex,
  findSymSpellDistanceOne,
} from './symSpell.js';
import {
  forwardBackward,
  viterbiDecode,
  predictCrfSequence,
} from './crfTagger.js';

export {
  MIN_FUZZY_WORD_LEN,
  isDamerauDistanceOne,
  buildSymSpellIndex,
  findSymSpellDistanceOne,
};

// Following Täckström et al. (2013), curated lexicon entries always induce a type
// constraint, while uncurated corpus words induce a hard type constraint once
// attested at least TYPE_CONSTRAINT_MIN_CORPUS_COUNT times.
const TYPE_CONSTRAINT_MIN_CORPUS_COUNT = 2;

export function normalizeLookupWord(rawWord) {
  if (!rawWord) return '';
  const cleaned = cleanWordForLookup(String(rawWord));
  return (cleaned || String(rawWord).trim()).toLowerCase();
}

function incNested(outerMap, key, innerKey, amount = 1) {
  if (!key || !innerKey) return;
  let inner = outerMap.get(key);
  if (!inner) {
    inner = new Map();
    outerMap.set(key, inner);
  }
  inner.set(innerKey, (inner.get(innerKey) || 0) + amount);
}

function parseAllowedItem(item) {
  if (!item) return { value: '', label: '' };
  if (typeof item === 'object') {
    return {
      value: String(item.value || '').trim(),
      label: String(item.label || '').trim(),
    };
  }
  return { value: String(item).trim(), label: '' };
}

/**
 * Builds the corpus, lexicon, transition, and SymSpell index for a sub-tier.
 */
export function buildTagSuggestionIndex({
  tier,
  currentSegments = [],
  currentSpeakers = [],
  otherProjects = [],
  activeProjectId = null,
  lexicon = null,
  lexiconField = null,
  includeCurrentProject = true,
  includeOtherProjects = true,
  includeLexicon = true,
} = {}) {
  const wordTagStats = new Map(); // normWord -> Map<tag, { currentCount, otherCount, totalCount }>
  const lexiconWordTags = new Map(); // normWord -> Set<tag>
  const tagCounts = new Map(); // tag -> weighted count
  const bosTagCounts = new Map(); // tag -> weighted count at t=0
  const eosTagCounts = new Map(); // tag -> weighted count at t=N-1
  const prevTagCounts = new Map(); // prevTag -> Map<tag, weighted count>
  const allowedTags = [];
  const allowedTagsByLower = new Map();
  const allKnownTagsSet = new Set();

  if (tier && Array.isArray(tier.lexicon)) {
    for (const rawItem of tier.lexicon) {
      const parsed = parseAllowedItem(rawItem);
      if (!parsed.value) continue;
      const lower = parsed.value.toLowerCase();
      if (!allowedTagsByLower.has(lower)) {
        const entry = { value: parsed.value, label: parsed.label, lower };
        allowedTags.push(entry);
        allowedTagsByLower.set(lower, entry);
        allKnownTagsSet.add(parsed.value);
      }
    }
  }

  const tierKey = tier?.key != null ? String(tier.key) : String(tier?.id ?? '');
  const tierNameLower = (tier?.name || '').trim().toLowerCase();

  const indexSegmentsForTier = (
    segments,
    speakers,
    targetTierKey,
    splitters,
    isCurrent,
  ) => {
    if (!Array.isArray(segments) || !targetTierKey) return;
    const weight = isCurrent ? 1.0 : 0.7;

    for (const seg of segments) {
      if (!seg || !seg.text || isNoteTierSegment(seg, speakers)) continue;
      const rawWords = tokenizeWords(seg.text, splitters);
      if (rawWords.length === 0) continue;

      const annotations = getWordAnnotations(seg, targetTierKey, rawWords.length);
      const normWords = rawWords.map((w) => normalizeLookupWord(w));
      const tags = annotations.map((a) => (a != null ? String(a).trim() : ''));

      for (let i = 0; i < rawWords.length; i++) {
        const tag = tags[i];
        if (!tag) continue;

        allKnownTagsSet.add(tag);
        tagCounts.set(tag, (tagCounts.get(tag) || 0) + weight);
        if (i === 0) bosTagCounts.set(tag, (bosTagCounts.get(tag) || 0) + weight);
        if (i === rawWords.length - 1) {
          eosTagCounts.set(tag, (eosTagCounts.get(tag) || 0) + weight);
        }
        if (i > 0 && tags[i - 1]) {
          incNested(prevTagCounts, tags[i - 1], tag, weight);
        }

        const w = normWords[i];
        if (w) {
          let tagMap = wordTagStats.get(w);
          if (!tagMap) {
            tagMap = new Map();
            wordTagStats.set(w, tagMap);
          }
          let stat = tagMap.get(tag);
          if (!stat) {
            stat = { currentCount: 0, otherCount: 0, totalCount: 0 };
            tagMap.set(tag, stat);
          }
          if (isCurrent) stat.currentCount += 1;
          else stat.otherCount += 1;
          stat.totalCount += 1;
        }
      }
    }
  };

  if (includeCurrentProject && tier) {
    indexSegmentsForTier(
      currentSegments,
      currentSpeakers,
      tierKey,
      tier.splitters,
      true,
    );
  }

  let otherProjectsMatchedCount = 0;
  if (includeOtherProjects && tierNameLower && Array.isArray(otherProjects)) {
    for (const proj of otherProjects) {
      if (!proj || proj.id === activeProjectId) continue;
      if (!Array.isArray(proj.segments) || proj.segments.length === 0) continue;
      const subTiers = Array.isArray(proj.subTiers) ? proj.subTiers : [];
      const matchingTiers = subTiers.filter(
        (st) =>
          (st.type === 'word' || st.type === 'morpheme') &&
          (st.name || '').trim().toLowerCase() === tierNameLower,
      );
      if (matchingTiers.length === 0) continue;

      otherProjectsMatchedCount++;
      for (const mTier of matchingTiers) {
        indexSegmentsForTier(
          proj.segments,
          proj.speakers || [],
          String(mTier.id),
          mTier.splitters,
          false,
        );
      }
    }
  }

  let resolvedLexField = null;
  if (includeLexicon && lexicon && Array.isArray(lexicon.entries)) {
    const fieldCandidate = lexiconField || tier?.lexiconField || tier?.name;
    resolvedLexField = resolveLexiconField(lexicon, fieldCandidate);
    const headwordField = getLexiconHeadwordField(lexicon);

    if (resolvedLexField && headwordField) {
      for (const entry of lexicon.entries) {
        const hwRaw = getEntryFieldValue(entry, headwordField).trim();
        const val = getEntryFieldValue(entry, resolvedLexField).trim();
        if (!hwRaw || !val) continue;

        const hwNorm = normalizeLookupWord(hwRaw.replace(/^[-=]+|[-=]+$/g, ''));
        if (!hwNorm) continue;

        allKnownTagsSet.add(val);
        let set = lexiconWordTags.get(hwNorm);
        if (!set) {
          set = new Set();
          lexiconWordTags.set(hwNorm, set);
        }
        set.add(val);
      }
    }
  }

  const allVocabWords = new Set([
    ...wordTagStats.keys(),
    ...lexiconWordTags.keys(),
  ]);
  const symSpell = buildSymSpellIndex(allVocabWords);

  let totalTagOccurrences = 0;
  for (const c of tagCounts.values()) totalTagOccurrences += c;

  return {
    tierKey,
    tierName: tier?.name || '',
    wordTagStats,
    lexiconWordTags,
    tagCounts,
    bosTagCounts,
    eosTagCounts,
    prevTagCounts,
    totalTagOccurrences,
    allowedTags,
    allowedTagsByLower,
    allKnownTags: Array.from(allKnownTagsSet),
    symSpell,
    resolvedLexField,
    otherProjectsMatchedCount,
    vocabSize: allVocabWords.size,
  };
}

/**
 * Extracts per-token external dictionary, corpus, fuzzy, and Täckström type-constraint
 * metadata for each token `t` in `rawWords`.
 */
export function buildExternalTokenEvidence(
  index,
  rawWords,
  {
    useFuzzy = true,
    useTypeConstraints = true,
    selfIndex = -1,
    selfCurrentTag = '',
  } = {},
) {
  if (!index || !Array.isArray(rawWords)) return [];

  return rawWords.map((rawWord, idx) => {
    const normWord = normalizeLookupWord(rawWord);
    if (!normWord) {
      return {
        normWord: '',
        allowedTags: null,
        lexiconTags: null,
        corpusProbs: null,
        corpusCounts: null,
        corpusTotal: 0,
        fuzzyProbs: null,
        fuzzyMatchByTag: null,
        primarySource: 'context',
      };
    }

    const lexSet = index.lexiconWordTags.get(normWord) || null;
    const rawStatMap = index.wordTagStats.get(normWord) || null;

    let corpusCounts = null;
    let corpusProbs = null;
    let weightedCorpusTotal = 0;
    let rawCorpusTotal = 0;

    if (rawStatMap) {
      corpusCounts = new Map();
      for (const [tag, stat] of rawStatMap.entries()) {
        const adjCurrent =
          idx === selfIndex && selfCurrentTag && tag === selfCurrentTag
            ? Math.max(0, stat.currentCount - 1)
            : stat.currentCount;
        const adjRaw = adjCurrent + stat.otherCount;
        const adjWeighted = adjCurrent + stat.otherCount * 0.7;
        if (adjRaw > 0) {
          corpusCounts.set(tag, adjRaw);
          rawCorpusTotal += adjRaw;
          weightedCorpusTotal += adjWeighted;
        }
      }
      if (weightedCorpusTotal > 0) {
        corpusProbs = new Map();
        for (const [tag, stat] of rawStatMap.entries()) {
          const adjCurrent =
            idx === selfIndex && selfCurrentTag && tag === selfCurrentTag
              ? Math.max(0, stat.currentCount - 1)
              : stat.currentCount;
          const adjWeighted = adjCurrent + stat.otherCount * 0.7;
          if (adjWeighted > 0) {
            corpusProbs.set(tag, adjWeighted / weightedCorpusTotal);
          }
        }
      } else {
        corpusCounts = null;
      }
    }

    const hasLex = Boolean(lexSet && lexSet.size > 0);
    const hasCorpus = rawCorpusTotal > 0;

    // Täckström et al. (2013) Type Constraint set T(x_t):
    // Enabled when `x_t` is in the curated Lexicon OR attested >= 2 times in corpus
    let allowedTags = null;
    if (
      useTypeConstraints &&
      (hasLex || rawCorpusTotal >= TYPE_CONSTRAINT_MIN_CORPUS_COUNT)
    ) {
      allowedTags = new Set();
      if (hasLex) {
        for (const t of lexSet) allowedTags.add(t);
      }
      if (corpusCounts) {
        for (const t of corpusCounts.keys()) allowedTags.add(t);
      }
    }

    // SymSpell distance-1 neighbor distribution for unknown words
    let fuzzyProbs = null;
    let fuzzyMatchByTag = null;
    if (
      !hasLex &&
      !hasCorpus &&
      useFuzzy &&
      normWord.length >= MIN_FUZZY_WORD_LEN
    ) {
      const neighbors = findSymSpellDistanceOne(index.symSpell, normWord);
      if (neighbors.length > 0) {
        const fWeights = new Map();
        const bestNbWeight = new Map();
        fuzzyMatchByTag = new Map();
        let fSum = 0;

        for (const nb of neighbors) {
          const nbStats = index.wordTagStats.get(nb);
          if (nbStats) {
            for (const [tag, stat] of nbStats.entries()) {
              const w = stat.currentCount + stat.otherCount * 0.7;
              if (w <= 0) continue;
              fWeights.set(tag, (fWeights.get(tag) || 0) + w);
              fSum += w;
              if (w > (bestNbWeight.get(tag) || -1)) {
                bestNbWeight.set(tag, w);
                fuzzyMatchByTag.set(tag, nb);
              }
            }
          }
          const nbLex = index.lexiconWordTags.get(nb);
          if (nbLex) {
            for (const tag of nbLex) {
              const w = 1.0;
              fWeights.set(tag, (fWeights.get(tag) || 0) + w);
              fSum += w;
              if (w > (bestNbWeight.get(tag) || -1)) {
                bestNbWeight.set(tag, w);
                fuzzyMatchByTag.set(tag, nb);
              }
            }
          }
        }

        if (fSum > 0) {
          fuzzyProbs = new Map();
          for (const [tag, w] of fWeights.entries()) {
            fuzzyProbs.set(tag, w / fSum);
          }
        } else {
          fuzzyMatchByTag = null;
        }
      }
    }

    let primarySource = 'context';
    if (hasCorpus) primarySource = 'exact';
    else if (hasLex) primarySource = 'lexicon';
    else if (fuzzyProbs) primarySource = 'fuzzy';

    return {
      normWord,
      allowedTags,
      lexiconTags: lexSet,
      corpusProbs,
      corpusCounts,
      corpusTotal: rawCorpusTotal,
      fuzzyProbs,
      fuzzyMatchByTag,
      primarySource,
    };
  });
}

/**
 * Runs exact probabilistic sequence inference across a segment:
 *  - Uses Type-Constrained Linear-Chain CRF when `compiledCrf` is provided.
 *  - Otherwise runs exact Forward-Backward & Viterbi on a Dirichlet-smoothed
 *    First-Order HMM built from `index`.
 *
 * Every output confidence and marginal is a true probability P(y_t = k | x) in [0, 1].
 */
export function inferSegmentTagPosteriors({
  index,
  compiledCrf = null,
  rawWords = [],
  clampedTags = null,
  segmentText = '',
  splitters = ' ',
  useContext = true,
  useFuzzy = true,
  useTypeConstraints = true,
  selfIndex = -1,
  selfCurrentTag = '',
}) {
  const N = Array.isArray(rawWords) ? rawWords.length : 0;
  if (N === 0) {
    return {
      predictedTags: [],
      confidences: [],
      marginals: [],
      evidence: [],
    };
  }

  const evidence = index
    ? buildExternalTokenEvidence(index, rawWords, {
        useFuzzy,
        useTypeConstraints,
        selfIndex,
        selfCurrentTag,
      })
    : new Array(N).fill(null);

  // Branch 1: Trained Linear-Chain CRF with Type Constraints + Coupled Lexicon/Corpus/Fuzzy features
  if (compiledCrf) {
    const pred = predictCrfSequence(compiledCrf, rawWords, clampedTags, {
      segmentText,
      splitters,
      externalTokenEvidence: index ? evidence : null,
    });
    return { ...pred, evidence };
  }

  // Branch 2: Dirichlet-smoothed First-Order HMM via exact Forward-Backward & Viterbi
  const tagSet = new Set(index?.allKnownTags || []);
  if (Array.isArray(clampedTags)) {
    for (const ct of clampedTags) {
      if (ct && String(ct).trim()) tagSet.add(String(ct).trim());
    }
  }
  const tags = Array.from(tagSet);
  const K = tags.length;
  if (K === 0) {
    return {
      predictedTags: new Array(N).fill(''),
      confidences: new Array(N).fill(0),
      marginals: new Array(N).fill([]),
      evidence,
    };
  }

  const tagToIdx = new Map();
  for (let k = 0; k < K; k++) tagToIdx.set(tags[k], k);

  // Smoothed unigram prior P_0(k)
  const prior = new Float64Array(K);
  const totalObs = index?.totalTagOccurrences || 0;
  const alpha0 = 1.0;
  for (let k = 0; k < K; k++) {
    const c = index?.tagCounts.get(tags[k]) || 0;
    prior[k] = (c + alpha0) / (totalObs + K * alpha0);
  }

  // Smoothed transition log-probabilities log P(y_t = k | y_{t-1} = j)
  const dirichletMass = 2.0;
  const trans = new Float64Array(K * K);
  const bos = new Float64Array(K);
  const eos = new Float64Array(K);

  if (useContext && totalObs > 0) {
    let bosSum = 0;
    let eosSum = 0;
    for (let k = 0; k < K; k++) {
      bosSum += index.bosTagCounts.get(tags[k]) || 0;
      eosSum += index.eosTagCounts.get(tags[k]) || 0;
    }
    for (let k = 0; k < K; k++) {
      const bc = index.bosTagCounts.get(tags[k]) || 0;
      bos[k] = Math.log((bc + dirichletMass * prior[k]) / (bosSum + dirichletMass));
      const ec = index.eosTagCounts.get(tags[k]) || 0;
      eos[k] = Math.log(
        (ec + dirichletMass * prior[k]) / (eosSum + dirichletMass),
      ) * 0.35;
    }
    for (let j = 0; j < K; j++) {
      const nextMap = index.prevTagCounts.get(tags[j]);
      let rowTotal = 0;
      if (nextMap) {
        for (const v of nextMap.values()) rowTotal += v;
      }
      for (let k = 0; k < K; k++) {
        const c = nextMap?.get(tags[k]) || 0;
        trans[j * K + k] = Math.log(
          (c + dirichletMass * prior[k]) / (rowTotal + dirichletMass),
        );
      }
    }
  } else {
    // Context disabled or zero corpus history -> uniform prior transitions
    for (let k = 0; k < K; k++) {
      bos[k] = Math.log(prior[k]);
    }
    for (let j = 0; j < K; j++) {
      for (let k = 0; k < K; k++) {
        trans[j * K + k] = Math.log(prior[k]);
      }
    }
  }

  // Scaled emission log-likelihoods: log(P(y_t = k | x_t) / P_0(k))
  const emit = new Float64Array(N * K);
  const allowedMasks = new Array(N).fill(null);

  for (let t = 0; t < N; t++) {
    const off = t * K;
    if (t === 0) {
      for (let k = 0; k < K; k++) emit[off + k] += bos[k];
    }
    if (t === N - 1) {
      for (let k = 0; k < K; k++) emit[off + k] += eos[k];
    }

    const ev = evidence[t];
    if (!ev) continue;

    if (ev.allowedTags && ev.allowedTags.size > 0) {
      const mask = new Uint8Array(K);
      let any = false;
      for (const at of ev.allowedTags) {
        const idx = tagToIdx.get(at);
        if (idx !== undefined) {
          mask[idx] = 1;
          any = true;
        }
      }
      if (any) allowedMasks[t] = mask;
    }

    const hasLex = Boolean(ev.lexiconTags && ev.lexiconTags.size > 0);
    const hasCorp = Boolean(ev.corpusProbs && ev.corpusProbs.size > 0);

    if (hasLex || hasCorp) {
      // Combine corpus empirical counts with a unit pseudo-count per attested Lexicon sense
      const pseudoCounts = new Float64Array(K);
      let sum = 0;
      if (ev.corpusCounts) {
        for (const [tag, cnt] of ev.corpusCounts.entries()) {
          const idx = tagToIdx.get(tag);
          if (idx !== undefined) {
            pseudoCounts[idx] += cnt;
            sum += cnt;
          }
        }
      }
      if (hasLex) {
        for (const tag of ev.lexiconTags) {
          const idx = tagToIdx.get(tag);
          if (idx !== undefined) {
            pseudoCounts[idx] += 1.0;
            sum += 1.0;
          }
        }
      }

      // If not hard-type-constrained (e.g. single corpus occurrence), smooth lightly with prior
      const smooth = allowedMasks[t] ? 0 : 0.25;
      const denom = sum + smooth;
      for (let k = 0; k < K; k++) {
        if (allowedMasks[t] && allowedMasks[t][k] === 0) continue;
        const pGivenWord = (pseudoCounts[k] + smooth * prior[k]) / denom;
        emit[off + k] += Math.log(Math.max(1e-9, pGivenWord) / prior[k]);
      }
    } else if (ev.fuzzyProbs) {
      // Noisy-channel single-edit mixture: (1 - eps) * P_fuzzy(k | x_t) + eps * P_0(k)
      const eps = 0.18;
      for (let k = 0; k < K; k++) {
        const pf = ev.fuzzyProbs.get(tags[k]) || 0;
        const pObs = (1 - eps) * pf + eps * prior[k];
        emit[off + k] += Math.log(Math.max(1e-9, pObs) / prior[k]);
      }
    }
    // Otherwise (completely unseen word with no fuzzy match): log(P_0(k)/P_0(k)) = 0,
    // so Forward-Backward naturally yields the pure HMM transition posterior P(y_t | y_{-t})!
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

  return { predictedTags, confidences, marginals, evidence };
}

/**
 * Formats ranked interactive suggestions for token `wordIndex` in `rawWords`
 * from unified posterior marginals P(y_t = k | x, y_{-t}).
 */
export function getRankedTagSuggestionsForSegment({
  index,
  compiledCrf = null,
  rawWords = [],
  annotations = [],
  wordIndex = 0,
  segmentText = '',
  splitters = ' ',
  query = '',
  limit = 16,
  useContext = true,
  useFuzzy = true,
}) {
  if (!index || wordIndex < 0 || wordIndex >= rawWords.length) return [];

  const currentTag = annotations[wordIndex]
    ? String(annotations[wordIndex]).trim()
    : '';
  // Clamp all OTHER already-tagged tokens in the segment as token-level evidence
  const clamped = annotations.map((a, idx) =>
    idx === wordIndex ? '' : a ? String(a).trim() : '',
  );

  // Check whether any active evidence source (CRF, corpus counts, or Active Lexicon) is present.
  // When all ranking sources are disabled (or the corpus/lexicon is empty), keep prob = 0 and
  // preserve the sub-tier's configured Allowed Tags order instead of uniform 1/K probabilities.
  const hasAnyModelEvidence = Boolean(
    compiledCrf ||
      index.totalTagOccurrences > 0 ||
      index.lexiconWordTags.size > 0,
  );

  const allowedOrderMap = new Map();
  index.allowedTags.forEach((item, idx) => {
    allowedOrderMap.set(item.value, idx);
  });

  const q = String(query || '').trim().toLowerCase();
  const res = hasAnyModelEvidence
    ? inferSegmentTagPosteriors({
        index,
        compiledCrf,
        rawWords,
        clampedTags: clamped,
        segmentText,
        splitters,
        useContext,
        useFuzzy,
        useTypeConstraints: !q,
        selfIndex: wordIndex,
        selfCurrentTag: currentTag,
      })
    : { marginals: [], evidence: [] };

  const tokenMarg = res.marginals[wordIndex] || [];
  const ev = res.evidence[wordIndex] || {};
  const probMap = new Map();
  for (const m of tokenMarg) probMap.set(m.tag, m.prob);

  // Ensure all configured Allowed Tags remain available to filter/select even if pruned to 0%
  const allCandidateTags = new Set(probMap.keys());
  for (const item of index.allowedTags) {
    allCandidateTags.add(item.value);
  }

  let candidates = [];
  for (const tagVal of allCandidateTags) {
    const prob = hasAnyModelEvidence ? probMap.get(tagVal) || 0 : 0;
    const allowedEntry = index.allowedTagsByLower.get(tagVal.toLowerCase());
    const count = ev.corpusCounts?.get(tagVal) || 0;
    const inLexicon = Boolean(ev.lexiconTags?.has(tagVal));
    const fuzzyMatch = ev.fuzzyMatchByTag?.get(tagVal) || null;

    let source = 'allowed';
    if (count > 0) source = 'exact';
    else if (inLexicon) source = 'lexicon';
    else if (fuzzyMatch) source = 'fuzzy';
    else if (compiledCrf && prob >= 0.02) source = 'crf';
    else if (hasAnyModelEvidence && prob >= 0.01) source = 'context';

    candidates.push({
      value: tagVal,
      label: allowedEntry?.label || '',
      prob,
      score: prob,
      count,
      inLexicon,
      fuzzyMatch,
      source,
    });
  }

  // Preserve fixed configured item order (never reorder Allowed Tags by probability)
  const compareFixedOrder = (a, b) => {
    const oa = allowedOrderMap.get(a.value);
    const ob = allowedOrderMap.get(b.value);
    if (oa !== undefined && ob !== undefined) return oa - ob;
    if (oa !== undefined) return -1;
    if (ob !== undefined) return 1;
    return a.value.localeCompare(b.value);
  };

  if (q) {
    candidates = candidates.filter((c) => {
      const lower = c.value.toLowerCase();
      if (lower === q) return false;
      if (lower.includes(q)) return true;
      if (c.label && c.label.toLowerCase().includes(q)) return true;
      return false;
    });
  }

  candidates.sort(compareFixedOrder);

  const effectiveLimit = Math.max(limit, index.allowedTags.length);
  return candidates.slice(0, effectiveLimit);
}
