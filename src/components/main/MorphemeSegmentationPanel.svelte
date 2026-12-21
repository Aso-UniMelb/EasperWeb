<script>
  import { untrack } from 'svelte';
  import { appState } from '../../state/appState.svelte.js';
  import { audioState } from '../../state/audioState.svelte.js';
  import { projectState } from '../../state/projectState.svelte.js';
  import { lexiconState } from '../../state/lexiconState.svelte.js';
  import { transcriptState } from '../../state/transcriptState.svelte.js';
  import { tagSuggestionState } from '../../state/tagSuggestionState.svelte.js';
  import { morfessorModelState } from '../../state/morfessorModelState.svelte.js';
  import {
    MAX_SUB_TIERS,
    SUB_TIER_TYPE_SENTENCE,
    ELAN_STEREOTYPE_SYM_ASSOC,
    DEFAULT_SPLITTERS,
    normalizeSubTiers,
    getSubText,
  } from '../../utils/subTiers.js';
  import { cleanSpeechText } from '../../utils/formatters.js';
  import {
    DEFAULT_MORPHEME_DELIMITER,
    trainMorfessorModel,
    segmentSegmentsWithMorfessor,
  } from '../../utils/morfessor.js';
  import { trainFlatcatModel } from '../../utils/morfessorFlatcat.js';
  import IntervalPicker from './IntervalPicker.svelte';

  let { onClose = () => {} } = $props();

  $effect(() => {
    if (!lexiconState.lexicons || lexiconState.lexicons.length === 0) {
      lexiconState.init();
    }
    if (!morfessorModelState.isInitialized && !morfessorModelState.isLoading) {
      morfessorModelState.init();
    }
  });

  const activeLexiconId = $derived(
    projectState.activeProject?.lexiconId || null,
  );
  const activeLexicon = $derived(
    lexiconState.lexicons?.find((l) => l.id === activeLexiconId) || null,
  );
  const hasLexicon = $derived(Boolean(activeLexicon));
  const lexiconEntriesCount = $derived(activeLexicon?.entries?.length || 0);

  const mainTierTitle = $derived(
    projectState.activeProject?.mainTierTitle || 'Main Transcription',
  );

  const allSubTiers = $derived(
    normalizeSubTiers(projectState.activeProject?.subTiers),
  );

  const sentenceSubTiers = $derived(
    allSubTiers.filter((t) => t.type === SUB_TIER_TYPE_SENTENCE),
  );

  const canCreateNewTier = $derived(allSubTiers.length < MAX_SUB_TIERS);

  // Source & Target selection state
  let sourceTier = $state('main'); // 'main' | sub-tier ID string
  let targetMode = $state('overwrite'); // 'overwrite' | 'new' | 'existing'
  let newTierName = $state('Morphemes');
  let existingTargetTierId = $state('main'); // 'main' | sub-tier ID string
  let overwriteNonEmptyTarget = $state(true);

  // Segmentation options (leave preserveExistingSplits unchecked by default so re-running
  // after changing hyperparameters cleanly re-segments words instead of freezing prior splits)
  let delimiter = $state(DEFAULT_MORPHEME_DELIMITER);
  let preserveExistingSplits = $state(false);

  // Engine-calibrated left-to-right granularity scales mapped to MDL corpus weight (α)
  const BASELINE_GRANULARITY_STEPS = [
    { alpha: 2.5, label: 'Fewer splits' },
    { alpha: 2.0, label: 'Conservative' },
    { alpha: 1.5, label: 'Conservative' },
    { alpha: 1.25, label: 'Slightly conservative' },
    { alpha: 1.0, label: 'Balanced' },
    { alpha: 0.8, label: 'Slightly fine' },
    { alpha: 0.6, label: 'Fine-grained' },
    { alpha: 0.4, label: 'Fine-grained' },
    { alpha: 0.25, label: 'More splits' },
  ];

  // FlatCat operates above the ~0.50 ZZZ collapse threshold on the fine end, up to 2.4 on the conservative end
  const FLATCAT_GRANULARITY_STEPS = [
    { alpha: 2.4, label: 'Fewer splits' },
    { alpha: 1.85, label: 'Conservative' },
    { alpha: 1.45, label: 'Conservative' },
    { alpha: 1.15, label: 'Slightly conservative' },
    { alpha: 0.92, label: 'Balanced' },
    { alpha: 0.8, label: 'Slightly fine' },
    { alpha: 0.7, label: 'Fine-grained' },
    { alpha: 0.62, label: 'Fine-grained' },
    { alpha: 0.56, label: 'More splits' },
  ];

  // Morfessor engine ('baseline' | 'flatcat'), hyperparameters & saved models
  let modelType = $state('flatcat'); // 'flatcat' | 'baseline'
  let selectedModelId = $state(''); // '' = Auto-train unsupervised on the fly
  let granularityMode = $state('manual'); // 'manual' | 'morph-length'
  let granularityStep = $state(4); // 4 = Balanced
  let targetMorphLength = $state(4.0);
  let countDampening = $state('ones'); // 'ones' | 'log' | 'none'
  let perplexityThreshold = $state('auto'); // 'permissive' | 'auto' | 'moderate' | 'strict'
  let removeNonmorphemes = $state(true);
  let includeLexiconWords = $state(true);
  let includeOtherProjects = $state(false);

  const activeGranularitySteps = $derived(
    modelType === 'flatcat'
      ? FLATCAT_GRANULARITY_STEPS
      : BASELINE_GRANULARITY_STEPS,
  );
  const currentGranularity = $derived(
    activeGranularitySteps[granularityStep] || activeGranularitySteps[4],
  );
  const corpusWeight = $derived(currentGranularity.alpha);

  // Save/Train reusable model drawer state
  let showTrainDrawer = $state(false);
  let newModelTitle = $state('');
  let trainProjectIds = $state(new Set());
  let trainProjectTierMap = $state({});
  let isTrainingModel = $state(false);
  let trainProgressPct = $state(0);
  let importInputEl = $state(null);

  // Execution & feedback state
  let isSegmenting = $state(false);
  let feedbackMessage = $state('');
  let feedbackType = $state('info'); // 'info' | 'success' | 'warning' | 'error'
  let lastStats = $state(null);

  // Keep sourceTier valid if sub-tiers change
  $effect(() => {
    if (
      sourceTier !== 'main' &&
      !sentenceSubTiers.some((t) => String(t.id) === String(sourceTier))
    ) {
      sourceTier = 'main';
    }
  });

  // Available existing target tiers different from sourceTier
  const otherTargetTiers = $derived.by(() => {
    const list = [];
    if (sourceTier !== 'main') {
      list.push({ id: 'main', name: mainTierTitle, isMain: true });
    }
    for (const t of sentenceSubTiers) {
      if (String(t.id) !== String(sourceTier)) {
        list.push({
          id: String(t.id),
          name: `${t.name} (Sub-tier #${t.id})`,
          isMain: false,
        });
      }
    }
    return list;
  });

  $effect(() => {
    if (targetMode === 'existing') {
      if (otherTargetTiers.length === 0) {
        targetMode = 'overwrite';
      } else if (
        !otherTargetTiers.some(
          (t) => String(t.id) === String(existingTargetTierId),
        )
      ) {
        existingTargetTierId = String(otherTargetTiers[0].id);
      }
    }
  });

  const selectedSavedModel = $derived(
    selectedModelId
      ? morfessorModelState.models.find((m) => m.id === selectedModelId) || null
      : null,
  );

  $effect(() => {
    const models = morfessorModelState.models || [];
    untrack(() => {
      if (selectedModelId && !models.some((m) => m.id === selectedModelId)) {
        selectedModelId = '';
      }
    });
  });

  const segmentsCount = $derived(transcriptState.segments.length);
  const rangeSegments = $derived(transcriptState.segmentsInSelectedRange);
  const rangeSegmentsCount = $derived(rangeSegments.length);
  const selectedSegmentId = $derived(transcriptState.selectedSegmentId);
  const selectedSegment = $derived(
    transcriptState.segments.find((s) => s.id === selectedSegmentId) || null,
  );

  const sourceNonEmptyInRangeCount = $derived.by(() => {
    let count = 0;
    for (const seg of rangeSegments) {
      const txt =
        sourceTier === 'main'
          ? String(seg.text || '')
          : getSubText(seg, sourceTier);
      if (txt && txt.trim()) count++;
    }
    return count;
  });

  const otherProjectsWithTextCount = $derived.by(() => {
    const activeId = projectState.activeProjectId;
    let count = 0;
    for (const p of projectState.projects || []) {
      if (!p || p.id === activeId || !Array.isArray(p.segments)) continue;
      if (p.segments.some((s) => s?.text && String(s.text).trim())) {
        count++;
      }
    }
    return count;
  });

  // Projects list for saving a named Morfessor model
  const trainableProjects = $derived.by(() => {
    const activeId = projectState.activeProjectId;
    const activeProj = projectState.activeProject;
    const rawList = projectState.projects || [];
    const seen = new Set();
    const allProjs = [];

    if (activeProj) {
      seen.add(activeProj.id);
      allProjs.push({
        ...activeProj,
        segments: transcriptState.segments || [],
        isCurrent: true,
      });
    }
    for (const p of rawList) {
      if (!p || seen.has(p.id)) continue;
      seen.add(p.id);
      allProjs.push({ ...p, isCurrent: p.id === activeId });
    }

    return allProjs.map((p) => {
      const sentTiers = normalizeSubTiers(p.subTiers).filter(
        (st) => st.type === SUB_TIER_TYPE_SENTENCE,
      );
      const tierOptions = [
        {
          key: 'main',
          name: p.mainTierTitle || 'Main Transcription',
        },
        ...sentTiers.map((st) => ({
          key: String(st.id),
          name: st.name,
        })),
      ];
      return {
        project: p,
        id: p.id,
        title: p.title || 'Untitled Project',
        isCurrent: p.isCurrent,
        tierOptions,
      };
    });
  });

  function getSourceTierLabel() {
    if (sourceTier === 'main') return mainTierTitle;
    const found = sentenceSubTiers.find(
      (t) => String(t.id) === String(sourceTier),
    );
    return found ? found.name : mainTierTitle;
  }

  function openTrainDrawer() {
    if (!newModelTitle.trim()) {
      const engineLabel = modelType === 'flatcat' ? 'FlatCat' : 'Morfessor';
      newModelTitle = `${projectState.activeProject?.title || 'Project'} ${engineLabel}`;
    }
    const initIds = new Set();
    if (projectState.activeProjectId) {
      initIds.add(projectState.activeProjectId);
    }
    trainProjectIds = initIds;

    const mapObj = {};
    for (const item of trainableProjects) {
      mapObj[item.id] = item.isCurrent ? sourceTier : 'main';
    }
    trainProjectTierMap = mapObj;
    showTrainDrawer = true;
  }

  function toggleTrainProject(projId) {
    const next = new Set(trainProjectIds);
    if (next.has(projId)) next.delete(projId);
    else next.add(projId);
    trainProjectIds = next;
  }

  async function handleTrainAndSaveModel() {
    const projectSelections = [];
    for (const item of trainableProjects) {
      if (!trainProjectIds.has(item.id)) continue;
      projectSelections.push({
        project: item.project,
        tierKey: trainProjectTierMap[item.id] || 'main',
      });
    }

    const useLex = includeLexiconWords && hasLexicon && lexiconEntriesCount > 0;
    if (projectSelections.length === 0 && !useLex) {
      feedbackType = 'error';
      feedbackMessage =
        'Select at least one project or enable Active Lexicon to train a Morfessor model.';
      return;
    }

    isTrainingModel = true;
    trainProgressPct = 5;
    feedbackMessage = '';

    try {
      const defaultTitle =
        modelType === 'flatcat'
          ? 'Morfessor FlatCat Segmenter'
          : 'Morfessor Segmenter';
      const res = await morfessorModelState.trainAndSave({
        modelType,
        title: newModelTitle.trim() || defaultTitle,
        projectSelections,
        lexicon: useLex ? activeLexicon : null,
        corpusWeight: Number(corpusWeight) || 1.0,
        targetMorphLength:
          granularityMode === 'morph-length'
            ? Number(targetMorphLength)
            : null,
        perplexityThreshold,
        removeNonmorphemes,
        countDampening,
        useExistingSplits: preserveExistingSplits,
        delimiter: delimiter || DEFAULT_MORPHEME_DELIMITER,
        onProgress: (pct) => {
          trainProgressPct = pct;
        },
      });

      if (!res.success) {
        feedbackType = 'error';
        feedbackMessage = res.error || 'Morfessor training failed.';
        return;
      }

      selectedModelId = res.model.id;
      showTrainDrawer = false;
      feedbackType = 'success';
      feedbackMessage = `Trained "${res.model.title}" (${res.stats.morphTypesCount} morphs from ${res.stats.uniqueWordTypes} word types, ${res.stats.epochsTrained} epochs).`;
      appState.statusMessage = feedbackMessage;
    } catch (err) {
      console.error('[MorphemeSegmentation] Train error:', err);
      feedbackType = 'error';
      feedbackMessage = `Training failed: ${err.message || err}`;
    } finally {
      isTrainingModel = false;
      trainProgressPct = 0;
    }
  }

  async function handleImportModelFile(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const imported = await morfessorModelState.importFromFile(file);
      selectedModelId = imported.id;
      feedbackType = 'success';
      feedbackMessage = `Imported Morfessor model "${imported.title}" (${imported.meta?.morphTypesCount || 0} morphs).`;
    } catch (err) {
      console.error('[MorphemeSegmentation] Import error:', err);
      feedbackType = 'error';
      feedbackMessage = `Import failed: ${err.message || err}`;
    } finally {
      if (e.target) e.target.value = '';
    }
  }

  async function handleExportSelectedModel() {
    if (!selectedSavedModel) return;
    try {
      const res = await morfessorModelState.exportToFile(selectedSavedModel.id);
      if (res?.saved) {
        feedbackType = 'success';
        feedbackMessage = `Exported "${res.filename}".`;
      }
    } catch (err) {
      feedbackType = 'error';
      feedbackMessage = `Export failed: ${err.message || err}`;
    }
  }

  async function handleDeleteSelectedModel() {
    if (!selectedSavedModel) return;
    const ok = window.confirm(
      `Delete Morfessor model "${selectedSavedModel.title}"?`,
    );
    if (!ok) return;
    const deletedTitle = selectedSavedModel.title;
    await morfessorModelState.deleteModel(selectedSavedModel.id);
    selectedModelId = '';
    feedbackType = 'info';
    feedbackMessage = `Deleted Morfessor model "${deletedTitle}".`;
  }

  async function resolveRuntimeModel() {
    if (selectedSavedModel) {
      const compiled = morfessorModelState.getCompiledModel(
        selectedSavedModel.id,
      );
      if (compiled) return { model: compiled, trainedOnFly: false };
    }

    // Build corpus sources for instant unsupervised training
    const projectSelections = [];
    if (projectState.activeProject) {
      projectSelections.push({
        project: {
          ...projectState.activeProject,
          segments: transcriptState.segments || [],
        },
        tierKey: sourceTier,
      });
    } else if (transcriptState.segments.length > 0) {
      projectSelections.push({
        project: {
          id: 'active',
          speakers: [],
          segments: transcriptState.segments,
        },
        tierKey: sourceTier,
      });
    }

    if (includeOtherProjects) {
      const activeId = projectState.activeProjectId;
      const srcNameLower = getSourceTierLabel().trim().toLowerCase();
      for (const p of projectState.projects || []) {
        if (!p || p.id === activeId || !Array.isArray(p.segments)) continue;
        let matchedKey = 'main';
        if (sourceTier !== 'main') {
          const matchingSub = normalizeSubTiers(p.subTiers).find(
            (st) =>
              st.type === SUB_TIER_TYPE_SENTENCE &&
              (st.name || '').trim().toLowerCase() === srcNameLower,
          );
          if (matchingSub) matchedKey = String(matchingSub.id);
        }
        projectSelections.push({ project: p, tierKey: matchedKey });
      }
    }

    const useLex = includeLexiconWords && hasLexicon && lexiconEntriesCount > 0;
    const trainParams = {
      title:
        modelType === 'flatcat'
          ? 'Unsupervised FlatCat'
          : 'Unsupervised Morfessor',
      projectSelections,
      lexicon: useLex ? activeLexicon : null,
      corpusWeight: Number(corpusWeight) || 1.0,
      targetMorphLength:
        granularityMode === 'morph-length' ? Number(targetMorphLength) : null,
      perplexityThreshold,
      removeNonmorphemes,
      countDampening,
      useExistingSplits: preserveExistingSplits,
      delimiter: delimiter || DEFAULT_MORPHEME_DELIMITER,
    };
    const trainRes =
      modelType === 'flatcat'
        ? await trainFlatcatModel(trainParams)
        : await trainMorfessorModel(trainParams);

    if (!trainRes.success || !trainRes.runtimeModel) {
      throw new Error(
        trainRes.error || 'Could not train Morfessor on the selected source.',
      );
    }

    return {
      model: trainRes.runtimeModel,
      trainedOnFly: true,
      trainStats: trainRes.stats,
    };
  }

  async function handleRunSegmentation(onlySelectedSegment = false) {
    if (segmentsCount === 0) {
      feedbackType = 'warning';
      feedbackMessage = 'No segments in the current project.';
      return;
    }

    if (targetMode === 'new' && !canCreateNewTier) {
      feedbackType = 'error';
      feedbackMessage = `Maximum of ${MAX_SUB_TIERS} sub-tiers reached. Choose Overwrite or Existing Tier, or remove a sub-tier in Project Settings.`;
      return;
    }

    const cleanDelim = (delimiter || '').trim() || DEFAULT_MORPHEME_DELIMITER;
    const cleanNewName = (newTierName || '').trim() || 'Morphemes';

    isSegmenting = true;
    feedbackMessage = '';
    lastStats = null;

    try {
      const { model, trainedOnFly, trainStats } = await resolveRuntimeModel();

      // Determine destination tier key ('main' or sub-tier ID string)
      let resolvedTargetTier = sourceTier;
      let createdNewTierObj = null;

      if (targetMode === 'overwrite') {
        resolvedTargetTier = sourceTier;
      } else if (targetMode === 'existing') {
        resolvedTargetTier = String(existingTargetTierId || 'main');
      } else if (targetMode === 'new') {
        const usedIds = new Set(allSubTiers.map((t) => Number(t.id)));
        let nextId = 1;
        while (nextId <= MAX_SUB_TIERS && usedIds.has(nextId)) nextId++;
        if (nextId > MAX_SUB_TIERS) {
          throw new Error(`Maximum of ${MAX_SUB_TIERS} sub-tiers reached.`);
        }
        createdNewTierObj = {
          id: nextId,
          name: cleanNewName,
          type: SUB_TIER_TYPE_SENTENCE,
          stereotype: ELAN_STEREOTYPE_SYM_ASSOC,
          elanTierType: '',
          lexicon: [],
          splitters: DEFAULT_SPLITTERS,
          lexiconField: '',
          annotator: projectState.activeProject?.transcriber || '',
          taggerModelId: '',
        };
        resolvedTargetTier = String(nextId);
      }

      const targetSegments =
        onlySelectedSegment && selectedSegment
          ? [selectedSegment]
          : rangeSegments;

      const shouldOverwriteTarget =
        targetMode === 'overwrite' ||
        targetMode === 'new' ||
        overwriteNonEmptyTarget;

      const segResult = segmentSegmentsWithMorfessor({
        segments: targetSegments,
        model,
        sourceTier,
        targetTier: resolvedTargetTier,
        overwriteTarget: shouldOverwriteTarget,
        delimiter: cleanDelim,
        preserveExistingSplits,
        speakers: projectState.activeProject?.speakers || [],
        subTiers: allSubTiers,
      });

      if (!segResult.success) {
        feedbackType = 'error';
        feedbackMessage = segResult.error || 'Morpheme segmentation failed.';
        return;
      }

      if (segResult.stats.modifiedSegmentsCount > 0 || createdNewTierObj) {
        transcriptState.pushUndo(
          onlySelectedSegment
            ? 'Segment morphemes (selected)'
            : audioState.isIntervalSelected
              ? 'Segment morphemes (range)'
              : 'Segment morphemes',
        );

        const updatedById = new Map(
          segResult.updatedSegments.map((s) => [s.id, { ...s }]),
        );
        transcriptState.segments = transcriptState.segments.map(
          (s) => updatedById.get(s.id) || s,
        );

        if (resolvedTargetTier === 'main') {
          transcriptState.transcript = transcriptState.segments
            .map((s) => cleanSpeechText(s.text))
            .filter(Boolean)
            .join(' ');
        }

        if (transcriptState.fullResult) {
          if (resolvedTargetTier === 'main') {
            transcriptState.fullResult.text = transcriptState.transcript;
          }
          transcriptState.fullResult.segments = transcriptState.segments;
          if (transcriptState.fullResult.output) {
            if (resolvedTargetTier === 'main') {
              transcriptState.fullResult.output.text =
                transcriptState.transcript;
            }
            transcriptState.fullResult.output.segments =
              transcriptState.segments;
          }
        }

        tagSuggestionState.invalidateAll();
        transcriptState.notifySegmentsChange();

        if (createdNewTierObj && projectState.activeProject) {
          const updatedSubTiers = [...allSubTiers, createdNewTierObj];
          await projectState.updateProjectSettings(
            projectState.activeProject.id,
            {
              subTiers: updatedSubTiers,
            },
          );
          // Unhide the newly created sub-tier if its ID was previously hidden
          const curHidden = projectState.activeProject?.hiddenColumns || [];
          if (curHidden.includes(String(createdNewTierObj.id))) {
            await projectState.setColumnLayout(projectState.activeProject.id, {
              hiddenColumns: curHidden.filter(
                (k) => String(k) !== String(createdNewTierObj.id),
              ),
            });
          }
          // Switch target selection to the newly created tier so re-running updates it cleanly
          existingTargetTierId = String(createdNewTierObj.id);
          targetMode = 'existing';
        } else {
          // Ensure existing target tier is visible if hidden
          if (
            resolvedTargetTier !== 'main' &&
            projectState.activeProject?.hiddenColumns?.includes(
              String(resolvedTargetTier),
            )
          ) {
            const curHidden = projectState.activeProject.hiddenColumns || [];
            await projectState.setColumnLayout(projectState.activeProject.id, {
              hiddenColumns: curHidden.filter(
                (k) => String(k) !== String(resolvedTargetTier),
              ),
            });
          }
          projectState.saveCurrentProjectDebounced();
        }
      }

      lastStats = {
        ...segResult.stats,
        morphInventory:
          trainedOnFly && trainStats
            ? trainStats.morphTypesCount
            : selectedSavedModel?.meta?.morphTypesCount || null,
      };

      const targetLabel = createdNewTierObj
        ? `new tier "${createdNewTierObj.name}"`
        : resolvedTargetTier === 'main'
          ? mainTierTitle
          : sentenceSubTiers.find(
              (t) => String(t.id) === String(resolvedTargetTier),
            )?.name || `Sub-tier #${resolvedTargetTier}`;

      if (segResult.stats.segmentedWordsCount > 0 || createdNewTierObj) {
        feedbackType = 'success';
        feedbackMessage = `Segmented ${segResult.stats.segmentedWordsCount} of ${segResult.stats.totalWords} word${segResult.stats.totalWords === 1 ? '' : 's'} across ${segResult.stats.modifiedSegmentsCount} segment${segResult.stats.modifiedSegmentsCount === 1 ? '' : 's'} into ${targetLabel}.`;
        appState.statusMessage = feedbackMessage;
      } else if (
        segResult.stats.skippedExistingTargetCount > 0 &&
        !shouldOverwriteTarget
      ) {
        feedbackType = 'info';
        feedbackMessage = `Target tier already has text in ${segResult.stats.skippedExistingTargetCount} segment(s). Enable "Overwrite non-empty target segments" to replace.`;
      } else {
        feedbackType = 'info';
        feedbackMessage =
          'No additional morpheme splits were predicted (try moving Splitting Granularity toward "More splits", lowering Target Morph Length, or adding more text/lexicon entries).';
      }
    } catch (err) {
      console.error('[MorphemeSegmentation] Failed:', err);
      feedbackType = 'error';
      feedbackMessage = `Morpheme segmentation failed: ${err.message || err}`;
    } finally {
      isSegmenting = false;
    }
  }
