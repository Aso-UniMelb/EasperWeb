<script>
  import Header from '../components/Header.svelte';
</script>

<Header />

<div class="page-container page-whats-new">
  <header class="whats-new-header">
    <div class="header-icon-wrap">
      <i class="fa-solid fa-bullhorn"></i>
    </div>
    <div class="header-text-wrap">
      <h1 class="page-title">What's New</h1>
      <p class="page-subtitle">
        Recent updates, improvements, and features in EasperWeb.
      </p>
    </div>
  </header>

  <div class="refresh-notice" role="note">
    <i class="fa-solid fa-rotate-right"></i>
    <span>
      To make sure you are seeing the newest version of the app, hold
      <kbd>Shift</kbd> and click <strong>Refresh</strong> (or press
      <kbd>Ctrl</kbd> + <kbd>Shift</kbd> + <kbd>R</kbd>).
    </span>
  </div>

  <div class="updates-list">
    <!-- December 23, 2026 -->
    <section class="update-section">
      <h2 class="update-date">
        <span>December 23, 2026</span>
        <span class="sub-app-badge badge-transcriber">
          <i class="fa-solid fa-microphone"></i> Transcriber
        </span>
      </h2>
      <ul class="update-bullets">
        <li>
          <strong>Local Workspace Folder (Auto-Save to Your Computer):</strong>
          Added <strong>Choose Workspace Folder</strong> in the top header so
          you can select a folder on your drive where Easper automatically saves
          your projects (transcripts and 16 kHz WAV audio), lexicons, and
          trained models locally—with <strong>no server upload</strong>. Keeps
          your work safe even if browser data is cleared or the browser is
          uninstalled, supports one-click <strong>Open Workspace Folder</strong>
          recovery in a fresh browser, and includes
          <strong>Save / Open Workspace (.zip)</strong> for browsers without
          direct folder access (such as Firefox and Safari).
        </li>
      </ul>
    </section>

    <!-- December 21, 2026 -->
    <section class="update-section">
      <h2 class="update-date">
        <span>December 21, 2026</span>
        <span class="sub-app-badge badge-dataset">
          <i class="fa-solid fa-database"></i> Dataset Builder
        </span>
      </h2>
      <ul class="update-bullets">
        <li>
          <strong>Instant Clean &amp; Replace in Dataset Builder:</strong>
          Eliminated UI lag in Step 5 (<em>Clean &amp; Replace Strings</em>)
          when working with large multi-file ELAN datasets and Regular
          Expression rules by pre-compiling patterns into a single-pass pipeline
          counter, adding paginated rule previews, and flagging invalid regex
          syntax inline.
        </li>
      </ul>
    </section>

    <!-- November 23, 2026 -->
    <section class="update-section">
      <h2 class="update-date">
        <span>November 23, 2026</span>
        <span class="sub-app-badge badge-transcriber">
          <i class="fa-solid fa-microphone"></i> Transcriber
        </span>
      </h2>
      <ul class="update-bullets">
        <li>
          <strong>CRF Auto-Tagging &amp; Ranked Tag Suggestions:</strong>
          Added in-browser <strong>Linear-Chain CRF</strong> sequence tagging
          and live context-aware tag suggestions for tokenised sub-tiers.
          Combines surrounding word/morpheme context, active lexicon entries,
          annotated project corpora, and <strong>SymSpell</strong> fuzzy
          matching to rank suggestions with confidence scores while typing, run
          batch auto-tagging with a minimum confidence threshold, and
          train/share portable <code>.tagger.json</code> models.
        </li>
      </ul>
    </section>

    <!-- November 21, 2026 -->
    <section class="update-section">
      <h2 class="update-date">
        <span>November 21, 2026</span>
        <span class="sub-app-badge badge-transcriber">
          <i class="fa-solid fa-microphone"></i> Transcriber
        </span>
      </h2>
      <ul class="update-bullets">
        <li>
          <strong>Word &amp; Tag List (Automation Tool):</strong> Added a new
          <strong>Word &amp; Tag List</strong> panel under
          <em>Automation Tools</em> to inspect word frequencies and annotations
          across multiple tokenised sub-tiers side-by-side (or check word
          consistency even without tokenised sub-tiers). Includes sortable
          columns, <em>Multi-tag</em>, <em>Untagged</em>, and
          <em>Not in Lexicon</em> filters, occurrence stepping to jump directly
          to each token in the transcript, <strong>Export to TSV</strong>, and
          <strong>Add to Lexicon</strong> with field mapping.
        </li>
        <li>
          <strong>Expanded Validation Rules:</strong> Added checks for
          <strong>Empty Segments</strong> and
          <strong>Invalid Tags in Tokenised Sub-Tiers</strong> (validated
          against each sub-tier's Allowed Tags), plus a direct button in the
          Validation Issues panel to open Project Settings on the Validation
          Rules tab.
        </li>
        <li>
          <strong>Loop Selected Interval:</strong> Added a dedicated loop button
          next to the interval play button in the waveform toolbar to repeat any
          selected time range continuously.
        </li>
        <li>
          <strong>Resizable Side Panels &amp; Horizontal Interlinear Scroll:</strong>
          Made automation side panels horizontally resizable by dragging their
          left border (double-click to reset), and redesigned the horizontal
          <strong>Rows</strong> sub-tier view so the <strong>Tokens</strong> row
          and dependent annotation inputs share identical token widths with
          synchronized horizontal scrolling.
        </li>
        <li>
          <strong>Tokenised Sub-Tier Settings &amp; Export Fidelity:</strong>
          Streamlined tokenised sub-tier settings (<em>Dynamic Tokenisation</em>,
          <em>Token Delimiter</em>, default <code>tokens</code> ELAN tier name,
          and <em>Tokenised / Untokenised</em> terminology) and improved
          round-trip preservation of sub-tiers and project settings in JSON and
          <code>.easper</code> exports.
        </li>
      </ul>
    </section>

    <!-- November 17, 2026 -->
    <section class="update-section">
      <h2 class="update-date">
        <span>November 17, 2026</span>
        <span class="sub-app-badge badge-transcriber">
          <i class="fa-solid fa-microphone"></i> Transcriber
        </span>
      </h2>
      <ul class="update-bullets">
        <li>
          <strong>Main Tiers &amp; Speaker Ordering:</strong> Added a "Has Sub-tiers"
          option per main tier (allowing standalone note or annotation tiers without
          sub-tiers), per-tier ELAN prefix (<code>&lt;prefix&gt;@&lt;speaker&gt;</code>)
          and transcriber inputs, and custom speaker reordering that also controls
          the tier order on the waveform.
        </li>
        <li>
          <strong>Columns / Rows Sub-Tier Layout:</strong> Added a toggle in the
          tier legend to switch segment cards between side-by-side Columns and
          stacked Rows, including a dedicated <strong>Tokens</strong> row above
          tokenised sub-tiers.
        </li>
        <li>
          <strong>ELAN Token Hierarchy:</strong> Tokenised sub-tiers now export to
          ELAN under an intermediate <code>&lt;tokensTierName&gt;@&lt;initials&gt;</code> subdivision
          tier with 1-to-1 <em>Symbolic Association</em> child tiers, with full
          round-trip support on import.
        </li>
        <li>
          <strong>Audio Conversion Progress:</strong> Added a live progress bar
          when converting large audio files to 16 kHz mono WAV, and bypassed
          re-encoding for files already in 16 kHz mono PCM WAV format.
        </li>
        <li>
          <strong>Large ELAN Import Fix:</strong> Resolved a crash when importing
          large ELAN (<code>.eaf</code>) files with hundreds of segments.
        </li>
      </ul>
    </section>

    <!-- November 8, 2026 -->
    <section class="update-section">
      <h2 class="update-date">
        <span>November 8, 2026</span>
        <span class="sub-app-badge badge-transcriber">
          <i class="fa-solid fa-microphone"></i> Transcriber
        </span>
      </h2>
      <ul class="update-bullets">
        <li>
          <strong>VAD Segment Trimming:</strong> Added a "Trim in Segments" option
          to automatically tighten segment boundaries and remove leading/trailing
          silence using Silero VAD, plus draggable segment boundary handles on the
          waveform.
        </li>
        <li>
          <strong>ELAN Import &amp; Export:</strong> Simplified the ELAN import dialog
          with a hierarchical tier table, and preserved original ELAN tier types
          and stereotypes on export.
        </li>
        <li>
          <strong>Sub-Tiers:</strong> Increased the sub-tier limit per project from
          3 to 5 and added support for multi-character word splitters.
        </li>
        <li>
          <strong>Speech Recognition &amp; Models:</strong> Added an option to overwrite
          existing segments during batch transcription, and added inline renaming
          for models in the Model Library.
        </li>
        <li>
          <strong>Waveform &amp; UI:</strong> Fixed horizontal zoom anchoring around
          the cursor and refreshed the layout across settings and automation panels.
        </li>
      </ul>
    </section>

    <!-- November 5, 2026 -->
    <section class="update-section">
      <h2 class="update-date">
        <span>November 5, 2026</span>
        <span class="sub-app-badge badge-transcriber">
          <i class="fa-solid fa-microphone"></i> Transcriber
        </span>
      </h2>
      <ul class="update-bullets">
        <li>
          <strong>Whistle Speech Recognition Model (CPU WebAssembly):</strong>
          Added native support for the ultra-compact Whistle model (<code>Cactus-Compute/whistle</code>, ~17 MB).
          Runs entirely on CPU WebAssembly with word-level timestamps and zero GPU requirements.
          Renamed "Official Whisper" to "Official Models" and added Whistle with its 7 default European languages (<code>en</code>, <code>de</code>, <code>fr</code>, <code>es</code>, <code>it</code>, <code>nl</code>, <code>pl</code>) plus Auto-detect.
          Also added support to load local <code>.cact</code> container files in the Local Folder tab and Hugging Face Hub.
        </li>
        <li>
          <strong>ELAN Hierarchy (Symbolic Subdivision &amp; Association):</strong>
          Added full support for ELAN linguistic stereotypes (<em>Symbolic Subdivision</em> and <em>Symbolic Association</em>).
          Importing an ELAN (<code>.eaf</code>) file now preserves tier hierarchies and allows mapping parent tiers to speakers and dependent tiers to sub-tiers.
          Exporting automatically reconstructs valid parent-child tier structures with full round-trip fidelity.
        </li>
        <li>
          <strong>Validation Issues Summary &amp; Review:</strong>
          Added a summary counter and quick-review tools for transcription validation issues.
          Users can now filter the segment list to display only segments with validation errors, and jump between issues with dedicated previous/next navigation buttons.
        </li>
        <li>
          <strong>Undo/Redo &amp; Large Project Performance:</strong>
          Optimized the history snapshot engine for large recordings with numerous segments.
          Replaced full JSON serialization with lightweight structural cloning and equality checks, eliminating UI latency and capping history memory usage.
        </li>
      </ul>
    </section>

    <!-- October 28, 2026 -->
    <section class="update-section">
      <h2 class="update-date">
        <span>October 28, 2026</span>
        <span class="sub-app-badge badge-transcriber">
          <i class="fa-solid fa-microphone"></i> Transcriber
        </span>
      </h2>
      <ul class="update-bullets">
        <li>
          <strong>Audio Player:</strong> Rebuilt the audio player engine for higher
          precision and more accurate segment playback.
        </li>
        <li>
          <strong>Find &amp; Replace:</strong> Added support for Regular Expressions
          (Regex) and preserved whitespace characters without auto-trimming, enabling
          batch replacement of consecutive spaces.
        </li>
        <li>
          <strong>Waveform Interval Selection:</strong> Added range selection
          directly on the waveform. The selected interval can now be played
          using the new toolbar button or by pressing <kbd>Shift</kbd> +
          <kbd>Space</kbd> (matching ELAN behavior).
        </li>
        <li>
          <strong>Waveform Playback Controls:</strong> Clicking or
          right-clicking anywhere on the waveform now stops audio playback
          immediately. Pressing <kbd>Ctrl</kbd> + <kbd>Space</kbd> toggles playback
          starting directly from the red waveform cursor.
        </li>
        <li>
          <strong>Resizable Sidebar:</strong> Made the waveform sidebar resizable
          by dragging its right edge.
        </li>
        <li>
          <strong>Waveform Interface:</strong> Applied several visual and interaction
          refinements across the waveform view.
        </li>
      </ul>
    </section>

    <!-- October 24, 2026 -->
    <section class="update-section">
      <h2 class="update-date">
        <span>October 24, 2026</span>
        <span class="sub-app-badge badge-transcriber">
          <i class="fa-solid fa-microphone"></i> Transcriber
        </span>
      </h2>
      <ul class="update-bullets">
        <li>
          <strong>Validation Rules:</strong> Introduced transcription validation
          rules. Segments matching invalid patterns are now automatically tagged
          with their error category and actionable suggestions to resolve them.
        </li>
        <li>
          <strong>Project Settings:</strong> Reorganized the project settings interface
          for easier navigation and cleaner configuration.
        </li>
      </ul>
    </section>

    <!-- October 21, 2026 -->
    <section class="update-section">
      <h2 class="update-date">
        <span>October 21, 2026</span>
        <span class="sub-app-badge badge-transcriber">
          <i class="fa-solid fa-microphone"></i> Transcriber
        </span>
      </h2>
      <ul class="update-bullets">
        <li>
          <strong>Navigation Header:</strong> Redesigned the application header for
          a cleaner, more organized layout.
        </li>
        <li>
          <strong>ELAN Import:</strong> Added the ability to import ELAN (<code
            >.eaf</code
          >) files directly into an existing project.
        </li>
        <li>
          <strong>Automation Tools:</strong> Automation utilities now open in a dedicated
          slide-out sidebar panel.
        </li>
        <li>
          <strong>Speaker Diarization:</strong> Improved speaker diarization accuracy,
          including detection of overlapping speech.
        </li>
        <li>
          <strong>Speech Recognition:</strong> Added custom time range selection
          to the speech recognition panel.
        </li>
        <li>
          <strong>Project Export:</strong> Exports now prompt you to choose a destination
          folder instead of automatically downloading to the default Downloads directory.
        </li>
        <li>
          <strong>Waveform Zoom:</strong> Added horizontal zoom controls (equivalent
          to ELAN's vertical amplitude zoom).
        </li>
        <li>
          <strong>Find &amp; Replace:</strong> Introduced the Find &amp; Replace
          panel for quick text corrections across segments.
        </li>
        <li>
          <strong>Context Menu:</strong> Improved the "Add segment here" action in
          the waveform context menu.
        </li>
        <li>
          <strong>Bug Fix:</strong> Fixed an issue with the "Merge with next" segment
          function (special thanks to Glitch for reporting).
        </li>
      </ul>
    </section>
  </div>
</div>

<style>
  .page-whats-new {
    max-width: 900px;
    margin: 0 auto;
    padding: 36px 20px 80px;
    width: 100%;
    color: var(--text-base, #334155);
  }

  .whats-new-header {
    display: flex;
    align-items: center;
    gap: 18px;
    padding-bottom: 24px;
    margin-bottom: 36px;
    border-bottom: 1px solid var(--border-color, #e2e8f0);
  }

  .header-icon-wrap {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 52px;
    height: 52px;
    border-radius: 12px;
    background: rgba(59, 130, 246, 0.12);
    color: var(--primary, #3b82f6);
    font-size: 1.5rem;
    flex-shrink: 0;
  }

  .header-text-wrap {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .page-title {
    font-size: 1.85rem;
    font-weight: 700;
    color: var(--text-heading, #0f172a);
    margin: 0;
    line-height: 1.2;
  }

  .page-subtitle {
    font-size: 1rem;
    color: var(--text-muted, #64748b);
    margin: 0;
  }

  .refresh-notice {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 12px 16px;
    margin-bottom: 28px;
    border-radius: 10px;
    background: rgba(59, 130, 246, 0.08);
    border: 1px solid rgba(59, 130, 246, 0.25);
    color: var(--text-base, #334155);
    font-size: 0.92rem;
    line-height: 1.5;
  }

  .refresh-notice i {
    color: var(--primary, #3b82f6);
    font-size: 1rem;
    flex-shrink: 0;
  }

  .updates-list {
    display: flex;
    flex-direction: column;
    gap: 40px;
  }

  .update-section {
    background: var(--bg-card, #ffffff);
    border: 1px solid var(--border-color, #e2e8f0);
    border-radius: 12px;
    padding: 24px 28px;
    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.04);
  }

  .update-date {
    font-size: 1.3rem;
    font-weight: 600;
    color: var(--text-heading, #0f172a);
    margin: 0 0 18px 0;
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 12px;
    padding-bottom: 12px;
    border-bottom: 1px solid var(--border-color, #f1f5f9);
  }

  .sub-app-badge {
    font-size: 0.78rem;
    font-weight: 600;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 10px;
    border-radius: 9999px;
    background: rgba(59, 130, 246, 0.1);
    color: var(--primary, #3b82f6);
    border: 1px solid rgba(59, 130, 246, 0.25);
    line-height: 1.3;
  }

  :global(.sub-app-badge.badge-dataset) {
    background: rgba(16, 185, 129, 0.1);
    color: #10b981;
    border-color: rgba(16, 185, 129, 0.25);
  }

  .update-date::before {
    content: '';
    display: inline-block;
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background-color: var(--primary, #3b82f6);
  }

  .update-bullets {
    margin: 0;
    padding-left: 20px;
    display: flex;
    flex-direction: column;
    gap: 14px;
    line-height: 1.6;
    font-size: 0.96rem;
  }

  .update-bullets li {
    color: var(--text-base, #334155);
  }

  .update-bullets li strong {
    color: var(--text-heading, #0f172a);
  }

  /* Keyboard shortcut tags */
  kbd {
    display: inline-block;
    padding: 2px 6px;
    font-family: inherit;
    font-size: 0.8rem;
    font-weight: 600;
    line-height: 1;
    color: var(--text-heading, #1e293b);
    background-color: var(--bg-hover, #f1f5f9);
    border: 1px solid var(--border-color, #cbd5e1);
    border-radius: 4px;
    box-shadow: 0 1px 1px rgba(0, 0, 0, 0.08);
  }

  /* Optional screenshot styling */
  :global(.update-screenshot) {
    margin: 14px 0 8px 0;
    border: 1px solid var(--border-color, #e2e8f0);
    border-radius: 8px;
    overflow: hidden;
    background: var(--bg-card, #ffffff);
    box-shadow: 0 3px 10px rgba(0, 0, 0, 0.05);
    max-width: 680px;
  }

  :global(.update-screenshot img) {
    display: block;
    width: 100%;
    height: auto;
  }

  :global(.update-screenshot figcaption) {
    font-size: 0.82rem;
    color: var(--text-muted, #64748b);
    padding: 8px 12px;
    background: var(--bg-hover, #f8fafc);
    border-top: 1px solid var(--border-color, #e2e8f0);
  }

  /* Dark Theme */
  :global([data-theme='dark']) .refresh-notice {
    background: rgba(59, 130, 246, 0.14);
    border-color: rgba(59, 130, 246, 0.32);
    color: #e2e8f0;
  }

  :global([data-theme='dark']) .refresh-notice i {
    color: #60a5fa;
  }

  :global([data-theme='dark']) .update-section {
    background: #1e293b;
    border-color: #334155;
    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.2);
  }

  :global([data-theme='dark']) .page-title,
  :global([data-theme='dark']) .update-date,
  :global([data-theme='dark']) .update-bullets li strong {
    color: #f8fafc;
  }

  :global([data-theme='dark']) .update-date {
    border-bottom-color: #334155;
  }

  :global([data-theme='dark']) .sub-app-badge {
    background: rgba(59, 130, 246, 0.18);
    color: #60a5fa;
    border-color: rgba(59, 130, 246, 0.35);
  }

  :global([data-theme='dark']) :global(.sub-app-badge.badge-dataset) {
    background: rgba(16, 185, 129, 0.18);
    color: #34d399;
    border-color: rgba(16, 185, 129, 0.35);
  }

  :global([data-theme='dark']) .update-bullets li {
    color: #cbd5e1;
  }

  :global([data-theme='dark']) kbd {
    background-color: #334155;
    color: #f1f5f9;
    border-color: #475569;
  }

  :global([data-theme='dark']) :global(.update-screenshot) {
    border-color: #334155;
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.3);
  }

  :global([data-theme='dark']) :global(.update-screenshot figcaption) {
    background: #0f172a;
    border-color: #334155;
    color: #94a3b8;
  }

  @media (max-width: 768px) {
    .page-whats-new {
      padding: 20px 14px 60px;
    }

    .update-section {
      padding: 18px 16px;
    }

    .whats-new-header {
      gap: 14px;
      margin-bottom: 24px;
    }

    .header-icon-wrap {
      width: 44px;
      height: 44px;
      font-size: 1.25rem;
    }

    .page-title {
      font-size: 1.5rem;
    }
  }
</style>
