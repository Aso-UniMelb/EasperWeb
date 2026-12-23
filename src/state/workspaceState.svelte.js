/**
 * Reactive Hybrid Workspace Backup Folder Manager (Svelte 5).
 *
 * Keeps IndexedDB as the primary fast working store while automatically mirroring
 * projects (JSON + 16kHz WAV), lexicons, and trained models to a user-chosen local folder.
 */

import {
  getAllProjects,
  getProject,
  getProjectAudioBlob,
  saveProject,
  saveProjectAudioBlob,
  getAllLexicons,
  getLexicon,
  saveLexicon,
  getAllTaggerModels,
  saveTaggerModel,
  getAllMorfessorModels,
  saveMorfessorModel,
  getWorkspaceSetting,
  saveWorkspaceSetting,
  deleteWorkspaceSetting,
  onDbMutation,
} from '../services/db.js';
import {
  reconcileWorkspaceWithDirectory,
  writeProjectToDirectory,
  removeProjectFromDirectory,
  writeLexiconToDirectory,
  removeLexiconFromDirectory,
  writeModelToDirectory,
  removeModelFromDirectory,
  writeWorkspaceManifest,
  exportWorkspaceToZipBlob,
  importWorkspaceFromZipBlob,
} from '../utils/workspaceSync.js';
import { saveFileWithDialog } from '../utils/fileSave.js';
import { projectState } from './projectState.svelte.js';
import { lexiconState } from './lexiconState.svelte.js';
import { taggerModelState } from './taggerModelState.svelte.js';
import { morfessorModelState } from './morfessorModelState.svelte.js';
import { transcriptState } from './transcriptState.svelte.js';
import { appState } from './appState.svelte.js';

const KEY_DIR_HANDLE = 'backup_dir_handle';
const KEY_SYNC_QUEUE = 'backup_sync_queue';
const SESSION_KEY_DISMISSED = 'easper_backup_warning_dismissed';

const FLUSH_DEBOUNCE_EDIT_MS = 4000;
const FLUSH_DEBOUNCE_FAST_MS = 1000;
const LOCK_RETRY_DELAY_MS = 5000;

const dbAdapter = {
  getAllProjects,
  getProject,
  getProjectAudioBlob,
  saveProject,
  saveProjectAudioBlob,
  getAllLexicons,
  getLexicon,
  saveLexicon,
  getAllTaggerModels,
  saveTaggerModel,
  getAllMorfessorModels,
  saveMorfessorModel,
};

function createEmptyQueue() {
  return {
    dirty: {
      projects: new Set(),
      audio: new Set(),
      lexicons: new Set(),
      taggers: new Set(),
      morfessors: new Set(),
    },
    deleted: {
      projects: new Set(),
      lexicons: new Set(),
      taggers: new Set(),
      morfessors: new Set(),
    },
  };
}

function serializeQueue(queue) {
  return {
    dirty: {
      projects: [...queue.dirty.projects],
      audio: [...queue.dirty.audio],
      lexicons: [...queue.dirty.lexicons],
      taggers: [...queue.dirty.taggers],
      morfessors: [...queue.dirty.morfessors],
    },
    deleted: {
      projects: [...queue.deleted.projects],
      lexicons: [...queue.deleted.lexicons],
      taggers: [...queue.deleted.taggers],
      morfessors: [...queue.deleted.morfessors],
    },
  };
}

function deserializeQueue(raw) {
  const q = createEmptyQueue();
  if (!raw || typeof raw !== 'object') return q;
  for (const k of ['projects', 'audio', 'lexicons', 'taggers', 'morfessors']) {
    for (const id of raw.dirty?.[k] || []) q.dirty[k].add(id);
  }
  for (const k of ['projects', 'lexicons', 'taggers', 'morfessors']) {
    for (const id of raw.deleted?.[k] || []) q.deleted[k].add(id);
  }
  return q;
}

