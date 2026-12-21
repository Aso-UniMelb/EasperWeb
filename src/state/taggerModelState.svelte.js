/**
 * Reactive State Manager for Shareable Incremental CRF Tagger Models.
 * Backed by IndexedDB (`tagger_models` store) with cached compiled runtime models.
 */

import {
  getAllTaggerModels,
  saveTaggerModel,
  deleteTaggerModel as dbDeleteTaggerModel,
} from '../services/db.js';
import {
  compileCrfModel,
  parseImportedCrfModel,
  stripBigramFeaturesFromModel,
  trainOrUpdateCrfModel,
} from '../utils/crfTagger.js';
import { saveFileWithDialog } from '../utils/fileSave.js';

class TaggerModelState {
  models = $state([]);
  isInitialized = $state(false);
  isLoading = $state(false);

  // Non-reactive cache of compiled Float64Array models keyed by `${id}:${updatedAt}`
  #compiledCache = new Map();

  async init() {
    if (this.isInitialized || this.isLoading) return;
    this.isLoading = true;
    try {
      this.models = await getAllTaggerModels();
      this.isInitialized = true;
    } catch (err) {
      console.error('[TaggerModelState] Failed to load CRF models:', err);
    } finally {
      this.isLoading = false;
    }
  }

  getModelById(id) {
    if (!id) return null;
    return this.models.find((m) => m.id === id) || null;
  }

  /**
   * Returns a compiled runtime CRF model (cached by id + updatedAt).
   */
  getCompiledModel(id) {
    const doc = this.getModelById(id);
    if (!doc) return null;
    const cacheKey = `${doc.id}|${doc.updatedAt || ''}`;
    let compiled = this.#compiledCache.get(cacheKey);
    if (!compiled) {
      compiled = compileCrfModel(doc);
      if (compiled) {
        this.#compiledCache.set(cacheKey, compiled);
      }
    }
    return compiled;
  }

  async trainAndSave(params) {
    const res = await trainOrUpdateCrfModel(params);
    if (!res.success || !res.model) return res;

    const saved = await saveTaggerModel(res.model);
    const idx = this.models.findIndex((m) => m.id === saved.id);
    if (idx !== -1) {
      this.models[idx] = saved;
      this.models = [...this.models];
    } else {
      this.models = [saved, ...this.models];
    }
    return { ...res, model: saved };
  }

  async importFromFile(file) {
    const text = await file.text();
    const raw = JSON.parse(text);
    const modelDoc = parseImportedCrfModel(raw);
    const saved = await saveTaggerModel(modelDoc);
    this.models = [saved, ...this.models];
    return saved;
  }

  async exportToFile(modelId, { stripBigrams = false } = {}) {
    const rawDoc = this.getModelById(modelId);
    if (!rawDoc) throw new Error('Model not found.');

    const doc = stripBigrams ? stripBigramFeaturesFromModel(rawDoc) : rawDoc;

    const exportPayload = {
      format: doc.format || 'easper-crf-tagger-v1',
      title: doc.title,
      meta: doc.meta || {},
      tags: doc.tags,
      bos: doc.bos,
      eos: doc.eos,
      coupled: doc.coupled,
      transitions: doc.transitions,
      features: doc.features,
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
    };

    const jsonStr = JSON.stringify(exportPayload);
    const blob = new Blob([jsonStr], {
      type: 'application/json;charset=utf-8',
    });
    const safeName = (doc.title || 'crf-tagger')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/gi, '-')
      .replace(/^-+|-+$/g, '');

    return saveFileWithDialog(blob, {
      suggestedName: `${safeName || 'crf-tagger'}.tagger.json`,
      description: 'Easper CRF Tagger Model (.tagger.json)',
      accept: { 'application/json': ['.json'] },
    });
  }

  async deleteModel(modelId) {
    await dbDeleteTaggerModel(modelId);
    this.models = this.models.filter((m) => m.id !== modelId);
  }
}

export const taggerModelState = new TaggerModelState();
