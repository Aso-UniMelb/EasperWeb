/**
 * Auto-Tagging Utilities for Word/Morpheme-level Sub-Tiers.
 *
 * Automatically inspects words across all segments in a specified word-level sub-tier
 * and looks up corresponding values (e.g. POS tags, Glosses, Meanings) from an active
 * lexicon's mapped field.
 */

import { tokenizeWords, getWordAnnotations } from './subTiers.js';
import { getEntryFieldValue } from './lexiconTsv.js';
import {
  buildTagSuggestionIndex,
  inferSegmentTagPosteriors,
} from './tagSuggestions.js';
import { compileCrfModel } from './crfTagger.js';

/**
 * Resolves a field within a lexicon matching a target identifier (by field ID or field name).
 * Matching by name is case-insensitive.
 *
 * @param {Object} lexicon
 * @param {string} fieldNameOrId
 * @returns {Object|null}
 */
export function resolveLexiconField(lexicon, fieldNameOrId) {
  if (!lexicon || !Array.isArray(lexicon.fields) || !fieldNameOrId) return null;
  const target = String(fieldNameOrId).trim().toLowerCase();
  if (!target) return null;

  // 1. Exact ID match
  const byId = lexicon.fields.find((f) => f.id === fieldNameOrId);
  if (byId) return byId;

  // 2. Case-insensitive Name match
  const byName = lexicon.fields.find(
    (f) => (f.name || '').trim().toLowerCase() === target,
  );
  if (byName) return byName;

  return null;
}

/**
 * Finds the mandatory Headword field in a lexicon, with fallback to the first field.
 *
 * @param {Object} lexicon
 * @returns {Object|null}
 */
export function getLexiconHeadwordField(lexicon) {
  if (!lexicon || !Array.isArray(lexicon.fields) || lexicon.fields.length === 0) {
    return null;
  }
  const hw = lexicon.fields.find(
    (f) => (f.name || '').trim().toLowerCase() === 'headword',
  );
  return hw || lexicon.fields[0];
}

/**
 * Cleans surrounding punctuation from a tokenized word for lexical lookup,
 * preserving internal hyphens, underscores, or letters.
 *
 * @param {string} word
 * @returns {string}
 */
export function cleanWordForLookup(word) {
  if (!word) return '';
  const trimmed = String(word).trim();
  // Strip non-letter/non-number punctuation from start and end
  return trimmed.replace(/^[^\p{L}\p{N}_\-]+|[^\p{L}\p{N}_\-]+$/gu, '');
}

/**
 * Builds lookup maps from headwords to field values for rapid O(1) tagging across many segments.
 *
 * @param {Object} lexicon
 * @param {Object} targetField
 * @returns {{ exactMap: Map<string, string>, lowerMap: Map<string, string> }}
 */
export function buildLexiconLookupMap(lexicon, targetField) {
  const exactMap = new Map();
  const lowerMap = new Map();

  if (!lexicon || !Array.isArray(lexicon.entries) || !targetField) {
    return { exactMap, lowerMap };
  }

  const headwordField = getLexiconHeadwordField(lexicon);
  if (!headwordField) {
    return { exactMap, lowerMap };
  }

  for (const entry of lexicon.entries) {
    const hw = getEntryFieldValue(entry, headwordField).trim();
    const val = getEntryFieldValue(entry, targetField).trim();
    if (!hw || !val) continue;

    if (!exactMap.has(hw)) {
      exactMap.set(hw, val);
    }
    const hwLower = hw.toLowerCase();
    if (!lowerMap.has(hwLower)) {
      lowerMap.set(hwLower, val);
    }
  }

  return { exactMap, lowerMap };
}

/**
 * Looks up a tag for a word from indexed lexicon lookup maps.
 *
 * @param {string} word
 * @param {Map<string, string>} exactMap
 * @param {Map<string, string>} lowerMap
 * @param {Object} [options]
 * @param {boolean} [options.caseInsensitive=true]
 * @param {boolean} [options.stripPunctuation=true]
 * @returns {string|null}
 */
export function lookupWordTag(
  word,
  exactMap,
  lowerMap,
  { caseInsensitive = true, stripPunctuation = true } = {},
) {
  if (!word) return null;
  const raw = String(word).trim();
  if (!raw) return null;

  // 1. Direct exact match
  if (exactMap.has(raw)) {
    return exactMap.get(raw);
  }

  // 2. Cleaned exact match (e.g. without trailing commas or periods)
  const cleaned = stripPunctuation ? cleanWordForLookup(raw) : raw;
  if (cleaned && cleaned !== raw && exactMap.has(cleaned)) {
    return exactMap.get(cleaned);
  }

  // 3. Case-insensitive match
  if (caseInsensitive) {
    const rawLower = raw.toLowerCase();
    if (lowerMap.has(rawLower)) {
      return lowerMap.get(rawLower);
    }
    if (cleaned) {
      const cleanedLower = cleaned.toLowerCase();
      if (lowerMap.has(cleanedLower)) {
        return lowerMap.get(cleanedLower);
      }
    }
  }

  return null;
}