class WorkspaceState {
  isSupported =
    typeof window !== 'undefined' &&
    typeof window.showDirectoryPicker === 'function';

  // 'unlinked' | 'needs_permission' | 'syncing' | 'synced' | 'error'
  status = $state('unlinked');
  folderName = $state('');
  shortMessage = $state('');
  errorMessage = $state('');
  lastSyncedAt = $state(null);
  pendingCount = $state(0);
  warningDismissed = $state(
    typeof sessionStorage !== 'undefined' &&
      sessionStorage.getItem(SESSION_KEY_DISMISSED) === '1',
  );

  dismissWarning() {
    this.warningDismissed = true;
    try {
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.setItem(SESSION_KEY_DISMISSED, '1');
      }
    } catch {}
  }

  #dirHandle = null;
  #queue = createEmptyQueue();
  #folderMap = {
    projects: new Map(),
    lexicons: new Map(),
    taggers: new Map(),
    morfessors: new Map(),
  };
  #flushTimer = null;
  #retryTimer = null;
  #isInitialized = false;
  #unsubscribeDb = null;

  async init() {
    if (this.#isInitialized) return;
    this.#isInitialized = true;

    this.#unsubscribeDb = onDbMutation((evt) => this.#handleDbMutation(evt));

    if (typeof window !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (
          document.visibilityState === 'hidden' &&
          this.status === 'synced' &&
          this.pendingCount > 0
        ) {
          this.flushNow();
        }
      });
    }

    try {
      const savedQueue = await getWorkspaceSetting(KEY_SYNC_QUEUE);
      this.#queue = deserializeQueue(savedQueue);
      this.#updatePendingCount();

      if (!this.isSupported) {
        this.status = 'unlinked';
        return;
      }

      const handle = await getWorkspaceSetting(KEY_DIR_HANDLE);
      if (!handle) {
        this.status = 'unlinked';
        return;
      }

      this.#dirHandle = handle;
      this.folderName = handle.name || 'Workspace Folder';

      const perm = await this.#queryWritePermission(handle);
      if (perm === 'granted') {
        await this.syncAll({ quiet: true });
      } else {
        this.status = 'needs_permission';
        this.shortMessage = 'Click Reconnect to continue saving to your folder.';
      }
    } catch (err) {
      console.warn('[WorkspaceState] Init warning:', err);
      this.status = 'unlinked';
    }
  }

  async #queryWritePermission(handle) {
    try {
      if (typeof handle.queryPermission === 'function') {
        return await handle.queryPermission({ mode: 'readwrite' });
      }
      return 'granted';
    } catch {
      return 'prompt';
    }
  }

  async #requestWritePermission(handle) {
    try {
      if (typeof handle.requestPermission === 'function') {
        return await handle.requestPermission({ mode: 'readwrite' });
      }
      return 'granted';
    } catch {
      return 'denied';
    }
  }

  #updatePendingCount() {
    const d = this.#queue.dirty;
    const del = this.#queue.deleted;
    const uniqueProjects = new Set([...d.projects, ...d.audio]);
    this.pendingCount =
      uniqueProjects.size +
      d.lexicons.size +
      d.taggers.size +
      d.morfessors.size +
      del.projects.size +
      del.lexicons.size +
      del.taggers.size +
      del.morfessors.size;
  }

  async #persistQueue() {
    this.#updatePendingCount();
    try {
      await saveWorkspaceSetting(KEY_SYNC_QUEUE, serializeQueue(this.#queue));
    } catch {}
  }

  #handleDbMutation({ store, action, id }) {
    // Never queue saves or deletions when no workspace folder is linked.
    // Otherwise, disconnecting a folder and deleting browser projects would
    // replay those deletions onto disk if the user later re-opens that folder!
    if (!id || !this.#dirHandle || this.status === 'unlinked') return;

    const mapStore = {
      projects: 'projects',
      audio: 'audio',
      lexicons: 'lexicons',
      tagger_models: 'taggers',
      morfessor_models: 'morfessors',
    }[store];

    if (!mapStore) return;

    if (action === 'save') {
      this.#queue.dirty[mapStore].add(id);
      if (mapStore !== 'audio') {
        this.#queue.deleted[mapStore].delete(id);
      }
    } else if (action === 'delete') {
      if (mapStore === 'projects') {
        this.#queue.dirty.projects.delete(id);
        this.#queue.dirty.audio.delete(id);
        this.#queue.deleted.projects.add(id);
      } else if (mapStore !== 'audio') {
        this.#queue.dirty[mapStore].delete(id);
        this.#queue.deleted[mapStore].add(id);
      }
    }

    this.#persistQueue();

    if (!this.#dirHandle || this.status !== 'synced') return;

    const delay =
      action === 'delete' || mapStore === 'audio'
        ? FLUSH_DEBOUNCE_FAST_MS
        : FLUSH_DEBOUNCE_EDIT_MS;
    this.#scheduleFlush(delay);
  }

  #scheduleFlush(delayMs) {
    if (this.#flushTimer) clearTimeout(this.#flushTimer);
    this.#flushTimer = setTimeout(() => {
      this.#flushTimer = null;
      this.flushNow();
    }, delayMs);
  }

  /**
   * Opens the native folder picker so the user can choose or switch their Backup Folder,
   * then performs a two-way non-destructive sync.
   */
  async chooseFolder() {
    if (!this.isSupported) return false;

    let handle;
    try {
      handle = await window.showDirectoryPicker({ mode: 'readwrite' });
    } catch (err) {
      if (err?.name === 'AbortError') return false;
      this.errorMessage = 'Could not open folder picker.';
      return false;
    }

    const perm = await this.#requestWritePermission(handle);
    if (perm !== 'granted') {
      this.errorMessage = 'Folder permission was not granted.';
      return false;
    }

    if (
      typeof navigator !== 'undefined' &&
      navigator.storage &&
      typeof navigator.storage.persist === 'function'
    ) {
      navigator.storage.persist().catch(() => {});
    }

    this.#dirHandle = handle;
    this.folderName = handle.name || 'Workspace Folder';
    this.errorMessage = '';
    // Always start with a clean queue when choosing/opening a folder so stale
    // deletions from a previous session or folder can never delete files in the chosen folder.
    this.#queue = createEmptyQueue();
    await Promise.all([
      saveWorkspaceSetting(KEY_DIR_HANDLE, handle),
      this.#persistQueue(),
    ]);

    await this.syncAll({ quiet: false });
    return true;
  }

  /**
   * Re-requests write permission for the previously chosen Backup Folder after a browser restart,
   * then syncs any queued edits and disk changes.
   */
  async reconnectFolder() {
    if (!this.#dirHandle) {
      return this.chooseFolder();
    }

    const perm = await this.#requestWritePermission(this.#dirHandle);
    if (perm !== 'granted') {
      this.status = 'needs_permission';
      this.errorMessage = 'Permission needed to save to folder.';
      return false;
    }

    this.errorMessage = '';
    await this.syncAll({ quiet: false });
    return true;
  }

  /**
   * Stops syncing to the linked Backup Folder without deleting any browser projects or disk files.
   */
  async disconnectFolder() {
    if (this.#flushTimer) clearTimeout(this.#flushTimer);
    if (this.#retryTimer) clearTimeout(this.#retryTimer);
    this.#flushTimer = null;
    this.#retryTimer = null;
    this.#dirHandle = null;
    this.#queue = createEmptyQueue();
    this.#folderMap = {
      projects: new Map(),
      lexicons: new Map(),
      taggers: new Map(),
      morfessors: new Map(),
    };
    this.folderName = '';
    this.status = 'unlinked';
    this.shortMessage = '';
    this.errorMessage = '';
    this.pendingCount = 0;

    await Promise.all([
      deleteWorkspaceSetting(KEY_DIR_HANDLE),
      deleteWorkspaceSetting(KEY_SYNC_QUEUE),
    ]);
    appState.statusMessage =
      'Workspace folder disconnected. Your saved files on disk remain untouched.';
  }

  /**
   * Runs a full two-way reconciliation between browser storage and the linked folder.
   */
  async syncAll({ quiet = false } = {}) {
    if (!this.#dirHandle || this.status === 'syncing') return;

    // Persist any unsaved active segment edits to IndexedDB first
    if (projectState.activeProject && projectState.saveStatus === 'unsaved') {
      await projectState.persistActiveProjectNow();
    }

    this.status = 'syncing';
    this.errorMessage = '';
    this.shortMessage = 'Saving to folder...';

    try {
      const stats = await reconcileWorkspaceWithDirectory({
        rootDirHandle: this.#dirHandle,
        dbAdapter,
        pendingDeleted: this.#queue.deleted,
        dirtyLocal: this.#queue.dirty,
        onProgress: ({ label }) => {
          this.shortMessage = label;
        },
      });

      this.#folderMap = stats.folderMap;
      this.#queue = createEmptyQueue();
      await this.#persistQueue();

      if (stats.localChanged) {
        await this.#refreshInMemoryStates();
      }

      this.status = 'synced';
      this.lastSyncedAt = new Date().toISOString();
      this.shortMessage = 'All changes saved to folder.';

      if (!quiet) {
        const importedTotal =
          stats.importedProjects + stats.updatedLocalProjects;
        const exportedTotal =
          stats.exportedProjects + stats.updatedDiskProjects;
        if (importedTotal > 0 && exportedTotal === 0) {
          appState.statusMessage = `Loaded ${importedTotal} project${importedTotal === 1 ? '' : 's'} from folder "${this.folderName}".`;
        } else {
          appState.statusMessage = `Saved to folder "${this.folderName}".`;
        }
      }
    } catch (err) {
      console.error('[WorkspaceState] Sync failed:', err);
      this.#handleSyncError(err);
    }
  }

  /**
   * Writes only queued dirty/deleted items incrementally to the linked folder.
   */
  async flushNow() {
    if (!this.#dirHandle || this.status === 'syncing') return;
    if (this.pendingCount === 0) return;

    const perm = await this.#queryWritePermission(this.#dirHandle);
    if (perm !== 'granted') {
      this.status = 'needs_permission';
      this.shortMessage = 'Click Reconnect to resume saving to folder.';
      return;
    }

    this.status = 'syncing';
    this.shortMessage = 'Saving to folder...';
    this.errorMessage = '';

    try {
      // Snapshot current queue items so concurrent edits during async write stay queued
      const snap = serializeQueue(this.#queue);

      // 1. Deleted items
      for (const id of snap.deleted.projects) {
        const folderName = this.#folderMap.projects.get(id);
        if (folderName) {
          await removeProjectFromDirectory(this.#dirHandle, folderName);
          this.#folderMap.projects.delete(id);
        }
        this.#queue.deleted.projects.delete(id);
      }
      for (const id of snap.deleted.lexicons) {
        const fn = this.#folderMap.lexicons.get(id);
        if (fn) {
          await removeLexiconFromDirectory(this.#dirHandle, fn);
          this.#folderMap.lexicons.delete(id);
        }
        this.#queue.deleted.lexicons.delete(id);
      }
      for (const id of snap.deleted.taggers) {
        const fn = this.#folderMap.taggers.get(id);
        if (fn) {
          await removeModelFromDirectory(this.#dirHandle, fn);
          this.#folderMap.taggers.delete(id);
        }
        this.#queue.deleted.taggers.delete(id);
      }
      for (const id of snap.deleted.morfessors) {
        const fn = this.#folderMap.morfessors.get(id);
        if (fn) {
          await removeModelFromDirectory(this.#dirHandle, fn);
          this.#folderMap.morfessors.delete(id);
        }
        this.#queue.deleted.morfessors.delete(id);
      }

      // 2. Dirty projects & audio
      const projIdsToWrite = new Set([
        ...snap.dirty.projects,
        ...snap.dirty.audio,
      ]);
      for (const id of projIdsToWrite) {
        const proj = await getProject(id);
        if (proj) {
          const existingFolder = this.#folderMap.projects.get(id) || '';
          const forceAudio =
            snap.dirty.audio.includes(id) || !existingFolder;
          const audioBlob = forceAudio ? await getProjectAudioBlob(id) : null;
          const { folderName } = await writeProjectToDirectory(
            this.#dirHandle,
            proj,
            audioBlob,
            {
              existingFolderName: existingFolder,
              existingAudioSize: forceAudio ? 0 : proj.audioFileSize || 1,
              forceAudio,
            },
          );
          this.#folderMap.projects.set(id, folderName);
        }
        this.#queue.dirty.projects.delete(id);
        this.#queue.dirty.audio.delete(id);
      }

      // 3. Dirty lexicons
      for (const id of snap.dirty.lexicons) {
        const lex = await getLexicon(id);
        if (lex) {
          const fn = await writeLexiconToDirectory(
            this.#dirHandle,
            lex,
            this.#folderMap.lexicons.get(id) || '',
          );
          this.#folderMap.lexicons.set(id, fn);
        }
        this.#queue.dirty.lexicons.delete(id);
      }

      // 4. Dirty models
      if (snap.dirty.taggers.length > 0) {
        const allTaggers = await getAllTaggerModels();
        const map = new Map(allTaggers.map((m) => [m.id, m]));
        for (const id of snap.dirty.taggers) {
          const doc = map.get(id);
          if (doc) {
            const fn = await writeModelToDirectory(
              this.#dirHandle,
              'tagger',
              doc,
              this.#folderMap.taggers.get(id) || '',
            );
            this.#folderMap.taggers.set(id, fn);
          }
          this.#queue.dirty.taggers.delete(id);
        }
      }

      if (snap.dirty.morfessors.length > 0) {
        const allMorf = await getAllMorfessorModels();
        const map = new Map(allMorf.map((m) => [m.id, m]));
        for (const id of snap.dirty.morfessors) {
          const doc = map.get(id);
          if (doc) {
            const fn = await writeModelToDirectory(
              this.#dirHandle,
              'morfessor',
              doc,
              this.#folderMap.morfessors.get(id) || '',
            );
            this.#folderMap.morfessors.set(id, fn);
          }
          this.#queue.dirty.morfessors.delete(id);
        }
      }

      await writeWorkspaceManifest(this.#dirHandle, {
        projects: this.#folderMap.projects.size,
        lexicons: this.#folderMap.lexicons.size,
        models:
          this.#folderMap.taggers.size + this.#folderMap.morfessors.size,
      });

      await this.#persistQueue();
      this.status = 'synced';
      this.lastSyncedAt = new Date().toISOString();
      this.shortMessage = 'All changes saved to folder.';

      // If more edits arrived while flushing, schedule another pass
      if (this.pendingCount > 0) {
        this.#scheduleFlush(FLUSH_DEBOUNCE_EDIT_MS);
      }
    } catch (err) {
      console.warn('[WorkspaceState] Incremental flush warning:', err);
      this.#handleSyncError(err, { allowRetry: true });
    }
  }

  #handleSyncError(err, { allowRetry = false } = {}) {
    const name = err?.name || '';
    if (name === 'NotAllowedError' || name === 'SecurityError') {
      this.status = 'needs_permission';
      this.shortMessage = 'Click Reconnect to allow saving to folder.';
      this.errorMessage = '';
      return;
    }

    if (name === 'NoModificationAllowedError' && allowRetry) {
      // Common temporary lock when OneDrive / Dropbox scans a file
      this.status = 'synced';
      this.shortMessage = 'File busy (cloud sync). Retrying shortly...';
      if (!this.#retryTimer) {
        this.#retryTimer = setTimeout(() => {
          this.#retryTimer = null;
          this.flushNow();
        }, LOCK_RETRY_DELAY_MS);
      }
      return;
    }

    if (name === 'NotFoundError') {
      this.status = 'error';
      this.errorMessage =
        'Workspace folder was moved or renamed. Please choose it again.';
      this.shortMessage = '';
      return;
    }

    this.status = 'error';
    this.errorMessage = 'Could not save to folder. Check disk space or permissions.';
    this.shortMessage = '';
  }

  async #refreshInMemoryStates() {
    await projectState.loadProjects();

    if (projectState.activeProjectId) {
      const updatedActive = projectState.projects.find(
        (p) => p.id === projectState.activeProjectId,
      );
      if (updatedActive) {
        projectState.activeProject = updatedActive;
        if (Array.isArray(updatedActive.segments)) {
          transcriptState.segments = structuredClone(updatedActive.segments);
        }
      }
    }

    if (lexiconState.isInitialized) {
      lexiconState.isInitialized = false;
      await lexiconState.init();
    }
    if (taggerModelState.isInitialized) {
      taggerModelState.isInitialized = false;
      await taggerModelState.init();
    }
    if (morfessorModelState.isInitialized) {
      morfessorModelState.isInitialized = false;
      await morfessorModelState.init();
    }
  }

  /**
   * Downloads a complete workspace backup (.zip) — works in all browsers (including Firefox & Safari).
   */
  async downloadBackupZip() {
    if (projectState.activeProject && projectState.saveStatus === 'unsaved') {
      await projectState.persistActiveProjectNow();
    }

    const dateTag = new Date().toISOString().slice(0, 10);
    const prevStatus = this.status;
    this.status = 'syncing';
    this.shortMessage = 'Creating backup file...';

    try {
      const res = await saveFileWithDialog(
        () =>
          exportWorkspaceToZipBlob(dbAdapter, ({ label }) => {
            this.shortMessage = label;
          }),
        {
          suggestedName: `easper-backup-${dateTag}.zip`,
          description: 'Easper Workspace Backup (.zip)',
          accept: { 'application/zip': ['.zip'] },
        },
      );
      if (res.saved) {
        appState.statusMessage = 'Backup downloaded.';
      }
    } catch (err) {
      console.error('[WorkspaceState] ZIP backup failed:', err);
      appState.errorMessage = 'Could not create backup file.';
    } finally {
      this.status = this.#dirHandle ? prevStatus : 'unlinked';
      this.shortMessage =
        this.status === 'synced' ? 'All changes saved to folder.' : '';
    }
  }

  /**
   * Restores projects, audio, lexicons, and models from a workspace backup (.zip) file.
   *
   * @param {File|Blob} file
   */
  async restoreBackupZip(file) {
    if (!file) return;
    const prevStatus = this.status;
    this.status = 'syncing';
    this.shortMessage = 'Restoring backup...';

    try {
      const { restoredProjects, restoredLexicons } =
        await importWorkspaceFromZipBlob(file, dbAdapter);
      await this.#refreshInMemoryStates();

      if (this.#dirHandle && prevStatus === 'synced') {
        await this.syncAll({ quiet: true });
      } else {
        this.status = prevStatus;
      }

      appState.statusMessage = `Restored ${restoredProjects} project${restoredProjects === 1 ? '' : 's'}${restoredLexicons > 0 ? ` and ${restoredLexicons} lexicon${restoredLexicons === 1 ? '' : 's'}` : ''}.`;
    } catch (err) {
      console.error('[WorkspaceState] Restore backup failed:', err);
      this.status = prevStatus;
      appState.errorMessage = 'Invalid or unreadable backup file.';
    } finally {
      if (this.status !== 'synced') {
        this.shortMessage = '';
      }
    }
  }
}

export const workspaceState = new WorkspaceState();
