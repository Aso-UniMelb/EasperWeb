import { describe, expect, it } from 'bun:test';
import {
  MORFESSOR_FORMAT_ID,
  logFactorial,
  splitGraphemes,
  MorfessorBaselineModel,
  MorphLengthCorpusWeight,
  extractCorpusFromSources,
  trainMorfessorModel,
  serializeMorfessorModel,
  deserializeMorfessorModel,
  parseImportedMorfessorModel,
  segmentWordWithModel,
  segmentUtteranceText,
  segmentSegmentsWithMorfessor,
} from '../src/utils/morfessor.js';
import {
  CategorizedMorph,
  MorphUsageProperties,
  HeuristicPostprocessor,
  MorfessorFlatcatModel,
  estimateAutoPerplexityThreshold,
  serializeFlatcatModel,
  deserializeFlatcatModel,
  trainFlatcatModel,
} from '../src/utils/morfessorFlatcat.js';

describe('Morfessor 2.0 Pure-JS Port', () => {
  describe('Math & Unicode Grapheme Atomization', () => {
    it('computes exact logFactorial for small n and Stirling approximation for large n', () => {
      expect(logFactorial(0)).toBe(0);
      expect(logFactorial(1)).toBe(0);
      expect(logFactorial(5)).toBeCloseTo(Math.log(120), 10);
      expect(logFactorial(10)).toBeCloseTo(Math.log(3628800), 10);

      // Stirling check at n = 25
      const log25 = Math.log(25);
      const expectedStirling =
        25 * log25 - 25 + 0.5 * (log25 + Math.log(2 * Math.PI));
      expect(logFactorial(25)).toBeCloseTo(expectedStirling, 10);
    });

    it('keeps combining diacritics and multi-codepoint graphemes together as single atoms', () => {
      // NFD 'a' + combining acute (\u0301) + 'n' + 'a' + combining tilde (\u0303)
      const wordWithMarks = 'a\u0301na\u0303';
      const atoms = splitGraphemes(wordWithMarks);
      expect(atoms.length).toBe(3);
      expect(atoms[1]).toBe('n');
      // Ensure no atom starts with a bare combining mark
      for (const atom of atoms) {
        expect(/^\p{M}/u.test(atom)).toBe(false);
      }
    });
  });

  describe('Unsupervised MDL Batch Training & Viterbi Segmentation', () => {
    const stems = [
      'walk',
      'talk',
      'jump',
      'play',
      'work',
      'look',
      'call',
      'help',
      'start',
      'paint',
      'count',
      'visit',
    ];
    const suffixes = ['', 's', 'ed', 'ing', 'er', 'ers'];
    const prefixes = ['', 're', 'un'];

    function buildSyntheticCorpus() {
      const pairs = [];
      for (const stem of stems) {
        for (const sfx of suffixes) {
          pairs.push([1, `${stem}${sfx}`]);
        }
        for (const pfx of prefixes) {
          if (pfx) {
            pairs.push([1, `${pfx}${stem}`]);
            pairs.push([1, `${pfx}${stem}ed`]);
            pairs.push([1, `${pfx}${stem}ing`]);
          }
        }
      }
      return pairs;
    }

    it('discovers stems and affixes unsupervised and lowers MDL cost', () => {
      const model = new MorfessorBaselineModel({ corpusWeight: 1.0, seed: 42 });
      const initialCost = model.loadData(buildSyntheticCorpus());
      const { epochs, cost } = model.trainBatch({ maxEpochs: 20 });

      expect(epochs).toBeGreaterThanOrEqual(1);
      expect(cost).toBeLessThan(initialCost);

      // Seen words should split cleanly at productive morpheme boundaries
      expect(model.segment('walking')).toEqual(['walk', 'ing']);
      expect(model.segment('talked')).toEqual(['talk', 'ed']);
      expect(model.segment('replaying')).toEqual(['re', 'play', 'ing']);

      // Unseen OOV combinations of learned morphs should segment via Viterbi
      const oov = model.viterbiSegment('unwalked');
      expect(oov.morphs).toEqual(['un', 'walk', 'ed']);
      expect(Number.isFinite(oov.cost)).toBe(true);

      // N-best Viterbi returns ranked candidates with ascending cost
      const nbest = model.viterbiNBest('reworking', 3);
      expect(nbest.length).toBe(3);
      expect(nbest[0].morphs).toEqual(['re', 'work', 'ing']);
      expect(nbest[0].cost).toBeLessThanOrEqual(nbest[1].cost);
      expect(nbest[1].cost).toBeLessThanOrEqual(nbest[2].cost);

      // Forward log-probability is finite and <= 1-best unsmoothed path cost
      const fwd = model.forwardLogProb('walking');
      expect(Number.isFinite(fwd)).toBe(true);
    });

    it('respects corpusWeight alpha (lower alpha splits more aggressively; higher alpha favors longer morphs)', () => {
      // Include semi-productive / weakly recurring patterns where alpha tips MDL balance
      const data = [
        ...buildSyntheticCorpus(),
        [1, 'mother'],
        [1, 'brother'],
        [1, 'father'],
        [1, 'water'],
        [1, 'winter'],
        [1, 'sister'],
        [1, 'station'],
        [1, 'nation'],
        [1, 'ration'],
        [1, 'caption'],
      ];

      const lowAlphaAggressive = new MorfessorBaselineModel({
        corpusWeight: 0.1,
        seed: 7,
      });
      lowAlphaAggressive.loadData(data);
      lowAlphaAggressive.trainBatch({ maxEpochs: 15 });

      const highAlphaConservative = new MorfessorBaselineModel({
        corpusWeight: 4.0,
        seed: 7,
      });
      highAlphaConservative.loadData(data);
      highAlphaConservative.trainBatch({ maxEpochs: 15 });

      const avgLenLowAlpha =
        MorphLengthCorpusWeight.calcMorphLength(lowAlphaAggressive);
      const avgLenHighAlpha =
        MorphLengthCorpusWeight.calcMorphLength(highAlphaConservative);

      expect(avgLenHighAlpha).toBeGreaterThan(avgLenLowAlpha);
    });

    it('auto-tunes corpus weight via targetMorphLength (MorphLengthCorpusWeight)', async () => {
      const data = [
        ...buildSyntheticCorpus(),
        [1, 'mother'],
        [1, 'brother'],
        [1, 'father'],
        [1, 'station'],
        [1, 'nation'],
        [1, 'ration'],
      ];
      const project = {
        id: 'p_len',
        speakers: [{ id: 1, name: 'S1' }],
        segments: [
          {
            id: 's1',
            speakerId: 1,
            text: data.map(([, w]) => w).join(' '),
          },
        ],
      };

      const shortMorphs = await trainMorfessorModel({
        title: 'Short Morphs',
        projectSelections: [{ project, tierKey: 'main' }],
        targetMorphLength: 2.5,
      });
      const longMorphs = await trainMorfessorModel({
        title: 'Long Morphs',
        projectSelections: [{ project, tierKey: 'main' }],
        targetMorphLength: 5.5,
      });

      expect(shortMorphs.success).toBe(true);
      expect(longMorphs.success).toBe(true);
      expect(longMorphs.stats.avgMorphLength).toBeGreaterThan(
        shortMorphs.stats.avgMorphLength,
      );
      expect(longMorphs.stats.corpusWeight).toBeGreaterThan(
        shortMorphs.stats.corpusWeight,
      );
    });

    it('supports semi-supervised annotations via AnnotatedCorpusEncoding', () => {
      // Very tiny corpus where unsupervised alone wouldn't split rare paradigm
      const tinyCorpus = [
        [1, 'mibaka'],
        [1, 'mibalo'],
        [1, 'miduma'],
        [1, 'bakani'],
        [1, 'baloni'],
      ];
      const model = new MorfessorBaselineModel({ corpusWeight: 1.0, seed: 42 });
      model.loadData(tinyCorpus);
      model.setAnnotations({
        mibaka: [['mi', 'baka']],
        bakani: [['baka', 'ni']],
      });
      model.trainBatch({ maxEpochs: 15 });

      expect(model.viterbiSegment('midumani').morphs).toEqual([
        'mi',
        'duma',
        'ni',
      ]);
    });

    it('serializes and deserializes (.morfessor.json) with identical Viterbi predictions', () => {
      const model = new MorfessorBaselineModel({ corpusWeight: 1.0, seed: 42 });
      model.loadData(buildSyntheticCorpus());
      model.trainBatch({ maxEpochs: 15 });

      const doc = serializeMorfessorModel(model, { title: 'Test Model' });
      expect(doc.format).toBe(MORFESSOR_FORMAT_ID);
      expect(Object.keys(doc.constructions).length).toBeGreaterThan(10);

      const importedDoc = parseImportedMorfessorModel(
        JSON.parse(JSON.stringify(doc)),
      );
      const restored = deserializeMorfessorModel(importedDoc);

      for (const testWord of ['walking', 'unplayed', 'helpers', 'restarting']) {
        expect(restored.viterbiSegment(testWord)).toEqual(
          model.viterbiSegment(testWord),
        );
      }
    });
  });

  describe('Utterance Formatting, Case Preservation & Tier Routing', () => {
    async function buildTrainedSegmenter() {
      const utterances = [
        'walking talking jumping playing working helping',
        'walked talked jumped played worked helped',
        'walker talker jumper player worker helper',
        'walk talk jump play work help',
        'unwalked unplayed unhelped replaying reworking',
      ];
      const project = {
        id: 'p1',
        speakers: [{ id: 1, name: 'S1' }],
        segments: utterances.map((text, idx) => ({
          id: `s${idx}`,
          speakerId: 1,
          text,
        })),
      };
      const res = await trainMorfessorModel({
        title: 'Unit Test Segmenter',
        projectSelections: [{ project, tierKey: 'main' }],
        corpusWeight: 1.2,
        countDampening: 'ones',
      });
      expect(res.success).toBe(true);
      return res.runtimeModel;
    }

    it('preserves capitalization, punctuation, markup tags, and existing splits', async () => {
      const model = await buildTrainedSegmenter();

      expect(segmentWordWithModel(model, 'Walking').segmented).toBe('Walk-ing');
      expect(segmentWordWithModel(model, 'WALKING').segmented).toBe('WALK-ING');

      const utt =
        'Walking, <laugh> pre-split! ((E English gloss)) REPLAYING 123.';
      const res = segmentUtteranceText(model, utt, {
        delimiter: '-',
        preserveExistingSplits: true,
      });

      expect(res.text).toBe(
        'Walk-ing, <laugh> pre-split! ((E English gloss)) RE-PLAY-ING 123.',
      );

      // Verify Turkish dotted capital 'İ' normalizes to 'i' without breaking grapheme case projection
      const trModel = new MorfessorBaselineModel({ corpusWeight: 1.0, seed: 42 });
      trModel.loadSegmentations([
        [1, 'işçiler', ['iş', 'çi', 'ler']],
        [1, 'işçi', ['iş', 'çi']],
      ]);
      expect(segmentWordWithModel(trModel, 'İşçiler').segmented).toBe(
        'İş-çi-ler',
      );
    });

    it('extracts corpus words and semi-supervised splits from segments and lexicon', () => {
      const proj = {
        id: 'p1',
        speakers: [
          { id: 1, name: 'S1', isNoteTier: false },
          { id: 2, name: 'Notes', isNoteTier: true },
        ],
        segments: [
          { id: '1', speakerId: 1, text: 'walk-ing cats <laugh>' },
          { id: '2', speakerId: 2, text: 'ignored note segment' },
        ],
      };
      const lexicon = {
        fields: [{ id: 'f_hw', name: 'Headword' }],
        entries: [
          { fields: { f_hw: 'jump-ed' } },
          { fields: { f_hw: 'dogs' } },
        ],
      };

      const extracted = extractCorpusFromSources({
        projectSelections: [{ project: proj, tierKey: 'main' }],
        lexicon,
        includeExistingSplits: true,
      });

      expect(extracted.wordCounts.has('walking')).toBe(true);
      expect(extracted.wordCounts.has('cats')).toBe(true);
      expect(extracted.wordCounts.has('dogs')).toBe(true);
      expect(extracted.wordCounts.has('ignored')).toBe(false); // Note tier excluded
      expect(extracted.annotations.get('walking')).toEqual([['walk', 'ing']]);
      expect(extracted.annotations.get('jumped')).toEqual([['jump', 'ed']]);
    });

    it('supports overwriting source tier vs writing to another target sub-tier and realigns word sub-tiers', async () => {
      const model = await buildTrainedSegmenter();
      const subTiers = [
        { id: 1, name: 'Morphemes', type: 'sentence' },
        { id: 2, name: 'POS', type: 'word', splitters: '- =' },
      ];
      const segments = [
        {
          id: 'seg-1',
          speakerId: 1,
          text: 'Walking fast',
          subTexts: {
            1: '',
            2: ['V', 'ADV'],
          },
        },
        {
          id: 'seg-2',
          speakerId: 1,
          text: 'Playing',
          subTexts: {
            1: 'Custom-existing',
          },
        },
      ];

      // 1. Source 'main' -> Target sub-tier '1' without overwriting non-empty target
      const toSubTier = segmentSegmentsWithMorfessor({
        segments,
        model,
        sourceTier: 'main',
        targetTier: '1',
        overwriteTarget: false,
        subTiers,
      });

      expect(toSubTier.success).toBe(true);
      // Original main text is untouched
      expect(toSubTier.updatedSegments[0].text).toBe('Walking fast');
      expect(toSubTier.updatedSegments[0].subTexts['1']).toBe('Walk-ing fast');
      // seg-2 had non-empty target in tier '1' and overwriteTarget=false, so preserved
      expect(toSubTier.updatedSegments[1].subTexts['1']).toBe(
        'Custom-existing',
      );
      expect(toSubTier.stats.skippedExistingTargetCount).toBe(1);

      // 2. Source 'main' -> Target 'main' (in-place overwrite) realigns POS word sub-tier
      const inPlace = segmentSegmentsWithMorfessor({
        segments,
        model,
        sourceTier: 'main',
        targetTier: 'main',
        overwriteTarget: true,
        subTiers,
      });

      expect(inPlace.success).toBe(true);
      expect(inPlace.updatedSegments[0].text).toBe('Walk-ing fast');
      // 'Walk-ing fast' has 3 tokens ('Walk', 'ing', 'fast'); 'V' stays on 'Walk', '' on 'ing', 'ADV' stays on 'fast'!
      expect(inPlace.updatedSegments[0].subTexts['2']).toEqual([
        'V',
        '',
        'ADV',
      ]);
    });
  });

  describe('Morfessor FlatCat Pure-JS Port (PRE / STM / SUF / ZZZ HMM)', () => {
    const stems = [
      'walk',
      'talk',
      'jump',
      'play',
      'work',
      'look',
      'call',
      'help',
      'start',
      'paint',
      'count',
      'visit',
      'clean',
      'open',
    ];
    const suffixes = ['', 's', 'ed', 'ing', 'er', 'ers'];
    const prefixes = ['', 're', 'un'];

    function buildFlatcatSyntheticWords() {
      const words = [];
      for (const stem of stems) {
        for (const sfx of suffixes) {
          words.push(`${stem}${sfx}`);
        }
        for (const pfx of prefixes) {
          if (pfx) {
            words.push(`${pfx}${stem}`);
            words.push(`${pfx}${stem}ed`);
            words.push(`${pfx}${stem}ing`);
          }
        }
      }
      return words;
    }

    it('computes left/right context perplexity and PRE / STM / SUF / ZZZ conditional priors', () => {
      const usage = new MorphUsageProperties({ pplThreshold: 4 });
      usage.calculateUsageFeatures(() => [
        [1, ['un', 'paint', 'ed']],
        [1, ['un', 'walk', 'ed']],
        [1, ['un', 'play', 'ed']],
        [1, ['un', 'work', 'ed']],
        [1, ['un', 'count', 'ed']],
        [1, ['un', 'clean', 'ed']],
        [1, ['x']],
      ]);

      // 'un' precedes 6 distinct >=4-char stems -> high rightPerplexity -> PRE dominates
      const unProbs = usage.condprobs('un');
      expect(unProbs[0]).toBeGreaterThan(unProbs[1]); // P(PRE) > P(STM)
      expect(unProbs[0]).toBeGreaterThan(unProbs[2]); // P(PRE) > P(SUF)

      // 'ed' follows 6 distinct >=4-char stems -> high leftPerplexity -> SUF dominates
      const edProbs = usage.condprobs('ed');
      expect(edProbs[2]).toBeGreaterThan(edProbs[0]); // P(SUF) > P(PRE)
      expect(edProbs[2]).toBeGreaterThan(edProbs[1]); // P(SUF) > P(STM)

      // 'paint' has length 5 >= 3 with low context variety -> STM dominates
      const paintProbs = usage.condprobs('paint');
      expect(paintProbs[1]).toBeGreaterThan(0.8);

      // 'x' has length 1 and perplexity 1 -> non-morpheme ZZZ dominates
      const xProbs = usage.condprobs('x');
      expect(xProbs[3]).toBeGreaterThan(0.5);

      // Auto perplexity scales monotonically with vocabulary size
      expect(estimateAutoPerplexityThreshold(150)).toBeLessThan(
        estimateAutoPerplexityThreshold(50000),
      );
    });

    it('trains two-stage FlatCat HMM, tags prefixes as PRE, merges ZZZ noise, and decodes unseen stems', async () => {
      const words = buildFlatcatSyntheticWords();
      const project = {
        id: 'p_fc',
        speakers: [{ id: 1, name: 'S1' }],
        segments: [
          {
            id: 's1',
            speakerId: 1,
            text: words.join(' '),
          },
        ],
      };

      const res = await trainFlatcatModel({
        title: 'Unit Test FlatCat',
        projectSelections: [{ project, tierKey: 'main' }],
        corpusWeight: 1.0,
        perplexityThreshold: 5,
        removeNonmorphemes: true,
        countDampening: 'ones',
      });

      expect(res.success).toBe(true);
      expect(res.model.modelType).toBe('flatcat');
      const fc = res.runtimeModel;

      // Prefixed & suffixed forms receive proper PRE + STM + SUF analyses
      const unpainted = fc.viterbiSegment('unpainted', 1.0);
      expect(unpainted.morphs).toEqual(['un', 'paint', 'ed']);
      expect(unpainted.analysis.map((m) => m.category)).toEqual([
        'PRE',
        'STM',
        'SUF',
      ]);

      const replaying = fc.viterbiSegment('replaying', 1.0);
      expect(replaying.morphs).toEqual(['re', 'play', 'ing']);
      expect(replaying.analysis[0].category).toBe('PRE');
      expect(replaying.analysis[1].category).toBe('STM');
      expect(replaying.analysis[2].category).toBe('SUF');

      // Unseen root 'blink' surrounded by known prefix 'un-' and suffix '-ing' splits via smoothed OOV STM!
      const oovUnseenRoot = fc.viterbiSegment('unblinking', 1.0);
      expect(oovUnseenRoot.morphs).toEqual(['un', 'blink', 'ing']);

      // HeuristicPostprocessor merges consecutive ZZZ 1-char fragments instead of leaving 'u-n-...'
      const post = new HeuristicPostprocessor();
      const cleaned = post.applyTo(
        [
          new CategorizedMorph('u', 'ZZZ'),
          new CategorizedMorph('n', 'ZZZ'),
          new CategorizedMorph('paint', 'STM'),
          new CategorizedMorph('ed', 'SUF'),
        ],
        fc,
      );
      expect(cleaned.every((m) => m.category !== 'ZZZ')).toBe(true);
      expect(cleaned.some((m) => m.morph === 'u')).toBe(false);

      // Utterance helper works seamlessly with FlatCat models and preserves casing (including OOV 'houses' -> 'house-s')
      const utt = segmentUtteranceText(fc, 'Unpainted houses, REPLAYING!', {
        delimiter: '-',
      });
      expect(utt.text).toBe('Un-paint-ed house-s, RE-PLAY-ING!');
    });

    it('serializes, imports, and deserializes FlatCat (.morfessor.json) with identical Viterbi predictions', async () => {
      const words = buildFlatcatSyntheticWords();
      const project = {
        id: 'p_fc_io',
        speakers: [{ id: 1, name: 'S1' }],
        segments: [{ id: 's1', speakerId: 1, text: words.join(' ') }],
      };

      const res = await trainFlatcatModel({
        title: 'Saved FlatCat Model',
        projectSelections: [{ project, tierKey: 'main' }],
        corpusWeight: 1.0,
        perplexityThreshold: 5,
      });
      expect(res.success).toBe(true);

      const doc = serializeFlatcatModel(res.runtimeModel, {
        title: 'Roundtrip FlatCat',
      });
      expect(doc.format).toBe(MORFESSOR_FORMAT_ID);
      expect(doc.modelType).toBe('flatcat');

      const imported = parseImportedMorfessorModel(
        JSON.parse(JSON.stringify(doc)),
      );
      expect(imported.modelType).toBe('flatcat');

      const restored = deserializeFlatcatModel(imported);
      expect(restored).not.toBeNull();

      for (const w of ['unpainted', 'replaying', 'walkers', 'unblinking']) {
        const origPred = res.runtimeModel.viterbiSegment(w, 1.0);
        const restPred = restored.viterbiSegment(w, 1.0);
        expect(restPred.morphs).toEqual(origPred.morphs);
        expect(restPred.analysis.map((m) => m.toString())).toEqual(
          origPred.analysis.map((m) => m.toString()),
        );
        expect(restPred.cost).toBeCloseTo(origPred.cost, 4);
      }
    });

    it('responds monotonically to FlatCat Granularity, Target Morph Length, and Affix Detection without ZZZ collapse', async () => {
      const words = [
        ...buildFlatcatSyntheticWords(),
        'carefully',
        'playfully',
        'helpfully',
        'station',
        'stations',
        'mother',
        'brother',
        'father',
      ];
      const project = {
        id: 'p_fc_hyper',
        speakers: [{ id: 1, name: 'S1' }],
        segments: [{ id: 's1', speakerId: 1, text: words.join(' ') }],
      };

      // 1. Splitting Granularity: fine-grained (0.56) splits more than conservative (2.40),
      //    and extreme low corpusWeight (0.25) is guarded against all-ZZZ collapse.
      const conservative = await trainFlatcatModel({
        projectSelections: [{ project, tierKey: 'main' }],
        corpusWeight: 2.4,
      });
      const fineGrained = await trainFlatcatModel({
        projectSelections: [{ project, tierKey: 'main' }],
        corpusWeight: 0.56,
      });
      const guardedExtreme = await trainFlatcatModel({
        projectSelections: [{ project, tierKey: 'main' }],
        corpusWeight: 0.25,
      });

      expect(conservative.stats.avgMorphLength).toBeGreaterThan(
        fineGrained.stats.avgMorphLength,
      );
      // Guarded extreme should still split productive words rather than collapsing to whole words
      expect(
        guardedExtreme.runtimeModel.viterbiSegment('walking', 1.0).morphs,
      ).toEqual(['walk', 'ing']);

      // 2. Target Morph Length: shorter target yields shorter FlatCat morphs than longer target
      const targetShort = await trainFlatcatModel({
        projectSelections: [{ project, tierKey: 'main' }],
        targetMorphLength: 3.0,
      });
      const targetLong = await trainFlatcatModel({
        projectSelections: [{ project, tierKey: 'main' }],
        targetMorphLength: 6.0,
      });
      expect(targetLong.stats.avgMorphLength).toBeGreaterThan(
        targetShort.stats.avgMorphLength,
      );

      // 3. Affix Detection presets: 'permissive' uses lower perplexity threshold than 'strict'
      const permissive = await trainFlatcatModel({
        projectSelections: [{ project, tierKey: 'main' }],
        corpusWeight: 0.92,
        perplexityThreshold: 'permissive',
      });
      const strict = await trainFlatcatModel({
        projectSelections: [{ project, tierKey: 'main' }],
        corpusWeight: 0.92,
        perplexityThreshold: 'strict',
      });
      expect(permissive.stats.perplexityThreshold).toBeLessThan(
        strict.stats.perplexityThreshold,
      );
      expect(strict.stats.avgMorphLength).toBeGreaterThanOrEqual(
        permissive.stats.avgMorphLength,
      );
    });
  });
});
