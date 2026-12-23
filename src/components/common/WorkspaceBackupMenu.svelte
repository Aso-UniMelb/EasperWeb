<script>
  import { workspaceState } from '../../state/workspaceState.svelte.js';
  import { projectState } from '../../state/projectState.svelte.js';
  import { lexiconState } from '../../state/lexiconState.svelte.js';

  let isOpen = $state(false);
  let menuContainer = $state(null);
  let zipInputEl = $state(null);

  let hasUnbackedData = $derived(
    workspaceState.status === 'unlinked' &&
      (projectState.projects.length > 0 || lexiconState.lexicons.length > 0),
  );

  function toggleMenu(e) {
    if (e) e.stopPropagation();
    isOpen = !isOpen;
  }

  function closeMenu() {
    isOpen = false;
  }

  $effect(() => {
    if (!isOpen) return;

    function handlePointerDown(e) {
      if (menuContainer && !menuContainer.contains(e.target)) {
        isOpen = false;
      }
    }

    function handleKeyDown(e) {
      if (e.key === 'Escape') {
        isOpen = false;
      }
    }

    window.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);

    return () => {
      window.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  });

  async function handleChooseFolder() {
    const ok = await workspaceState.chooseFolder();
    if (ok) closeMenu();
  }

  async function handleReconnect() {
    const ok = await workspaceState.reconnectFolder();
    if (ok) closeMenu();
  }

  async function handleSyncNow() {
    await workspaceState.syncAll({ quiet: false });
  }

  async function handleDisconnect() {
    await workspaceState.disconnectFolder();
    closeMenu();
  }

  async function handleDownloadZip() {
    closeMenu();
    await workspaceState.downloadBackupZip();
  }

  function triggerRestoreZip() {
    zipInputEl?.click();
  }

  async function handleZipSelected(e) {
    const file = e.target.files?.[0];
    if (e.target) e.target.value = '';
    if (!file) return;
    closeMenu();
    await workspaceState.restoreBackupZip(file);
  }
</script>

