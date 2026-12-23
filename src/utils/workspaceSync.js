/**
 * Pure Workspace Folder & ZIP Backup Synchronization Engine.
 *
 * Mirrors IndexedDB projects (JSON + 16kHz WAV audio), lexicons, CRF tagger models,
 * and Morfessor segmentation models to an uncompressed folder via the File System Access API
 * (or a portable .zip archive in browsers without directory access).
 */

import JSZip from 'jszip';

export const WORKSPACE_FORMAT_ID = 'easper-workspace-v1';

const WINDOWS_RESERVED_NAMES = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'COM1',
  'COM2',
  'COM3',
  'COM4',
  'COM5',
  'COM6',
  'COM7',
  'COM8',
  'COM9',
  'LPT1',
  'LPT2',
  'LPT3',
  'LPT4',
  'LPT5',
  'LPT6',
  'LPT7',
  'LPT8',
  'LPT9',
]);

/**
 * Sanitizes a title or ID into a cross-platform filesystem-safe slug.
 *
 * @param {string} raw
 * @param {string} [fallback='untitled']
 * @param {number} [maxLen=48]
 * @returns {string}
 */
export function sanitizeFsSlug(raw, fallback = 'untitled', maxLen = 48) {
  let clean = String(raw ?? '')
    .replace(/[<>:"/\\|?*\x00-\x1F]+/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._\s]+|[._\s]+$/g, '');

  if (!clean) clean = fallback;
  if (clean.length > maxLen) {
    clean = clean.slice(0, maxLen).replace(/[._\s]+$/g, '') || fallback;
  }
  if (WINDOWS_RESERVED_NAMES.has(clean.toUpperCase())) {
    clean = `_${clean}`;
  }
  return clean;
}

export function buildProjectFolderName(project) {
  const numPart = String(Number(project?.numericId) || 0).padStart(3, '0');
  const titlePart = sanitizeFsSlug(project?.title, 'project', 40);
  const idPart = sanitizeFsSlug(project?.id, 'id', 40);
  return `${numPart}_${titlePart}__${idPart}`;
}

export function buildLexiconFileName(lexicon) {
  const titlePart = sanitizeFsSlug(
    lexicon?.title || lexicon?.name,
    'lexicon',
    40,
  );
  const idPart = sanitizeFsSlug(lexicon?.id, 'id', 40);
  return `${titlePart}__${idPart}.json`;
}

export function buildModelFileName(kind, model) {
  const prefix = kind === 'morfessor' ? 'morfessor' : 'tagger';
  const titlePart = sanitizeFsSlug(model?.title, prefix, 40);
  const idPart = sanitizeFsSlug(model?.id, 'id', 40);
  return `${prefix}_${titlePart}__${idPart}.json`;
}

async function getSubDirOrNull(parentHandle, name) {
  try {
    return await parentHandle.getDirectoryHandle(name, { create: false });
  } catch {
    return null;
  }
}

async function getFileOrNull(dirHandle, name) {
  try {
    return await dirHandle.getFileHandle(name, { create: false });
  } catch {
    return null;
  }
}

async function writeTextFile(dirHandle, fileName, content) {
  const fh = await dirHandle.getFileHandle(fileName, { create: true });
  const writable = await fh.createWritable();
  await writable.write(content);
  await writable.close();
}

async function writeBlobFile(dirHandle, fileName, blob) {
  const fh = await dirHandle.getFileHandle(fileName, { create: true });
  const writable = await fh.createWritable();
  await writable.write(blob);
  await writable.close();
}

/**
 * Scans an existing workspace directory and indexes all discovered projects,
 * lexicons, CRF tagger models, and Morfessor models by their `id`.
 *
 * @param {FileSystemDirectoryHandle} rootDirHandle
 */
export async function scanWorkspaceDirectory(rootDirHandle) {
  const projects = new Map();
  const lexicons = new Map();
  const taggers = new Map();
  const morfessors = new Map();

  // 1. Scan projects/
  const projectsDir = await getSubDirOrNull(rootDirHandle, 'projects');
  if (projectsDir) {
    for await (const [entryName, entryHandle] of projectsDir.entries()) {
      if (entryHandle.kind !== 'directory') continue;
      try {
        const projFileHandle = await getFileOrNull(entryHandle, 'project.json');
        if (!projFileHandle) continue;
        const projFile = await projFileHandle.getFile();
        const rawText = await projFile.text();
        const parsed = JSON.parse(rawText);
        const projDoc = parsed?.project || parsed;
        if (!projDoc || typeof projDoc !== 'object' || !projDoc.id) continue;

        let audioFileHandle = await getFileOrNull(entryHandle, 'audio.wav');
        let audioSize = 0;
        if (!audioFileHandle && projDoc.audioFileName) {
          audioFileHandle = await getFileOrNull(
            entryHandle,
            projDoc.audioFileName,
          );
        }
        if (audioFileHandle) {
          const af = await audioFileHandle.getFile();
          audioSize = af.size || 0;
        }

        projects.set(projDoc.id, {
          entryName,
          dirHandle: entryHandle,
          doc: projDoc,
          audioFileHandle,
          audioSize,
        });
      } catch (err) {
        console.warn(
          `[WorkspaceSync] Skipping unreadable project folder "${entryName}":`,
          err,
        );
      }
    }
  }

  // 2. Scan lexicons/
  const lexiconsDir = await getSubDirOrNull(rootDirHandle, 'lexicons');
  if (lexiconsDir) {
    for await (const [entryName, entryHandle] of lexiconsDir.entries()) {
      if (
        entryHandle.kind !== 'file' ||
        !entryName.toLowerCase().endsWith('.json')
      ) {
        continue;
      }
      try {
        const file = await entryHandle.getFile();
        const parsed = JSON.parse(await file.text());
        const doc = parsed?.lexicon || parsed;
        if (doc && typeof doc === 'object' && doc.id) {
          lexicons.set(doc.id, { entryName, fileHandle: entryHandle, doc });
        }
      } catch (err) {
        console.warn(
          `[WorkspaceSync] Skipping unreadable lexicon file "${entryName}":`,
          err,
        );
      }
    }
  }

  // 3. Scan models/
  const modelsDir = await getSubDirOrNull(rootDirHandle, 'models');
  if (modelsDir) {
    for await (const [entryName, entryHandle] of modelsDir.entries()) {
      if (
        entryHandle.kind !== 'file' ||
        !entryName.toLowerCase().endsWith('.json')
      ) {
        continue;
      }
      try {
        const file = await entryHandle.getFile();
        const parsed = JSON.parse(await file.text());
        const doc = parsed?.model || parsed;
        if (!doc || typeof doc !== 'object' || !doc.id) continue;

        const kind =
          parsed?.kind ||
          (entryName.toLowerCase().startsWith('morfessor_') ||
          doc.constructions ||
          doc.morphContexts
            ? 'morfessor'
            : 'tagger');

        if (kind === 'morfessor') {
          morfessors.set(doc.id, { entryName, fileHandle: entryHandle, doc });
        } else {
          taggers.set(doc.id, { entryName, fileHandle: entryHandle, doc });
        }
      } catch (err) {
        console.warn(
          `[WorkspaceSync] Skipping unreadable model file "${entryName}":`,
          err,
        );
      }
    }
  }

  return { projects, lexicons, taggers, morfessors };
}

/**
 * Writes a single project's JSON metadata and (only when missing or changed) its 16kHz WAV audio.
 *
 * @param {FileSystemDirectoryHandle} rootDirHandle
 * @param {Object} projectDoc
 * @param {Blob|null} audioBlob
 * @param {Object} [options]
 * @param {string} [options.existingFolderName]
 * @param {number} [options.existingAudioSize=0]
 * @param {boolean} [options.forceAudio=false]
 * @returns {Promise<{ folderName: string, wroteAudio: boolean }>}
 */
export async function writeProjectToDirectory(
  rootDirHandle,
  projectDoc,
  audioBlob,
  { existingFolderName = '', existingAudioSize = 0, forceAudio = false } = {},
) {
  const projectsDir = await rootDirHandle.getDirectoryHandle('projects', {
    create: true,
  });
  const folderName = existingFolderName || buildProjectFolderName(projectDoc);
  const projDir = await projectsDir.getDirectoryHandle(folderName, {
    create: true,
  });

  const payload = {
    easperVersion: '1.0',
    savedAt: projectDoc.updatedAt || new Date().toISOString(),
    project: projectDoc,
  };
  await writeTextFile(
    projDir,
    'project.json',
    JSON.stringify(payload, null, 2),
  );

  let wroteAudio = false;
  if (audioBlob) {
    let currentDiskSize = existingAudioSize;
    if (!currentDiskSize) {
      const existingAudioHandle = await getFileOrNull(projDir, 'audio.wav');
      if (existingAudioHandle) {
        const existingFile = await existingAudioHandle.getFile();
        currentDiskSize = existingFile.size || 0;
      }
    }

    if (forceAudio || !currentDiskSize || currentDiskSize !== audioBlob.size) {
      await writeBlobFile(projDir, 'audio.wav', audioBlob);
      wroteAudio = true;
    }
  }

  return { folderName, wroteAudio };
}

/**
 * Removes a project directory from `projects/`, saving a lightweight backup of `project.json` in `_trash/` first.
 */
export async function removeProjectFromDirectory(
  rootDirHandle,
  folderName,
  projectDoc = null,
) {
  if (!folderName) return;
  const projectsDir = await getSubDirOrNull(rootDirHandle, 'projects');
  if (!projectsDir) return;

  try {
    let docToArchive = projectDoc;
    if (!docToArchive) {
      const projDir = await getSubDirOrNull(projectsDir, folderName);
      if (projDir) {
        const fh = await getFileOrNull(projDir, 'project.json');
        if (fh) {
          const file = await fh.getFile();
          docToArchive = JSON.parse(await file.text());
        }
      }
    }
    if (docToArchive) {
      const trashDir = await rootDirHandle.getDirectoryHandle('_trash', {
        create: true,
      });
      await writeTextFile(
        trashDir,
        `${folderName}_project.json`,
        JSON.stringify(docToArchive, null, 2),
      );
    }
  } catch {
    // Non-fatal if trash backup fails
  }

  try {
    await projectsDir.removeEntry(folderName, { recursive: true });
  } catch {
    // Ignore if already removed
  }
}

export async function writeLexiconToDirectory(
  rootDirHandle,
  lexiconDoc,
  existingFileName = '',
) {
  const lexiconsDir = await rootDirHandle.getDirectoryHandle('lexicons', {
    create: true,
  });
  const fileName = existingFileName || buildLexiconFileName(lexiconDoc);
  const payload = {
    easperVersion: '1.0',
    savedAt: lexiconDoc.updatedAt || new Date().toISOString(),
    lexicon: lexiconDoc,
  };
  await writeTextFile(lexiconsDir, fileName, JSON.stringify(payload, null, 2));
  return fileName;
}

export async function removeLexiconFromDirectory(rootDirHandle, fileName) {
  if (!fileName) return;
  const lexiconsDir = await getSubDirOrNull(rootDirHandle, 'lexicons');
  if (!lexiconsDir) return;
  try {
    await lexiconsDir.removeEntry(fileName);
  } catch {}
}

export async function writeModelToDirectory(
  rootDirHandle,
  kind,
  modelDoc,
  existingFileName = '',
) {
  const modelsDir = await rootDirHandle.getDirectoryHandle('models', {
    create: true,
  });
  const fileName = existingFileName || buildModelFileName(kind, modelDoc);
  const payload = {
    easperVersion: '1.0',
    kind,
    savedAt: modelDoc.updatedAt || new Date().toISOString(),
    model: modelDoc,
  };
  await writeTextFile(modelsDir, fileName, JSON.stringify(payload, null, 2));
  return fileName;
}

export async function removeModelFromDirectory(rootDirHandle, fileName) {
  if (!fileName) return;
  const modelsDir = await getSubDirOrNull(rootDirHandle, 'models');
  if (!modelsDir) return;
  try {
    await modelsDir.removeEntry(fileName);
  } catch {}
}

export async function writeWorkspaceManifest(rootDirHandle, counts = {}) {
  const manifest = {
    format: WORKSPACE_FORMAT_ID,
    updatedAt: new Date().toISOString(),
    counts,
  };
  await writeTextFile(
    rootDirHandle,
    'workspace.json',
    JSON.stringify(manifest, null, 2),
  );
}

function parseTimestampMs(iso) {
  if (!iso) return 0;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : 0;
}

/**
 * Assigns non-colliding sequential `numericId` values to projects imported from disk
 * when merging into a browser that already has different projects using those numbers.
 *
 * @param {Object} diskProject
 * @param {Map<number, string>} usedNumericIds - numericId -> projectId
 * @returns {Object} Project doc with safe numericId
 */
function ensureUniqueNumericId(diskProject, usedNumericIds) {
  const desired = Number(diskProject.numericId);
  if (
    Number.isInteger(desired) &&
    desired > 0 &&
    (!usedNumericIds.has(desired) ||
      usedNumericIds.get(desired) === diskProject.id)
  ) {
    usedNumericIds.set(desired, diskProject.id);
    return diskProject;
  }

  let maxNum = 0;
  for (const num of usedNumericIds.keys()) {
    if (num > maxNum) maxNum = num;
  }
  const nextNum = maxNum + 1;
  usedNumericIds.set(nextNum, diskProject.id);
  return { ...diskProject, numericId: nextNum };
}

/**
 * Performs a non-destructive two-way synchronization between IndexedDB (`dbAdapter`)
 * and a linked Workspace Folder (`rootDirHandle`).
 *
 * @param {Object} params
 * @param {FileSystemDirectoryHandle} params.rootDirHandle
 * @param {Object} params.dbAdapter
 * @param {Object} [params.pendingDeleted] - { projects?: Iterable<string>, lexicons?: Iterable<string>, taggers?: Iterable<string>, morfessors?: Iterable<string> }
 * @param {Object} [params.dirtyLocal] - { projects?: Iterable<string>, audio?: Iterable<string>, lexicons?: Iterable<string>, taggers?: Iterable<string>, morfessors?: Iterable<string> }
 * @param {(info: { current: number, total: number, label: string }) => void} [params.onProgress]
 */
export async function reconcileWorkspaceWithDirectory({
  rootDirHandle,
  dbAdapter,
  pendingDeleted = {},
  dirtyLocal = {},
  onProgress = null,
}) {
  const disk = await scanWorkspaceDirectory(rootDirHandle);

  const deletedProjects = new Set(pendingDeleted.projects || []);
  const deletedLexicons = new Set(pendingDeleted.lexicons || []);
  const deletedTaggers = new Set(pendingDeleted.taggers || []);
  const deletedMorfessors = new Set(pendingDeleted.morfessors || []);

  const dirtyProjects = new Set(dirtyLocal.projects || []);
  const dirtyAudio = new Set(dirtyLocal.audio || []);
  const dirtyLexicons = new Set(dirtyLocal.lexicons || []);
  const dirtyTaggers = new Set(dirtyLocal.taggers || []);
  const dirtyMorfessors = new Set(dirtyLocal.morfessors || []);

  // 0. Apply pending deletions queued while folder was disconnected
  for (const id of deletedProjects) {
    const entry = disk.projects.get(id);
    if (entry) {
      await removeProjectFromDirectory(
        rootDirHandle,
        entry.entryName,
        entry.doc,
      );
      disk.projects.delete(id);
    }
  }
  for (const id of deletedLexicons) {
    const entry = disk.lexicons.get(id);
    if (entry) {
      await removeLexiconFromDirectory(rootDirHandle, entry.entryName);
      disk.lexicons.delete(id);
    }
  }
  for (const id of deletedTaggers) {
    const entry = disk.taggers.get(id);
    if (entry) {
      await removeModelFromDirectory(rootDirHandle, entry.entryName);
      disk.taggers.delete(id);
    }
  }
  for (const id of deletedMorfessors) {
    const entry = disk.morfessors.get(id);
    if (entry) {
      await removeModelFromDirectory(rootDirHandle, entry.entryName);
      disk.morfessors.delete(id);
    }
  }

  // Load current IndexedDB collections
  const [localProjects, localLexicons, localTaggers, localMorfessors] =
    await Promise.all([
      dbAdapter.getAllProjects(),
      dbAdapter.getAllLexicons(),
      dbAdapter.getAllTaggerModels(),
      dbAdapter.getAllMorfessorModels(),
    ]);

  const localProjectsMap = new Map(localProjects.map((p) => [p.id, p]));
  const localLexiconsMap = new Map(localLexicons.map((l) => [l.id, l]));
  const localTaggersMap = new Map(localTaggers.map((m) => [m.id, m]));
  const localMorfessorsMap = new Map(localMorfessors.map((m) => [m.id, m]));

  const stats = {
    exportedProjects: 0,
    importedProjects: 0,
    updatedDiskProjects: 0,
    updatedLocalProjects: 0,
    importedLexicons: 0,
    exportedLexicons: 0,
    importedModels: 0,
    exportedModels: 0,
    localChanged: false,
    folderMap: {
      projects: new Map(),
      lexicons: new Map(),
      taggers: new Map(),
      morfessors: new Map(),
    },
  };

  // 1. Reconcile Lexicons first (so linked lexiconId exists before opening projects)
  const allLexIds = new Set([
    ...localLexiconsMap.keys(),
    ...disk.lexicons.keys(),
  ]);
  for (const id of allLexIds) {
    const loc = localLexiconsMap.get(id);
    const dsk = disk.lexicons.get(id);
    if (loc && !dsk) {
      const fn = await writeLexiconToDirectory(rootDirHandle, loc);
      stats.folderMap.lexicons.set(id, fn);
      stats.exportedLexicons++;
    } else if (!loc && dsk) {
      await dbAdapter.saveLexicon(dsk.doc, {
        skipSyncNotify: true,
        preserveUpdatedAt: true,
      });
      stats.folderMap.lexicons.set(id, dsk.entryName);
      stats.importedLexicons++;
      stats.localChanged = true;
    } else if (loc && dsk) {
      const locMs = parseTimestampMs(loc.updatedAt);
      const dskMs = parseTimestampMs(dsk.doc.updatedAt);
      if (dirtyLexicons.has(id) || locMs > dskMs) {
        const fn = await writeLexiconToDirectory(
          rootDirHandle,
          loc,
          dsk.entryName,
        );
        stats.folderMap.lexicons.set(id, fn);
        stats.exportedLexicons++;
      } else if (dskMs > locMs) {
        await dbAdapter.saveLexicon(dsk.doc, {
          skipSyncNotify: true,
          preserveUpdatedAt: true,
        });
        stats.folderMap.lexicons.set(id, dsk.entryName);
        stats.importedLexicons++;
        stats.localChanged = true;
      } else {
        stats.folderMap.lexicons.set(id, dsk.entryName);
      }
    }
  }

  // 2. Reconcile Tagger Models
  const allTaggerIds = new Set([
    ...localTaggersMap.keys(),
    ...disk.taggers.keys(),
  ]);
  for (const id of allTaggerIds) {
    const loc = localTaggersMap.get(id);
    const dsk = disk.taggers.get(id);
    if (loc && !dsk) {
      const fn = await writeModelToDirectory(rootDirHandle, 'tagger', loc);
      stats.folderMap.taggers.set(id, fn);
      stats.exportedModels++;
    } else if (!loc && dsk) {
      await dbAdapter.saveTaggerModel(dsk.doc, {
        skipSyncNotify: true,
        preserveUpdatedAt: true,
      });
      stats.folderMap.taggers.set(id, dsk.entryName);
      stats.importedModels++;
      stats.localChanged = true;
    } else if (loc && dsk) {
      const locMs = parseTimestampMs(loc.updatedAt);
      const dskMs = parseTimestampMs(dsk.doc.updatedAt);
      if (dirtyTaggers.has(id) || locMs > dskMs) {
        const fn = await writeModelToDirectory(
          rootDirHandle,
          'tagger',
          loc,
          dsk.entryName,
        );
        stats.folderMap.taggers.set(id, fn);
        stats.exportedModels++;
      } else if (dskMs > locMs) {
        await dbAdapter.saveTaggerModel(dsk.doc, {
          skipSyncNotify: true,
          preserveUpdatedAt: true,
        });
        stats.folderMap.taggers.set(id, dsk.entryName);
        stats.importedModels++;
        stats.localChanged = true;
      } else {
        stats.folderMap.taggers.set(id, dsk.entryName);
      }
    }
  }

  // 3. Reconcile Morfessor Models
  const allMorfIds = new Set([
    ...localMorfessorsMap.keys(),
    ...disk.morfessors.keys(),
  ]);
  for (const id of allMorfIds) {
    const loc = localMorfessorsMap.get(id);
    const dsk = disk.morfessors.get(id);
    if (loc && !dsk) {
      const fn = await writeModelToDirectory(rootDirHandle, 'morfessor', loc);
      stats.folderMap.morfessors.set(id, fn);
      stats.exportedModels++;
    } else if (!loc && dsk) {
      await dbAdapter.saveMorfessorModel(dsk.doc, {
        skipSyncNotify: true,
        preserveUpdatedAt: true,
      });
      stats.folderMap.morfessors.set(id, dsk.entryName);
      stats.importedModels++;
      stats.localChanged = true;
    } else if (loc && dsk) {
      const locMs = parseTimestampMs(loc.updatedAt);
      const dskMs = parseTimestampMs(dsk.doc.updatedAt);
      if (dirtyMorfessors.has(id) || locMs > dskMs) {
        const fn = await writeModelToDirectory(
          rootDirHandle,
          'morfessor',
          loc,
          dsk.entryName,
        );
        stats.folderMap.morfessors.set(id, fn);
        stats.exportedModels++;
      } else if (dskMs > locMs) {
        await dbAdapter.saveMorfessorModel(dsk.doc, {
          skipSyncNotify: true,
          preserveUpdatedAt: true,
        });
        stats.folderMap.morfessors.set(id, dsk.entryName);
        stats.importedModels++;
        stats.localChanged = true;
      } else {
        stats.folderMap.morfessors.set(id, dsk.entryName);
      }
    }
  }

  // 4. Reconcile Projects & Audio
  const usedNumericIds = new Map();
  for (const p of localProjects) {
    const n = Number(p.numericId);
    if (Number.isInteger(n) && n > 0) {
      usedNumericIds.set(n, p.id);
    }
  }

  const allProjectIds = Array.from(
    new Set([...localProjectsMap.keys(), ...disk.projects.keys()]),
  );
  const totalProjects = allProjectIds.length;

  for (let i = 0; i < totalProjects; i++) {
    const id = allProjectIds[i];
    const loc = localProjectsMap.get(id);
    const dsk = disk.projects.get(id);
    const titleLabel = loc?.title || dsk?.doc?.title || 'project';

    if (onProgress && totalProjects > 1) {
      onProgress({
        current: i + 1,
        total: totalProjects,
        label: `Syncing "${titleLabel}" (${i + 1}/${totalProjects})...`,
      });
    }

    if (loc && !dsk) {
      const audioBlob = await dbAdapter.getProjectAudioBlob(id);
      const { folderName } = await writeProjectToDirectory(
        rootDirHandle,
        loc,
        audioBlob,
      );
      stats.folderMap.projects.set(id, folderName);
      stats.exportedProjects++;
    } else if (!loc && dsk) {
      const safeDoc = ensureUniqueNumericId(dsk.doc, usedNumericIds);
      if (dsk.audioFileHandle) {
        const audioFile = await dsk.audioFileHandle.getFile();
        await dbAdapter.saveProjectAudioBlob(id, audioFile, {
          skipSyncNotify: true,
        });
      }
      await dbAdapter.saveProject(safeDoc, {
        skipSyncNotify: true,
        preserveUpdatedAt: true,
      });
      stats.folderMap.projects.set(id, dsk.entryName);
      stats.importedProjects++;
      stats.localChanged = true;
    } else if (loc && dsk) {
      const locMs = parseTimestampMs(loc.updatedAt);
      const dskMs = parseTimestampMs(dsk.doc.updatedAt);
      const audioIsDirty = dirtyAudio.has(id);

      if (dirtyProjects.has(id) || audioIsDirty || locMs > dskMs) {
        const needAudio = audioIsDirty || !dsk.audioSize;
        const audioBlob = needAudio
          ? await dbAdapter.getProjectAudioBlob(id)
          : null;
        const { folderName } = await writeProjectToDirectory(
          rootDirHandle,
          loc,
          audioBlob,
          {
            existingFolderName: dsk.entryName,
            existingAudioSize: dsk.audioSize,
            forceAudio: audioIsDirty,
          },
        );
        stats.folderMap.projects.set(id, folderName);
        stats.updatedDiskProjects++;
      } else if (dskMs > locMs) {
        const localAudio = await dbAdapter.getProjectAudioBlob(id);
        if (
          dsk.audioFileHandle &&
          (!localAudio || (dsk.audioSize && localAudio.size !== dsk.audioSize))
        ) {
          const audioFile = await dsk.audioFileHandle.getFile();
          await dbAdapter.saveProjectAudioBlob(id, audioFile, {
            skipSyncNotify: true,
          });
        }
        // Keep browser's existing numericId if already assigned to avoid URL jump
        const mergedDoc = {
          ...dsk.doc,
          numericId: loc.numericId || dsk.doc.numericId,
        };
        await dbAdapter.saveProject(mergedDoc, {
          skipSyncNotify: true,
          preserveUpdatedAt: true,
        });
        stats.folderMap.projects.set(id, dsk.entryName);
        stats.updatedLocalProjects++;
        stats.localChanged = true;
      } else {
        // Timestamps match; ensure audio exists on both sides if one side is missing it
        if (!dsk.audioSize) {
          const audioBlob = await dbAdapter.getProjectAudioBlob(id);
          if (audioBlob) {
            await writeProjectToDirectory(rootDirHandle, loc, audioBlob, {
              existingFolderName: dsk.entryName,
              forceAudio: true,
            });
          }
        } else if (dsk.audioFileHandle) {
          const localAudio = await dbAdapter.getProjectAudioBlob(id);
          if (!localAudio) {
            const audioFile = await dsk.audioFileHandle.getFile();
            await dbAdapter.saveProjectAudioBlob(id, audioFile, {
              skipSyncNotify: true,
            });
            stats.localChanged = true;
          }
        }
        stats.folderMap.projects.set(id, dsk.entryName);
      }
    }
  }

  await writeWorkspaceManifest(rootDirHandle, {
    projects: stats.folderMap.projects.size,
    lexicons: stats.folderMap.lexicons.size,
    models: stats.folderMap.taggers.size + stats.folderMap.morfessors.size,
  });

  return stats;
}

/**
 * Exports the entire workspace (projects, audio, lexicons, models) into a single .zip Blob
 * using the exact same folder layout as the live Backup Folder (for Firefox/Safari or archiving).
 */
export async function exportWorkspaceToZipBlob(dbAdapter, onProgress = null) {
  const zip = new JSZip();
  const [projects, lexicons, taggers, morfessors] = await Promise.all([
    dbAdapter.getAllProjects(),
    dbAdapter.getAllLexicons(),
    dbAdapter.getAllTaggerModels(),
    dbAdapter.getAllMorfessorModels(),
  ]);

  for (const lex of lexicons) {
    zip.file(
      `lexicons/${buildLexiconFileName(lex)}`,
      JSON.stringify(
        {
          easperVersion: '1.0',
          savedAt: lex.updatedAt || new Date().toISOString(),
          lexicon: lex,
        },
        null,
        2,
      ),
    );
  }

  for (const tm of taggers) {
    zip.file(
      `models/${buildModelFileName('tagger', tm)}`,
      JSON.stringify(
        {
          easperVersion: '1.0',
          kind: 'tagger',
          savedAt: tm.updatedAt || new Date().toISOString(),
          model: tm,
        },
        null,
        2,
      ),
    );
  }

  for (const mm of morfessors) {
    zip.file(
      `models/${buildModelFileName('morfessor', mm)}`,
      JSON.stringify(
        {
          easperVersion: '1.0',
          kind: 'morfessor',
          savedAt: mm.updatedAt || new Date().toISOString(),
          model: mm,
        },
        null,
        2,
      ),
    );
  }

  for (let i = 0; i < projects.length; i++) {
    const proj = projects[i];
    const folder = buildProjectFolderName(proj);
    if (onProgress) {
      onProgress({
        current: i + 1,
        total: projects.length,
        label: `Packaging "${proj.title}" (${i + 1}/${projects.length})...`,
      });
    }
    zip.file(
      `projects/${folder}/project.json`,
      JSON.stringify(
        {
          easperVersion: '1.0',
          savedAt: proj.updatedAt || new Date().toISOString(),
          project: proj,
        },
        null,
        2,
      ),
    );
    const audioBlob = await dbAdapter.getProjectAudioBlob(proj.id);
    if (audioBlob) {
      zip.file(`projects/${folder}/audio.wav`, audioBlob);
    }
  }

  zip.file(
    'workspace.json',
    JSON.stringify(
      {
        format: WORKSPACE_FORMAT_ID,
        updatedAt: new Date().toISOString(),
        counts: {
          projects: projects.length,
          lexicons: lexicons.length,
          models: taggers.length + morfessors.length,
        },
      },
      null,
      2,
    ),
  );

  return zip.generateAsync({
    type: 'blob',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });
}

/**
 * Restores projects, audio, lexicons, and models from a workspace backup .zip file
 * non-destructively into IndexedDB.
 */
export async function importWorkspaceFromZipBlob(zipBlob, dbAdapter) {
  const zip = await JSZip.loadAsync(zipBlob);
  const existingProjects = await dbAdapter.getAllProjects();
  const localProjectMap = new Map(existingProjects.map((p) => [p.id, p]));
  const usedNumericIds = new Map();
  for (const p of existingProjects) {
    const n = Number(p.numericId);
    if (Number.isInteger(n) && n > 0) {
      usedNumericIds.set(n, p.id);
    }
  }

  let restoredProjects = 0;
  let restoredLexicons = 0;
  let restoredModels = 0;

  // 1. Restore lexicons
  const lexEntries = zip.file(/^lexicons\/.+\.json$/i);
  for (const entry of lexEntries) {
    try {
      const parsed = JSON.parse(await entry.async('string'));
      const doc = parsed?.lexicon || parsed;
      if (doc?.id) {
        await dbAdapter.saveLexicon(doc, {
          skipSyncNotify: true,
          preserveUpdatedAt: true,
        });
        restoredLexicons++;
      }
    } catch {}
  }

  // 2. Restore models
  const modelEntries = zip.file(/^models\/.+\.json$/i);
  for (const entry of modelEntries) {
    try {
      const parsed = JSON.parse(await entry.async('string'));
      const doc = parsed?.model || parsed;
      if (!doc?.id) continue;
      const baseName = entry.name.split('/').pop() || '';
      const kind =
        parsed?.kind ||
        (baseName.toLowerCase().startsWith('morfessor_') ||
        doc.constructions ||
        doc.morphContexts
          ? 'morfessor'
          : 'tagger');
      if (kind === 'morfessor') {
        await dbAdapter.saveMorfessorModel(doc, {
          skipSyncNotify: true,
          preserveUpdatedAt: true,
        });
      } else {
        await dbAdapter.saveTaggerModel(doc, {
          skipSyncNotify: true,
          preserveUpdatedAt: true,
        });
      }
      restoredModels++;
    } catch {}
  }

  // 3. Restore projects
  const projEntries = zip.file(/^projects\/[^/]+\/project\.json$/i);
  for (const entry of projEntries) {
    try {
      const parsed = JSON.parse(await entry.async('string'));
      const rawDoc = parsed?.project || parsed;
      if (!rawDoc?.id) continue;

      const existing = localProjectMap.get(rawDoc.id);
      if (existing) {
        const locMs = parseTimestampMs(existing.updatedAt);
        const zipMs = parseTimestampMs(rawDoc.updatedAt);
        if (locMs > zipMs) continue;
      }

      const safeDoc = existing
        ? { ...rawDoc, numericId: existing.numericId || rawDoc.numericId }
        : ensureUniqueNumericId(rawDoc, usedNumericIds);

      const folderPrefix = entry.name.slice(0, entry.name.lastIndexOf('/') + 1);
      const audioEntry =
        zip.file(`${folderPrefix}audio.wav`) ||
        (rawDoc.audioFileName
          ? zip.file(`${folderPrefix}${rawDoc.audioFileName}`)
          : null);

      if (audioEntry) {
        const audioBlob = await audioEntry.async('blob');
        await dbAdapter.saveProjectAudioBlob(safeDoc.id, audioBlob, {
          skipSyncNotify: true,
        });
      }

      await dbAdapter.saveProject(safeDoc, {
        skipSyncNotify: true,
        preserveUpdatedAt: true,
      });
      restoredProjects++;
    } catch {}
  }

  return { restoredProjects, restoredLexicons, restoredModels };
}
