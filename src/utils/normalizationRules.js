/**
 * Utilities for loading and applying Find & Replace normalization rules (.tsv / .txt).
 */

/**
 * Escapes special regular expression characters in a literal string.
 *
 * @param {string} str
 * @returns {string}
 */
export function escapeRegex(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Parses a TSV or TXT file content into regex replacement rules.
 * Format per line:
 * `find_pattern \t replace_with`
 * or
 * `find_pattern` (replaces with empty string "")
 *
 * @param {string} text - Raw string content of the rules file
 * @returns {Array<{ pattern: RegExp, rawPattern: string, replacement: string }>}
 */
export function parseNormalizationRules(text) {
  const rules = [];
  if (!text || typeof text !== 'string') return rules;

  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;

    const parts = lines[i].split('\t');
    const findWhat = parts[0]?.trim();
    if (!findWhat) continue;

    // Skip header line if present
    if (
      i === 0 &&
      (findWhat.toLowerCase() === 'find' ||
        findWhat.toLowerCase() === 'pattern' ||
        findWhat.toLowerCase() === 'find string' ||
        findWhat.toLowerCase() === 'find_pattern')
    ) {
      continue;
    }

    const replaceWith = parts.length >= 2 ? parts[1] : '';
    let isRegex = false;
    if (parts.length >= 3) {
      const val = parts[2]?.trim().toLowerCase();
      isRegex = val === 'true' || val === '1' || val === 'regex' || val === 'yes';
    } else {
      // Default: if pattern looks like regex or exact text, allow regex unless specified
      isRegex = true;
    }

    try {
      const rawPattern = isRegex
        ? findWhat
        : findWhat.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(rawPattern, 'g');
      rules.push({ pattern: regex, rawPattern, replacement: replaceWith, isRegex });
    } catch (err) {
      console.warn(`[Normalization] Invalid pattern on line ${i + 1}: "${findWhat}"`, err);
    }
  }

  return rules;
}

/**
 * Applies a list of replacement rules to a text string.
 *
 * @param {string} text
 * @param {Array<{ pattern: RegExp, replacement: string }>} rules
 * @returns {string} Normalized text
 */
export function applyNormalizationRules(text, rules) {
  if (!text || !rules || rules.length === 0) return text || '';
  let result = text;
  for (const rule of rules) {
    result = result.replace(rule.pattern, rule.replacement);
  }
  return result;
}

/**
 * Pre-compiles UI replacement rules once per rule edit instead of per annotation.
 *
 * @param {Array<{ id: string, find: string, replace?: string, enabled?: boolean, isRegex?: boolean }>} rules
 * @returns {Array<{ id: string, index: number, find: string, replacement: string, enabled: boolean, isRegex: boolean, pattern: RegExp|null, invalidRegex: boolean }>}
 */
export function compileReplacementRules(rules) {
  if (!Array.isArray(rules) || rules.length === 0) return [];
  return rules.map((r, index) => {
    const find = r.find ?? '';
    const replacement = r.replace ?? '';
    const enabled = Boolean(r.enabled);
    const isRegex = Boolean(r.isRegex);

    if (!find) {
      return {
        id: r.id,
        index,
        find,
        replacement,
        enabled,
        isRegex,
        pattern: null,
        invalidRegex: false,
      };
    }

    try {
      const rawPattern = isRegex ? find : escapeRegex(find);
      const pattern = new RegExp(rawPattern, 'g');
      return {
        id: r.id,
        index,
        find,
        replacement,
        enabled,
        isRegex,
        pattern,
        invalidRegex: false,
      };
    } catch {
      return {
        id: r.id,
        index,
        find,
        replacement,
        enabled,
        isRegex,
        pattern: null,
        invalidRegex: true,
      };
    }
  });
}

/**
 * Flattens non-empty annotations from all currently selected tiers across paired files.
 *
 * @param {Array<Object>} pairedFiles
 * @param {Record<string, Record<string, boolean>>} tierSelections
 * @returns {Array<{ text: string, tierId: string, fileName: string }>}
 */
