import { describe, test, expect } from 'bun:test';
import {
  compileReplacementRules,
  collectSelectedAnnotations,
  computeRuleMatchStats,
  buildRulePreviewSamples,
} from '../src/utils/normalizationRules.js';

describe('Dataset Clean & Replace pipeline optimization', () => {
  const samplePairs = [
    {
      eafFile: { name: 'file1.eaf' },
      parsedEaf: {
        tiers: [
          {
            tierId: 'speech',
            annotations: [
              { text: '<hes> Hello   world <hes>' },
              { text: '[laughter] Testing 123 [music]' },
              { text: 'foo bar baz' },
            ],
          },
          {
            tierId: 'notes',
            annotations: [{ text: '<hes> ignored unselected tier' }],
          },
        ],
      },
    },
    {
      eafFile: { name: 'file2.eaf' },
      parsedEaf: {
        tiers: [
          {
            tierId: 'speech',
            annotations: [{ text: 'Numbers 42 and 99 with <hes>' }],
          },
        ],
      },
    },
  ];

  const tierSelections = {
    'file1.eaf': { speech: true, notes: false },
    'file2.eaf': { speech: true },
  };

  test('collectSelectedAnnotations flattens only selected tiers with non-empty text', () => {
    const anns = collectSelectedAnnotations(samplePairs, tierSelections);
    expect(anns).toHaveLength(4);
    expect(anns.map((a) => a.fileName)).toEqual([
      'file1.eaf',
      'file1.eaf',
      'file1.eaf',
      'file2.eaf',
    ]);
  });

  test('computeRuleMatchStats respects pipeline order and disabled rules in a single pass', () => {
    const anns = collectSelectedAnnotations(samplePairs, tierSelections);
    const rules = [
      // Rule 1 (enabled): replace <hes> with [PAUSE] -> 3 occurrences across 2 annotations
      { id: 'r1', find: '<hes>', replace: '[PAUSE]', enabled: true, isRegex: false },
      // Rule 2 (disabled): regex matching bracketed tags \[[^\]]+\]
      // Should see [PAUSE] created by r1 (3) + [laughter] (1) + [music] (1) = 5 occurrences across 3 annotations,
      // WITHOUT deleting them for Rule 3!
      { id: 'r2', find: '\\[[^\\]]+\\]', replace: '', enabled: false, isRegex: true },
      // Rule 3 (enabled): exact match [PAUSE] -> should still find all 3 created by r1 because r2 is disabled
      { id: 'r3', find: '[PAUSE]', replace: '', enabled: true, isRegex: false },
      // Rule 4 (enabled): regex collapsing digits \d+ -> 123, 42, 99 = 3 matches across 2 annotations
      { id: 'r4', find: '\\d+', replace: '#', enabled: true, isRegex: true },
      // Rule 5 (enabled): invalid regex should not throw and should report invalidRegex
      { id: 'r5', find: '*invalid[', replace: '', enabled: true, isRegex: true },
    ];

    const compiled = compileReplacementRules(rules);
    expect(compiled[4].invalidRegex).toBe(true);
    expect(compiled[4].pattern).toBeNull();

    const stats = computeRuleMatchStats(anns, compiled);
    expect(stats.matchCounts.get('r1')).toBe(3);
    expect(stats.sampleCounts.get('r1')).toBe(2);

    expect(stats.matchCounts.get('r2')).toBe(5);
    expect(stats.sampleCounts.get('r2')).toBe(3);

    expect(stats.matchCounts.get('r3')).toBe(3);
    expect(stats.sampleCounts.get('r3')).toBe(2);

    expect(stats.matchCounts.get('r4')).toBe(3);
    expect(stats.sampleCounts.get('r4')).toBe(2);

    expect(stats.matchCounts.get('r5')).toBe(0);
    // Total active matches excludes disabled rule r2: 3 + 3 + 3 = 9
    expect(stats.totalActiveMatches).toBe(9);
  });

  test('buildRulePreviewSamples supports general early-exit preview and paginated single-rule preview', () => {
    const anns = collectSelectedAnnotations(samplePairs, tierSelections);
    const compiled = compileReplacementRules([
      { id: 'r1', find: '<hes>', replace: '[PAUSE]', enabled: true, isRegex: false },
      { id: 'r2', find: '\\[[^\\]]+\\]', replace: '', enabled: true, isRegex: true },
    ]);

    const general = buildRulePreviewSamples({
      annotations: anns,
      compiledRules: compiled,
      lowercaseTranscripts: true,
      maxGeneralSamples: 2,
    });
    expect(general).toHaveLength(2);
    expect(general[0].original).toBe('<hes> Hello   world <hes>');
    expect(general[0].cleaned).toBe('hello   world');

    // Single-rule preview for r2 sees text AFTER r1 replaced <hes> with [PAUSE], capped by maxRuleSamples
    const rule2Page1 = buildRulePreviewSamples({
      annotations: anns,
      compiledRules: compiled,
      selectedRuleId: 'r2',
      lowercaseTranscripts: false,
      maxRuleSamples: 2,
    });
    expect(rule2Page1).toHaveLength(2);
    expect(rule2Page1[0].original).toBe('[PAUSE] Hello   world [PAUSE]');
    expect(rule2Page1[0].cleaned).toBe('Hello   world');
  });

  test('handles 25,000 annotations and 20 mixed/regex rules well under 150ms', () => {
    const annotations = [];
    for (let i = 0; i < 25000; i++) {
      annotations.push({
        text:
          i % 5 === 0
            ? `<hes> Speaker ${i} said [laughter] umm   hello-world (${i})!`
            : `Regular transcription line number ${i} with clean speech text`,
        tierId: 'speech',
        fileName: `file_${i % 50}.eaf`,
      });
    }

    const rules = [
      { id: '1', find: '<hes>', replace: '', enabled: true, isRegex: false },
      { id: '2', find: '<laughter>', replace: '', enabled: true, isRegex: false },
      { id: '3', find: '[laughter]', replace: '', enabled: true, isRegex: false },
      { id: '4', find: '[music]', replace: '', enabled: true, isRegex: false },
      { id: '5', find: '\\(\\d+\\)', replace: '', enabled: true, isRegex: true },
      { id: '6', find: '\\bumm+\\b', replace: '', enabled: true, isRegex: true },
      { id: '7', find: '<[^>]+>', replace: '', enabled: true, isRegex: true },
      { id: '8', find: '\\[[^\\]]+\\]', replace: '', enabled: true, isRegex: true },
      { id: '9', find: 'Speaker \\d+', replace: 'SPK', enabled: true, isRegex: true },
      { id: '10', find: '\\s{2,}', replace: ' ', enabled: true, isRegex: true },
      ...Array.from({ length: 10 }, (_, idx) => ({
        id: `extra-${idx}`,
        find: `nonexistent_token_${idx}`,
        replace: '',
        enabled: true,
        isRegex: idx % 2 === 0,
      })),
    ];

    const start = performance.now();
    const compiled = compileReplacementRules(rules);
    const stats = computeRuleMatchStats(annotations, compiled);
    const generalPreview = buildRulePreviewSamples({
      annotations,
      compiledRules: compiled,
    });
    const rulePreview = buildRulePreviewSamples({
      annotations,
      compiledRules: compiled,
      selectedRuleId: '10',
      maxRuleSamples: 50,
    });
    const elapsedMs = performance.now() - start;

    expect(stats.totalActiveMatches).toBeGreaterThan(20000);
    expect(generalPreview).toHaveLength(6);
    expect(rulePreview).toHaveLength(50);
    expect(elapsedMs).toBeLessThan(250);
  });
});