</script>

<div class="inline-settings-panel morpheme-panel">
  <div class="side-panel-header">
    <div class="side-panel-title">
      <i class="fa-solid fa-puzzle-piece"></i>
      <span>Morpheme Segmentation</span>
    </div>
    <button
      type="button"
      class="panel-close-btn"
      onclick={onClose}
      title="Close morpheme segmentation panel"
      aria-label="Close"
    >
      <i class="fa-solid fa-xmark"></i>
    </button>
  </div>

  <div class="panel-body">
    <div class="morf-stack">
      <!-- Audio Range Selection -->
      {#if audioState.totalAudioDuration > 0}
        <div class="section-card">
          <div class="range-head">
            <span>Range</span>
            {#if audioState.isIntervalSelected}
              <button
                type="button"
                class="btn-reset-interval"
                onclick={() => {
                  audioState.resetInterval();
                  requestAnimationFrame(() =>
                    transcriptState.drawVerticalWaveform(),
                  );
                }}
                title="Use entire audio recording"
              >
                Reset to full
              </button>
            {/if}
          </div>
          <IntervalPicker />
        </div>
      {/if}

      <!-- 1. Source & Target Tiers -->
      <div class="section-card">
        <div class="field-label-row">
          <label for="morf-source-tier" class="field-label">Source Tier</label>
          <span class="meta-pill">{sourceNonEmptyInRangeCount} non-empty</span>
        </div>

        <select
          id="morf-source-tier"
          class="morf-select-input"
          bind:value={sourceTier}
          disabled={isSegmenting || isTrainingModel}
          title="Select which tier provides the input words to segment"
        >
          <option value="main">{mainTierTitle}</option>
          {#each sentenceSubTiers as tier (tier.id)}
            <option value={String(tier.id)}>
              {tier.name} (Sub-tier #{tier.id})
            </option>
          {/each}
        </select>

        <div class="field-label-row target-label-row">
          <span class="field-label">Target</span>
          {#if targetMode === 'new'}
            <span
              class="meta-pill {!canCreateNewTier ? 'pill-warn' : ''}"
              title="Project sub-tiers used"
            >
              {allSubTiers.length} / {MAX_SUB_TIERS} tiers
            </span>
          {/if}
        </div>

        <div
          class="target-mode-tabs {otherTargetTiers.length > 0
            ? 'has-three'
            : ''}"
          role="radiogroup"
          aria-label="Segmentation target destination"
        >
          <button
            type="button"
            class="target-mode-btn {targetMode === 'overwrite' ? 'active' : ''}"
            onclick={() => (targetMode = 'overwrite')}
            disabled={isSegmenting || isTrainingModel}
            title="Replace words directly in the selected Source Tier"
          >
            Overwrite
          </button>
          <button
            type="button"
            class="target-mode-btn {targetMode === 'new' ? 'active' : ''}"
            onclick={() => (targetMode = 'new')}
            disabled={isSegmenting || isTrainingModel}
            title="Create a new sentence sub-tier with the segmented output"
          >
            New Tier
          </button>
          {#if otherTargetTiers.length > 0}
            <button
              type="button"
              class="target-mode-btn {targetMode === 'existing'
                ? 'active'
                : ''}"
              onclick={() => (targetMode = 'existing')}
              disabled={isSegmenting || isTrainingModel}
              title="Write segmented output into another existing tier"
            >
              Existing Tier
            </button>
          {/if}
        </div>

        {#if targetMode === 'overwrite'}
          <div class="target-hint">
            Writes segmented words directly into <strong
              >{getSourceTierLabel()}</strong
            > (supports Ctrl+Z Undo).
          </div>
        {:else if targetMode === 'new'}
          {#if canCreateNewTier}
            <div class="inline-field-row">
              <label for="morf-new-tier-name" class="nested-label"
                >Tier Name:</label
              >
              <input
                id="morf-new-tier-name"
                type="text"
                class="morf-text-input"
                placeholder="e.g. Morphemes"
                bind:value={newTierName}
                disabled={isSegmenting || isTrainingModel}
              />
            </div>
          {:else}
            <div class="limit-warning">
              <i class="fa-solid fa-triangle-exclamation"></i>
              <span>
                Project already has the maximum of {MAX_SUB_TIERS} sub-tiers. Use
                <strong>Overwrite</strong>
                or <strong>Existing Tier</strong>, or remove a tier in
                <button
                  type="button"
                  class="btn-link-inline"
                  onclick={() => projectState.openProjectSettings('subtiers')}
                >
                  Project Settings
                </button>.
              </span>
            </div>
          {/if}
        {:else if targetMode === 'existing'}
          <select
            class="morf-select-input"
            bind:value={existingTargetTierId}
            disabled={isSegmenting || isTrainingModel}
            aria-label="Target existing tier"
          >
            {#each otherTargetTiers as t (t.id)}
              <option value={String(t.id)}>{t.name}</option>
            {/each}
          </select>

          <label class="check-row">
            <input
              type="checkbox"
              bind:checked={overwriteNonEmptyTarget}
              disabled={isSegmenting || isTrainingModel}
            />
            <span>Overwrite non-empty target segments</span>
          </label>
        {/if}

        <div class="inline-field-row">
          <label for="morf-delimiter-select" class="nested-label"
            >Delimiter:</label
          >
          <select
            id="morf-delimiter-select"
            class="morf-select-input is-compact"
            bind:value={delimiter}
            disabled={isSegmenting || isTrainingModel}
            title="Boundary character inserted between segmented morphs"
          >
            <option value="-">Hyphen (-)</option>
            <option value="=">Clitic / Equal (=)</option>
            <option value="·">Middle Dot (·)</option>
            <option value="+">Plus (+)</option>
          </select>
        </div>

        <label
          class="check-row"
          title="When checked, words already containing '-' or '=' are kept untouched and used as semi-supervised constraints. Leave unchecked when testing different hyperparameters so words are cleanly re-segmented."
        >
          <input
            type="checkbox"
            bind:checked={preserveExistingSplits}
            disabled={isSegmenting || isTrainingModel}
          />
          <span
            >Keep existing manual splits (<code>-</code>, <code>=</code>)</span
          >
        </label>
      </div>

      <!-- 2. Morfessor Engine (Baseline vs FlatCat) & Parameters -->
      <div class="section-card model-card">
        <div class="model-card-header">
          <span class="field-label">Morfessor Model</span>

          <div class="model-header-tools">
            <button
              type="button"
              class="btn-mini-tool"
              onclick={() =>
                showTrainDrawer ? (showTrainDrawer = false) : openTrainDrawer()}
              disabled={isSegmenting || isTrainingModel}
              title="Train and save a reusable Morfessor or FlatCat model across selected projects"
            >
              <i class="fa-solid fa-floppy-disk"></i>
              <span>{showTrainDrawer ? 'Close' : 'Train & Save'}</span>
            </button>

            <button
              type="button"
              class="btn-mini-tool"
              onclick={() => importInputEl?.click()}
              disabled={isSegmenting || isTrainingModel}
              title="Import a saved Morfessor or FlatCat model (.morfessor.json)"
            >
              <i class="fa-solid fa-file-import"></i>
              <span>Import</span>
            </button>
            <input
              type="file"
              accept=".json,application/json"
              bind:this={importInputEl}
              onchange={handleImportModelFile}
              style="display: none;"
            />
          </div>
        </div>

        <div class="model-selector-row">
          <select
            class="morf-select-input"
            bind:value={selectedModelId}
            disabled={isSegmenting || isTrainingModel}
            aria-label="Select Morfessor model"
          >
            <option value="">
              Auto-train on corpus ({modelType === 'flatcat'
                ? 'FlatCat'
                : 'Baseline'})
            </option>
            {#each morfessorModelState.models as m (m.id)}
              {@const mType =
                m.modelType === 'flatcat' || m.meta?.modelType === 'flatcat'
                  ? 'FlatCat'
                  : 'Baseline'}
              <option value={m.id}>
                {m.title} ({mType} &bull; {m.meta?.morphTypesCount || 0} morphs)
              </option>
            {/each}
          </select>

          {#if selectedSavedModel}
            <button
              type="button"
              class="btn-icon-tool"
              onclick={handleExportSelectedModel}
              title="Export Morfessor model (.morfessor.json)"
              aria-label="Export Morfessor model"
            >
              <i class="fa-solid fa-file-export"></i>
            </button>
            <button
              type="button"
              class="btn-icon-tool is-danger"
              onclick={handleDeleteSelectedModel}
              title="Delete selected Morfessor model"
              aria-label="Delete Morfessor model"
            >
              <i class="fa-solid fa-trash-can"></i>
            </button>
          {/if}
        </div>

        {#if !selectedSavedModel || showTrainDrawer}
          <div class="param-block">
            <div
              class="target-mode-tabs"
              role="radiogroup"
              aria-label="Morfessor algorithm variant"
            >
              <button
                type="button"
                class="target-mode-btn {modelType === 'baseline'
                  ? 'active'
                  : ''}"
                onclick={() => (modelType = 'baseline')}
                disabled={isSegmenting || isTrainingModel}
                title="Morfessor 2.0 Baseline (Virpioja et al. 2013): fast unigram MDL segmenter, ideal for stems and suffixes"
              >
                Morfessor Baseline
              </button>
              <button
                type="button"
                class="target-mode-btn {modelType === 'flatcat'
                  ? 'active'
                  : ''}"
                onclick={() => (modelType = 'flatcat')}
                disabled={isSegmenting || isTrainingModel}
                title="Morfessor FlatCat (Grönroos et al. 2014): Prefix–Stem–Suffix HMM with context variety priors; detects prefixes cleanly and avoids 1-char fragments"
              >
                Morfessor FlatCat
              </button>
            </div>
            <div
              class="granularity-mode-tabs"
              role="radiogroup"
              aria-label="Granularity tuning method"
            >
              <button
                type="button"
                class="granularity-mode-btn {granularityMode === 'manual'
                  ? 'active'
                  : ''}"
                onclick={() => (granularityMode = 'manual')}
                disabled={isSegmenting || isTrainingModel}
                title="Adjust splitting tendency directly (maps to Morfessor's corpus weight α)"
              >
                Splitting Granularity
              </button>
              <button
                type="button"
                class="granularity-mode-btn {granularityMode === 'morph-length'
                  ? 'active'
                  : ''}"
                onclick={() => (granularityMode = 'morph-length')}
                disabled={isSegmenting || isTrainingModel}
                title="Automatically tune Morfessor's α each epoch toward an expected average morpheme length"
              >
                Target Morph Length
              </button>
            </div>

            {#if granularityMode === 'manual'}
              <div class="granularity-control">
                <div class="field-label-row">
                  <label for="morf-granularity-slider" class="nested-label">
                    Granularity:
                    <strong>{currentGranularity.label}</strong>
                  </label>
                  <span
                    class="meta-pill"
                    title="Underlying Morfessor MDL corpus weight hyperparameter (α)"
                  >
                    &alpha; = {Number(corpusWeight).toFixed(2)}
                  </span>
                </div>
                <input
                  id="morf-granularity-slider"
                  type="range"
                  min="0"
                  max="8"
                  step="1"
                  bind:value={granularityStep}
                  class="morf-slider is-full"
                  disabled={isSegmenting || isTrainingModel}
                  title="Left = fewer splits (good for isolating languages); Right = more splits (good for agglutinative/polysynthetic languages or small corpora)"
                />
                <div class="scale-endpoints">
                  <span>&larr; Fewer splits (stems)</span>
                  <span>More splits (affixes) &rarr;</span>
                </div>
              </div>
            {:else}
              <div class="granularity-control">
                <div class="field-label-row">
                  <label for="morf-target-len-slider" class="nested-label">
                    Target avg. morph:
                    <strong>{Number(targetMorphLength).toFixed(1)} chars</strong>
                  </label>
                  <span
                    class="meta-pill"
                    title="Morfessor MorphLengthCorpusWeight auto-tunes α between epochs"
                  >
                    Auto &alpha;
                  </span>
                </div>
                <input
                  id="morf-target-len-slider"
                  type="range"
                  min="2"
                  max="7"
                  step="0.5"
                  bind:value={targetMorphLength}
                  class="morf-slider is-full"
                  disabled={isSegmenting || isTrainingModel}
                  title="Expected average number of characters per morpheme in this language; Morfessor tunes α automatically to match it"
                />
                <div class="scale-endpoints">
                  <span>&larr; Shorter morphs (2.0)</span>
                  <span>Longer stems (7.0) &rarr;</span>
                </div>
              </div>
            {/if}

            <div class="inline-field-row">
              <label for="morf-dampening-select" class="nested-label"
                >Word Counting:</label
              >
              <select
                id="morf-dampening-select"
                class="morf-select-input"
                bind:value={countDampening}
                disabled={isSegmenting || isTrainingModel}
                title="Word types (ones): counts each distinct word once so frequent function words do not drown out rare inflected forms. Softened (log): weights words by 1 + ln(count) to reduce typo noise. All word tokens (none): uses raw text frequency."
              >
                <option value="ones">
                  Word types — each word once (Recommended)
                </option>
                <option value="log">
                  Softened token frequency (log)
                </option>
                <option value="none">
                  All word tokens — exact frequency
                </option>
              </select>
            </div>

            {#if modelType === 'flatcat'}
              <div class="inline-field-row">
                <label for="morf-ppl-select" class="nested-label"
                  >Affix Detection:</label
                >
                <select
                  id="morf-ppl-select"
                  class="morf-select-input"
                  bind:value={perplexityThreshold}
                  disabled={isSegmenting || isTrainingModel}
                  title="Controls FlatCat's stem-variety (perplexity) threshold relative to your corpus size: Permissive detects rarer prefixes/affixes on fewer stems; Strict splits only highly productive affixes."
                >
                  <option value="permissive">
                    Permissive — catch rarer prefixes &amp; affixes
                  </option>
                  <option value="auto">
                    Balanced — auto-scaled to corpus (Recommended)
                  </option>
                  <option value="moderate">
                    Moderate — recurring affixes only
                  </option>
                  <option value="strict">
                    Strict — highly productive affixes only
                  </option>
                </select>
              </div>

              <label
                class="check-row"
                title="Applies FlatCat's HeuristicPostprocessor to merge or retag residual non-morpheme fragments (ZZZ), eliminating spurious 1-character splits"
              >
                <input
                  type="checkbox"
                  bind:checked={removeNonmorphemes}
                  disabled={isSegmenting || isTrainingModel}
                />
                <span>Merge non-morpheme fragments (<code>ZZZ</code>)</span>
              </label>
            {/if}

            <label
              class="check-row {!hasLexicon ? 'is-muted' : ''}"
              title="Include headwords from the project's Active Lexicon in unsupervised training"
            >
              <input
                type="checkbox"
                bind:checked={includeLexiconWords}
                disabled={isSegmenting || isTrainingModel || !hasLexicon}
              />
              <span>
                Include Active Lexicon words
                {#if hasLexicon}
                  <span class="meta-pill">{lexiconEntriesCount}</span>
                {:else}
                  <button
                    type="button"
                    class="btn-link-inline"
                    onclick={() => projectState.openProjectSettings('main')}
                  >
                    Link in Settings
                  </button>
                {/if}
              </span>
            </label>

            {#if !showTrainDrawer}
              <label
                class="check-row {otherProjectsWithTextCount === 0
                  ? 'is-muted'
                  : ''}"
                title="Include utterances from other saved projects to enlarge the unsupervised vocabulary"
              >
                <input
                  type="checkbox"
                  bind:checked={includeOtherProjects}
                  disabled={isSegmenting ||
                    isTrainingModel ||
                    otherProjectsWithTextCount === 0}
                />
                <span>
                  Include Other Saved Projects
                  <span class="meta-pill"
                    >{otherProjectsWithTextCount} avail</span
                  >
                </span>
              </label>
            {/if}
          </div>
        {/if}

        {#if showTrainDrawer}
          <div class="train-drawer">
            <div class="inline-field-row">
              <label for="morf-model-title" class="nested-label"
                >Model Name:</label
              >
              <input
                id="morf-model-title"
                type="text"
                class="morf-text-input"
                placeholder="e.g. Bislama Morfessor"
                bind:value={newModelTitle}
                disabled={isTrainingModel}
              />
            </div>

            <div class="train-projects-box">
              <div class="nested-label">
                Training Projects ({trainProjectIds.size} selected):
              </div>
              <div class="train-projects-list">
                {#each trainableProjects as item (item.id)}
                  {@const checked = trainProjectIds.has(item.id)}
                  <div class="train-proj-item">
                    <label class="train-proj-check">
                      <input
                        type="checkbox"
                        {checked}
                        onchange={() => toggleTrainProject(item.id)}
                        disabled={isTrainingModel}
                      />
                      <span class="train-proj-title" title={item.title}>
                        {item.title}
                      </span>
                      {#if item.isCurrent}
                        <span class="proj-cur-tag">Current</span>
                      {/if}
                    </label>

                    {#if item.tierOptions.length > 1}
                      <select
                        class="proj-tier-mini-select"
                        bind:value={trainProjectTierMap[item.id]}
                        disabled={isTrainingModel}
                      >
                        {#each item.tierOptions as topt (topt.key)}
                          <option value={topt.key}>{topt.name}</option>
                        {/each}
                      </select>
                    {/if}
                  </div>
                {/each}
              </div>
            </div>

            <button
              type="button"
              class="btn-train-submit"
              onclick={handleTrainAndSaveModel}
              disabled={isTrainingModel}
            >
              {#if isTrainingModel}
                <i class="fa-solid fa-spinner fa-spin"></i>
                <span>Training Morfessor ({trainProgressPct}%)...</span>
              {:else}
                <i class="fa-solid fa-bolt"></i>
                <span>Train &amp; Save Model</span>
              {/if}
            </button>
          </div>
        {/if}
      </div>

      <!-- 3. Action & Status -->
      <div class="action-container">
        <div class="status-box">
          {#if segmentsCount === 0}
            <span class="status-chip chip-neutral">
              <i class="fa-solid fa-circle-info"></i>
              <span>No segments in project</span>
            </span>
          {:else if audioState.isIntervalSelected && rangeSegmentsCount === 0}
            <span class="status-chip chip-warning">
              <i class="fa-solid fa-crop-simple"></i>
              <span>No segments in range</span>
            </span>
          {:else if lastStats}
            <span class="status-chip chip-success">
              <i class="fa-solid fa-circle-check"></i>
              <span>
                Split <strong>{lastStats.segmentedWordsCount}</strong> word{lastStats.segmentedWordsCount ===
                1
                  ? ''
                  : 's'}
              </span>
            </span>
          {:else}
            <span class="status-chip chip-info">
              <i class="fa-solid fa-puzzle-piece"></i>
              <span>
                Ready &bull; {sourceNonEmptyInRangeCount} segment{sourceNonEmptyInRangeCount ===
                1
                  ? ''
                  : 's'}
              </span>
            </span>
          {/if}
        </div>

        <div class="actions-cluster">
          <button
            type="button"
            class="btn-run-action"
            onclick={() => handleRunSegmentation(false)}
            disabled={isSegmenting ||
              isTrainingModel ||
              segmentsCount === 0 ||
              rangeSegmentsCount === 0 ||
              (targetMode === 'new' && !canCreateNewTier)}
            title={audioState.isIntervalSelected
              ? 'Segment morphemes for utterances in the selected audio range'
              : 'Segment morphemes across all utterances'}
          >
            {#if isSegmenting}
              <i class="fa-solid fa-spinner fa-spin"></i>
              <span>Segmenting...</span>
            {:else}
              <i class="fa-solid fa-wand-magic-sparkles"></i>
              <span>
                Segment {audioState.isIntervalSelected ? 'Range' : 'All'} ({rangeSegmentsCount})
              </span>
            {/if}
          </button>

          {#if selectedSegmentId}
            <button
              type="button"
              class="btn-run-single"
              onclick={() => handleRunSegmentation(true)}
              disabled={isSegmenting ||
                isTrainingModel ||
                (targetMode === 'new' && !canCreateNewTier)}
              title="Segment morphemes in the currently selected segment only"
            >
              <i class="fa-solid fa-puzzle-piece"></i>
              <span>Selected</span>
            </button>
          {/if}

          <button
            type="button"
            class="panel-close-btn mobile-only-close"
            onclick={onClose}
            title="Close morpheme segmentation panel"
            aria-label="Close"
          >
            <i class="fa-solid fa-xmark"></i>
          </button>
        </div>
      </div>
    </div>
  </div>

  {#if feedbackMessage}
    <div class="panel-alert alert-{feedbackType}">
      <div class="alert-content">
        <i
          class="fa-solid {feedbackType === 'success'
            ? 'fa-circle-check'
            : feedbackType === 'error'
              ? 'fa-circle-xmark'
              : feedbackType === 'warning'
                ? 'fa-triangle-exclamation'
                : 'fa-circle-info'}"
        ></i>
        <span>{feedbackMessage}</span>
      </div>

      {#if lastStats}
        <div class="stats-pills">
          <span class="stats-pill">Words: {lastStats.totalWords}</span>
          <span class="stats-pill pill-split">
            Split: {lastStats.segmentedWordsCount}
          </span>
          <span class="stats-pill">Morphs: {lastStats.totalMorphsCount}</span>
          {#if lastStats.morphInventory}
            <span class="stats-pill">
              Lexicon: {lastStats.morphInventory}
            </span>
          {/if}
        </div>
      {/if}
    </div>
  {/if}
</div>

<style>
  .inline-settings-panel {
    background: var(--bg-hover, #f8fafc);
    border: 1px solid var(--border-color, #cbd5e1);
    border-radius: 8px;
    box-shadow: 0 2px 8px rgba(15, 23, 42, 0.04);
    display: flex;
    flex-direction: column;
    height: 100%;
    max-height: 100%;
    min-height: 0;
    margin: 0;
    animation: slideDown 0.16s ease-out;
    z-index: 10;
    overflow: hidden;
  }

  :global([data-theme='dark']) .inline-settings-panel {
    background: #0f172a;
    border-color: #334155;
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.28);
  }

  @keyframes slideDown {
    from {
      opacity: 0;
      transform: translateY(-6px);
    }
    to {
      opacity: 1;
      transform: translateY(0);
    }
  }

  .panel-body {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: 8px 12px;
  }

  .morf-stack {
    display: flex;
    flex-direction: column;
    gap: 9px;
  }

  .section-card {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 8px 10px;
    border-radius: 6px;
    border: 1px solid var(--border-color, #e2e8f0);
    background: var(--bg-card, #ffffff);
  }

  :global([data-theme='dark']) .section-card {
    background: #1e293b;
    border-color: #334155;
  }

  .model-card {
    border-color: rgba(99, 102, 241, 0.35);
  }

  :global([data-theme='dark']) .model-card {
    border-color: rgba(129, 140, 248, 0.35);
  }

  .range-head {
    display: flex;
    align-items: center;
    gap: 7px;
    font-size: 0.75rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.4px;
    color: var(--text-muted, #64748b);
    padding-bottom: 4px;
    border-bottom: 1px solid var(--border-color, #e2e8f0);
  }

  :global([data-theme='dark']) .range-head {
    border-bottom-color: rgba(255, 255, 255, 0.08);
  }

  .btn-reset-interval {
    margin-left: auto;
    background: transparent;
    border: none;
    font-size: 0.69rem;
    font-weight: 600;
    text-transform: none;
    color: #4f46e5;
    cursor: pointer;
    padding: 0;
    text-decoration: underline;
  }

  :global([data-theme='dark']) .btn-reset-interval {
    color: #818cf8;
  }

  .field-label-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
  }

  .target-label-row {
    margin-top: 3px;
  }

  .field-label {
    font-size: 0.73rem;
    font-weight: 700;
    color: var(--text-muted, #64748b);
    margin: 0;
  }

  .nested-label {
    font-size: 0.71rem;
    font-weight: 600;
    color: var(--text-muted, #64748b);
    white-space: nowrap;
  }

  .meta-pill {
    font-size: 0.66rem;
    font-weight: 600;
    padding: 0 5px;
    border-radius: 4px;
    background: rgba(148, 163, 184, 0.16);
    color: var(--text-muted, #475569);
  }

  .meta-pill.pill-warn {
    background: rgba(245, 158, 11, 0.18);
    color: #b45309;
  }

  :global([data-theme='dark']) .meta-pill {
    background: rgba(148, 163, 184, 0.2);
    color: #cbd5e1;
  }

  :global([data-theme='dark']) .meta-pill.pill-warn {
    background: rgba(251, 191, 36, 0.22);
    color: #fbbf24;
  }

  .morf-select-input {
    width: 100%;
    height: 29px;
    padding: 0 8px;
    font-size: 0.75rem;
    font-weight: 600;
    border-radius: 5px;
    border: 1px solid var(--border-color, #cbd5e1);
    background-color: var(--bg-card, #ffffff);
    color: var(--text-heading, #0f172a);
    cursor: pointer;
    box-sizing: border-box;
  }

  .morf-select-input.is-compact {
    height: 26px;
    font-size: 0.72rem;
    padding: 0 6px;
  }

  .morf-select-input:focus,
  .morf-text-input:focus {
    border-color: #6366f1;
    outline: none;
    box-shadow: 0 0 0 2px rgba(99, 102, 241, 0.18);
  }

  :global([data-theme='dark']) .morf-select-input {
    background-color: #0f172a;
    border-color: #475569;
    color: #f1f5f9;
  }

  .morf-text-input {
    width: 100%;
    height: 27px;
    padding: 2px 7px;
    font-size: 0.75rem;
    border-radius: 5px;
    border: 1px solid var(--border-color, #cbd5e1);
    background: var(--bg-card, #ffffff);
    color: var(--text-heading, #0f172a);
    box-sizing: border-box;
  }

  :global([data-theme='dark']) .morf-text-input {
    background: #0f172a;
    border-color: #475569;
    color: #f8fafc;
  }

  .target-mode-tabs {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 4px;
  }

  .target-mode-tabs.has-three {
    grid-template-columns: 1fr 1fr 1fr;
  }

  .target-mode-btn {
    height: 26px;
    font-size: 0.72rem;
    font-weight: 600;
    border-radius: 5px;
    border: 1px solid var(--border-color, #cbd5e1);
    background: var(--bg-hover, #f8fafc);
    color: var(--text-muted, #64748b);
    cursor: pointer;
    transition: all 0.12s ease;
  }

  .target-mode-btn.active {
    background: #4f46e5;
    border-color: #4f46e5;
    color: #ffffff;
  }

  .target-mode-btn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  :global([data-theme='dark']) .target-mode-btn:not(.active) {
    background: #0f172a;
    border-color: #475569;
    color: #94a3b8;
  }

  :global([data-theme='dark']) .target-mode-btn.active {
    background: #6366f1;
    border-color: #6366f1;
  }

  .target-hint {
    font-size: 0.7rem;
    color: var(--text-muted, #64748b);
    line-height: 1.35;
  }

  .limit-warning {
    display: flex;
    align-items: flex-start;
    gap: 6px;
    padding: 6px 8px;
    border-radius: 5px;
    background: rgba(245, 158, 11, 0.12);
    border: 1px solid rgba(245, 158, 11, 0.3);
    color: #92400e;
    font-size: 0.71rem;
    line-height: 1.35;
  }

  :global([data-theme='dark']) .limit-warning {
    background: rgba(245, 158, 11, 0.16);
    color: #fde68a;
  }

  .inline-field-row {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    align-items: center;
    gap: 6px;
  }

  .check-row {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 0.74rem;
    color: var(--text-base, #334155);
    cursor: pointer;
    user-select: none;
  }

  .check-row.is-muted {
    color: var(--text-muted, #64748b);
  }

  :global([data-theme='dark']) .check-row {
    color: #e2e8f0;
  }

  .check-row input[type='checkbox'] {
    margin: 0;
    cursor: pointer;
    accent-color: #4f46e5;
  }

  .btn-link-inline {
    border: none;
    background: transparent;
    padding: 0;
    font-size: 0.71rem;
    font-weight: 600;
    color: var(--primary-color, #0284c7);
    text-decoration: underline;
    cursor: pointer;
  }

  :global([data-theme='dark']) .btn-link-inline {
    color: #38bdf8;
  }

  .model-card-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
  }

  .model-header-tools {
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }

  .btn-mini-tool {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    height: 23px;
    padding: 0 7px;
    font-size: 0.69rem;
    font-weight: 600;
    border-radius: 4px;
    border: 1px solid var(--border-color, #cbd5e1);
    background: var(--bg-hover, #f8fafc);
    color: var(--text-base, #334155);
    cursor: pointer;
  }

  .btn-mini-tool:hover:not(:disabled) {
    border-color: #6366f1;
    color: #4f46e5;
  }

  :global([data-theme='dark']) .btn-mini-tool {
    background: #0f172a;
    border-color: #475569;
    color: #e2e8f0;
  }

  .model-selector-row {
    display: flex;
    align-items: center;
    gap: 4px;
  }

  .btn-icon-tool {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    flex-shrink: 0;
    border-radius: 5px;
    border: 1px solid var(--border-color, #cbd5e1);
    background: var(--bg-hover, #f8fafc);
    color: var(--text-base, #475569);
    font-size: 0.74rem;
    cursor: pointer;
  }

  .btn-icon-tool:hover {
    border-color: #6366f1;
    color: #4f46e5;
  }

  .btn-icon-tool.is-danger:hover {
    border-color: #ef4444;
    color: #ef4444;
  }

  :global([data-theme='dark']) .btn-icon-tool {
    background: #0f172a;
    border-color: #475569;
    color: #cbd5e1;
  }

  .param-block {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding-top: 4px;
    border-top: 1px dashed var(--border-color, #e2e8f0);
  }

  :global([data-theme='dark']) .param-block {
    border-top-color: #334155;
  }

  .granularity-mode-tabs {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 4px;
  }

  .granularity-mode-btn {
    height: 24px;
    font-size: 0.69rem;
    font-weight: 600;
    border-radius: 4px;
    border: 1px solid var(--border-color, #cbd5e1);
    background: var(--bg-hover, #f8fafc);
    color: var(--text-muted, #64748b);
    cursor: pointer;
    transition: all 0.12s ease;
  }

  .granularity-mode-btn.active {
    background: rgba(99, 102, 241, 0.14);
    border-color: #6366f1;
    color: #4338ca;
  }

  .granularity-mode-btn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  :global([data-theme='dark']) .granularity-mode-btn:not(.active) {
    background: #0f172a;
    border-color: #475569;
    color: #94a3b8;
  }

  :global([data-theme='dark']) .granularity-mode-btn.active {
    background: rgba(129, 140, 248, 0.22);
    border-color: #818cf8;
    color: #c7d2fe;
  }

  .granularity-control {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .morf-slider {
    flex: 1;
    max-width: 145px;
    accent-color: #4f46e5;
    cursor: pointer;
  }

  .morf-slider.is-full {
    width: 100%;
    max-width: none;
    margin: 2px 0 0;
  }

  .scale-endpoints {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 0.64rem;
    color: var(--text-muted, #64748b);
    user-select: none;
  }

  .train-drawer {
    display: flex;
    flex-direction: column;
    gap: 7px;
    padding-top: 6px;
    border-top: 1px dashed var(--border-color, #cbd5e1);
  }

  :global([data-theme='dark']) .train-drawer {
    border-top-color: #334155;
  }

  .train-projects-box {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .train-projects-list {
    max-height: 120px;
    overflow-y: auto;
    border: 1px solid var(--border-color, #e2e8f0);
    border-radius: 5px;
    padding: 4px 6px;
    background: var(--bg-hover, #f8fafc);
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  :global([data-theme='dark']) .train-projects-list {
    background: #0f172a;
    border-color: #334155;
  }

  .train-proj-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    font-size: 0.72rem;
  }

  .train-proj-check {
    display: flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
    cursor: pointer;
  }

  .train-proj-title {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-weight: 600;
    color: var(--text-heading, #1e293b);
  }

  :global([data-theme='dark']) .train-proj-title {
    color: #e2e8f0;
  }

  .proj-cur-tag {
    font-size: 0.62rem;
    font-weight: 700;
    padding: 0 4px;
    border-radius: 3px;
    background: rgba(99, 102, 241, 0.15);
    color: #4f46e5;
    flex-shrink: 0;
  }

  :global([data-theme='dark']) .proj-cur-tag {
    background: rgba(129, 140, 248, 0.22);
    color: #a5b4fc;
  }

  .proj-tier-mini-select {
    font-size: 0.68rem;
    padding: 1px 4px;
    border-radius: 4px;
    border: 1px solid var(--border-color, #cbd5e1);
    background: var(--bg-card, #ffffff);
    color: var(--text-base, #334155);
    max-width: 115px;
  }

  :global([data-theme='dark']) .proj-tier-mini-select {
    background: #1e293b;
    border-color: #475569;
    color: #e2e8f0;
  }

  .btn-train-submit {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    height: 29px;
    border-radius: 5px;
    border: none;
    background: #4f46e5;
    color: #ffffff;
    font-size: 0.74rem;
    font-weight: 700;
    cursor: pointer;
  }

  .btn-train-submit:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }

  .action-container {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
    padding-top: 2px;
  }

  .status-chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 4px 8px;
    border-radius: 6px;
    font-size: 0.72rem;
    font-weight: 600;
    white-space: nowrap;
  }

  .chip-info {
    background: rgba(99, 102, 241, 0.1);
    color: #4f46e5;
    border: 1px solid rgba(99, 102, 241, 0.25);
  }

  .chip-success {
    background: rgba(16, 185, 129, 0.12);
    color: #059669;
    border: 1px solid rgba(16, 185, 129, 0.25);
  }

  .chip-warning {
    background: rgba(245, 158, 11, 0.12);
    color: #d97706;
    border: 1px solid rgba(245, 158, 11, 0.25);
  }

  .chip-neutral {
    background: rgba(100, 116, 139, 0.1);
    color: #64748b;
    border: 1px solid rgba(100, 116, 139, 0.25);
  }

  :global([data-theme='dark']) .chip-info {
    background: rgba(129, 140, 248, 0.16);
    color: #a5b4fc;
    border-color: rgba(129, 140, 248, 0.3);
  }

  :global([data-theme='dark']) .chip-success {
    background: rgba(52, 211, 153, 0.15);
    color: #34d399;
    border-color: rgba(52, 211, 153, 0.3);
  }

  :global([data-theme='dark']) .chip-warning {
    background: rgba(251, 191, 36, 0.15);
    color: #fbbf24;
    border-color: rgba(251, 191, 36, 0.3);
  }

  .actions-cluster {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-left: auto;
  }

  .btn-run-action {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 30px;
    padding: 0 12px;
    font-size: 0.76rem;
    font-weight: 700;
    border-radius: 6px;
    background: #4f46e5;
    color: #ffffff;
    border: 1px solid #4338ca;
    cursor: pointer;
    transition: all 0.14s ease;
    white-space: nowrap;
    box-shadow: 0 1px 3px rgba(79, 70, 229, 0.28);
  }

  .btn-run-action:hover:not(:disabled) {
    background: #4338ca;
    transform: translateY(-1px);
  }

  .btn-run-action:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }

  :global([data-theme='dark']) .btn-run-action {
    background: #6366f1;
    border-color: #818cf8;
  }

  :global([data-theme='dark']) .btn-run-action:hover:not(:disabled) {
    background: #4f46e5;
  }

  .btn-run-single {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 30px;
    padding: 0 9px;
    font-size: 0.74rem;
    font-weight: 600;
    border-radius: 6px;
    background: var(--bg-card, #ffffff);
    color: var(--text-base, #334155);
    border: 1px solid var(--border-color, #cbd5e1);
    cursor: pointer;
    white-space: nowrap;
  }

  .btn-run-single:hover:not(:disabled) {
    border-color: #6366f1;
    color: #4f46e5;
  }

  :global([data-theme='dark']) .btn-run-single {
    background: #1e293b;
    border-color: #334155;
    color: #cbd5e1;
  }

  .panel-close-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    border: 1px solid transparent;
    background: transparent;
    border-radius: 6px;
    color: var(--text-muted, #64748b);
    cursor: pointer;
    font-size: 0.85rem;
  }

  .panel-close-btn:hover {
    background: var(--bg-hover, #f1f5f9);
    color: var(--text-heading, #0f172a);
  }

  :global([data-theme='dark']) .panel-close-btn {
    color: #94a3b8;
  }

  :global([data-theme='dark']) .panel-close-btn:hover {
    background: #334155;
    color: #f8fafc;
  }

  .panel-alert {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 6px 12px;
    font-size: 0.73rem;
    border-top: 1px solid var(--border-color, #cbd5e1);
    flex-wrap: wrap;
  }

  .alert-content {
    display: flex;
    align-items: center;
    gap: 7px;
    font-weight: 500;
  }

  .alert-success {
    background: #ecfdf5;
    color: #065f46;
  }

  :global([data-theme='dark']) .alert-success {
    background: rgba(16, 185, 129, 0.15);
    color: #6ee7b7;
  }

  .alert-warning {
    background: #fffbeb;
    color: #92400e;
  }

  :global([data-theme='dark']) .alert-warning {
    background: rgba(245, 158, 11, 0.15);
    color: #fde68a;
  }

  .alert-error {
    background: #fef2f2;
    color: #991b1b;
  }

  :global([data-theme='dark']) .alert-error {
    background: rgba(239, 68, 68, 0.15);
    color: #fca5a5;
  }

  .alert-info {
    background: #eef2ff;
    color: #3730a3;
  }

  :global([data-theme='dark']) .alert-info {
    background: rgba(99, 102, 241, 0.16);
    color: #c7d2fe;
  }

  .stats-pills {
    display: flex;
    align-items: center;
    gap: 5px;
    flex-wrap: wrap;
  }

  .stats-pill {
    font-size: 0.67rem;
    font-weight: 700;
    padding: 1px 6px;
    border-radius: 4px;
    background: rgba(0, 0, 0, 0.06);
  }

  .pill-split {
    background: rgba(99, 102, 241, 0.18);
    color: #3730a3;
  }

  :global([data-theme='dark']) .pill-split {
    background: rgba(129, 140, 248, 0.25);
    color: #c7d2fe;
  }

  .side-panel-header {
    display: none;
  }

  @media (min-width: 1081px) {
    .inline-settings-panel {
      height: 100%;
      max-height: 100%;
      min-height: 0;
      border-radius: 8px;
      border: 1px solid var(--border-color, #cbd5e1);
      animation: none;
      overflow: hidden;
    }

    :global([data-theme='dark']) .inline-settings-panel {
      border-color: #334155;
    }

    .side-panel-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 10px 12px;
      min-height: 44px;
      box-sizing: border-box;
      border-bottom: 1px solid var(--border-color, #cbd5e1);
      background: var(--bg-card, #ffffff);
      flex-shrink: 0;
    }

    :global([data-theme='dark']) .side-panel-header {
      background: #1e293b;
      border-bottom-color: #334155;
    }

    .side-panel-title {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 0.86rem;
      font-weight: 700;
      color: var(--text-heading, #0f172a);
    }

    :global([data-theme='dark']) .side-panel-title {
      color: #f8fafc;
    }

    .side-panel-title i {
      color: #6366f1;
    }

    :global([data-theme='dark']) .side-panel-title i {
      color: #818cf8;
    }

    .panel-body {
      padding: 10px 12px;
      overflow-y: auto;
      flex: 1 1 auto;
    }

    .mobile-only-close {
      display: none;
    }
  }
</style>
