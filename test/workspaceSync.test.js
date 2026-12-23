import { describe, test, expect } from 'bun:test';
import {
  sanitizeFsSlug,
  buildProjectFolderName,
  scanWorkspaceDirectory,
  writeProjectToDirectory,
  reconcileWorkspaceWithDirectory,
  exportWorkspaceToZipBlob,
  importWorkspaceFromZipBlob,
} from '../src/utils/workspaceSync.js';

/**
 * In-memory mock implementation of the Web File System Access API
 * (`FileSystemDirectoryHandle` & `FileSystemFileHandle`) with write counters.
 */
class MockFileHandle {
  constructor(name, content = '') {
    this.kind = 'file';
    this.name = name;
    this._blob =
      content instanceof Blob
        ? content
        : new Blob([String(content)], { type: 'text/plain' });
    this.writeCount = 0;
  }

  async getFile() {
    return this._blob;
  }

  async createWritable() {
    const self = this;
    let pending = null;
    return {
      async write(data) {
        pending =
          data instanceof Blob
            ? data
            : new Blob([String(data)], { type: 'text/plain' });
      },
      async close() {
        if (pending) {
          self._blob = pending;
          self.writeCount += 1;
        }
      },
    };
  }
}

class MockDirectoryHandle {
  constructor(name) {
    this.kind = 'directory';
    this.name = name;
    this._entries = new Map();
  }

  async getDirectoryHandle(name, { create = false } = {}) {
    const existing = this._entries.get(name);
    if (existing) {
      if (existing.kind !== 'directory') throw new Error('TypeMismatchError');
      return existing;
    }
    if (!create) {
      const err = new Error(`Directory not found: ${name}`);
      err.name = 'NotFoundError';
      throw err;
    }
    const dir = new MockDirectoryHandle(name);
    this._entries.set(name, dir);
    return dir;
  }

  async getFileHandle(name, { create = false } = {}) {
    const existing = this._entries.get(name);
    if (existing) {
      if (existing.kind !== 'file') throw new Error('TypeMismatchError');
      return existing;
    }
    if (!create) {
      const err = new Error(`File not found: ${name}`);
      err.name = 'NotFoundError';
      throw err;
    }
    const fh = new MockFileHandle(name);
    this._entries.set(name, fh);
    return fh;
  }

  async removeEntry(name) {
    if (!this._entries.has(name)) {
      const err = new Error(`Entry not found: ${name}`);
      err.name = 'NotFoundError';
      throw err;
    }
    this._entries.delete(name);
  }

  async *entries() {
    for (const [k, v] of this._entries.entries()) {
      yield [k, v];
    }
  }
}

function createMockDbAdapter({
  projects = [],
  audio = {},
  lexicons = [],
  taggers = [],
  morfessors = [],
} = {}) {
  const projectMap = new Map(projects.map((p) => [p.id, structuredClone(p)]));
  const audioMap = new Map(Object.entries(audio));
  const lexiconMap = new Map(lexicons.map((l) => [l.id, structuredClone(l)]));
  const taggerMap = new Map(taggers.map((m) => [m.id, structuredClone(m)]));
  const morfessorMap = new Map(
    morfessors.map((m) => [m.id, structuredClone(m)]),
  );

  return {
    projectMap,
    audioMap,
    lexiconMap,
    taggerMap,
    morfessorMap,
    getAllProjects: async () => [...projectMap.values()],
    getProject: async (id) => projectMap.get(id) || null,
    getProjectAudioBlob: async (id) => audioMap.get(id) || null,
    saveProject: async (doc, opts = {}) => {
      const copy = structuredClone(doc);
      if (!opts.preserveUpdatedAt || !copy.updatedAt) {
        copy.updatedAt = new Date().toISOString();
      }
      projectMap.set(copy.id, copy);
      return copy;
    },
    saveProjectAudioBlob: async (id, blob) => {
      audioMap.set(id, blob);
    },
    getAllLexicons: async () => [...lexiconMap.values()],
    getLexicon: async (id) => lexiconMap.get(id) || null,
    saveLexicon: async (doc, opts = {}) => {
      const copy = structuredClone(doc);
      if (!opts.preserveUpdatedAt || !copy.updatedAt) {
        copy.updatedAt = new Date().toISOString();
      }
      lexiconMap.set(copy.id, copy);
      return copy;
    },
    getAllTaggerModels: async () => [...taggerMap.values()],
    saveTaggerModel: async (doc, opts = {}) => {
      const copy = structuredClone(doc);
      if (!opts.preserveUpdatedAt || !copy.updatedAt) {
        copy.updatedAt = new Date().toISOString();
      }
      taggerMap.set(copy.id, copy);
      return copy;
    },
    getAllMorfessorModels: async () => [...morfessorMap.values()],
    saveMorfessorModel: async (doc, opts = {}) => {
      const copy = structuredClone(doc);
      if (!opts.preserveUpdatedAt || !copy.updatedAt) {
        copy.updatedAt = new Date().toISOString();
      }
      morfessorMap.set(copy.id, copy);
      return copy;
    },
  };
}