export function collectSelectedAnnotations(pairedFiles, tierSelections) {
  const list = [];
  if (!Array.isArray(pairedFiles) || !tierSelections) return list;

  for (const pair of pairedFiles) {
    const fileName = pair?.eafFile?.name;
    if (!fileName) continue;
    const fileTiers = tierSelections[fileName];
    const tiers = pair?.parsedEaf?.tiers;
    if (!fileTiers || !Array.isArray(tiers)) continue;

    for (const tier of tiers) {
      if (!fileTiers[tier.tierId]) continue;
      const tierId = tier.tierId;
      const annotations = tier.annotations;
      if (!Array.isArray(annotations)) continue;

      for (let i = 0; i < annotations.length; i++) {
        const text = annotations[i]?.text;
        if (text) {
          list.push({ text, tierId, fileName });
        }
      }
    }
  }
  return list;
}

/**
 * Counts non-overlapping occurrences of a non-empty literal substring without regex overhead.
 *
 * @param {string} text
 * @param {string} sub
 * @returns {number}
 */
function countExactOccurrences(text, sub) {
  const step = sub.length;
  if (step === 0) return 0;
  let idx = text.indexOf(sub);
  if (idx === -1) return 0;
  let count = 0;
  while (idx !== -1) {
    count++;
    idx = text.indexOf(sub, idx + step);
  }
  return count;
}

/**
 * Evaluates the ordered rule pipeline in a single O(R * N) pass over annotations,
 * computing per-rule occurrence counts, matching annotation counts, and total active matches.
 * Disabled rules are still counted at their pipeline position without mutating text for later rules.
 *
 * @param {Array<{ text: string }>} annotations
 * @param {ReturnType<typeof compileReplacementRules>} compiledRules
 * @returns {{ matchCounts: Map<string, number>, sampleCounts: Map<string, number>, totalActiveMatches: number }}
 */
export function computeRuleMatchStats(annotations, compiledRules) {
  const numRules = compiledRules.length;
  const matchCounts = new Map();
  const sampleCounts = new Map();

  for (let r = 0; r < numRules; r++) {
    matchCounts.set(compiledRules[r].id, 0);
    sampleCounts.set(compiledRules[r].id, 0);
  }

  if (numRules === 0 || annotations.length === 0) {
    return { matchCounts, sampleCounts, totalActiveMatches: 0 };
  }

  const countsArr = new Int32Array(numRules);
  const samplesArr = new Int32Array(numRules);

  for (let i = 0; i < annotations.length; i++) {
    let text = annotations[i].text;
    for (let r = 0; r < numRules; r++) {
      const rule = compiledRules[r];
      if (!rule.pattern) continue;

      let hits = 0;
      if (!rule.isRegex) {
        hits = countExactOccurrences(text, rule.find);
      } else {
        rule.pattern.lastIndex = 0;
        const matches = text.match(rule.pattern);
        if (matches) hits = matches.length;
      }

      if (hits > 0) {
        countsArr[r] += hits;
        samplesArr[r] += 1;
        if (rule.enabled) {
          rule.pattern.lastIndex = 0;
          text = text.replace(rule.pattern, rule.replacement);
        }
      }
    }
  }

  let totalActiveMatches = 0;
  for (let r = 0; r < numRules; r++) {
    const rule = compiledRules[r];
    matchCounts.set(rule.id, countsArr[r]);
    sampleCounts.set(rule.id, samplesArr[r]);
    if (rule.enabled) {
      totalActiveMatches += countsArr[r];
    }
  }

  return { matchCounts, sampleCounts, totalActiveMatches };
}

