/**
 * Fast SymSpell 1-Delete Index for O(L) Damerau-Levenshtein Distance-1 Lookup.
 * Extracted into a zero-dependency leaf module so both `crfTagger.js` and
 * `tagSuggestions.js` share it without circular imports.
 */

export const MIN_FUZZY_WORD_LEN = 3;

/**
 * Checks whether two strings are within Damerau-Levenshtein distance 1
 * (1 insertion, 1 deletion, 1 substitution, or 1 adjacent character transposition)
 * in O(L) time with zero heap allocations.
 */
export function isDamerauDistanceOne(a, b) {
  if (a === b) return false;
  const la = a.length;
  const lb = b.length;
  const diff = la - lb;
  if (diff > 1 || diff < -1) return false;

  if (diff === 0) {
    let firstDiff = -1;
    let diffs = 0;
    for (let i = 0; i < la; i++) {
      if (a[i] !== b[i]) {
        diffs++;
        if (diffs === 1) {
          firstDiff = i;
        } else if (diffs === 2) {
          if (
            i === firstDiff + 1 &&
            a[firstDiff] === b[i] &&
            a[i] === b[firstDiff]
          ) {
            continue;
          }
          return false;
        } else {
          return false;
        }
      }
    }
    return diffs === 1 || diffs === 2;
  }

  const shorter = la < lb ? a : b;
  const longer = la < lb ? b : a;
  let i = 0;
  let j = 0;
  let skipped = false;
  while (i < shorter.length && j < longer.length) {
    if (shorter[i] === longer[j]) {
      i++;
      j++;
    } else {
      if (skipped) return false;
      skipped = true;
      j++;
    }
  }
  return true;
}

/**
 * Builds a SymSpell 1-delete index over normalized vocabulary words (length >= 3).
 */
export function buildSymSpellIndex(words) {
  const vocab = new Set();
  const deleteMap = new Map();

  for (const w of words) {
    if (!w || w.length < MIN_FUZZY_WORD_LEN) continue;
    if (vocab.has(w)) continue;
    vocab.add(w);

    for (let i = 0; i < w.length; i++) {
      const del = w.slice(0, i) + w.slice(i + 1);
      let bucket = deleteMap.get(del);
      if (!bucket) {
        bucket = [];
        deleteMap.set(del, bucket);
      }
      bucket.push(w);
    }
  }

  return { vocab, deleteMap };
}

/**
 * Finds all vocabulary words at Damerau-Levenshtein distance 1 from `query`.
 */
export function findSymSpellDistanceOne(symSpell, query) {
  if (!symSpell || !query || query.length < MIN_FUZZY_WORD_LEN) return [];

  const { vocab, deleteMap } = symSpell;
  const results = new Set();

  // 1. Insertions from query (candidate.length === query.length + 1)
  const longerCandidates = deleteMap.get(query);
  if (longerCandidates) {
    for (const cand of longerCandidates) {
      if (cand !== query) results.add(cand);
    }
  }

  // 2. Deletions & Substitutions via 1-deletes of query
  for (let i = 0; i < query.length; i++) {
    const del = query.slice(0, i) + query.slice(i + 1);
    if (del.length >= MIN_FUZZY_WORD_LEN && vocab.has(del)) {
      results.add(del);
    }
    const sameDelCandidates = deleteMap.get(del);
    if (sameDelCandidates) {
      for (const cand of sameDelCandidates) {
        if (cand !== query && cand.length === query.length && !results.has(cand)) {
          if (isDamerauDistanceOne(query, cand)) {
            results.add(cand);
          }
        }
      }
    }
  }

  // 3. Adjacent character transpositions
  for (let i = 0; i < query.length - 1; i++) {
    if (query[i] === query[i + 1]) continue;
    const swapped =
      query.slice(0, i) + query[i + 1] + query[i] + query.slice(i + 2);
    if (vocab.has(swapped)) {
      results.add(swapped);
    }
  }

  return Array.from(results);
}