<div class="backup-menu-container" bind:this={menuContainer}>
  <button
    type="button"
    class="btn-backup-pill status-{workspaceState.status} {isOpen
      ? 'open'
      : ''}"
    onclick={toggleMenu}
    aria-expanded={isOpen}
    aria-haspopup="dialog"
    title={workspaceState.status === 'synced'
      ? `Workspace folder on your computer: "${workspaceState.folderName}"`
      : workspaceState.status === 'needs_permission'
        ? `Reconnect workspace folder "${workspaceState.folderName}"`
        : hasUnbackedData
          ? 'Saved in browser storage only — click to choose a workspace folder on your computer'
          : 'Choose a workspace folder on your computer'}
  >
    {#if workspaceState.status === 'syncing'}
      <i class="fa-solid fa-arrows-rotate fa-spin pill-icon"></i>
      <span class="pill-label">Saving...</span>
    {:else if workspaceState.status === 'synced'}
      <i class="fa-solid fa-circle-check pill-icon icon-synced"></i>
      <span class="pill-label">Workspace: {workspaceState.folderName}</span>
    {:else if workspaceState.status === 'needs_permission'}
      <i class="fa-solid fa-plug-circle-exclamation pill-icon icon-warn"></i>
      <span class="pill-label">Reconnect {workspaceState.folderName}</span>
    {:else if workspaceState.status === 'error'}
      <i class="fa-solid fa-triangle-exclamation pill-icon icon-err"></i>
      <span class="pill-label">Workspace Issue</span>
    {:else if workspaceState.isSupported}
      <i class="fa-solid fa-folder-plus pill-icon"></i>
      <span class="pill-label">Choose Workspace Folder</span>
    {:else}
      <i class="fa-solid fa-hard-drive pill-icon"></i>
      <span class="pill-label">Save Workspace</span>
    {/if}
  </button>

  <input
    type="file"
    accept=".zip,application/zip"
    bind:this={zipInputEl}
    onchange={handleZipSelected}
    style="display: none;"
  />

  {#if isOpen}
    <div
      class="backup-popover"
      role="dialog"
      aria-label="Workspace Folder"
    >
      <div class="popover-header">
        <span class="popover-title">Workspace Folder</span>
        {#if workspaceState.status === 'synced'}
          <span class="status-tag tag-synced">On Computer</span>
        {:else if workspaceState.status === 'needs_permission'}
          <span class="status-tag tag-warn">Paused</span>
        {:else if workspaceState.status === 'unlinked'}
          <span class="status-tag tag-warn">Browser Only</span>
        {/if}
      </div>

      {#if !workspaceState.isSupported}
        <div class="folder-chip chip-warn">
          <i class="fa-solid fa-globe"></i>
          <span class="folder-chip-name">Browser storage only (temporary)</span>
        </div>
        <p class="popover-msg">
          Nothing is ever uploaded to a server. Clearing browser data or
          uninstalling this browser will erase your work. Save a workspace
          <code>.zip</code> copy to keep permanent files on your computer.
        </p>
        <div class="popover-actions-col">
          <button
            type="button"
            class="btn-popover-primary"
            onclick={handleDownloadZip}
          >
            <i class="fa-solid fa-download"></i>
            <span>Save Workspace (.zip)</span>
          </button>
          <button
            type="button"
            class="btn-popover-secondary"
            onclick={triggerRestoreZip}
          >
            <i class="fa-solid fa-folder-open"></i>
            <span>Open Workspace (.zip)</span>
          </button>
        </div>
      {:else if workspaceState.status === 'unlinked'}
        <div class="folder-chip chip-warn">
          <i class="fa-solid fa-globe"></i>
          <span class="folder-chip-name">Browser storage only (temporary)</span>
        </div>
        <p class="popover-msg">
          Nothing is ever uploaded to a server. Right now, your work lives only
          inside this browser—clearing browser data will erase it.
          <strong>Choose a folder on your computer</strong> where Easper
          automatically saves all your projects and lexicons.
        </p>
        <button
          type="button"
          class="btn-popover-primary"
          onclick={handleChooseFolder}
        >
          <i class="fa-solid fa-folder-plus"></i>
          <span>Choose Workspace Folder</span>
        </button>

        <div class="popover-divider"></div>
        <div class="popover-actions-row">
          <button
            type="button"
            class="btn-popover-link"
            onclick={handleDownloadZip}
          >
            <i class="fa-solid fa-download"></i> Save .zip
          </button>
          <button
            type="button"
            class="btn-popover-link"
            onclick={triggerRestoreZip}
          >
            <i class="fa-solid fa-folder-open"></i> Open .zip
          </button>
        </div>
      {:else if workspaceState.status === 'needs_permission'}
        <div class="folder-chip">
          <i class="fa-solid fa-folder"></i>
          <span class="folder-chip-name">{workspaceState.folderName}</span>
        </div>
        <p class="popover-msg">
          Click <strong>Reconnect</strong> to continue saving directly to this
          workspace folder on your computer.
          {#if workspaceState.pendingCount > 0}
            <span class="pending-note">
              ({workspaceState.pendingCount} change{workspaceState.pendingCount ===
              1
                ? ''
                : 's'} waiting to be saved)
            </span>
          {/if}
        </p>
        <button
          type="button"
          class="btn-popover-warn"
          onclick={handleReconnect}
        >
          <i class="fa-solid fa-rotate"></i>
          <span>Reconnect Folder</span>
        </button>

        <div class="popover-actions-row">
          <button
            type="button"
            class="btn-popover-link"
            onclick={handleChooseFolder}
          >
            Choose Another Folder
          </button>
          <button
            type="button"
            class="btn-popover-link link-muted"
            onclick={handleDisconnect}
          >
            Disconnect
          </button>
        </div>
      {:else if workspaceState.status === 'error'}
        {#if workspaceState.folderName}
          <div class="folder-chip">
            <i class="fa-solid fa-folder"></i>
            <span class="folder-chip-name">{workspaceState.folderName}</span>
          </div>
        {/if}
        <p class="popover-msg msg-error">
          {workspaceState.errorMessage ||
            'Could not save to workspace folder. Please choose the folder again.'}
        </p>
        <button
          type="button"
          class="btn-popover-primary"
          onclick={handleChooseFolder}
        >
          <i class="fa-solid fa-folder-open"></i>
          <span>Choose Workspace Folder</span>
        </button>
        <div class="popover-actions-row">
          <button
            type="button"
            class="btn-popover-link link-muted"
            onclick={handleDisconnect}
          >
            Disconnect
          </button>
        </div>
      {:else}
        <!-- synced or syncing -->
        <div class="folder-chip chip-synced">
          <i class="fa-solid fa-folder-open"></i>
          <span class="folder-chip-name">{workspaceState.folderName}</span>
        </div>
        <p class="popover-msg">
          {#if workspaceState.status === 'syncing'}
            {workspaceState.shortMessage || 'Saving changes to your folder...'}
          {:else}
            Easper automatically saves all your projects and lexicons in this
            folder on your computer (no server upload).
          {/if}
        </p>

        <div class="popover-actions-row">
          <button
            type="button"
            class="btn-popover-secondary"
            onclick={handleSyncNow}
            disabled={workspaceState.status === 'syncing'}
          >
            <i class="fa-solid fa-floppy-disk"></i>
            <span>Save Now</span>
          </button>
          <button
            type="button"
            class="btn-popover-secondary"
            onclick={handleChooseFolder}
            disabled={workspaceState.status === 'syncing'}
          >
            <span>Choose Another</span>
          </button>
          <button
            type="button"
            class="btn-popover-link link-muted"
            onclick={handleDisconnect}
            disabled={workspaceState.status === 'syncing'}
          >
            Disconnect
          </button>
        </div>

        <div class="popover-divider"></div>
        <div class="popover-actions-row">
          <button
            type="button"
            class="btn-popover-link"
            onclick={handleDownloadZip}
            disabled={workspaceState.status === 'syncing'}
          >
            <i class="fa-solid fa-download"></i> Save .zip
          </button>
          <button
            type="button"
            class="btn-popover-link"
            onclick={triggerRestoreZip}
            disabled={workspaceState.status === 'syncing'}
          >
            <i class="fa-solid fa-folder-open"></i> Open .zip
          </button>
        </div>
      {/if}
    </div>
  {/if}
</div>

<style>
  .backup-menu-container {
    position: relative;
    display: inline-flex;
    align-items: center;
    flex-shrink: 0;
  }

  .btn-backup-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 30px;
    padding: 0 10px;
    border-radius: 6px;
    font-size: 0.78rem;
    font-weight: 600;
    border: 1px solid var(--border-color, #cbd5e1);
    background: var(--bg-card, #ffffff);
    color: var(--text-base, #334155);
    cursor: pointer;
    transition: all 0.15s ease;
    max-width: 230px;
    white-space: nowrap;
  }

  .btn-backup-pill:hover,
  .btn-backup-pill.open {
    border-color: var(--primary-color, #0284c7);
    background: var(--bg-hover, #f8fafc);
  }

  :global([data-theme='dark']) .btn-backup-pill {
    background: rgba(255, 255, 255, 0.06);
    border-color: #334155;
    color: #e2e8f0;
  }

  :global([data-theme='dark']) .btn-backup-pill:hover,
  :global([data-theme='dark']) .btn-backup-pill.open {
    background: rgba(255, 255, 255, 0.1);
    border-color: #38bdf8;
  }

  .btn-backup-pill.status-unlinked {
    background: #f97316;
    border-color: #ea580c;
    color: #ffffff;
  }

  .btn-backup-pill.status-unlinked:hover,
  .btn-backup-pill.status-unlinked.open {
    background: #ea580c;
    border-color: #c2410c;
    color: #ffffff;
  }

  :global([data-theme='dark']) .btn-backup-pill.status-unlinked {
    background: #ea580c;
    border-color: #f97316;
    color: #ffffff;
  }

  :global([data-theme='dark']) .btn-backup-pill.status-unlinked:hover,
  :global([data-theme='dark']) .btn-backup-pill.status-unlinked.open {
    background: #c2410c;
    border-color: #fb923c;
    color: #ffffff;
  }

  .btn-backup-pill.status-synced {
    border-color: #86efac;
    background: #f0fdf4;
    color: #166534;
  }

  :global([data-theme='dark']) .btn-backup-pill.status-synced {
    background: rgba(22, 163, 74, 0.16);
    border-color: rgba(74, 222, 128, 0.35);
    color: #86efac;
  }

  .btn-backup-pill.status-needs_permission {
    border-color: #fcd34d;
    background: #fffbeb;
    color: #92400e;
  }

  :global([data-theme='dark']) .btn-backup-pill.status-needs_permission {
    background: rgba(245, 158, 11, 0.16);
    border-color: rgba(251, 191, 36, 0.4);
    color: #fde68a;
  }

  .btn-backup-pill.status-error {
    border-color: #fca5a5;
    background: #fef2f2;
    color: #b91c1c;
  }

  :global([data-theme='dark']) .btn-backup-pill.status-error {
    background: rgba(220, 38, 38, 0.18);
    border-color: rgba(248, 113, 113, 0.4);
    color: #fca5a5;
  }

  .pill-icon {
    font-size: 0.78rem;
    flex-shrink: 0;
  }

  .icon-synced {
    color: #16a34a;
  }

  :global([data-theme='dark']) .icon-synced {
    color: #4ade80;
  }

  .icon-warn {
    color: #d97706;
  }

  .icon-err {
    color: #dc2626;
  }

  .pill-label {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .backup-popover {
    position: absolute;
    top: calc(100% + 6px);
    right: 0;
    width: 300px;
    background: var(--bg-card, #ffffff);
    border: 1px solid var(--border-color, #cbd5e1);
    border-radius: 10px;
    padding: 12px;
    box-shadow:
      0 10px 25px -5px rgba(0, 0, 0, 0.14),
      0 8px 10px -6px rgba(0, 0, 0, 0.08);
    z-index: 1060;
    display: flex;
    flex-direction: column;
    gap: 9px;
  }

  :global([data-theme='dark']) .backup-popover {
    background: #1e293b;
    border-color: #334155;
    box-shadow: 0 12px 28px -5px rgba(0, 0, 0, 0.5);
  }

  .popover-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .popover-title {
    font-size: 0.84rem;
    font-weight: 700;
    color: var(--text-heading, #0f172a);
  }

  .status-tag {
    font-size: 0.68rem;
    font-weight: 700;
    padding: 1px 6px;
    border-radius: 10px;
  }

  .tag-synced {
    background: #dcfce7;
    color: #166534;
  }

  :global([data-theme='dark']) .tag-synced {
    background: rgba(22, 163, 74, 0.25);
    color: #86efac;
  }

  .tag-warn {
    background: #fef3c7;
    color: #92400e;
  }

  :global([data-theme='dark']) .tag-warn {
    background: rgba(245, 158, 11, 0.25);
    color: #fde68a;
  }

  .folder-chip {
    display: flex;
    align-items: center;
    gap: 7px;
    padding: 6px 9px;
    border-radius: 6px;
    background: var(--bg-hover, #f1f5f9);
    border: 1px solid var(--border-color, #e2e8f0);
    font-size: 0.78rem;
    font-weight: 600;
    color: var(--text-heading, #0f172a);
  }

  :global([data-theme='dark']) .folder-chip {
    background: rgba(255, 255, 255, 0.05);
    border-color: #334155;
  }

  .folder-chip.chip-synced i {
    color: #0284c7;
  }

  .folder-chip.chip-warn {
    background: #fffbeb;
    border-color: #fde68a;
    color: #92400e;
  }

  .folder-chip.chip-warn i {
    color: #d97706;
  }

  :global([data-theme='dark']) .folder-chip.chip-warn {
    background: rgba(245, 158, 11, 0.14);
    border-color: rgba(251, 191, 36, 0.35);
    color: #fde68a;
  }

  .folder-chip-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .popover-msg {
    margin: 0;
    font-size: 0.78rem;
    line-height: 1.4;
    color: var(--text-muted, #64748b);
  }

  .popover-msg.msg-error {
    color: #dc2626;
    font-weight: 500;
  }

  :global([data-theme='dark']) .popover-msg.msg-error {
    color: #fca5a5;
  }

  .pending-note {
    display: block;
    margin-top: 2px;
    font-weight: 600;
    color: #b45309;
  }

  :global([data-theme='dark']) .pending-note {
    color: #fcd34d;
  }

  .btn-popover-primary,
  .btn-popover-warn {
    width: 100%;
    padding: 7px 12px;
    border-radius: 6px;
    font-size: 0.8rem;
    font-weight: 600;
    border: none;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    transition: background-color 0.15s ease;
  }

  .btn-popover-primary {
    background: #0284c7;
    color: #ffffff;
  }

  .btn-popover-primary:hover {
    background: #0369a1;
  }

  .btn-popover-warn {
    background: #d97706;
    color: #ffffff;
  }

  .btn-popover-warn:hover {
    background: #b45309;
  }

  .btn-popover-secondary {
    flex: 1;
    padding: 5px 9px;
    border-radius: 6px;
    font-size: 0.76rem;
    font-weight: 600;
    border: 1px solid var(--border-color, #cbd5e1);
    background: var(--bg-card, #ffffff);
    color: var(--text-base, #334155);
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
  }

  .btn-popover-secondary:hover:not(:disabled) {
    background: var(--bg-hover, #f1f5f9);
  }

  :global([data-theme='dark']) .btn-popover-secondary {
    background: rgba(255, 255, 255, 0.06);
    border-color: #475569;
    color: #e2e8f0;
  }

  .popover-actions-col {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .popover-actions-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
  }

  .btn-popover-link {
    background: transparent;
    border: none;
    padding: 3px 4px;
    font-size: 0.74rem;
    font-weight: 600;
    color: var(--primary-color, #0284c7);
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }

  .btn-popover-link:hover:not(:disabled) {
    text-decoration: underline;
  }

  .btn-popover-link.link-muted {
    color: var(--text-muted, #64748b);
  }

  .popover-divider {
    height: 1px;
    background: var(--border-color, #e2e8f0);
  }

  :global([data-theme='dark']) .popover-divider {
    background: #334155;
  }

  @media (max-width: 640px) {
    .pill-label {
      max-width: 95px;
    }
  }
</style>
