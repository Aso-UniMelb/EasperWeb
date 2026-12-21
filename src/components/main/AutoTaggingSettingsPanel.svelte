<script>
  import { untrack } from 'svelte';
  import { appState } from '../../state/appState.svelte.js';
  import { audioState } from '../../state/audioState.svelte.js';
  import { projectState } from '../../state/projectState.svelte.js';
  import { lexiconState } from '../../state/lexiconState.svelte.js';
  import { transcriptState } from '../../state/transcriptState.svelte.js';
  import { tagSuggestionState } from '../../state/tagSuggestionState.svelte.js';
  import { taggerModelState } from '../../state/taggerModelState.svelte.js';
  import {
    autoTagSegments,
    getLexiconHeadwordField,
    resolveLexiconField,
  } from '../../utils/autoTagging.js';
  import { tokenizeWords, getWordAnnotations } from '../../utils/subTiers.js';
  import { isNoteTierSegment } from '../../utils/speakers.js';
  import IntervalPicker from './IntervalPicker.svelte';

  let { onClose = () => {} } = $props();

  // Ensure lexicons and CRF tagger models are initialized
  $effect(() => {
    if (!lexiconState.lexicons || lexiconState.lexicons.length === 0) {
      lexiconState.init();
    }
    if (!taggerModelState.isInitialized && !taggerModelState.isLoading) {
      taggerModelState.init();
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

  const wordSubTiers = $derived(
    (projectState.activeProject?.subTiers || []).filter(
      (t) => t.type === 'word' || t.type === 'morpheme',
    ),
  );

  const hasWordSubTiers = $derived(wordSubTiers.length > 0);

  let selectedTierId = $state(null);
  let selectedFieldName = $state('');
  let overwriteExisting = $state(false);
  let useCrfSource = $state(false);
  let selectedCrfModelId = $state('');
  let crfMinConfidencePct = $state(70);
  let useLexiconSource = $state(true);
  let useCurrentProjectSource = $state(true);
  let useOtherProjectsSource = $state(false);
  let useContextMatching = $state(false);
  let useFuzzyMatching = $state(false);
  let useContextFallback = $state(false);
  let isTagging = $state(false);
  let lastTagStats = $state(null);
  let tagFeedbackMessage = $state('');
  let tagFeedbackType = $state('info'); // 'success' | 'warning' | 'error' | 'info'

  // CRF Training / Fine-tuning UI state
  let showTrainDrawer = $state(false);
  let trainMode = $state('new'); // 'new' | 'finetune'
  let newModelTitle = $state('');
  let trainProjectIds = $state(new Set());
  let trainProjectTierMap = $state({}); // { [projectId]: subTierId }
  let trainIncludeLexicon = $state(false);
  let trainLexiconField = $state('');
  let trainEpochsChoice = $state('auto'); // 'auto' | '25' | '40' | '60'
  let exportStripBigrams = $state(false);
  let isTrainingCrf = $state(false);
  let trainProgressPct = $state(0);
  let importCrfInputEl = $state(null);

  // Sync selected tier
  $effect(() => {
    if (wordSubTiers.length > 0) {
      if (
        selectedTierId === null ||
        !wordSubTiers.some((t) => Number(t.id) === Number(selectedTierId))
      ) {
        selectedTierId = wordSubTiers[0].id;
      }
    } else {
      selectedTierId = null;
    }
  });

  const selectedTier = $derived(
    wordSubTiers.find((t) => Number(t.id) === Number(selectedTierId)) ||
      wordSubTiers[0] ||
      null,
  );

  const availableFields = $derived(
    activeLexicon?.fields
      ? activeLexicon.fields.filter(
          (f) => (f.name || '').trim().toLowerCase() !== 'headword',
        )
      : [],
  );

  // Sync selected field when tier or availableFields changes
  $effect(() => {
    if (!selectedTier || availableFields.length === 0) {
      selectedFieldName = '';
      return;
    }

    // 1. If tier already has lexiconField configured and it exists in fields
    if (
      selectedTier.lexiconField &&
      availableFields.some(
        (f) =>
          f.name.toLowerCase() === selectedTier.lexiconField.toLowerCase() ||
          f.id === selectedTier.lexiconField,
      )
    ) {
      const match = availableFields.find(
        (f) =>
          f.name.toLowerCase() === selectedTier.lexiconField.toLowerCase() ||
          f.id === selectedTier.lexiconField,
      );
      selectedFieldName = match.name;
      return;
    }

    // 2. If tier name matches a field name (e.g. "POS" -> "POS", "Gloss" -> "Gloss")
    const tierNameLower = (selectedTier.name || '').toLowerCase();
    const nameMatch = availableFields.find(
      (f) => (f.name || '').toLowerCase() === tierNameLower,
    );
    if (nameMatch) {
      selectedFieldName = nameMatch.name;
      return;
    }

    // 3. Fallback to existing selectedFieldName if valid, or first available field
    if (
      !selectedFieldName ||
      !availableFields.some((f) => f.name === selectedFieldName)
    ) {
      selectedFieldName = availableFields[0].name;
    }
  });

  const segmentsCount = $derived(transcriptState.segments.length);
  const rangeSegments = $derived(transcriptState.segmentsInSelectedRange);
  const rangeSegmentsCount = $derived(rangeSegments.length);
  const selectedSegmentId = $derived(transcriptState.selectedSegmentId);
  const selectedSegment = $derived(
    transcriptState.segments.find((s) => s.id === selectedSegmentId) || null,
  );

  const matchingOtherProjects = $derived(
    selectedTier ? tagSuggestionState.getMatchingOtherProjects(selectedTier) : [],
  );
  const matchingOtherProjectsCount = $derived(matchingOtherProjects.length);
  const enabledOtherProjects = $derived(
    matchingOtherProjects.filter((p) => p.enabled),
  );
  const effectiveUseOtherProjects = $derived(
    useOtherProjectsSource && enabledOtherProjects.length > 0,
  );

  const effectiveUseLexicon = $derived(
    useLexiconSource &&
      hasLexicon &&
      Boolean(selectedFieldName) &&
      lexiconEntriesCount > 0,
  );
  const selectedCrfModel = $derived(
    selectedCrfModelId
      ? taggerModelState.models.find((m) => m.id === selectedCrfModelId) || null
      : null,
  );
  const effectiveUseCrf = $derived(useCrfSource && Boolean(selectedCrfModel));
  const hasAnyTagSource = $derived(
    effectiveUseCrf ||
      effectiveUseLexicon ||
      useCurrentProjectSource ||
      effectiveUseOtherProjects,
  );

  // Sync selectedCrfModelId from selectedTier.taggerModelId when tier or loaded models change
  $effect(() => {
    const tierModelId = selectedTier?.taggerModelId || '';
    const models = taggerModelState.models || [];
    untrack(() => {
      if (tierModelId && models.some((m) => m.id === tierModelId)) {
        selectedCrfModelId = tierModelId;
      } else if (
        selectedCrfModelId &&
        !models.some((m) => m.id === selectedCrfModelId)
      ) {
        selectedCrfModelId = '';
      }
    });
  });

  function linkCrfModelToSelectedTier(modelId) {
    selectedCrfModelId = modelId || '';
    tagSuggestionState.invalidateAll();
    if (!selectedTier || !projectState.activeProject) return;
    if ((selectedTier.taggerModelId || '') === (modelId || '')) return;
    const curSubTiers = projectState.activeProject.subTiers || [];
    const updatedSubTiers = curSubTiers.map((t) =>
      Number(t.id) === Number(selectedTier.id)
        ? { ...t, taggerModelId: modelId || '' }
        : t,
    );
    projectState
      .updateProjectSettings(projectState.activeProject.id, {
        subTiers: updatedSubTiers,
      })
      .catch(() => {});
  }

  // Projects eligible for CRF training (all saved projects that have >= 1 tokenised sub-tier)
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

    const out = [];
    for (const p of allProjs) {
      const wordTiers = (p.subTiers || []).filter(
        (st) => st.type === 'word' || st.type === 'morpheme',
      );
      if (wordTiers.length === 0) continue;

      // Count tagged tokens per tokenised tier in this project
      const tierStats = wordTiers.map((wt) => {
        let taggedTokens = 0;
        let taggedSegs = 0;
        for (const seg of p.segments || []) {
          if (!seg?.text || isNoteTierSegment(seg, p.speakers || [])) continue;
          const words = tokenizeWords(seg.text, wt.splitters);
          if (words.length === 0) continue;
          const anns = getWordAnnotations(seg, wt.id, words.length);
          let segTagged = 0;
          for (const a of anns) {
            if (a && String(a).trim()) segTagged++;
          }
          if (segTagged > 0) {
            taggedSegs++;
            taggedTokens += segTagged;
          }
        }
        return { ...wt, taggedTokens, taggedSegs };
      });

      out.push({
        project: p,
        id: p.id,
        title: p.title || 'Untitled Project',
        isCurrent: p.isCurrent,
        wordTiers: tierStats,
      });
    }
    return out;
  });

  function openTrainDrawer(mode = 'new') {
    trainMode = mode === 'finetune' && selectedCrfModel ? 'finetune' : 'new';
    const defaultTitle = `${projectState.activeProject?.title || 'Project'} ${selectedTier?.name || 'POS'} Tagger`;
    if (!newModelTitle.trim()) {
      newModelTitle = defaultTitle;
    }
    trainLexiconField = selectedFieldName || availableFields[0]?.name || '';

    // Default to ONLY current project checked so test / other-language projects are never mixed in automatically
    const initialSet = new Set();
    if (projectState.activeProjectId) {
      initialSet.add(projectState.activeProjectId);
    }
    trainProjectIds = initialSet;

    // Auto-pick best matching tier per trainable project
    const targetName = (selectedTier?.name || '').trim().toLowerCase();
    const mapObj = {};
    for (const item of trainableProjects) {
      if (item.isCurrent && selectedTier) {
        mapObj[item.id] = selectedTier.id;
      } else {
        const byName = item.wordTiers.find(
          (t) => (t.name || '').trim().toLowerCase() === targetName,
        );
        mapObj[item.id] = (byName || item.wordTiers[0]).id;
      }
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

  async function handleTrainOrUpdateCrf() {
    const projectSelections = [];
    for (const item of trainableProjects) {
      if (!trainProjectIds.has(item.id)) continue;
      const chosenTierId = trainProjectTierMap[item.id];
      const tierObj =
        item.wordTiers.find((t) => Number(t.id) === Number(chosenTierId)) ||
        item.wordTiers[0];
      if (tierObj) {
        projectSelections.push({ project: item.project, tier: tierObj });
      }
    }

    const useLexForTrain =
      trainIncludeLexicon && hasLexicon && Boolean(trainLexiconField);
    if (projectSelections.length === 0 && !useLexForTrain) {
      tagFeedbackType = 'error';
      tagFeedbackMessage =
        'Select at least one project (or enable Lexicon bootstrapping) to train the CRF model.';
      return;
    }

    isTrainingCrf = true;
    trainProgressPct = 2;
    tagFeedbackMessage = '';

    try {
      const baseModel =
        trainMode === 'finetune' && selectedCrfModel ? selectedCrfModel : null;
      const lexFieldObj = useLexForTrain
        ? resolveLexiconField(activeLexicon, trainLexiconField)
        : null;
      const hwFieldObj = useLexForTrain
        ? getLexiconHeadwordField(activeLexicon)
        : null;

      const res = await taggerModelState.trainAndSave({
        title:
          trainMode === 'finetune' && baseModel
            ? baseModel.title
            : newModelTitle.trim() ||
              `${selectedTier?.name || 'POS'} CRF Tagger`,
        tierName: selectedTier?.name || '',
        splitters: selectedTier?.splitters ?? ' ',
        projectSelections,
        lexicon: useLexForTrain ? activeLexicon : null,
        lexiconField: lexFieldObj,
        headwordField: hwFieldObj,
        baseModel,
        epochs:
          trainEpochsChoice === 'auto' ? 'auto' : Number(trainEpochsChoice),
        onProgress: (pct) => {
          trainProgressPct = pct;
        },
      });

      if (!res.success) {
        tagFeedbackType = 'error';
        tagFeedbackMessage = res.error || 'CRF training failed.';
        return;
      }

      useCrfSource = true;
      linkCrfModelToSelectedTier(res.model.id);
      showTrainDrawer = false;

      const accText =
        res.stats.valAccuracy !== null
          ? ` • ${Math.round(res.stats.valAccuracy * 100)}% held-out accuracy`
          : '';
      tagFeedbackType = 'success';
      tagFeedbackMessage = `${baseModel ? 'Updated' : 'Trained'} CRF model "${res.model.title}" (${res.stats.annotatedTokensCount} tokens, ${res.stats.tagsCount} tags, ${res.stats.epochsTrained} epochs${accText}).`;
      appState.statusMessage = tagFeedbackMessage;
    } catch (err) {
      console.error('[AutoTagging] CRF training error:', err);
      tagFeedbackType = 'error';
      tagFeedbackMessage = `CRF training failed: ${err.message || err}`;
    } finally {
      isTrainingCrf = false;
      trainProgressPct = 0;
    }
  }

  async function handleImportCrfFile(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const imported = await taggerModelState.importFromFile(file);
      useCrfSource = true;
      linkCrfModelToSelectedTier(imported.id);
      tagFeedbackType = 'success';
      tagFeedbackMessage = `Imported CRF model "${imported.title}" (${imported.tags.length} tags).`;
    } catch (err) {
      console.error('[AutoTagging] Failed to import CRF model:', err);
      tagFeedbackType = 'error';
      tagFeedbackMessage = `Import failed: ${err.message || err}`;
    } finally {
      if (e.target) e.target.value = '';
    }
  }

  async function handleExportSelectedCrf() {
    if (!selectedCrfModel) return;
    try {
      const res = await taggerModelState.exportToFile(selectedCrfModel.id, {
        stripBigrams: exportStripBigrams,
      });
      if (res?.saved) {
        tagFeedbackType = 'success';
        tagFeedbackMessage = `Exported "${res.filename}"${exportStripBigrams ? ' (without bigram features)' : ''}.`;
      }
    } catch (err) {
      tagFeedbackType = 'error';
      tagFeedbackMessage = `Export failed: ${err.message || err}`;
    }
  }

  async function handleDeleteSelectedCrf() {
    if (!selectedCrfModel) return;
    const ok = window.confirm(
      `Delete CRF tagger model "${selectedCrfModel.title}"?`,
    );
    if (!ok) return;
    const deletedTitle = selectedCrfModel.title;
    await taggerModelState.deleteModel(selectedCrfModel.id);
    linkCrfModelToSelectedTier('');
    tagFeedbackType = 'info';
    tagFeedbackMessage = `Deleted CRF model "${deletedTitle}".`;
  }

  async function handleAutoTag(onlySelectedSegment = false) {
    if (!selectedTier) {
      tagFeedbackType = 'error';
      tagFeedbackMessage = 'Please select a target tokenised sub-tier.';
      return;
    }

    if (!hasAnyTagSource) {
      tagFeedbackType = 'error';
      tagFeedbackMessage =
        'Enable at least one tag source (Active Lexicon, Current Project, or Other Saved Projects).';
      return;
    }

    isTagging = true;
    tagFeedbackMessage = '';

    const allDialogueSegments = transcriptState.segments.filter(
      (s) => !transcriptState.isNoteSegment(s),
    );
    const targetSegments =
      onlySelectedSegment && selectedSegment
        ? [selectedSegment]
        : rangeSegments;

    try {
      const compiledCrf = effectiveUseCrf
        ? taggerModelState.getCompiledModel(selectedCrfModel.id)
        : null;
      const enabledOtherIds = new Set(enabledOtherProjects.map((p) => p.id));
      const filteredOtherProjects = effectiveUseOtherProjects
        ? (projectState.projects || []).filter(
            (p) => p && enabledOtherIds.has(String(p.id)),
          )
        : [];

      const result = autoTagSegments({
        segments: targetSegments,
        tier: selectedTier,
        lexicon: effectiveUseLexicon ? activeLexicon : null,
        targetFieldNameOrId: effectiveUseLexicon ? selectedFieldName : null,
        overwrite: overwriteExisting,
        caseInsensitive: true,
        stripPunctuation: true,
        includeLexicon: effectiveUseLexicon,
        includeCurrentProject: useCurrentProjectSource,
        includeOtherProjects: effectiveUseOtherProjects,
        otherProjects: filteredOtherProjects,
        activeProjectId: projectState.activeProjectId || null,
        currentSpeakers: projectState.activeProject?.speakers || [],
        allProjectSegments: allDialogueSegments,
        useContext: useContextMatching,
        useFuzzy: useFuzzyMatching,
        useContextFallback,
        includeCrfModel: Boolean(compiledCrf),
        crfModel: compiledCrf,
        crfMinConfidence: crfMinConfidencePct / 100,
        minConfidence: crfMinConfidencePct / 100,
      });

      if (!result.success) {
        tagFeedbackType = 'error';
        tagFeedbackMessage = result.error || 'Failed to auto tag words.';
        isTagging = false;
        return;
      }

      if (result.stats.modifiedSegmentsCount > 0) {
        transcriptState.pushUndo(
          onlySelectedSegment
            ? 'Auto tag segment'
            : audioState.isIntervalSelected
              ? 'Auto tag range'
              : 'Auto tag all',
        );

        if (onlySelectedSegment && selectedSegment) {
          const updated = result.updatedSegments[0];
          const idx = transcriptState.segments.findIndex(
            (s) => s.id === updated.id,
          );
          if (idx !== -1) {
            transcriptState.segments[idx] = { ...updated };
            transcriptState.segments = [...transcriptState.segments];
          }
        } else {
          const updatedById = new Map(
            result.updatedSegments.map((s) => [s.id, { ...s }]),
          );
          transcriptState.segments = transcriptState.segments.map(
            (s) => updatedById.get(s.id) || s,
          );
        }

        if (transcriptState.fullResult?.segments) {
          transcriptState.fullResult.segments = transcriptState.segments;
        }

        // Notify, refresh suggestion cache, and persist changes
        tagSuggestionState.invalidateAll();
        transcriptState.notifySegmentsChange();
      }

      // If user selected a field different from current tier.lexiconField, update project settings
      if (
        effectiveUseLexicon &&
        selectedTier &&
        projectState.activeProject &&
        selectedTier.lexiconField !== selectedFieldName
      ) {
        const curSubTiers = projectState.activeProject.subTiers || [];
        const updatedSubTiers = curSubTiers.map((t) =>
          Number(t.id) === Number(selectedTier.id)
            ? { ...t, lexiconField: selectedFieldName }
            : t,
        );
        projectState
          .updateProjectSettings(projectState.activeProject.id, {
            subTiers: updatedSubTiers,
          })
          .catch(() => {});
      }

      lastTagStats = result.stats;

      if (result.stats.newlyTaggedCount > 0) {
        tagFeedbackType = 'success';
        tagFeedbackMessage = `Successfully tagged ${result.stats.newlyTaggedCount} word${result.stats.newlyTaggedCount === 1 ? '' : 's'} in ${result.stats.modifiedSegmentsCount} segment${result.stats.modifiedSegmentsCount === 1 ? '' : 's'}.`;
        appState.statusMessage = tagFeedbackMessage;
      } else if (result.stats.alreadyTaggedCount > 0 && !overwriteExisting) {
        tagFeedbackType = 'info';
        tagFeedbackMessage = `All words in the ${onlySelectedSegment ? 'selected segment' : audioState.isIntervalSelected ? 'selected range' : 'segments'} already had tags. Check "Overwrite existing tags" to replace existing tags.`;
      } else {
        tagFeedbackType = 'warning';
        tagFeedbackMessage =
          'No matching tags were found in the selected sources.';
      }
    } catch (err) {
      console.error('[AutoTagging] Tagging failed:', err);
      tagFeedbackType = 'error';
      tagFeedbackMessage = `Auto Tagging failed: ${err.message || err}`;
    } finally {
      isTagging = false;
    }
  }
</script>

<div class="inline-settings-panel tagging-panel">
  <div class="side-panel-header">
    <div class="side-panel-title">
      <i class="fa-solid fa-tags"></i>
      <span>Auto Tagging</span>
    </div>
    <button
      type="button"
      class="panel-close-btn"
      onclick={onClose}
      title="Close auto tagging panel"
      aria-label="Close"
    >
      <i class="fa-solid fa-xmark"></i>
    </button>
  </div>

  <!-- Panel Body -->
  <div class="panel-body">
    {#if !hasWordSubTiers}
      <div class="empty-state-panel">
        <div class="empty-state-info">
          <i class="fa-solid fa-layer-group empty-icon"></i>
          <div>
            <h5 class="empty-title">No Tokenised Sub-tiers Found</h5>
            <p class="empty-desc">
              Auto Tagging operates on tokenised sub-tiers (e.g. POS or Gloss).
              Add one in Project Settings.
            </p>
          </div>
        </div>

        <div class="empty-state-actions">
          <button
            type="button"
            class="panel-tool-btn btn-settings-prominent"
            onclick={() => projectState.openProjectSettings('subtiers')}
            title="Open Project Settings to add a tokenised sub-tier"
          >
            <i class="fa-solid fa-plus"></i>
            <span>Add Tokenised Sub-tier</span>
          </button>

          <button
            type="button"
            class="panel-close-btn"
            onclick={onClose}
            title="Close auto tagging panel"
            aria-label="Close"
          >
            <i class="fa-solid fa-xmark"></i>
          </button>
        </div>
      </div>
    {:else}
      <div class="tagging-row">
        <!-- Audio Range Selection -->
        {#if audioState.totalAudioDuration > 0}
          <div class="range-select-container">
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

        <!-- 1. Target Sub-tier Selection -->
        <div class="tier-select-container">
          <div class="field-label-row">
            <label for="auto-tag-tier-select" class="field-label"
              >Target Sub-tier</label
            >
            <span class="subtier-badge">#{selectedTier?.id || 1}</span>
          </div>

          <select
            id="auto-tag-tier-select"
            class="tagging-select-input"
            bind:value={selectedTierId}
            disabled={isTagging}
            title="Select which tokenised sub-tier to tag"
          >
            {#each wordSubTiers as tier (tier.id)}
              <option value={tier.id}>
                {tier.name} (Sub-tier #{tier.id})
              </option>
            {/each}
          </select>

          <label class="overwrite-check-label">
            <input
              type="checkbox"
              bind:checked={overwriteExisting}
              disabled={isTagging}
            />
            <span>Overwrite existing tags</span>
          </label>
        </div>

        <!-- 2. CRF Tagger Model (Shareable Incremental Sequence Model) -->
        <div class="sources-card crf-card">
          <div class="crf-card-header">
            <label class="source-check-row">
              <input
                type="checkbox"
                bind:checked={useCrfSource}
                disabled={isTagging || isTrainingCrf}
              />
              <span class="source-check-text">
                <strong>CRF Tagger Model</strong>
                {#if selectedCrfModel?.meta?.valAccuracy != null}
                  <span class="source-sub-pill pill-acc">
                    {Math.round(selectedCrfModel.meta.valAccuracy * 100)}% acc
                  </span>
                {/if}
              </span>
            </label>

            <div class="crf-header-tools">
              <button
                type="button"
                class="btn-crf-mini"
                onclick={() =>
                  showTrainDrawer
                    ? (showTrainDrawer = false)
                    : openTrainDrawer(selectedCrfModel ? 'finetune' : 'new')}
                disabled={isTagging || isTrainingCrf}
                title="Train a new CRF model or fine-tune an existing model on selected projects"
              >
                <i class="fa-solid fa-graduation-cap"></i>
                <span>{showTrainDrawer ? 'Close' : 'Train'}</span>
              </button>

              <button
                type="button"
                class="btn-crf-mini"
                onclick={() => importCrfInputEl?.click()}
                disabled={isTagging || isTrainingCrf}
                title="Import a shared CRF tagger model (.tagger.json)"
              >
                <i class="fa-solid fa-file-import"></i>
                <span>Import</span>
              </button>
              <input
                type="file"
                accept=".json,application/json"
                bind:this={importCrfInputEl}
                onchange={handleImportCrfFile}
                style="display: none;"
              />
            </div>
          </div>

          <div class="crf-selector-row">
            <select
              class="tagging-select-input"
              value={selectedCrfModelId}
              onchange={(e) => linkCrfModelToSelectedTier(e.target.value)}
              disabled={isTagging || isTrainingCrf}
              aria-label="Select CRF Tagger Model"
            >
              <option value="">
                {taggerModelState.models.length === 0
                  ? '(No CRF models yet — Train or Import)'
                  : '(None selected)'}
              </option>
              {#each taggerModelState.models as m (m.id)}
                <option value={m.id}>
                  {m.title} ({m.tags?.length || 0} tags{m.meta?.trainedTokens
                    ? ` · ${m.meta.trainedTokens} tok`
                    : ''})
                </option>
              {/each}
            </select>

            {#if selectedCrfModel}
              <button
                type="button"
                class="btn-crf-icon"
                onclick={handleExportSelectedCrf}
                title="Export model (.tagger.json). Contains no audio or full utterances, but includes word forms (and word pairs unless excluded below)."
                aria-label="Export CRF model"
              >
                <i class="fa-solid fa-file-export"></i>
              </button>
              <button
                type="button"
                class="btn-crf-icon is-danger"
                onclick={handleDeleteSelectedCrf}
                title="Delete selected CRF model"
                aria-label="Delete CRF model"
              >
                <i class="fa-solid fa-trash-can"></i>
              </button>
            {/if}
          </div>

          {#if selectedCrfModel}
            <label
              class="source-check-row is-muted"
              title="Exported .tagger.json files contain no audio and no complete utterances, but do contain word forms. Check this to omit word-pair bigram (bg:*) features when exporting."
            >
              <input
                type="checkbox"
                bind:checked={exportStripBigrams}
                disabled={isTagging || isTrainingCrf}
              />
              <span class="source-check-text">
                Exclude word-pair (bigram) features on export
              </span>
            </label>
          {/if}

          <!-- Inline Manual Train / Fine-Tune Drawer -->
          {#if showTrainDrawer}
            <div class="crf-train-drawer">
              <div class="train-mode-tabs">
                <button
                  type="button"
                  class="train-mode-btn {trainMode === 'new' ? 'active' : ''}"
                  onclick={() => (trainMode = 'new')}
                  disabled={isTrainingCrf}
                >
                  Train New Model
                </button>
                <button
                  type="button"
                  class="train-mode-btn {trainMode === 'finetune'
                    ? 'active'
                    : ''}"
                  onclick={() => (trainMode = 'finetune')}
                  disabled={isTrainingCrf || !selectedCrfModel}
                  title={selectedCrfModel
                    ? `Incrementally update "${selectedCrfModel.title}"`
                    : 'Select an existing CRF model above to fine-tune it'}
                >
                  Update Selected
                </button>
              </div>

              {#if trainMode === 'new'}
                <div class="train-field-row">
                  <label for="crf-new-title" class="nested-field-label"
                    >Model Name:</label
                  >
                  <input
                    id="crf-new-title"
                    type="text"
                    class="tagging-text-input"
                    placeholder="e.g. Bislama POS Tagger"
                    bind:value={newModelTitle}
                    disabled={isTrainingCrf}
                  />
                </div>
              {:else if selectedCrfModel}
                <div class="finetune-note">
                  Updating <strong>{selectedCrfModel.title}</strong> with L2 regularization
                  toward the existing weights.
                </div>
              {/if}

              <div class="train-projects-box">
                <div class="nested-field-label">
                  Training Projects ({trainProjectIds.size} selected):
                </div>
                <div class="train-projects-list">
                  {#each trainableProjects as item (item.id)}
                    {@const checked = trainProjectIds.has(item.id)}
                    {@const chosenTierId = trainProjectTierMap[item.id]}
                    {@const chosenTier =
                      item.wordTiers.find(
                        (t) => Number(t.id) === Number(chosenTierId),
                      ) || item.wordTiers[0]}
                    <div
                      class="train-proj-item {chosenTier?.taggedTokens === 0
                        ? 'is-empty'
                        : ''}"
                    >
                      <label class="train-proj-check">
                        <input
                          type="checkbox"
                          {checked}
                          onchange={() => toggleTrainProject(item.id)}
                          disabled={isTrainingCrf}
                        />
                        <span class="train-proj-title" title={item.title}>
                          {item.title}
                        </span>
                        {#if item.isCurrent}
                          <span class="proj-cur-tag">Current</span>
                        {/if}
                      </label>

                      <div class="train-proj-meta">
                        {#if item.wordTiers.length > 1}
                          <select
                            class="proj-tier-mini-select"
                            bind:value={trainProjectTierMap[item.id]}
                            disabled={isTrainingCrf}
                          >
                            {#each item.wordTiers as wt (wt.id)}
                              <option value={wt.id}>
                                {wt.name} ({wt.taggedTokens})
                              </option>
                            {/each}
                          </select>
                        {:else if chosenTier}
                          <span class="proj-tok-count">
                            {chosenTier.name}: {chosenTier.taggedTokens} tok
                          </span>
                        {/if}
                      </div>
                    </div>
                  {/each}
                </div>
              </div>

              <!-- Optional Lexicon Bootstrapping -->
              <label
                class="source-check-row {!hasLexicon ? 'is-muted' : ''}"
                title="Optionally seed word->tag weights from Active Lexicon entries"
              >
                <input
                  type="checkbox"
                  bind:checked={trainIncludeLexicon}
                  disabled={isTrainingCrf ||
                    !hasLexicon ||
                    availableFields.length === 0}
                />
                <span class="source-check-text">
                  Include Active Lexicon entries (optional)
                </span>
              </label>

              {#if trainIncludeLexicon && hasLexicon && availableFields.length > 0}
                <div class="lexfield-nested">
                  <label for="crf-train-lex-field" class="nested-field-label"
                    >Field:</label
                  >
                  <select
                    id="crf-train-lex-field"
                    class="tagging-select-input"
                    bind:value={trainLexiconField}
                    disabled={isTrainingCrf}
                  >
                    {#each availableFields as f (f.id)}
                      <option value={f.name}>{f.name}</option>
                    {/each}
                  </select>
                </div>
              {/if}

              <div class="train-field-row">
                <label for="crf-epochs-select" class="nested-field-label"
                  >Epochs:</label
                >
                <select
                  id="crf-epochs-select"
                  class="tagging-select-input"
                  bind:value={trainEpochsChoice}
                  disabled={isTrainingCrf}
                  title="Training passes over the corpus (Auto runs 20–36 epochs on small datasets)"
                >
                  <option value="auto">Auto (20–36 on small data)</option>
                  <option value="25">25 epochs</option>
                  <option value="40">40 epochs (deep)</option>
                  <option value="60">60 epochs (very small data)</option>
                </select>
              </div>

              <button
                type="button"
                class="btn-train-submit"
                onclick={handleTrainOrUpdateCrf}
                disabled={isTrainingCrf}
              >
                {#if isTrainingCrf}
                  <i class="fa-solid fa-spinner fa-spin"></i>
                  <span>Training CRF ({trainProgressPct}%)...</span>
                {:else}
                  <i class="fa-solid fa-bolt"></i>
                  <span>
                    {trainMode === 'finetune' && selectedCrfModel
                      ? 'Update CRF Model'
                      : 'Train CRF Model'}
                  </span>
                {/if}
              </button>
            </div>
          {/if}
        </div>

        <!-- 3. Lookup & Memory Sources -->
        <div class="sources-card">
          <div class="field-label-row">
            <span class="field-label">Lookup &amp; Memory Sources</span>
          </div>

          <!-- Source A: Active Lexicon -->
          <label class="source-check-row {!hasLexicon ? 'is-muted' : ''}">
            <input
              type="checkbox"
              bind:checked={useLexiconSource}
              disabled={isTagging || !hasLexicon}
            />
            <span class="source-check-text">
              Active Lexicon
              {#if hasLexicon}
                <span class="source-sub-pill">
                  {activeLexicon.title || activeLexicon.name || 'Lexicon'} ({lexiconEntriesCount})
                </span>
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

          {#if useLexiconSource && hasLexicon}
            <div class="lexfield-nested">
              <label for="auto-tag-field-select" class="nested-field-label"
                >Source Field:</label
              >
              <select
                id="auto-tag-field-select"
                class="tagging-select-input"
                bind:value={selectedFieldName}
                disabled={isTagging || availableFields.length === 0}
                title="Select the field in the active lexicon to grab values from"
              >
                {#if availableFields.length === 0}
                  <option value="">No custom fields in lexicon</option>
                {:else}
                  {#each availableFields as f (f.id)}
                    <option value={f.name}>
                      {f.name}
                    </option>
                  {/each}
                {/if}
              </select>
            </div>
          {/if}

          <!-- Source B: Current Project -->
          <label class="source-check-row">
            <input
              type="checkbox"
              bind:checked={useCurrentProjectSource}
              disabled={isTagging}
            />
            <span class="source-check-text">
              Current Project
              <span class="source-sub-pill">existing tags</span>
            </span>
          </label>

          <!-- Source C: Cross-Project -->
          <label class="source-check-row">
            <input
              type="checkbox"
              bind:checked={useOtherProjectsSource}
              disabled={isTagging}
            />
            <span class="source-check-text">
              Other Saved Projects
              <span
                class="source-sub-pill"
                title="Other saved projects with a tokenised sub-tier named '{selectedTier?.name}'"
              >
                {useOtherProjectsSource &&
                enabledOtherProjects.length !== matchingOtherProjectsCount
                  ? `${enabledOtherProjects.length}/${matchingOtherProjectsCount} selected`
                  : `${matchingOtherProjectsCount} matching`}
              </span>
            </span>
          </label>

          {#if useOtherProjectsSource}
            <div class="other-projects-nested">
              {#if matchingOtherProjects.length === 0}
                <div class="other-projects-empty">
                  No other saved projects have a "{selectedTier?.name}" tokenised
                  sub-tier.
                </div>
              {:else}
                <div class="train-projects-list">
                  {#each matchingOtherProjects as proj (proj.id)}
                    <div
                      class="train-proj-item {proj.taggedCount === 0
                        ? 'is-empty'
                        : ''}"
                    >
                      <label
                        class="train-proj-check"
                        title="{proj.title}{proj.annotator
                          ? ` • ${proj.annotator}`
                          : ''} ({proj.taggedCount} tagged tokens)"
                      >
                        <input
                          type="checkbox"
                          checked={proj.enabled}
                          onchange={() =>
                            tagSuggestionState.toggleOtherProject(proj.id)}
                          disabled={isTagging}
                        />
                        <span class="train-proj-title">
                          {proj.title}
                        </span>
                        {#if proj.annotator}
                          <span class="proj-cur-tag">
                            {proj.annotator}
                          </span>
                        {/if}
                      </label>

                      <div class="train-proj-meta">
                        <span class="proj-tok-count">
                          {proj.taggedCount} tok
                        </span>
                      </div>
                    </div>
                  {/each}
                </div>
              {/if}
            </div>
          {/if}
        </div>

        <!-- 3. Matching & Confidence Options -->
        <div class="sources-card">
          <div class="field-label-row">
            <span class="field-label">Matching &amp; Confidence</span>
          </div>

          <div class="crf-conf-row">
            <label for="crf-conf-slider" class="nested-field-label">
              Min confidence: <strong>{crfMinConfidencePct}%</strong>
            </label>
            <input
              id="crf-conf-slider"
              type="range"
              min="50"
              max="95"
              step="5"
              bind:value={crfMinConfidencePct}
              class="crf-conf-slider"
              disabled={isTagging}
              title="Only accept predicted tags (including ambiguous homographs, fuzzy matches, and CRF predictions) when posterior probability >= {crfMinConfidencePct}%"
            />
          </div>

          <label
            class="source-check-row"
            title="Disambiguate homographs and sequence tags using surrounding context"
          >
            <input
              type="checkbox"
              bind:checked={useContextMatching}
              disabled={isTagging}
            />
            <span class="source-check-text">
              Use context (words &amp; tags)
            </span>
          </label>

          <label
            class="source-check-row"
            title="For unknown words (length >= 3), match similar words with edit distance 1 via SymSpell"
          >
            <input
              type="checkbox"
              bind:checked={useFuzzyMatching}
              disabled={isTagging}
            />
            <span class="source-check-text">
              Fuzzy match unknown words (edit dist &lt; 2)
            </span>
          </label>

          <label
            class="source-check-row"
            title="If a word has no exact or fuzzy match, predict its tag purely from surrounding context"
          >
            <input
              type="checkbox"
              bind:checked={useContextFallback}
              disabled={isTagging || !useContextMatching}
            />
            <span class="source-check-text">
              Predict unseen words from context
            </span>
          </label>
        </div>

        <!-- 5. Action & Live Status -->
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
            {:else if !hasAnyTagSource}
              <span class="status-chip chip-warning">
                <i class="fa-solid fa-triangle-exclamation"></i>
                <span>Select at least one source</span>
              </span>
            {:else if lastTagStats}
              <span class="status-chip chip-success">
                <i class="fa-solid fa-circle-check"></i>
                <span
                  >Tagged <strong>{lastTagStats.newlyTaggedCount}</strong> words</span
                >
              </span>
            {:else}
              <span class="status-chip chip-info">
                <i class="fa-solid fa-tags"></i>
                <span
                  >Ready &bull; {rangeSegmentsCount} segment{rangeSegmentsCount ===
                  1
                    ? ''
                    : 's'}{audioState.isIntervalSelected
                    ? ' in range'
                    : ''}</span
                >
              </span>
            {/if}
          </div>

          <div class="actions-cluster">
            <button
              type="button"
              class="btn-run-action"
              onclick={() => handleAutoTag(false)}
              disabled={isTagging ||
                segmentsCount === 0 ||
                rangeSegmentsCount === 0 ||
                !hasAnyTagSource}
              title={audioState.isIntervalSelected
                ? 'Auto tag words in segments within the selected time range'
                : 'Auto tag words in all segments using selected sources'}
            >
              {#if isTagging}
                <i class="fa-solid fa-spinner fa-spin"></i>
                <span>Tagging...</span>
              {:else if audioState.isIntervalSelected && rangeSegmentsCount === 0}
                <i class="fa-solid fa-crop-simple"></i>
                <span>No Segments in Range</span>
              {:else}
                <i class="fa-solid fa-wand-magic-sparkles"></i>
                <span>
                  Auto Tag {audioState.isIntervalSelected ? 'Range' : 'All'} ({rangeSegmentsCount})
                </span>
              {/if}
            </button>

            {#if selectedSegmentId}
              <button
                type="button"
                class="btn-run-single"
                onclick={() => handleAutoTag(true)}
                disabled={isTagging || !hasAnyTagSource}
                title="Auto tag words in the selected segment only"
              >
                <i class="fa-solid fa-tag"></i>
                <span>Tag Selected</span>
              </button>
            {/if}

            <button
              type="button"
              class="panel-close-btn"
              onclick={onClose}
              title="Close auto tagging panel"
              aria-label="Close"
            >
              <i class="fa-solid fa-xmark"></i>
            </button>
          </div>
        </div>
      </div>
    {/if}
  </div>

  <!-- Messages / Summary Bar -->
  {#if tagFeedbackMessage}
    <div class="panel-alert alert-{tagFeedbackType}">
      <div class="alert-content">
        <i
          class="fa-solid {tagFeedbackType === 'success'
            ? 'fa-circle-check'
            : tagFeedbackType === 'error'
              ? 'fa-circle-xmark'
              : tagFeedbackType === 'warning'
                ? 'fa-triangle-exclamation'
                : 'fa-circle-info'}"
        ></i>
        <span>{tagFeedbackMessage}</span>
      </div>

      {#if lastTagStats}
        <div class="stats-pills">
          <span class="stats-pill pill-total">
            Total: {lastTagStats.totalWords}
          </span>
          <span class="stats-pill pill-tagged">
            Tagged: {lastTagStats.newlyTaggedCount}
          </span>
          {#if lastTagStats.crfMatchedCount > 0}
            <span class="stats-pill pill-crf">
              CRF: {lastTagStats.crfMatchedCount}
            </span>
          {/if}
          {#if lastTagStats.fuzzyMatchedCount > 0}
            <span class="stats-pill pill-fuzzy">
              Fuzzy: {lastTagStats.fuzzyMatchedCount}
            </span>
          {/if}
          {#if lastTagStats.contextMatchedCount > 0}
            <span class="stats-pill pill-context">
              Context: {lastTagStats.contextMatchedCount}
            </span>
          {/if}
          {#if lastTagStats.alreadyTaggedCount > 0}
            <span class="stats-pill pill-skipped">
              Kept: {lastTagStats.alreadyTaggedCount}
            </span>
          {/if}
          {#if lastTagStats.unmatchedCount > 0}
            <span class="stats-pill pill-unmatched">
              Unmatched: {lastTagStats.unmatchedCount}
            </span>
          {/if}
          {#if lastTagStats.passesCount > 1}
            <span
              class="stats-pill pill-skipped"
              title="Converged in {lastTagStats.passesCount} iterative passes"
            >
              Passes: {lastTagStats.passesCount}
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

  .range-select-container {
    min-width: 240px;
    width: 100%;
    display: flex;
    flex-direction: column;
    gap: 8px;
    background: var(--bg-card, #ffffff);
    border: 1px solid var(--border-color, #e2e8f0);
    border-radius: 6px;
    padding: 10px 12px;
    box-sizing: border-box;
  }

  :global([data-theme='dark']) .range-select-container {
    background: #1e293b;
    border-color: #334155;
  }

  .range-head {
    display: flex;
    align-items: center;
    gap: 7px;
    font-size: 0.77rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.5px;
    color: var(--text-muted, #64748b);
    padding-bottom: 6px;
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
    letter-spacing: normal;
    color: #059669;
    cursor: pointer;
    padding: 0;
    text-decoration: underline;
  }

  :global([data-theme='dark']) .btn-reset-interval {
    color: #34d399;
  }

  .overwrite-check-label {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    margin-top: 2px;
    font-size: 0.75rem;
    font-weight: 500;
    color: var(--text-muted, #64748b);
    cursor: pointer;
    user-select: none;
  }

  .overwrite-check-label input[type='checkbox'] {
    margin: 0;
    accent-color: #059669;
    cursor: pointer;
  }

  :global([data-theme='dark']) .overwrite-check-label {
    color: #94a3b8;
  }

  .crf-card {
    border-color: rgba(2, 132, 199, 0.35);
  }

  :global([data-theme='dark']) .crf-card {
    border-color: rgba(56, 189, 248, 0.35);
  }

  .crf-card-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
  }

  .crf-header-tools {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    flex-shrink: 0;
  }

  .btn-crf-mini {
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
    transition: all 0.12s ease;
  }

  .btn-crf-mini:hover:not(:disabled) {
    border-color: var(--primary-color, #0284c7);
    color: var(--primary-color, #0284c7);
  }

  :global([data-theme='dark']) .btn-crf-mini {
    background: #0f172a;
    border-color: #475569;
    color: #e2e8f0;
  }

  .crf-selector-row {
    display: flex;
    align-items: center;
    gap: 4px;
  }

  .btn-crf-icon {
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

  .btn-crf-icon:hover {
    border-color: var(--primary-color, #0284c7);
    color: var(--primary-color, #0284c7);
  }

  .btn-crf-icon.is-danger:hover {
    border-color: #ef4444;
    color: #ef4444;
  }

  :global([data-theme='dark']) .btn-crf-icon {
    background: #0f172a;
    border-color: #475569;
    color: #cbd5e1;
  }

  .crf-conf-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding-top: 2px;
  }

  .crf-conf-slider {
    flex: 1;
    max-width: 150px;
    accent-color: #0284c7;
    cursor: pointer;
  }

  .source-sub-pill.pill-acc {
    background: rgba(16, 185, 129, 0.16);
    color: #059669;
  }

  :global([data-theme='dark']) .source-sub-pill.pill-acc {
    background: rgba(16, 185, 129, 0.24);
    color: #34d399;
  }

  .crf-train-drawer {
    display: flex;
    flex-direction: column;
    gap: 7px;
    margin-top: 4px;
    padding-top: 7px;
    border-top: 1px dashed var(--border-color, #cbd5e1);
  }

  :global([data-theme='dark']) .crf-train-drawer {
    border-top-color: #334155;
  }

  .train-mode-tabs {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 4px;
  }

  .train-mode-btn {
    height: 25px;
    font-size: 0.71rem;
    font-weight: 600;
    border-radius: 5px;
    border: 1px solid var(--border-color, #cbd5e1);
    background: var(--bg-hover, #f8fafc);
    color: var(--text-muted, #64748b);
    cursor: pointer;
  }

  .train-mode-btn.active {
    background: var(--primary-color, #0284c7);
    border-color: var(--primary-color, #0284c7);
    color: #ffffff;
  }

  .train-mode-btn:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }

  :global([data-theme='dark']) .train-mode-btn:not(.active) {
    background: #0f172a;
    border-color: #475569;
    color: #94a3b8;
  }

  .train-field-row {
    display: grid;
    grid-template-columns: 78px minmax(0, 1fr);
    align-items: center;
    gap: 6px;
  }

  .tagging-text-input {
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

  :global([data-theme='dark']) .tagging-text-input {
    background: #0f172a;
    border-color: #475569;
    color: #f8fafc;
  }

  .finetune-note {
    font-size: 0.7rem;
    color: var(--text-muted, #64748b);
    line-height: 1.35;
  }

  .train-projects-box {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .train-projects-list {
    max-height: 125px;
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

  .train-proj-item.is-empty {
    opacity: 0.6;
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
    background: rgba(2, 132, 199, 0.14);
    color: #0284c7;
    flex-shrink: 0;
  }

  :global([data-theme='dark']) .proj-cur-tag {
    background: rgba(56, 189, 248, 0.2);
    color: #38bdf8;
  }

  .train-proj-meta {
    flex-shrink: 0;
  }

  .proj-tok-count {
    font-size: 0.66rem;
    color: var(--text-muted, #64748b);
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  }

  .proj-tier-mini-select {
    font-size: 0.68rem;
    padding: 1px 4px;
    border-radius: 4px;
    border: 1px solid var(--border-color, #cbd5e1);
    background: var(--bg-card, #ffffff);
    color: var(--text-base, #334155);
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
    background: #0284c7;
    color: #ffffff;
    font-size: 0.74rem;
    font-weight: 700;
    cursor: pointer;
  }

  .btn-train-submit:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }

  .stats-pill.pill-crf {
    background: rgba(2, 132, 199, 0.16);
    color: #0369a1;
  }

  :global([data-theme='dark']) .stats-pill.pill-crf {
    background: rgba(56, 189, 248, 0.22);
    color: #38bdf8;
  }

  .sources-card {
    display: flex;
    flex-direction: column;
    gap: 5px;
    padding: 7px 9px;
    border-radius: 6px;
    border: 1px solid var(--border-color, #e2e8f0);
    background: var(--bg-card, #ffffff);
  }

  :global([data-theme='dark']) .sources-card {
    background: #1e293b;
    border-color: #334155;
  }

  .source-check-row {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 0.76rem;
    color: var(--text-base, #334155);
    cursor: pointer;
    user-select: none;
  }

  .source-check-row.is-muted {
    color: var(--text-muted, #64748b);
  }

  :global([data-theme='dark']) .source-check-row {
    color: #e2e8f0;
  }

  .source-check-row input[type='checkbox'] {
    margin: 0;
    cursor: pointer;
    accent-color: #0284c7;
  }

  .source-check-text {
    display: inline-flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 5px;
    line-height: 1.25;
  }

  .source-sub-pill {
    font-size: 0.67rem;
    font-weight: 600;
    padding: 0 5px;
    border-radius: 4px;
    background: rgba(148, 163, 184, 0.16);
    color: var(--text-muted, #475569);
  }

  :global([data-theme='dark']) .source-sub-pill {
    background: rgba(148, 163, 184, 0.2);
    color: #cbd5e1;
  }

  .btn-link-inline {
    border: none;
    background: transparent;
    padding: 0;
    font-size: 0.72rem;
    font-weight: 600;
    color: var(--primary-color, #0284c7);
    text-decoration: underline;
    cursor: pointer;
  }

  :global([data-theme='dark']) .btn-link-inline {
    color: #38bdf8;
  }

  .lexfield-nested {
    display: flex;
    align-items: center;
    gap: 6px;
    padding-left: 20px;
    margin-bottom: 2px;
  }

  .other-projects-nested {
    padding-left: 20px;
    margin-top: 2px;
  }

  .other-projects-empty {
    font-size: 0.7rem;
    font-style: italic;
    color: var(--text-muted, #64748b);
    padding: 2px 0;
  }

  .nested-field-label {
    font-size: 0.71rem;
    font-weight: 600;
    color: var(--text-muted, #64748b);
    white-space: nowrap;
  }

  .stats-pill.pill-fuzzy {
    background: rgba(245, 158, 11, 0.18);
    color: #b45309;
  }

  .stats-pill.pill-context {
    background: rgba(124, 58, 237, 0.15);
    color: #6d28d9;
  }

  :global([data-theme='dark']) .stats-pill.pill-fuzzy {
    background: rgba(245, 158, 11, 0.24);
    color: #fbbf24;
  }

  :global([data-theme='dark']) .stats-pill.pill-context {
    background: rgba(167, 139, 250, 0.24);
    color: #c4b5fd;
  }

  .empty-state-panel {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    padding: 2px 0;
  }

  .empty-state-info {
    display: flex;
    align-items: center;
    gap: 10px;
  }

  .empty-icon {
    font-size: 1.3rem;
    color: #10b981;
    opacity: 0.85;
  }

  :global([data-theme='dark']) .empty-icon {
    color: #34d399;
  }

  .empty-title {
    margin: 0;
    font-size: 0.82rem;
    font-weight: 700;
    color: var(--text-heading, #0f172a);
  }

  .empty-desc {
    margin: 2px 0 0;
    font-size: 0.74rem;
    color: var(--text-muted, #64748b);
  }

  .empty-state-actions {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .btn-settings-prominent {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 5px 12px;
    font-size: 0.75rem;
    font-weight: 700;
    background: #10b981;
    color: #ffffff;
    border: 1px solid #059669;
    border-radius: 6px;
    box-shadow: 0 1px 3px rgba(16, 185, 129, 0.3);
    cursor: pointer;
    transition: all 0.14s ease;
    white-space: nowrap;
  }

  .btn-settings-prominent:hover {
    background: #059669;
    border-color: #047857;
    transform: translateY(-1px);
    box-shadow: 0 2px 6px rgba(16, 185, 129, 0.4);
  }

  :global([data-theme='dark']) .btn-settings-prominent {
    background: #059669;
    border-color: #10b981;
  }

  :global([data-theme='dark']) .btn-settings-prominent:hover {
    background: #10b981;
  }

  .tagging-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
  }

  .tier-select-container,
  .lexfield-select-container,
  .mode-select-container {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 140px;
  }

  .tier-select-container {
    flex: 1 1 170px;
    max-width: 220px;
  }

  .lexfield-select-container {
    flex: 1.2 1 200px;
    max-width: 260px;
  }

  .mode-select-container {
    flex: 0.8 1 140px;
    max-width: 170px;
  }

  .field-label-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
  }

  .field-label {
    font-size: 0.72rem;
    font-weight: 700;
    color: var(--text-muted, #64748b);
    margin: 0;
    white-space: nowrap;
  }

  .subtier-badge {
    font-size: 0.65rem;
    font-weight: 700;
    background: rgba(16, 185, 129, 0.14);
    color: #059669;
    padding: 1px 5px;
    border-radius: 4px;
  }

  :global([data-theme='dark']) .subtier-badge {
    background: rgba(52, 211, 153, 0.2);
    color: #34d399;
  }

  .lex-badge {
    font-size: 0.65rem;
    font-weight: 600;
    color: #059669;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    max-width: 140px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  :global([data-theme='dark']) .lex-badge {
    color: #34d399;
  }

  .tagging-select-input {
    height: 30px;
    padding: 0 8px;
    font-size: 0.76rem;
    font-weight: 600;
    border-radius: 6px;
    border: 1px solid var(--border-color, #cbd5e1);
    background-color: var(--bg-card, #ffffff);
    color: var(--text-color, #0f172a);
    cursor: pointer;
    transition: all 0.14s ease;
  }

  .tagging-select-input:focus {
    border-color: #10b981;
    outline: none;
    box-shadow: 0 0 0 2px rgba(16, 185, 129, 0.2);
  }

  :global([data-theme='dark']) .tagging-select-input {
    background-color: #1e293b;
    border-color: #334155;
    color: #f1f5f9;
  }

  :global([data-theme='dark']) .tagging-select-input:focus {
    border-color: #34d399;
    box-shadow: 0 0 0 2px rgba(52, 211, 153, 0.25);
  }

  .action-container {
    display: flex;
    align-items: center;
    gap: 12px;
    margin-left: auto;
    flex-wrap: wrap;
  }

  .status-box {
    display: flex;
    align-items: center;
  }

  .status-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 9px;
    border-radius: 6px;
    font-size: 0.73rem;
    font-weight: 600;
    white-space: nowrap;
  }

  .chip-info {
    background: rgba(2, 132, 199, 0.1);
    color: #0284c7;
    border: 1px solid rgba(2, 132, 199, 0.25);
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
    background: rgba(56, 189, 248, 0.15);
    color: #38bdf8;
    border-color: rgba(56, 189, 248, 0.3);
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
  }

  .btn-run-action {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 30px;
    padding: 0 13px;
    font-size: 0.77rem;
    font-weight: 700;
    border-radius: 6px;
    background: #10b981;
    color: #ffffff;
    border: 1px solid #059669;
    cursor: pointer;
    transition: all 0.14s ease;
    white-space: nowrap;
    box-shadow: 0 1px 3px rgba(16, 185, 129, 0.3);
  }

  .btn-run-action:hover:not(:disabled) {
    background: #059669;
    border-color: #047857;
    transform: translateY(-1px);
    box-shadow: 0 2px 6px rgba(16, 185, 129, 0.4);
  }

  .btn-run-action:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }

  :global([data-theme='dark']) .btn-run-action {
    background: #059669;
    border-color: #10b981;
  }

  :global([data-theme='dark']) .btn-run-action:hover:not(:disabled) {
    background: #10b981;
  }

  .btn-run-single {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 30px;
    padding: 0 10px;
    font-size: 0.75rem;
    font-weight: 600;
    border-radius: 6px;
    background: var(--bg-card, #ffffff);
    color: var(--text-color, #334155);
    border: 1px solid var(--border-color, #cbd5e1);
    cursor: pointer;
    transition: all 0.14s ease;
    white-space: nowrap;
  }

  .btn-run-single:hover:not(:disabled) {
    background: rgba(16, 185, 129, 0.08);
    border-color: #10b981;
    color: #059669;
  }

  :global([data-theme='dark']) .btn-run-single {
    background: #1e293b;
    border-color: #334155;
    color: #cbd5e1;
  }

  :global([data-theme='dark']) .btn-run-single:hover:not(:disabled) {
    background: rgba(52, 211, 153, 0.15);
    border-color: #34d399;
    color: #34d399;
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
    transition: all 0.14s ease;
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
    gap: 10px;
    padding: 6px 12px;
    font-size: 0.74rem;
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
    background: #f0f9ff;
    color: #0369a1;
  }

  :global([data-theme='dark']) .alert-info {
    background: rgba(2, 132, 199, 0.15);
    color: #7dd3fc;
  }

  .stats-pills {
    display: flex;
    align-items: center;
    gap: 5px;
  }

  .stats-pill {
    font-size: 0.68rem;
    font-weight: 700;
    padding: 1px 6px;
    border-radius: 4px;
    background: rgba(0, 0, 0, 0.06);
  }

  .pill-tagged {
    background: rgba(16, 185, 129, 0.2);
    color: #065f46;
  }

  :global([data-theme='dark']) .pill-tagged {
    background: rgba(52, 211, 153, 0.25);
    color: #a7f3d0;
  }

  .pill-skipped {
    background: rgba(100, 116, 139, 0.15);
    color: #475569;
  }

  :global([data-theme='dark']) .pill-skipped {
    background: rgba(148, 163, 184, 0.2);
    color: #cbd5e1;
  }

  .pill-unmatched {
    background: rgba(245, 158, 11, 0.18);
    color: #92400e;
  }

  :global([data-theme='dark']) .pill-unmatched {
    background: rgba(251, 191, 36, 0.2);
    color: #fde68a;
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
      color: #10b981;
    }

    :global([data-theme='dark']) .side-panel-title i {
      color: #34d399;
    }

    .panel-body {
      padding: 10px 12px;
      overflow-y: auto;
      flex: 1 1 auto;
    }

    .empty-state-panel {
      flex-direction: column;
      align-items: stretch;
      gap: 12px;
    }

    .empty-state-actions .panel-close-btn {
      display: none;
    }

    .tagging-row {
      flex-direction: column;
      align-items: stretch;
      gap: 8px;
    }

    .tier-select-container,
    .lexfield-select-container,
    .mode-select-container {
      max-width: 100%;
      width: 100%;
      flex: none;
      background: var(--bg-card, #ffffff);
      border: 1px solid var(--border-color, #e2e8f0);
      border-radius: 6px;
      padding: 10px 12px;
      box-sizing: border-box;
    }

    :global([data-theme='dark']) .tier-select-container,
    :global([data-theme='dark']) .lexfield-select-container,
    :global([data-theme='dark']) .mode-select-container {
      background: #1e293b;
      border-color: #334155;
    }

    .tagging-select-input {
      width: 100%;
    }

    .action-container {
      flex-direction: column;
      align-items: stretch;
      margin-left: 0;
      width: 100%;
      padding-top: 10px;
      border-top: 1px solid var(--border-color, #e2e8f0);
    }

    :global([data-theme='dark']) .action-container {
      border-top-color: #334155;
    }

    .actions-cluster {
      width: 100%;
      flex-direction: column;
      align-items: stretch;
    }

    .btn-run-action,
    .btn-run-single {
      width: 100%;
      justify-content: center;
    }

    .actions-cluster .panel-close-btn {
      display: none;
    }
  }
</style>
