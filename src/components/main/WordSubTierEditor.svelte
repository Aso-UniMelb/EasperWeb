<script>
  import { projectState } from '../../state/projectState.svelte.js';
  import { lexiconState } from '../../state/lexiconState.svelte.js';
  import { taggerModelState } from '../../state/taggerModelState.svelte.js';
  import { transcriptState } from '../../state/transcriptState.svelte.js';
  import { tagSuggestionState } from '../../state/tagSuggestionState.svelte.js';
  import { tokenizeWords, getWordAnnotations } from '../../utils/subTiers.js';

  let {
    seg,
    col,
    textDirection = 'ltr',
    hideWordHeader = false,
    horizontal = false,
  } = $props();

  const showTagSuggestions = true;
  const enableSmartRanking = true;

  let words = $derived(tokenizeWords(seg.text, col.splitters));
  let annotations = $derived(getWordAnnotations(seg, col.key, words.length));

  let activeWordIndex = $state(null);
  let activeInputEl = $state(null);
  let activeSuggestionIndex = $state(0);
  let showSourceSettings = $state(false);
  let dropdownStyle = $state('');
  let blurTimer = null;
  let pointerInDropdown = false;

  let currentVal = $derived(
    activeWordIndex !== null && annotations[activeWordIndex] != null
      ? String(annotations[activeWordIndex]).trim()
      : '',
  );

  function getItemVal(item) {
    if (!item) return '';
    return typeof item === 'object' ? String(item.value || '') : String(item);
  }

  function getItemLabel(item) {
    if (!item || typeof item !== 'object') return '';
    return String(item.label || '');
  }

  let filteredSuggestions = $derived.by(() => {
    if (!showTagSuggestions || activeWordIndex === null) {
      return [];
    }
    if (!enableSmartRanking) {
      if (!col.lexicon || col.lexicon.length === 0) {
        return [];
      }
      const q = currentVal.toLowerCase();
      if (!q) {
        return col.lexicon;
      }
      return col.lexicon.filter((item) => {
        const v = getItemVal(item).toLowerCase();
        if (!v || v === q) return false;
        const lbl = getItemLabel(item).toLowerCase();
        return v.includes(q) || Boolean(lbl && lbl.includes(q));
      });
    }
    return tagSuggestionState.getSuggestions({
      tier: col,
      segmentText: seg.text || '',
      words,
      annotations,
      wordIndex: activeWordIndex,
      query: currentVal,
      limit: 16,
    });
  });

  let matchingOtherProjects = $derived.by(() => {
    if (!enableSmartRanking || activeWordIndex === null || !showSourceSettings) {
      return [];
    }
    return tagSuggestionState.getMatchingOtherProjects(col);
  });

  let hasActiveLexicon = $derived.by(() => {
    const lexId = projectState.activeProject?.lexiconId;
    if (!lexId) return false;
    return Boolean(lexiconState.lexicons?.some((l) => l.id === lexId));
  });

  let linkedCrfModel = $derived.by(() => {
    if (!col?.taggerModelId) return null;
    return taggerModelState.getModelById(col.taggerModelId);
  });

  let hasCustomSourceFilter = $derived(
    enableSmartRanking && tagSuggestionState.hasActiveRanking,
  );

  let enabledOtherProjectsCount = $derived(
    matchingOtherProjects.filter((p) => p.enabled).length,
  );

  let validLexiconSet = $derived.by(() => {
    if (!col.lexicon || col.lexicon.length === 0) return null;
    const set = new Set();
    for (const item of col.lexicon) {
      const v = getItemVal(item).toLowerCase();
      if (v) set.add(v);
    }
    return set;
  });

  function isInvalidTag(val) {
    if (!val || !validLexiconSet) return false;
    const trimmed = String(val).trim().toLowerCase();
    if (!trimmed) return false;
    return !validLexiconSet.has(trimmed);
  }

  /**
   * Positions the fixed suggestion dropdown below the input by default, or
   * ABOVE the token label when near the bottom of the viewport so neither the
   * input nor the token text itself is obscured.
   */
  function updateDropdownPosition(el) {
    if (!el || typeof window === 'undefined') {
      dropdownStyle = '';
      return;
    }
    const rect = el.getBoundingClientRect();
    const margin = 8;

    // Find the top of the token label so upward flip clears the token text completely:
    // - In Columns layout (`!hideWordHeader`): `.word-annotation-item` wraps `<label>` + `<textarea>`
    // - In Rows layout (`hideWordHeader`): `.tier-interlinear-group .is-tokens-track` holds the token row above
    let topAnchorY = rect.top;
    const itemEl = el.closest('.word-annotation-item');
    if (itemEl) {
      topAnchorY = Math.min(topAnchorY, itemEl.getBoundingClientRect().top);
    }
    const tokensTrackEl = el
      .closest('.tier-interlinear-group')
      ?.querySelector('.is-tokens-track');
    if (tokensTrackEl) {
      const trackTop = tokensTrackEl.getBoundingClientRect().top;
      if (trackTop > margin + 90) {
        topAnchorY = Math.min(topAnchorY, trackTop);
      }
    }

    const desiredHeight = showSourceSettings ? 280 : 210;
    const maxAllowedHeight = showSourceSettings ? 270 : 190;
    const maxDropdownWidth = showSourceSettings ? 268 : 236;

    const spaceBelow = Math.max(0, window.innerHeight - rect.bottom - margin);
    const spaceAbove = Math.max(0, topAnchorY - margin);
    const openUpward = spaceBelow < desiredHeight && spaceAbove > spaceBelow;

    const maxH = Math.min(
      maxAllowedHeight,
      Math.max(92, Math.floor((openUpward ? spaceAbove : spaceBelow) - 4)),
    );
    const topPart = openUpward
      ? `bottom: ${Math.round(window.innerHeight - topAnchorY + 4)}px; top: auto;`
      : `top: ${Math.round(rect.bottom + 4)}px; bottom: auto;`;
    const horizPart =
      textDirection === 'rtl'
        ? `right: ${Math.round(Math.max(margin, Math.min(window.innerWidth - rect.right, window.innerWidth - maxDropdownWidth - margin)))}px; left: auto;`
        : `left: ${Math.round(Math.max(margin, Math.min(rect.left, window.innerWidth - maxDropdownWidth - margin)))}px; right: auto;`;
    dropdownStyle = `${topPart} ${horizPart} max-height: ${maxH}px;`;
  }

  $effect(() => {
    if (!showTagSuggestions || activeWordIndex === null || !activeInputEl) return;
    // Track showSourceSettings and suggestion count so height/flip recalculates when toggled
    void showSourceSettings;
    void filteredSuggestions.length;
    const el = activeInputEl;
    updateDropdownPosition(el);
    const reposition = () => updateDropdownPosition(el);
    window.addEventListener('scroll', reposition, true);
    window.addEventListener('resize', reposition);
    return () => {
      window.removeEventListener('scroll', reposition, true);
      window.removeEventListener('resize', reposition);
    };
  });

  function getDefaultSuggestionIndex(list) {
    if (!enableSmartRanking || !Array.isArray(list) || list.length === 0) {
      return 0;
    }
    let bestIdx = 0;
    let bestProb = 0;
    for (let i = 0; i < list.length; i++) {
      const p = list[i]?.prob || 0;
      if (p > bestProb + 1e-9) {
        bestProb = p;
        bestIdx = i;
      }
    }
    return bestProb > 0 ? bestIdx : 0;
  }

  $effect(() => {
    if (activeWordIndex === null) return;
    activeSuggestionIndex = getDefaultSuggestionIndex(filteredSuggestions);
  });

  function handleFocus(idx, e) {
    if (blurTimer) {
      clearTimeout(blurTimer);
      blurTimer = null;
    }
    activeWordIndex = idx;
    if (e?.currentTarget) {
      activeInputEl = e.currentTarget;
      if (showTagSuggestions) {
        updateDropdownPosition(e.currentTarget);
      }
    }
    transcriptState.selectSegment(seg.id, false);
  }

  function handleBlur(idx) {
    blurTimer = setTimeout(() => {
      if (pointerInDropdown && activeInputEl) {
        activeInputEl.focus();
        return;
      }
      if (activeWordIndex === idx) {
        activeWordIndex = null;
        activeInputEl = null;
        showSourceSettings = false;
      }
    }, 170);
  }

  function handleDropdownPointerDown(e) {
    pointerInDropdown = true;
    const clearFlag = () => {
      setTimeout(() => {
        pointerInDropdown = false;
      }, 0);
      window.removeEventListener('pointerup', clearFlag, true);
      window.removeEventListener('pointercancel', clearFlag, true);
    };
    window.addEventListener('pointerup', clearFlag, true);
    window.addEventListener('pointercancel', clearFlag, true);

    // Prevent focus loss on buttons/labels/inputs while allowing native scrollbar drag
    if (
      e.target.closest(
        'button, label, input, .autocomplete-header, .autocomplete-empty-hint',
      )
    ) {
      e.preventDefault();
    }
  }

  function handleInput(idx, value) {
    transcriptState.updateSegmentWordAnnotation(seg.id, col.key, idx, value);
  }

  function applySuggestion(idx, suggestion) {
    const tag = getItemVal(suggestion);
    transcriptState.updateSegmentWordAnnotation(seg.id, col.key, idx, tag);
    activeWordIndex = null;
    showSourceSettings = false;
    // Focus next word if available
    focusWordInput(idx + 1);
  }

  function focusWordInput(idx) {
    if (idx >= 0 && idx < words.length) {
      const nextEl = document.getElementById(
        `word-annot-${seg.id}-${col.key}-${idx}`,
      );
      if (nextEl) {
        nextEl.focus();
        nextEl.select();
      }
    }
  }

  function handleKeyDown(e, idx) {
    const hasDropdown =
      showTagSuggestions &&
      activeWordIndex === idx &&
      filteredSuggestions.length > 0;

    if (e.key === 'ArrowDown') {
      if (hasDropdown) {
        e.preventDefault();
        e.stopPropagation();
        activeSuggestionIndex =
          (activeSuggestionIndex + 1) % filteredSuggestions.length;
        return;
      }
    }

    if (e.key === 'ArrowUp') {
      if (hasDropdown) {
        e.preventDefault();
        e.stopPropagation();
        activeSuggestionIndex =
          (activeSuggestionIndex - 1 + filteredSuggestions.length) %
          filteredSuggestions.length;
        return;
      }
    }

    if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      if (hasDropdown && filteredSuggestions[activeSuggestionIndex]) {
        applySuggestion(idx, filteredSuggestions[activeSuggestionIndex]);
      } else {
        activeWordIndex = null;
        showSourceSettings = false;
        if (idx < words.length - 1) {
          focusWordInput(idx + 1);
        } else {
          transcriptState.navigateToSegment(seg.id, 1, false, col.key);
        }
      }
      return;
    }

    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (showSourceSettings) {
        showSourceSettings = false;
      } else {
        activeWordIndex = null;
      }
      return;
    }

    if (e.key === 'Tab') {
      e.preventDefault();
      e.stopPropagation();
      activeWordIndex = null;
      showSourceSettings = false;
      if (e.shiftKey) {
        if (idx > 0) {
          focusWordInput(idx - 1);
        } else {
          transcriptState.navigateToSegment(seg.id, -1, false, col.key);
        }
      } else {
        if (idx < words.length - 1) {
          focusWordInput(idx + 1);
        } else {
          transcriptState.navigateToSegment(seg.id, 1, false, col.key);
        }
      }
      return;
    }

    e.stopPropagation();
  }