describe('Hybrid Workspace Folder Sync & Backup', () => {
  test('sanitizeFsSlug strips unsafe OS path chars and guards Windows reserved names', () => {
    expect(sanitizeFsSlug('Interview: North / South? *2026*')).toBe(
      'Interview_North_South_2026',
    );
    expect(sanitizeFsSlug('CON')).toBe('_CON');
    expect(sanitizeFsSlug('   ')).toBe('untitled');
    expect(
      buildProjectFolderName({
        id: 'proj_123',
        numericId: 4,
        title: 'Field Story #1',
      }),
    ).toBe('004_Field_Story_#1__proj_123');
  });

  test('seeds an empty folder from existing browser projects/lexicons/models and restores after browser data wipe', async () => {
    const wavBlob = new Blob([new Uint8Array([1, 2, 3, 4, 5, 6])], {
      type: 'audio/wav',
    });
    const initialDb = createMockDbAdapter({
      projects: [
        {
          id: 'proj_alpha',
          numericId: 1,
          title: 'Story Alpha',
          lexiconId: 'lex_bis',
          segments: [{ id: 's1', start: 0, end: 2, text: 'Halo olgeta' }],
          updatedAt: '2026-12-20T10:00:00.000Z',
        },
      ],
      audio: { proj_alpha: wavBlob },
      lexicons: [
        {
          id: 'lex_bis',
          title: 'Bislama Dictionary',
          entries: [{ id: 'e1', Headword: 'halo' }],
          updatedAt: '2026-12-20T09:00:00.000Z',
        },
      ],
      taggers: [
        {
          id: 'tag_1',
          title: 'POS Tagger',
          tags: ['N', 'V'],
          transitions: [],
          updatedAt: '2026-12-20T08:00:00.000Z',
        },
      ],
      morfessors: [
        {
          id: 'morf_1',
          title: 'Segmenter',
          constructions: [['halo', 1]],
          updatedAt: '2026-12-20T08:00:00.000Z',
        },
      ],
    });

    const rootDir = new MockDirectoryHandle('EasperBackup');

    // 1. Seed sync from browser -> empty folder
    const seedStats = await reconcileWorkspaceWithDirectory({
      rootDirHandle: rootDir,
      dbAdapter: initialDb,
    });
    expect(seedStats.exportedProjects).toBe(1);
    expect(seedStats.exportedLexicons).toBe(1);
    expect(seedStats.exportedModels).toBe(2);
    expect(seedStats.localChanged).toBe(false);

    // 2. Simulate user clearing browser data (fresh empty IndexedDB) and restoring from folder
    const wipedBrowserDb = createMockDbAdapter();
    const restoreStats = await reconcileWorkspaceWithDirectory({
      rootDirHandle: rootDir,
      dbAdapter: wipedBrowserDb,
    });

    expect(restoreStats.importedProjects).toBe(1);
    expect(restoreStats.importedLexicons).toBe(1);
    expect(restoreStats.importedModels).toBe(2);
    expect(restoreStats.localChanged).toBe(true);

    const restoredProj = await wipedBrowserDb.getProject('proj_alpha');
    expect(restoredProj.title).toBe('Story Alpha');
    expect(restoredProj.numericId).toBe(1);
    expect(restoredProj.lexiconId).toBe('lex_bis');
    expect(restoredProj.segments[0].text).toBe('Halo olgeta');
    expect(restoredProj.updatedAt).toBe('2026-12-20T10:00:00.000Z');

    const restoredAudio = await wipedBrowserDb.getProjectAudioBlob('proj_alpha');
    expect(restoredAudio.size).toBe(6);
    expect(await wipedBrowserDb.getLexicon('lex_bis')).not.toBeNull();
  });

  test('does not rewrite audio.wav on subsequent transcript edits or project renames', async () => {
    const rootDir = new MockDirectoryHandle('EasperBackup');
    const wavBlob = new Blob([new Uint8Array(128)], { type: 'audio/wav' });
    const proj = {
      id: 'proj_edit',
      numericId: 1,
      title: 'Original Title',
      segments: [{ id: 's1', text: 'First draft' }],
      updatedAt: '2026-12-21T01:00:00.000Z',
    };

    const first = await writeProjectToDirectory(rootDir, proj, wavBlob);
    expect(first.wroteAudio).toBe(true);

    const projectsDir = await rootDir.getDirectoryHandle('projects');
    const projSubDir = await projectsDir.getDirectoryHandle(first.folderName);
    const audioFileHandle = await projSubDir.getFileHandle('audio.wav');
    expect(audioFileHandle.writeCount).toBe(1);

    // Edit text & rename title, keeping existingFolderName
    const updatedProj = {
      ...proj,
      title: 'Renamed Title',
      segments: [{ id: 's1', text: 'Edited draft' }],
      updatedAt: '2026-12-21T02:00:00.000Z',
    };
    const second = await writeProjectToDirectory(rootDir, updatedProj, wavBlob, {
      existingFolderName: first.folderName,
    });
    expect(second.folderName).toBe(first.folderName);
    expect(second.wroteAudio).toBe(false);
    expect(audioFileHandle.writeCount).toBe(1);

    const scanned = await scanWorkspaceDirectory(rootDir);
    expect(scanned.projects.size).toBe(1);
    expect(scanned.projects.get('proj_edit').doc.title).toBe('Renamed Title');
    expect(scanned.projects.get('proj_edit').doc.segments[0].text).toBe(
      'Edited draft',
    );
  });

  test('merges non-destructively when both browser and folder have different projects and resolves numericId collisions', async () => {
    const rootDir = new MockDirectoryHandle('SharedFolder');

    // Folder already has project A (numericId: 1) and older version of shared project S
    await writeProjectToDirectory(
      rootDir,
      {
        id: 'proj_disk_only',
        numericId: 1,
        title: 'From Office PC',
        segments: [],
        updatedAt: '2026-12-20T10:00:00.000Z',
      },
      new Blob(['wavA']),
    );
    await writeProjectToDirectory(
      rootDir,
      {
        id: 'proj_shared',
        numericId: 2,
        title: 'Shared Recording',
        segments: [{ id: '1', text: 'older disk text' }],
        updatedAt: '2026-12-20T10:00:00.000Z',
      },
      new Blob(['wavS']),
    );

    // Browser has its own project B (ALSO numericId: 1!) and a NEWER version of proj_shared
    const browserDb = createMockDbAdapter({
      projects: [
        {
          id: 'proj_browser_only',
          numericId: 1,
          title: 'From Laptop',
          segments: [],
          updatedAt: '2026-12-21T08:00:00.000Z',
        },
        {
          id: 'proj_shared',
          numericId: 2,
          title: 'Shared Recording',
          segments: [{ id: '1', text: 'newer laptop text' }],
          updatedAt: '2026-12-22T08:00:00.000Z',
        },
      ],
      audio: {
        proj_browser_only: new Blob(['wavB']),
        proj_shared: new Blob(['wavS']),
      },
    });

    const stats = await reconcileWorkspaceWithDirectory({
      rootDirHandle: rootDir,
      dbAdapter: browserDb,
    });

    expect(stats.exportedProjects).toBe(1); // proj_browser_only exported to disk
    expect(stats.importedProjects).toBe(1); // proj_disk_only imported to browser
    expect(stats.updatedDiskProjects).toBe(1); // newer proj_shared pushed to disk

    const allBrowserProjects = await browserDb.getAllProjects();
    expect(allBrowserProjects).toHaveLength(3);
    // numericIds must all be distinct (1, 2, 3)
    const numericIds = new Set(allBrowserProjects.map((p) => p.numericId));
    expect(numericIds.size).toBe(3);

    const scanned = await scanWorkspaceDirectory(rootDir);
    expect(scanned.projects.size).toBe(3);
    expect(scanned.projects.get('proj_shared').doc.segments[0].text).toBe(
      'newer laptop text',
    );
  });

  test('applies pending deletions on reconnect without resurrecting deleted projects and archives JSON in _trash', async () => {
    const rootDir = new MockDirectoryHandle('BackupFolder');
    await writeProjectToDirectory(
      rootDir,
      {
        id: 'proj_to_delete',
        numericId: 1,
        title: 'Delete Me',
        segments: [{ id: '1', text: 'archived safety copy' }],
        updatedAt: '2026-12-20T10:00:00.000Z',
      },
      new Blob(['wav']),
    );

    const emptyBrowserDb = createMockDbAdapter();
    await reconcileWorkspaceWithDirectory({
      rootDirHandle: rootDir,
      dbAdapter: emptyBrowserDb,
      pendingDeleted: { projects: ['proj_to_delete'] },
    });

    expect((await emptyBrowserDb.getAllProjects()).length).toBe(0);
    const scanned = await scanWorkspaceDirectory(rootDir);
    expect(scanned.projects.size).toBe(0);

    // Verify lightweight JSON safety backup was placed in _trash/
    const trashDir = await rootDir.getDirectoryHandle('_trash');
    let trashCount = 0;
    for await (const [, entry] of trashDir.entries()) {
      if (entry.kind === 'file') trashCount++;
    }
    expect(trashCount).toBe(1);
  });

  test('re-selecting a folder after disconnecting and deleting all browser projects restores projects from disk intact', async () => {
    const rootDir = new MockDirectoryHandle('MyWorkspace');
    const wavBlob = new Blob([new Uint8Array([9, 8, 7, 6])], {
      type: 'audio/wav',
    });

    // 1. User links folder and saves project + audio to it
    const browserDb = createMockDbAdapter({
      projects: [
        {
          id: 'proj_keep_safe',
          numericId: 1,
          title: 'Precious Field Recording',
          segments: [{ id: 's1', text: 'Must survive browser wipe' }],
          updatedAt: '2026-12-23T01:00:00.000Z',
        },
      ],
      audio: { proj_keep_safe: wavBlob },
    });

    await reconcileWorkspaceWithDirectory({
      rootDirHandle: rootDir,
      dbAdapter: browserDb,
    });

    // 2. User disconnects folder, deletes all projects in browser (simulating fresh browser),
    // and then chooses the folder again (chooseFolder clears pendingDeleted queue)
    browserDb.projectMap.clear();
    browserDb.audioMap.clear();

    const stats = await reconcileWorkspaceWithDirectory({
      rootDirHandle: rootDir,
      dbAdapter: browserDb,
      pendingDeleted: {}, // chooseFolder always passes an empty queue
    });

    expect(stats.importedProjects).toBe(1);
    const restored = await browserDb.getProject('proj_keep_safe');
    expect(restored).not.toBeNull();
    expect(restored.title).toBe('Precious Field Recording');
    const restoredAudio = await browserDb.getProjectAudioBlob('proj_keep_safe');
    expect(restoredAudio.size).toBe(4);
  });

  test('roundtrips full workspace via .zip export and restore fallback', async () => {
    const sourceDb = createMockDbAdapter({
      projects: [
        {
          id: 'proj_zip',
          numericId: 1,
          title: 'Zip Backup Project',
          segments: [{ id: 's1', text: 'Saved in zip' }],
          updatedAt: '2026-12-22T12:00:00.000Z',
        },
      ],
      audio: { proj_zip: new Blob(['zip-wav-bytes']) },
      lexicons: [
        {
          id: 'lex_zip',
          title: 'Zip Lexicon',
          entries: [],
          updatedAt: '2026-12-22T12:00:00.000Z',
        },
      ],
    });

    const zipBlob = await exportWorkspaceToZipBlob(sourceDb);
    expect(zipBlob.size).toBeGreaterThan(0);

    const targetDb = createMockDbAdapter();
    const res = await importWorkspaceFromZipBlob(zipBlob, targetDb);
    expect(res.restoredProjects).toBe(1);
    expect(res.restoredLexicons).toBe(1);
    expect((await targetDb.getProject('proj_zip')).segments[0].text).toBe(
      'Saved in zip',
    );
    expect((await targetDb.getProjectAudioBlob('proj_zip')).size).toBe(13);
  });
});