/**
 * Generates transformation preview samples using pre-compiled rules and early-exit caps.
 *
 * @param {Object} options
 * @param {Array<{ text: string, tierId: string, fileName: string }>} options.annotations
 * @param {ReturnType<typeof compileReplacementRules>} options.compiledRules
 * @param {string|null} [options.selectedRuleId=null]
 * @param {boolean} [options.lowercaseTranscripts=false]
 * @param {number} [options.maxGeneralSamples=6]
 * @param {number} [options.maxRuleSamples=50]
 * @returns {Array<{ original: string, cleaned: string, tierId: string, fileName: string }>}
 */
export function buildRulePreviewSamples({
  annotations,
  compiledRules,
  selectedRuleId = null,
  lowercaseTranscripts = false,
  maxGeneralSamples = 6,
  maxRuleSamples = 50,
}) {
  if (!annotations.length || !compiledRules.length) return [];

  if (selectedRuleId) {
    const targetIdx = compiledRules.findIndex((r) => r.id === selectedRuleId);
    if (targetIdx === -1) return [];
    const targetRule = compiledRules[targetIdx];
    if (!targetRule.pattern || maxRuleSamples <= 0) return [];

    const precedingEnabled = [];
    for (let r = 0; r < targetIdx; r++) {
      const rule = compiledRules[r];
      if (rule.enabled && rule.pattern) {
        precedingEnabled.push(rule);
      }
    }

    const samples = [];
    for (let i = 0; i < annotations.length; i++) {
      const ann = annotations[i];
      let textBefore = ann.text;

      for (let r = 0; r < precedingEnabled.length; r++) {
        const rule = precedingEnabled[r];
        if (!rule.isRegex) {
          if (textBefore.indexOf(rule.find) !== -1) {
            rule.pattern.lastIndex = 0;
            textBefore = textBefore.replace(rule.pattern, rule.replacement);
          }
        } else {
          rule.pattern.lastIndex = 0;
          textBefore = textBefore.replace(rule.pattern, rule.replacement);
        }
      }

      let matched = false;
      if (!targetRule.isRegex) {
        matched = textBefore.indexOf(targetRule.find) !== -1;
      } else {
        targetRule.pattern.lastIndex = 0;
        matched = targetRule.pattern.test(textBefore);
      }

      if (matched) {
        targetRule.pattern.lastIndex = 0;
        let cleaned = textBefore.replace(
          targetRule.pattern,
          targetRule.replacement,
        );
        if (lowercaseTranscripts) {
          cleaned = cleaned.toLowerCase();
        }
        samples.push({
          original: textBefore,
          cleaned: cleaned.trim(),
          tierId: ann.tierId,
          fileName: ann.fileName,
        });
        if (samples.length >= maxRuleSamples) break;
      }
    }
    return samples;
  }

  const activeCompiled = compiledRules.filter((r) => r.enabled && r.pattern);
  if (activeCompiled.length === 0 || maxGeneralSamples <= 0) return [];

  const samples = [];
  for (let i = 0; i < annotations.length; i++) {
    const ann = annotations[i];
    let cleaned = ann.text;
    let changed = false;

    for (let r = 0; r < activeCompiled.length; r++) {
      const rule = activeCompiled[r];
      let matched = false;
      if (!rule.isRegex) {
        matched = cleaned.indexOf(rule.find) !== -1;
      } else {
        rule.pattern.lastIndex = 0;
        matched = rule.pattern.test(cleaned);
      }

      if (matched) {
        rule.pattern.lastIndex = 0;
        cleaned = cleaned.replace(rule.pattern, rule.replacement);
        changed = true;
      }
    }

    if (lowercaseTranscripts) {
      const lower = cleaned.toLowerCase();
      if (lower !== cleaned) {
        cleaned = lower;
        changed = true;
      }
    }

    if (changed && cleaned !== ann.text) {
      samples.push({
        original: ann.text,
        cleaned: cleaned.trim(),
        tierId: ann.tierId,
        fileName: ann.fileName,
      });
      if (samples.length >= maxGeneralSamples) break;
    }
  }

  return samples;
}

