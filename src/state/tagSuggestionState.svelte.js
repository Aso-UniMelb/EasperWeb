/**
 * Shared Lazy Cache & Source Preferences for Tag Suggestion Menus.
 * Builds one TagSuggestionIndex per tokenised sub-tier on demand when the user
 * focuses a token input, avoiding per-SegmentCard recomputation, and lets users
 * control which sources (including individual saved projects) contribute to
 * suggestion rankings and frequency counts.
 */

import { projectState } from './projectState.svelte.js';
import { transcriptState } from './transcriptState.svelte.js';
import { lexiconState } from './lexiconState.svelte.js';
import { taggerModelState } from './taggerModelState.svelte.js';
import { getWordAnnotations } from '../utils/subTiers.js';
import { isNoteTierSegment } from '../utils/speakers.js';
import {
  buildTagSuggestionIndex,
  getRankedTagSuggestionsForSegment,
} from '../utils/tagSuggestions.js';

const STORAGE_KEY = 'easper_tag_suggestion_sources_v2';

function loadSavedPrefs() {
  if (typeof window === 'undefined' || !window.localStorage) return null;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

class TagSuggestionState {
  includeCurrentProject = $state(false);
  includeLexicon = $state(false);
  includeCrf = $state(false);
  includeOtherProjects = $state(false);
  disabledOtherProjectIds = $state([]);
  useFuzzy = $state(false);
  useContext = $state(false);

  get hasActiveRanking() {
    return (
      this.includeCurrentProject ||
      this.includeLexicon ||
      this.includeCrf ||
      this.includeOtherProjects ||
      this.useFuzzy ||
      this.useContext
    );
  }

  // Plain JS cache map (non-reactive to avoid unnecessary render loops):
  // tierKey -> { fingerprint: string, index: Object }
  #cache = new Map();

  constructor() {
    const saved = loadSavedPrefs();
    if (saved && typeof saved === 'object') {
      if (typeof saved.includeCurrentProject === 'boolean') {
        this.includeCurrentProject = saved.includeCurrentProject;
      }
      if (typeof saved.includeLexicon === 'boolean') {
        this.includeLexicon = saved.includeLexicon;
      }
      if (typeof saved.includeCrf === 'boolean') {
        this.includeCrf = saved.includeCrf;
      }
      if (typeof saved.includeOtherProjects === 'boolean') {
        this.includeOtherProjects = saved.includeOtherProjects;
      }
      if (Array.isArray(saved.disabledOtherProjectIds)) {
        this.disabledOtherProjectIds = saved.disabledOtherProjectIds.map(String);
      }
      if (typeof saved.useFuzzy === 'boolean') {
        this.useFuzzy = saved.useFuzzy;
      }
      if (typeof saved.useContext === 'boolean') {
        this.useContext = saved.useContext;
      }
    }
  }

  #persistPrefs() {
    if (typeof window === 'undefined' || !window.localStorage) return;
    try {
      window.localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          includeCurrentProject: this.includeCurrentProject,
          includeLexicon: this.includeLexicon,
          includeCrf: this.includeCrf,
          includeOtherProjects: this.includeOtherProjects,
          disabledOtherProjectIds: this.disabledOtherProjectIds,
          useFuzzy: this.useFuzzy,
          useContext: this.useContext,
        }),
      );
    } catch {
      // Ignore storage quota errors
    }
  }

  setSourceOption(key, value) {
    if (
      key === 'includeCurrentProject' ||
      key === 'includeLexicon' ||
      key === 'includeCrf' ||
      key === 'includeOtherProjects' ||
      key === 'useFuzzy' ||
      key === 'useContext'
    ) {
      this[key] = Boolean(value);
      this.#cache.clear();
      this.#persistPrefs();
    }
  }

  isOtherProjectEnabled(projectId) {
    const idStr = String(projectId || '');
    return !this.disabledOtherProjectIds.includes(idStr);
  }

  toggleOtherProject(projectId) {
    const idStr = String(projectId || '');
    if (!idStr) return;
    if (this.disabledOtherProjectIds.includes(idStr)) {
      this.disabledOtherProjectIds = this.disabledOtherProjectIds.filter(
        (id) => id !== idStr,
      );
    } else {
      this.disabledOtherProjectIds = [...this.disabledOtherProjectIds, idStr];
    }
    this.#cache.clear();
    this.#persistPrefs();
  }

  /**
   * Lists other saved projects that have a tokenised sub-tier with the same name as `tier`,
   * along with annotator/transcriber metadata and tagged token counts so users can exclude
   * uncertain or differently annotated projects.
   */
  getMatchingOtherProjects(tier) {
    const tierNameLower = (tier?.name || '').trim().toLowerCase();
    if (!tierNameLower) return [];
    const activeProjId = projectState.activeProjectId || null;
    const projs = projectState.projects || [];
    const results = [];

    for (const proj of projs) {
      if (!proj || proj.id === activeProjId) continue;
      const subTiers = Array.isArray(proj.subTiers) ? proj.subTiers : [];
      const matchingTiers = subTiers.filter(
        (st) =>
          (st.type === 'word' || st.type === 'morpheme') &&
          (st.name || '').trim().toLowerCase() === tierNameLower,
      );
      if (matchingTiers.length === 0) continue;

      let taggedCount = 0;
      const speakers = proj.speakers || [];
      const segments = Array.isArray(proj.segments) ? proj.segments : [];
      for (const mTier of matchingTiers) {
        const tKey = String(mTier.id);
        for (const seg of segments) {
          if (!seg || !seg.text || isNoteTierSegment(seg, speakers)) continue;
          const rawAnn = seg.subTexts?.[tKey];
          if (Array.isArray(rawAnn)) {
            for (const a of rawAnn) {
              if (a != null && String(a).trim()) taggedCount++;
            }
          } else if (typeof rawAnn === 'string' && rawAnn.trim()) {
            const parts = getWordAnnotations(seg, tKey, 64);
            for (const a of parts) {
              if (a && a.trim()) taggedCount++;
            }
          }
        }
      }

      const annotator =
        matchingTiers.map((m) => (m.annotator || '').trim()).find(Boolean) ||
        (proj.transcriber || '').trim() ||
        '';

      results.push({
        id: String(proj.id),
        title: (proj.title || 'Untitled Project').trim(),
        annotator,
        taggedCount,
        enabled: !this.disabledOtherProjectIds.includes(String(proj.id)),
      });
    }

    return results;
  }

  #computeFingerprint(tier, activeLexicon) {
    const activeProjId = projectState.activeProjectId || '';
    const segs = transcriptState.segments || [];
    const projs = projectState.projects || [];
    const lexId = activeLexicon?.id || '';
    const lexUpdated =
      activeLexicon?.updatedAt || activeLexicon?.entries?.length || 0;
    const tierKey = String(tier?.key ?? tier?.id ?? '');
    const tierLexLen = Array.isArray(tier?.lexicon) ? tier.lexicon.length : 0;

    let annSig = 0;
    if (this.includeCurrentProject) {
      annSig = segs.length;
      for (let i = 0; i < segs.length; i++) {
        const s = segs[i];
        const sub = s?.subTexts?.[tierKey];
        if (Array.isArray(sub)) {
          for (let j = 0; j < sub.length; j++) {
            if (sub[j]) annSig = (annSig * 31 + sub[j].length + j) | 0;
          }
        } else if (typeof sub === 'string' && sub.length > 0) {
          annSig = (annSig * 31 + sub.length) | 0;
        }
      }
    }

    let otherSig = 0;
    if (this.includeOtherProjects) {
      const disabledSet = new Set(this.disabledOtherProjectIds);
      otherSig = projs.length;
      for (let i = 0; i < projs.length; i++) {
        const p = projs[i];
        if (p && p.id !== activeProjId && !disabledSet.has(String(p.id))) {
          otherSig = (otherSig * 31 + (p.segments?.length || 0) + i) | 0;
        }
      }
    }

    const srcFlags = `${this.includeCurrentProject ? 1 : 0}${this.includeLexicon ? 1 : 0}${this.includeOtherProjects ? 1 : 0}:${this.disabledOtherProjectIds.join(',')}`;

    return `${activeProjId}|${tierKey}|${tier?.name || ''}|${tier?.lexiconField || ''}|${tierLexLen}|${lexId}:${lexUpdated}|${srcFlags}|${annSig}|${otherSig}`;
  }

  /**
   * Returns a cached or freshly built TagSuggestionIndex for the given tier.
   * @param {Object} tier
   * @returns {Object|null}
   */
  getIndexForTier(tier) {
    if (!tier) return null;
    const activeLexId = projectState.activeProject?.lexiconId || null;
    const activeLexicon = activeLexId
      ? lexiconState.lexicons?.find((l) => l.id === activeLexId) || null
      : null;

    const tierKey = String(tier.key ?? tier.id ?? '');
    const fingerprint = this.#computeFingerprint(tier, activeLexicon);
    const cached = this.#cache.get(tierKey);
    if (cached && cached.fingerprint === fingerprint) {
      return cached.index;
    }

    const activeProjId = projectState.activeProjectId || null;
    const disabledSet = new Set(this.disabledOtherProjectIds);
    const filteredOtherProjects = this.includeOtherProjects
      ? (projectState.projects || []).filter(
          (p) => p && p.id !== activeProjId && !disabledSet.has(String(p.id)),
        )
      : [];

    const index = buildTagSuggestionIndex({
      tier,
      currentSegments: transcriptState.segments || [],
      currentSpeakers: projectState.activeProject?.speakers || [],
      otherProjects: filteredOtherProjects,
      activeProjectId: activeProjId,
      lexicon: activeLexicon,
      lexiconField: tier.lexiconField || null,
      includeCurrentProject: this.includeCurrentProject,
      includeOtherProjects:
        this.includeOtherProjects && filteredOtherProjects.length > 0,
      includeLexicon: this.includeLexicon,
    });

    this.#cache.set(tierKey, { fingerprint, index });
    return index;
  }

  /**
   * Queries ranked suggestions for a specific word cell in a segment.
   */
  getSuggestions({
    tier,
    segmentText = '',
    words,
    annotations,
    wordIndex,
    query = '',
    limit = 16,
  }) {
    if (!taggerModelState.isInitialized && !taggerModelState.isLoading) {
      taggerModelState.init();
    }

    const index = this.getIndexForTier(tier);
    if (!index) return [];

    const compiledCrf =
      this.includeCrf && tier?.taggerModelId
        ? taggerModelState.getCompiledModel(tier.taggerModelId)
        : null;

    return getRankedTagSuggestionsForSegment({
      index,
      compiledCrf,
      rawWords: words,
      annotations,
      wordIndex,
      segmentText,
      splitters: tier.splitters,
      query,
      limit,
      useContext: this.useContext,
      useFuzzy: this.useFuzzy,
    });
  }

  invalidateAll() {
    this.#cache.clear();
  }
}

export const tagSuggestionState = new TagSuggestionState();