</script>

<div
  class="word-subtier-column {horizontal ? 'is-horizontal' : ''}"
  dir={textDirection}
  role="region"
  aria-label="{col.name} word annotations"
>
  {#if words.length === 0}
    <div class="word-subtier-empty" title="Type words in transcription first">
      <span class="empty-bullet">&bull;</span>
      <span class="empty-text">No words to annotate</span>
    </div>
  {:else}
    <div class="word-annotations-list {horizontal ? 'is-horizontal' : ''}">
      {#each words as word, idx (idx)}
        {@const val = annotations[idx] || ''}
        {@const isWarning = isInvalidTag(val)}
        <div class="word-annotation-item">
          {#if !hideWordHeader}
            <label
              for="word-annot-{seg.id}-{col.key}-{idx}"
              class="word-annotation-label"
              title="Word {idx + 1}: {word}"
            >
              {word}
            </label>
          {/if}
          <div class="word-annotation-box">
            <div class="word-annotation-input-wrapper">
              <textarea
                id="word-annot-{seg.id}-{col.key}-{idx}"
                data-tier={col.key}
                data-word-idx={idx}
                rows="1"
                spellcheck="false"
                class="word-annotation-textarea {isWarning ? 'is-warning' : ''}"
                placeholder={col.lexicon && col.lexicon.length > 0 ? 'tag' : ''}
                value={val}
                onfocus={(e) => handleFocus(idx, e)}
                onblur={() => handleBlur(idx)}
                oninput={(e) => handleInput(idx, e.target.value)}
                onkeydown={(e) => handleKeyDown(e, idx)}
                onclick={(e) => e.stopPropagation()}
                aria-label="{col.name} for {word}"
                title={isWarning
                  ? `Warning: "${val}" is not in the valid lexicon for ${col.name}`
                  : `${col.name} for ${word}`}></textarea>

              {#if showTagSuggestions && activeWordIndex === idx && (filteredSuggestions.length > 0 || showSourceSettings || (enableSmartRanking && !currentVal && (!col.lexicon || col.lexicon.length === 0)))}
                <!-- svelte-ignore a11y_no_static_element_interactions -->
                <div
                  class="word-autocomplete-dropdown is-fixed {showSourceSettings
                    ? 'is-settings-open'
                    : ''}"
                  style={dropdownStyle}
                  onmousedown={handleDropdownPointerDown}
                  role="listbox"
                  tabindex="-1"
                >
                  <div class="autocomplete-header">
                    <span class="autocomplete-title">{col.name} Suggestions</span>
                    <div class="autocomplete-header-actions">
                      <span class="suggestions-count">
                        {filteredSuggestions.length}
                      </span>
                      {#if enableSmartRanking}
                        <button
                          type="button"
                          class="autocomplete-sources-btn {showSourceSettings
                            ? 'is-active'
                            : hasCustomSourceFilter
                              ? 'is-filtered'
                              : ''}"
                          onclick={(e) => {
                            e.stopPropagation();
                            showSourceSettings = !showSourceSettings;
                          }}
                          title="Choose which sources and projects feed suggestions and frequencies"
                          aria-label="Configure suggestion sources"
                          aria-expanded={showSourceSettings}
                        >
                          <i class="fa-solid fa-sliders"></i>
                        </button>
                      {/if}
                    </div>
                  </div>

                  {#if enableSmartRanking && showSourceSettings}
                    <div class="autocomplete-sources-panel">
                      <label class="sugg-source-opt">
                        <input
                          type="checkbox"
                          checked={tagSuggestionState.includeCurrentProject}
                          onchange={(e) =>
                            tagSuggestionState.setSourceOption(
                              'includeCurrentProject',
                              e.target.checked,
                            )}
                        />
                        <span>Current project</span>
                      </label>

                      <label
                        class="sugg-source-opt {!hasActiveLexicon
                          ? 'is-muted'
                          : ''}"
                        title={!hasActiveLexicon
                          ? 'No Active Lexicon linked in Project Settings'
                          : 'Include senses from the Active Lexicon'}
                      >
                        <input
                          type="checkbox"
                          checked={tagSuggestionState.includeLexicon}
                          disabled={!hasActiveLexicon}
                          onchange={(e) =>
                            tagSuggestionState.setSourceOption(
                              'includeLexicon',
                              e.target.checked,
                            )}
                        />
                        <span>Active lexicon</span>
                      </label>

                      <label
                        class="sugg-source-opt {!linkedCrfModel
                          ? 'is-muted'
                          : ''}"
                        title={linkedCrfModel
                          ? `CRF model: ${linkedCrfModel.title}`
                          : 'No CRF model selected for this sub-tier in Auto Tagging'}
                      >
                        <input
                          type="checkbox"
                          checked={tagSuggestionState.includeCrf}
                          disabled={!linkedCrfModel}
                          onchange={(e) =>
                            tagSuggestionState.setSourceOption(
                              'includeCrf',
                              e.target.checked,
                            )}
                        />
                        <span>
                          CRF model{linkedCrfModel
                            ? ` (${linkedCrfModel.title})`
                            : ''}
                        </span>
                      </label>

                      <label class="sugg-source-opt">
                        <input
                          type="checkbox"
                          checked={tagSuggestionState.useContext}
                          onchange={(e) =>
                            tagSuggestionState.setSourceOption(
                              'useContext',
                              e.target.checked,
                            )}
                        />
                        <span>Context transitions</span>
                      </label>

                      <label class="sugg-source-opt">
                        <input
                          type="checkbox"
                          checked={tagSuggestionState.useFuzzy}
                          onchange={(e) =>
                            tagSuggestionState.setSourceOption(
                              'useFuzzy',
                              e.target.checked,
                            )}
                        />
                        <span>Fuzzy match (dist 1)</span>
                      </label>

                      <label class="sugg-source-opt">
                        <input
                          type="checkbox"
                          checked={tagSuggestionState.includeOtherProjects}
                          onchange={(e) =>
                            tagSuggestionState.setSourceOption(
                              'includeOtherProjects',
                              e.target.checked,
                            )}
                        />
                        <span>
                          Other projects ({tagSuggestionState.includeOtherProjects &&
                          enabledOtherProjectsCount !==
                            matchingOtherProjects.length
                            ? `${enabledOtherProjectsCount}/${matchingOtherProjects.length}`
                            : matchingOtherProjects.length})
                        </span>
                      </label>

                      {#if tagSuggestionState.includeOtherProjects && matchingOtherProjects.length > 0}
                        <div class="sugg-other-projects-list">
                          {#each matchingOtherProjects as proj (proj.id)}
                            <label
                              class="sugg-proj-opt"
                              title="{proj.title}{proj.annotator
                                ? ` • ${proj.annotator}`
                                : ''} ({proj.taggedCount} tagged tokens)"
                            >
                              <input
                                type="checkbox"
                                checked={proj.enabled}
                                onchange={() =>
                                  tagSuggestionState.toggleOtherProject(proj.id)}
                              />
                              <span class="sugg-proj-name">{proj.title}</span>
                              {#if proj.annotator}
                                <span class="sugg-proj-annotator">
                                  {proj.annotator}
                                </span>
                              {/if}
                              <span class="sugg-proj-count">
                                {proj.taggedCount}
                              </span>
                            </label>
                          {/each}
                        </div>
                      {/if}
                    </div>
                  {/if}

                  {#if filteredSuggestions.length === 0}
                    <div class="autocomplete-empty-hint">
                      {tagSuggestionState.hasActiveRanking
                        ? 'No suggestions from enabled sources'
                        : 'Enable sources via sliders icon above'}
                    </div>
                  {:else}
                    <div class="autocomplete-items-scroll">
                      {#each filteredSuggestions as suggestion, sIdx}
                        {@const sVal = getItemVal(suggestion)}
                        {@const sLabel = getItemLabel(suggestion)}
                        {@const barPct =
                          enableSmartRanking && suggestion.prob >= 0.01
                            ? Math.min(100, Math.max(3, Math.round(suggestion.prob * 100)))
                            : 0}
                        <button
                          type="button"
                          class="word-autocomplete-item {sIdx ===
                          activeSuggestionIndex
                            ? 'active'
                            : ''}"
                          onmousedown={(e) => {
                            e.preventDefault();
                            applySuggestion(idx, suggestion);
                          }}
                          role="option"
                          aria-selected={sIdx === activeSuggestionIndex}
                          title={barPct > 0
                            ? `${sVal}${sLabel ? ` (${sLabel})` : ''} — ${Math.round(suggestion.prob * 100)}%`
                            : `${sVal}${sLabel ? ` (${sLabel})` : ''}`}
                        >
                          {#if barPct > 0}
                            <span
                              class="suggestion-prob-bar"
                              style="width: {barPct}%;"
                              aria-hidden="true"
                            ></span>
                          {/if}
                          <span class="suggestion-tag">{sVal}</span>
                          {#if sLabel}
                            <span class="suggestion-label">{sLabel}</span>
                          {/if}
                          {#if enableSmartRanking && (suggestion.fuzzyMatch || suggestion.count > 0 || suggestion.inLexicon)}
                            <span class="suggestion-meta">
                              {#if suggestion.fuzzyMatch}
                                <span
                                  class="sugg-badge badge-fuzzy"
                                  title="Similar word (edit distance 1): {suggestion.fuzzyMatch}"
                                >
                                  &approx; {suggestion.fuzzyMatch}
                                </span>
                              {:else if suggestion.count > 0}
                                <span
                                  class="sugg-badge badge-freq"
                                  title="Seen {suggestion.count} time{suggestion.count ===
                                  1
                                    ? ''
                                    : 's'} in enabled project(s)"
                                >
                                  &times;{suggestion.count}
                                </span>
                              {/if}
                              {#if suggestion.inLexicon}
                                <span
                                  class="sugg-badge badge-lex"
                                  title="Matches active Lexicon"
                                >
                                  Lex
                                </span>
                              {/if}
                            </span>
                          {/if}
                        </button>
                      {/each}
                    </div>
                  {/if}
                </div>
              {/if}
            </div>
          </div>
        </div>
      {/each}
    </div>
  {/if}
</div>

<style>
  .word-subtier-column {
    display: flex;
    flex-direction: column;
    width: 100%;
    min-width: 0;
  }

  .word-subtier-column.is-horizontal {
    width: max-content;
    min-width: 100%;
  }

  .word-subtier-empty {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3px 6px;
    height: 28px;
    box-sizing: border-box;
    font-size: 0.72rem;
    font-style: italic;
    color: var(--text-muted, #94a3b8);
    opacity: 0.85;
  }

  .empty-bullet {
    font-size: 0.9rem;
    line-height: 1;
  }

  .word-annotations-list {
    display: flex;
    flex-direction: row;
    flex-wrap: wrap;
    column-gap: 6px;
    row-gap: 5px;
    align-items: flex-start;
    width: 100%;
    padding: 2px 0;
    box-sizing: border-box;
  }

  .word-annotations-list.is-horizontal {
    flex-wrap: nowrap;
    width: max-content;
    min-width: 100%;
    height: 28px;
    padding: 3px 0;
    align-items: center;
  }

  .word-annotation-item {
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: 3px;
    flex: 0 0 68px;
    width: 68px;
    min-width: 68px;
    max-width: 68px;
    box-sizing: border-box;
  }

  .word-annotation-label {
    font-size: 0.8rem;
    font-weight: 600;
    color: var(--text-color, #334155);
    white-space: nowrap;
    overflow: visible;
    text-overflow: ellipsis;
    user-select: none;
    cursor: default;
    line-height: 1.3;
    text-align: center;
    max-width: 100%;
    padding: 0 2px;
  }

  :global([dir='rtl']) .word-annotation-label {
    text-align: right;
  }

  :global([data-theme='dark']) .word-annotation-label {
    color: #cbd5e1;
  }

  .word-annotation-box {
    display: flex;
    align-items: center;
    width: 100%;
  }

  .word-annotation-input-wrapper {
    position: relative;
    display: flex;
    align-items: center;
    width: 100%;
  }

  .word-annotation-textarea {
    width: 100%;
    min-width: 0;
    height: 22px;
    min-height: 22px;
    box-sizing: border-box;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas,
      monospace;
    font-size: 0.78rem;
    font-weight: 600;
    text-align: center;
    line-height: 1.4;
    padding: 1px 6px;
    border-radius: 4px;
    border: 1px solid var(--border-color, #cbd5e1);
    background: rgba(148, 163, 184, 0.08);
    color: var(--text-color, #0f172a);
    resize: none;
    outline: none;
    transition: all 0.12s ease;
    overflow: hidden;
    white-space: nowrap;
  }

  .word-annotation-textarea:hover {
    border-color: #94a3b8;
    background: rgba(255, 255, 255, 0.9);
  }

  .word-annotation-textarea:focus {
    background: #ffffff;
    border-color: var(--primary-color, #0284c7);
    box-shadow: 0 0 0 2px rgba(2, 132, 199, 0.18);
  }

  :global([data-theme='dark']) .word-annotation-textarea {
    background: rgba(255, 255, 255, 0.04);
    border-color: #334155;
    color: #f1f5f9;
  }

  :global([data-theme='dark']) .word-annotation-textarea:hover {
    border-color: #475569;
    background: rgba(255, 255, 255, 0.08);
  }

  :global([data-theme='dark']) .word-annotation-textarea:focus {
    background: #0f172a;
    border-color: #38bdf8;
    box-shadow: 0 0 0 2px rgba(56, 189, 248, 0.22);
  }

  /* Warning highlight for values not in the valid lexicon */
  .word-annotation-textarea.is-warning {
    border-color: #f59e0b;
    background: rgba(245, 158, 11, 0.12);
    color: #b45309;
  }

  .word-annotation-textarea.is-warning:hover {
    border-color: #d97706;
    background: rgba(245, 158, 11, 0.18);
  }

  .word-annotation-textarea.is-warning:focus {
    background: #ffffff;
    border-color: #d97706;
    box-shadow: 0 0 0 2px rgba(245, 158, 11, 0.28);
    color: #b45309;
  }

  :global([data-theme='dark']) .word-annotation-textarea.is-warning {
    border-color: rgba(245, 158, 11, 0.65);
    background: rgba(245, 158, 11, 0.14);
    color: #fbbf24;
  }

  :global([data-theme='dark']) .word-annotation-textarea.is-warning:hover {
    border-color: #f59e0b;
    background: rgba(245, 158, 11, 0.22);
  }

  :global([data-theme='dark']) .word-annotation-textarea.is-warning:focus {
    background: #0f172a;
    border-color: #fbbf24;
    box-shadow: 0 0 0 2px rgba(245, 158, 11, 0.35);
    color: #fbbf24;
  }

  .word-autocomplete-dropdown {
    position: absolute;
    top: calc(100% + 3px);
    left: 0;
    min-width: 160px;
    max-width: 236px;
    max-height: 190px;
    overflow: hidden;
    background: var(--bg-card, #ffffff);
    border: 1px solid var(--border-color, #cbd5e1);
    border-radius: 6px;
    box-shadow:
      0 10px 15px -3px rgba(0, 0, 0, 0.15),
      0 4px 6px -4px rgba(0, 0, 0, 0.1);
    z-index: 150;
    display: flex;
    flex-direction: column;
    padding: 3px;
    animation: dropDownPop 0.1s ease-out;
  }

  .word-autocomplete-dropdown.is-settings-open {
    min-width: 220px;
    max-width: 268px;
  }

  .word-autocomplete-dropdown.is-fixed {
    position: fixed;
    z-index: 1200;
  }

  :global([data-theme='dark']) .word-autocomplete-dropdown {
    background: #1e293b;
    border-color: #334155;
    box-shadow: 0 10px 20px -3px rgba(0, 0, 0, 0.5);
  }

  :global([dir='rtl']) .word-autocomplete-dropdown {
    left: auto;
    right: 0;
  }

  @keyframes dropDownPop {
    from {
      opacity: 0;
      transform: translateY(-3px) scale(0.97);
    }
    to {
      opacity: 1;
      transform: translateY(0) scale(1);
    }
  }

  .autocomplete-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    padding: 2px 4px 3px 6px;
    font-size: 0.64rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--text-muted, #64748b);
    border-bottom: 1px solid var(--border-color, #f1f5f9);
    margin-bottom: 2px;
    flex-shrink: 0;
  }

  :global([data-theme='dark']) .autocomplete-header {
    border-color: #334155;
    color: #94a3b8;
  }

  .autocomplete-title {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .autocomplete-header-actions {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    flex-shrink: 0;
  }

  .suggestions-count {
    background: rgba(148, 163, 184, 0.2);
    border-radius: 8px;
    padding: 0 5px;
    font-size: 0.6rem;
    line-height: 1.5;
  }

  .autocomplete-sources-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 19px;
    height: 18px;
    padding: 0;
    border: 1px solid transparent;
    border-radius: 4px;
    background: transparent;
    color: var(--text-muted, #64748b);
    font-size: 0.65rem;
    cursor: pointer;
    transition: all 0.12s ease;
  }

  .autocomplete-sources-btn:hover {
    background: rgba(148, 163, 184, 0.18);
    color: var(--text-color, #0f172a);
  }

  .autocomplete-sources-btn.is-active {
    background: rgba(2, 132, 199, 0.15);
    border-color: rgba(2, 132, 199, 0.35);
    color: var(--primary-color, #0284c7);
  }

  .autocomplete-sources-btn.is-filtered {
    color: var(--primary-color, #0284c7);
    border-color: rgba(2, 132, 199, 0.28);
  }

  :global([data-theme='dark']) .autocomplete-sources-btn {
    color: #94a3b8;
  }

  :global([data-theme='dark']) .autocomplete-sources-btn:hover {
    background: rgba(148, 163, 184, 0.2);
    color: #f1f5f9;
  }

  :global([data-theme='dark']) .autocomplete-sources-btn.is-active {
    background: rgba(56, 189, 248, 0.2);
    border-color: rgba(56, 189, 248, 0.4);
    color: #38bdf8;
  }

  :global([data-theme='dark']) .autocomplete-sources-btn.is-filtered {
    color: #38bdf8;
    border-color: rgba(56, 189, 248, 0.32);
  }

  .autocomplete-sources-panel {
    display: flex;
    flex-direction: column;
    gap: 3px;
    padding: 4px 6px 5px 6px;
    margin-bottom: 2px;
    border-bottom: 1px solid var(--border-color, #e2e8f0);
    background: rgba(148, 163, 184, 0.06);
    border-radius: 4px;
    flex-shrink: 0;
  }

  :global([data-theme='dark']) .autocomplete-sources-panel {
    border-color: #334155;
    background: rgba(15, 23, 42, 0.45);
  }

  .sugg-source-opt {
    display: flex;
    align-items: center;
    gap: 5px;
    font-size: 0.69rem;
    font-weight: 500;
    color: var(--text-color, #334155);
    cursor: pointer;
    user-select: none;
    line-height: 1.25;
  }

  .sugg-source-opt.is-muted {
    opacity: 0.52;
    cursor: default;
  }

  :global([data-theme='dark']) .sugg-source-opt {
    color: #cbd5e1;
  }

  .sugg-source-opt input[type='checkbox'],
  .sugg-proj-opt input[type='checkbox'] {
    margin: 0;
    width: 12px;
    height: 12px;
    accent-color: #0284c7;
    cursor: pointer;
    flex-shrink: 0;
  }

  .sugg-source-opt span {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .sugg-other-projects-list {
    display: flex;
    flex-direction: column;
    gap: 2px;
    margin-top: 2px;
    padding: 3px 4px 3px 12px;
    max-height: 68px;
    overflow-y: auto;
    border-left: 2px solid rgba(2, 132, 199, 0.3);
  }

  :global([data-theme='dark']) .sugg-other-projects-list {
    border-left-color: rgba(56, 189, 248, 0.35);
  }

  .sugg-proj-opt {
    display: flex;
    align-items: center;
    gap: 4px;
    font-size: 0.66rem;
    color: var(--text-color, #475569);
    cursor: pointer;
    user-select: none;
    min-width: 0;
  }

  :global([data-theme='dark']) .sugg-proj-opt {
    color: #cbd5e1;
  }

  .sugg-proj-name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .sugg-proj-annotator {
    max-width: 56px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 0.6rem;
    padding: 0 3px;
    border-radius: 3px;
    background: rgba(2, 132, 199, 0.12);
    color: #0369a1;
    flex-shrink: 0;
  }

  :global([data-theme='dark']) .sugg-proj-annotator {
    background: rgba(56, 189, 248, 0.18);
    color: #38bdf8;
  }

  .sugg-proj-count {
    font-size: 0.6rem;
    font-weight: 600;
    color: var(--text-muted, #64748b);
    flex-shrink: 0;
  }

  .autocomplete-empty-hint {
    padding: 8px 6px;
    font-size: 0.68rem;
    font-style: italic;
    text-align: center;
    color: var(--text-muted, #64748b);
  }

  .autocomplete-items-scroll {
    display: flex;
    flex-direction: column;
    overflow-y: auto;
    min-height: 0;
    flex: 1;
  }

  .word-autocomplete-item {
    position: relative;
    overflow: hidden;
    display: flex;
    align-items: baseline;
    gap: 6px;
    padding: 4px 8px;
    border-radius: 4px;
    border: none;
    background: transparent;
    text-align: left;
    cursor: pointer;
    flex-shrink: 0;
    transition:
      background 0.1s ease,
      box-shadow 0.1s ease,
      color 0.1s ease;
  }

  .suggestion-prob-bar {
    position: absolute;
    top: 1px;
    bottom: 1px;
    left: 0;
    border-radius: 3px;
    background: rgba(14, 165, 233, 0.2);
    pointer-events: none;
    z-index: 0;
    transition: width 0.14s ease-out;
  }

  :global([dir='rtl']) .suggestion-prob-bar {
    left: auto;
    right: 0;
  }

  :global([data-theme='dark']) .suggestion-prob-bar {
    background: rgba(56, 189, 248, 0.24);
  }

  :global([data-theme='dark']) .word-autocomplete-item {
    color: #cbd5e1;
  }

  .word-autocomplete-item:hover,
  .word-autocomplete-item.active {
    background: rgba(148, 163, 184, 0.08);
    box-shadow: inset 0 0 0 1.5px rgba(2, 132, 199, 0.55);
    color: var(--primary-color, #0284c7);
    font-weight: 700;
  }

  :global([data-theme='dark']) .word-autocomplete-item:hover,
  :global([data-theme='dark']) .word-autocomplete-item.active {
    background: rgba(148, 163, 184, 0.08);
    box-shadow: inset 0 0 0 1.5px rgba(56, 189, 248, 0.6);
    color: #38bdf8;
  }

  .suggestion-tag {
    position: relative;
    z-index: 1;
    font-size: 0.78rem;
    font-weight: 700;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas,
      monospace;
    color: var(--primary-color, #0284c7);
    white-space: nowrap;
    flex-shrink: 0;
  }

  :global([data-theme='dark']) .suggestion-tag {
    color: #38bdf8;
  }

  .suggestion-label {
    position: relative;
    z-index: 1;
    font-size: 0.72rem;
    font-weight: 500;
    color: var(--text-muted, #64748b);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  :global([data-theme='dark']) .suggestion-label {
    color: #94a3b8;
  }

  .word-autocomplete-item.active .suggestion-label,
  .word-autocomplete-item:hover .suggestion-label {
    color: var(--text-color, #0f172a);
  }

  :global([data-theme='dark']) .word-autocomplete-item.active .suggestion-label,
  :global([data-theme='dark']) .word-autocomplete-item:hover .suggestion-label {
    color: #f1f5f9;
  }

  .suggestion-meta {
    position: relative;
    z-index: 1;
    margin-left: auto;
    display: inline-flex;
    align-items: center;
    gap: 3px;
    flex-shrink: 0;
  }

  .sugg-badge {
    font-size: 0.62rem;
    font-weight: 600;
    padding: 0 4px;
    border-radius: 3px;
    line-height: 1.45;
    white-space: nowrap;
  }

  .badge-freq {
    background: rgba(148, 163, 184, 0.18);
    color: var(--text-muted, #475569);
  }

  .badge-lex {
    background: rgba(16, 185, 129, 0.14);
    color: #059669;
  }

  .badge-fuzzy {
    background: rgba(245, 158, 11, 0.16);
    color: #b45309;
    max-width: 84px;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  :global([data-theme='dark']) .badge-freq {
    background: rgba(148, 163, 184, 0.22);
    color: #cbd5e1;
  }

  :global([data-theme='dark']) .badge-lex {
    background: rgba(16, 185, 129, 0.22);
    color: #34d399;
  }

  :global([data-theme='dark']) .badge-fuzzy {
    background: rgba(245, 158, 11, 0.22);
    color: #fbbf24;
  }
</style>
