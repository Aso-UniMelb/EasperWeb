/**
 * Reactive State Manager for Shareable Morfessor 2.0 Segmentation Models.
 * Backed by IndexedDB (`morfessor_models` store) with cached compiled runtime models.
 */

import {
  getAllMorfessorModels,
  saveMorfessorModel,
  deleteMorfessorModel as dbDeleteMorfessorModel,
} from '../services/db.js';
import {
  MORFESSOR_FORMAT_ID,
  deserializeMorfessorModel,
  parseImportedMorfessorModel,
  trainMorfessorModel,
} from '../utils/morfessor.js';
import {
  deserializeFlatcatModel,
  trainFlatcatModel,
} from '../utils/morfessorFlatcat.js';
import { saveFileWithDialog } from '../utils/fileSave.js';

class MorfessorModelState {
  models = $state([]);
  isInitialized = $state(false);
  isLoading = $state(false);

  // Non-reactive cache of compiled runtime models keyed by `${id}|${updatedAt}`
  #compiledCache = new Map();

  async init() {
    if (this.isInitialized || this.isLoading) return;
    this.isLoading = true;
    try {
      this.models = await getAllMorfessorModels();
      this.isInitialized = true;
    } catch (err) {
      console.error('[MorfessorModelState] Failed to load models:', err);
    } finally {
      this.isLoading = false;
    }
  }

  getModelById(id) {
    if (!id) return null;
    return this.models.find((m) => m.id === id) || null;
  }

  /**
   * Returns a compiled runtime MorfessorBaselineModel or MorfessorFlatcatModel (cached by id + updatedAt).
   */
  getCompiledModel(id) {
    const doc = this.getModelById(id);
    if (!doc) return null;
    const cacheKey = `${doc.id}|${doc.updatedAt || ''}`;
    let compiled = this.#compiledCache.get(cacheKey);
    if (!compiled) {
      const isFlatcat =
        doc.modelType === 'flatcat' ||
        doc.meta?.modelType === 'flatcat' ||
        (!doc.constructions && Boolean(doc.morphContexts));
      compiled = isFlatcat
        ? deserializeFlatcatModel(doc)
        : deserializeMorfessorModel(doc);
      if (compiled) {
        this.#compiledCache.set(cacheKey, compiled);
      }
    }
    return compiled;
  }

  async trainAndSave(params = {}) {
    const res =
      params.modelType === 'flatcat'
        ? await trainFlatcatModel(params)
        : await trainMorfessorModel(params);
    if (!res.success || !res.model) return res;

    const saved = await saveMorfessorModel(res.model);
    const cacheKey = `${saved.id}|${saved.updatedAt || ''}`;
    if (res.runtimeModel) {
      this.#compiledCache.set(cacheKey, res.runtimeModel);
    }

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
    const modelDoc = parseImportedMorfessorModel(raw);
    const saved = await saveMorfessorModel(modelDoc);
    this.models = [saved, ...this.models];
    return saved;
  }

  async exportToFile(modelId) {
    const doc = this.getModelById(modelId);
    if (!doc) throw new Error('Morfessor model not found.');

    const isFlatcat =
      doc.modelType === 'flatcat' ||
      doc.meta?.modelType === 'flatcat' ||
      (!doc.constructions && Boolean(doc.morphContexts));

    const exportPayload = isFlatcat
      ? {
          format: doc.format || MORFESSOR_FORMAT_ID,
          modelType: 'flatcat',
          title: doc.title,
          corpusWeight: doc.corpusWeight,
          corpusBoundaries: doc.corpusBoundaries,
          corpusTokens: doc.corpusTokens || 0,
          morphUsageParams: doc.morphUsageParams || null,
          removeNonmorphemes: doc.removeNonmorphemes !== false,
          transitionCounts: doc.transitionCounts,
          catTagCount: doc.catTagCount,
          morphContexts: doc.morphContexts,
          meta: doc.meta || {},
          createdAt: doc.createdAt,
          updatedAt: doc.updatedAt,
        }
      : {
          format: doc.format || MORFESSOR_FORMAT_ID,
          modelType: 'baseline',
          title: doc.title,
          corpusWeight: doc.corpusWeight,
          corpusBoundaries: doc.corpusBoundaries,
          meta: doc.meta || {},
          constructions: doc.constructions,
          createdAt: doc.createdAt,
          updatedAt: doc.updatedAt,
        };

    const jsonStr = JSON.stringify(exportPayload, null, 2);
    const blob = new Blob([jsonStr], {
      type: 'application/json;charset=utf-8',
    });
    const safeName = (doc.title || 'morfessor-segmenter')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/gi, '-')
      .replace(/^-+|-+$/g, '');

    return saveFileWithDialog(blob, {
      suggestedName: `${safeName || 'morfessor-segmenter'}.morfessor.json`,
      description: 'Easper Morfessor Model (.morfessor.json)',
      accept: { 'application/json': ['.json'] },
    });
  }

  async deleteModel(id) {
    await dbDeleteMorfessorModel(id);
    this.models = this.models.filter((m) => m.id !== id);
    for (const key of this.#compiledCache.keys()) {
      if (key.startsWith(`${id}|`)) {
        this.#compiledCache.delete(key);
      }
    }
  }
}

export const morfessorModelState = new MorfessorModelState();