/**
 * Automatically tags words across all segments for a specific sub-tier using the given lexicon.
 *
 * @param {Object} params
 * @param {Array<Object>} params.segments - Current segments array
 * @param {Object} params.tier - Target word-level sub-tier { id, name, type, splitters, lexiconField }
 * @param {Object} params.lexicon - Active lexicon object { id, title, fields, entries }
 * @param {string} [params.targetFieldNameOrId] - Optional field override (defaults to tier.lexiconField)
 * @param {boolean} [params.overwrite=false] - Whether to overwrite existing tags or only fill empty ones
 * @param {boolean} [params.caseInsensitive=true] - Match case-insensitively
 * @param {boolean} [params.stripPunctuation=true] - Strip punctuation from word edges before lookup
 * @returns {{
 *   success: boolean,
 *   error?: string,
 *   targetField?: Object,
 *   updatedSegments: Array<Object>,
 *   stats: {
 *     totalWords: number,
 *     newlyTaggedCount: number,
 *     alreadyTaggedCount: number,
 *     unmatchedCount: number,
 *     modifiedSegmentsCount: number,
 *     totalSegmentsCount: number,
 *   }
 * }}
 */
export function autoTagSegments({
  segments,
  tier,
  lexicon = null,
  targetFieldNameOrId = null,
  overwrite = false,
  caseInsensitive = true,
  stripPunctuation = true,
  includeLexicon = true,
  includeCurrentProject = false,
  includeOtherProjects = false,
  otherProjects = [],
  activeProjectId = null,
  currentSpeakers = [],
  allProjectSegments = null,
  useContext = true,
  useFuzzy = false,
  useContextFallback = false,
  includeCrfModel = false,
  crfModel = null,
  crfMinConfidence = 0.6,
  minConfidence = null,
}) {
  const effectiveMinConfidence =
    typeof minConfidence === 'number' && Number.isFinite(minConfidence)
      ? minConfidence
      : typeof crfMinConfidence === 'number' && Number.isFinite(crfMinConfidence)
        ? crfMinConfidence
        : 0.6;
  const emptyStats = {
    totalWords: 0,
    newlyTaggedCount: 0,
    alreadyTaggedCount: 0,
    unmatchedCount: 0,
    modifiedSegmentsCount: 0,
    totalSegmentsCount: Array.isArray(segments) ? segments.length : 0,
    exactMatchedCount: 0,
    fuzzyMatchedCount: 0,
    contextMatchedCount: 0,
    crfMatchedCount: 0,
    passesCount: 0,
  };

  if (!Array.isArray(segments)) {
    return {
      success: false,
      error: 'Segments must be an array.',
      updatedSegments: [],
      stats: { ...emptyStats, totalSegmentsCount: 0 },
    };
  }

  if (!tier) {
    return {
      success: false,
      error: 'A target sub-tier must be specified.',
      updatedSegments: segments,
      stats: emptyStats,
    };
  }

  if (tier.type !== 'word' && tier.type !== 'morpheme') {
    return {
      success: false,
      error: `Sub-tier "${tier.name || tier.id}" is a sentence-level tier. Auto Tagging only applies to word/morpheme-level sub-tiers.`,
      updatedSegments: segments,
      stats: emptyStats,
    };
  }

  const useLex = Boolean(includeLexicon && lexicon);
  const compiledCrf =
    includeCrfModel && crfModel
      ? crfModel.K
        ? crfModel
        : compileCrfModel(crfModel)
      : null;
  const useCrf = Boolean(compiledCrf);

  if (!useLex && !includeCurrentProject && !includeOtherProjects && !useCrf) {
    return {
      success: false,
      error:
        'Select at least one tag source (CRF Tagger Model, Active Lexicon, Current Project, or Other Saved Projects).',
      updatedSegments: segments,
      stats: emptyStats,
    };
  }

  let targetField = null;
  if (useLex) {
    const fieldKey = targetFieldNameOrId || tier.lexiconField || tier.name;
    if (!fieldKey && !includeCurrentProject && !includeOtherProjects && !useCrf) {
      return {
        success: false,
        error: `Sub-tier "${tier.name || tier.id}" does not have an active lexicon field configured. Specify a field (such as POS or Gloss) in Project Settings or in the Auto Tagging panel.`,
        updatedSegments: segments,
        stats: emptyStats,
      };
    }

    targetField = fieldKey ? resolveLexiconField(lexicon, fieldKey) : null;
    if (!targetField && !includeCurrentProject && !includeOtherProjects && !useCrf) {
      return {
        success: false,
        error: `Field "${fieldKey}" was not found in lexicon "${lexicon.title || lexicon.name || 'Untitled'}".`,
        updatedSegments: segments,
        stats: emptyStats,
      };
    }
  }

  const tierKey = String(tier.id);
  const hasLookupSources = Boolean(
    (useLex && targetField) || includeCurrentProject || includeOtherProjects,
  );

  // Prepare per-segment mutable working state for multi-pass fixed-point convergence
  const MAX_PASSES = 6;
  const segStates = segments.map((seg) => {
    const words = tokenizeWords(seg?.text, tier.splitters);
    const origAnn =
      words.length > 0
        ? getWordAnnotations(seg, tier.id, words.length).map((a) =>
            a != null ? String(a).trim() : '',
          )
        : [];
    const locked = origAnn.map((v) => Boolean(v) && !overwrite);
    // In Overwrite mode, start Pass 1 clean so stale pre-overwrite tags aren't clamped
    const curAnn = overwrite ? new Array(words.length).fill('') : [...origAnn];
    const matchedSource = new Array(words.length).fill(null);
    return {
      seg,
      words,
      origAnn,
      locked,
      curAnn,
      matchedSource,
    };
  });

  const targetStateById = new Map();
  for (const st of segStates) {
    if (st.seg?.id != null) targetStateById.set(st.seg.id, st);
  }

  const buildCurrentCorpusSegments = (passIdx) => {
    const baseList = allProjectSegments || segments;
    return baseList.map((s) => {
      const st = s?.id != null ? targetStateById.get(s.id) : null;
      if (!st) return s;
      // On Pass 0 in Overwrite mode, if Current Project is enabled and no external
      // lexicon/CRF/cross-project source exists, still allow reading origAnn once
      // so Overwrite with Current Project alone doesn't wipe its own memory.
      if (
        passIdx === 0 &&
        overwrite &&
        includeCurrentProject &&
        !(useLex && targetField) &&
        !includeOtherProjects &&
        !useCrf
      ) {
        return s;
      }
      return {
        ...s,
        subTexts: {
          ...(s.subTexts || {}),
          [tierKey]: st.curAnn,
        },
      };
    });
  };

  let cachedIndex = null;
  const seenSnapshots = new Set();
  let passesCount = 0;

  for (let pass = 0; pass < MAX_PASSES; pass++) {
    // Build index on Pass 0, and rebuild on subsequent passes if Current Project is an active source
    if (pass === 0 || includeCurrentProject) {
      cachedIndex = buildTagSuggestionIndex({
        tier,
        currentSegments: buildCurrentCorpusSegments(pass),
        currentSpeakers,
        otherProjects,
        activeProjectId,
        lexicon: useLex && targetField ? lexicon : null,
        lexiconField: targetField ? targetField.id : null,
        includeCurrentProject,
        includeOtherProjects,
        includeLexicon: Boolean(useLex && targetField),
      });
    }

    let changesInPass = 0;

    for (let sIdx = 0; sIdx < segStates.length; sIdx++) {
      const st = segStates[sIdx];
      const { seg, words, locked, curAnn, matchedSource } = st;
      if (words.length === 0) continue;

      // Unified probabilistic sequence inference (Type-Constrained CRF or Dirichlet HMM)
      let segInfer = inferSegmentTagPosteriors({
        index: hasLookupSources ? cachedIndex : null,
        compiledCrf,
        rawWords: words,
        clampedTags: curAnn.some(Boolean) ? curAnn : null,
        segmentText: seg.text || '',
        splitters: tier.splitters,
        useContext,
        useFuzzy,
        useTypeConstraints: true,
      });

      for (let i = 0; i < words.length; i++) {
        if (locked[i]) continue;

        const prevVal = curAnn[i];

        // On Pass > 0 in Fill-Untagged-Only mode, already-filled tags stay anchored
        // (unless Overwrite mode is active, where unlocked slots can refine if context updated)
        if (!overwrite && prevVal) continue;

        let activeInfer = segInfer;

        // If refining an already-filled slot during Overwrite Pass > 0, unclamp position `i`
        // (and subtract its own occurrence from Current Project counts) while keeping `j !== i` clamped
        if (prevVal && pass > 0) {
          const clampedOthers = curAnn.map((v, idx) => (idx === i ? '' : v));
          activeInfer = inferSegmentTagPosteriors({
            index: hasLookupSources ? cachedIndex : null,
            compiledCrf,
            rawWords: words,
            clampedTags: clampedOthers.some(Boolean) ? clampedOthers : null,
            segmentText: seg.text || '',
            splitters: tier.splitters,
            useContext,
            useFuzzy,
            useTypeConstraints: true,
            selfIndex: includeCurrentProject ? i : -1,
            selfCurrentTag: includeCurrentProject ? prevVal : '',
          });
        }

        const predTag = activeInfer.predictedTags?.[i] || '';
        const prob = activeInfer.confidences?.[i] || 0;
        const ev = activeInfer.evidence?.[i] || null;

        let candidateSource = null;
        if (ev && (ev.primarySource === 'exact' || ev.primarySource === 'lexicon')) {
          candidateSource = 'exact';
        } else if (ev && ev.primarySource === 'fuzzy') {
          if (useFuzzy) candidateSource = 'fuzzy';
        } else if (useCrf) {
          candidateSource = 'crf';
        } else if (useContextFallback && useContext) {
          candidateSource = 'context';
        }

        let chosenTag = null;
        let chosenSource = null;
        if (candidateSource && predTag && prob >= effectiveMinConfidence) {
          chosenTag = predTag;
          chosenSource = candidateSource;
        }

        if (chosenTag && chosenTag !== prevVal) {
          curAnn[i] = chosenTag;
          matchedSource[i] = chosenSource;
          changesInPass++;

          // Re-run clamped sequence inference so subsequent tokens in the SAME pass
          // immediately benefit from this newly anchored tag
          if (i < words.length - 1) {
            segInfer = inferSegmentTagPosteriors({
              index: hasLookupSources ? cachedIndex : null,
              compiledCrf,
              rawWords: words,
              clampedTags: curAnn,
              segmentText: seg.text || '',
              splitters: tier.splitters,
              useContext,
              useFuzzy,
              useTypeConstraints: true,
            });
          }
        } else if (chosenTag && chosenTag === prevVal && !matchedSource[i]) {
          matchedSource[i] = chosenSource;
        }
      }
    }

    passesCount = pass + 1;
    if (changesInPass === 0) break;

    // Cycle detection safeguard for Overwrite mode
    const stateSig = segStates.map((st) => st.curAnn.join('\u0001')).join('\u0002');
    if (seenSnapshots.has(stateSig)) break;
    seenSnapshots.add(stateSig);
  }

  // Finalize updatedSegments and compute exact non-duplicated summary stats
  let totalWords = 0;
  let newlyTaggedCount = 0;
  let alreadyTaggedCount = 0;
  let unmatchedCount = 0;
  let modifiedSegmentsCount = 0;
  let exactMatchedCount = 0;
  let fuzzyMatchedCount = 0;
  let contextMatchedCount = 0;
  let crfMatchedCount = 0;

  const updatedSegments = segStates.map((st) => {
    const { seg, words, origAnn, locked, curAnn, matchedSource } = st;
    if (words.length === 0) return seg;

    totalWords += words.length;
    let segChanged = false;

    for (let i = 0; i < words.length; i++) {
      if (curAnn[i] !== origAnn[i]) {
        segChanged = true;
      }
      if (locked[i]) {
        alreadyTaggedCount++;
      } else if (curAnn[i]) {
        newlyTaggedCount++;
        const src = matchedSource[i];
        if (src === 'exact') exactMatchedCount++;
        else if (src === 'fuzzy') fuzzyMatchedCount++;
        else if (src === 'crf') crfMatchedCount++;
        else if (src === 'context') contextMatchedCount++;
      } else {
        unmatchedCount++;
      }
    }

    if (segChanged) {
      modifiedSegmentsCount++;
      return {
        ...seg,
        subTexts: {
          ...(seg.subTexts || {}),
          [tierKey]: curAnn,
        },
      };
    }
    return seg;
  });

  return {
    success: true,
    targetField,
    updatedSegments,
    stats: {
      totalWords,
      newlyTaggedCount,
      alreadyTaggedCount,
      unmatchedCount,
      modifiedSegmentsCount,
      totalSegmentsCount: segments.length,
      exactMatchedCount,
      fuzzyMatchedCount,
      contextMatchedCount,
      crfMatchedCount,
      passesCount,
    },
  };
}

/**
 * Automatically tags words for a single segment.
 *
 * @param {Object} params
 * @returns {{ success: boolean, error?: string, updatedSegment: Object, stats: Object }}
 */
export function autoTagSingleSegment(params) {
  const { segment, ...rest } = params;
  if (!segment) {
    return { success: false, error: 'No segment provided', updatedSegment: null, stats: {} };
  }
  const result = autoTagSegments({
    ...rest,
    segments: [segment],
  });
  return {
    ...result,
    updatedSegment: result.updatedSegments?.[0] || segment,
  };
}

