<script>
  import { workspaceState } from '../../state/workspaceState.svelte.js';

  let { hasItems = false, itemLabel = 'projects' } = $props();
</script>

{#if workspaceState.status === 'needs_permission'}
  <div class="backup-soft-banner" role="status">
    <div class="banner-text">
      <i class="fa-solid fa-folder banner-icon"></i>
      <span>
        Workspace folder <strong>{workspaceState.folderName}</strong> is paused
        after browser restart.
      </span>
    </div>
    <div class="banner-actions">
      <button
        type="button"
        class="btn-banner-action"
        onclick={() => workspaceState.reconnectFolder()}
      >
        <i class="fa-solid fa-rotate"></i>
        <span>Reconnect Folder</span>
      </button>
    </div>
  </div>
{:else if workspaceState.status === 'unlinked' && hasItems && (workspaceState.isSupported || !workspaceState.warningDismissed)}
  <div class="backup-soft-banner" role="status">
    <div class="banner-text">
      <i class="fa-solid fa-circle-exclamation banner-icon"></i>
      <span>
        <strong>Currently saved in browser storage only</strong> (no server
        upload). Choose a folder on your computer where Easper automatically
        saves all your projects and lexicons so clearing browser data won't
        delete your {itemLabel}.
      </span>
    </div>
    <div class="banner-actions">
      {#if workspaceState.isSupported}
        <button
          type="button"
          class="btn-banner-action"
          onclick={() => workspaceState.chooseFolder()}
        >
          <i class="fa-solid fa-folder-plus"></i>
          <span>Choose Workspace Folder</span>
        </button>
      {:else}
        <button
          type="button"
          class="btn-banner-action"
          onclick={() => workspaceState.downloadBackupZip()}
        >
          <i class="fa-solid fa-download"></i>
          <span>Save Workspace (.zip)</span>
        </button>
        <button
          type="button"
          class="btn-banner-dismiss"
          onclick={() => workspaceState.dismissWarning()}
          aria-label="Dismiss reminder for this session"
          title="Dismiss for this session"
        >
          <i class="fa-solid fa-xmark"></i>
        </button>
      {/if}
    </div>
  </div>
{/if}

<style>
  .backup-soft-banner {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 10px;
    padding: 8px 12px;
    border-radius: 8px;
    background: #fffbeb;
    border: 1px solid #fde68a;
    color: #92400e;
    font-size: 0.82rem;
    line-height: 1.35;
  }

  :global([data-theme='dark']) .backup-soft-banner {
    background: rgba(245, 158, 11, 0.12);
    border-color: rgba(251, 191, 36, 0.32);
    color: #fde68a;
  }

  .banner-text {
    display: flex;
    align-items: center;
    gap: 8px;
    flex: 1;
    min-width: 220px;
  }

  .banner-icon {
    color: #d97706;
    font-size: 0.9rem;
    flex-shrink: 0;
  }

  :global([data-theme='dark']) .banner-icon {
    color: #fbbf24;
  }

  .banner-actions {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
  }

  .btn-banner-action {
    background: #d97706;
    color: #ffffff;
    border: none;
    border-radius: 6px;
    padding: 5px 11px;
    font-size: 0.78rem;
    font-weight: 600;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    white-space: nowrap;
    transition: background-color 0.15s ease;
  }

  .btn-banner-action:hover {
    background: #b45309;
  }

  .btn-banner-dismiss {
    background: transparent;
    border: none;
    color: #92400e;
    opacity: 0.7;
    cursor: pointer;
    width: 26px;
    height: 26px;
    border-radius: 5px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 0.82rem;
    transition:
      opacity 0.15s ease,
      background-color 0.15s ease;
  }

  .btn-banner-dismiss:hover {
    opacity: 1;
    background: rgba(217, 119, 6, 0.14);
  }

  :global([data-theme='dark']) .btn-banner-dismiss {
    color: #fde68a;
  }
</style>
