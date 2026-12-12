// Classic content script: startup and one batched DOM observer for the
// isolated-world features. Page cleanup itself is CSS (layout.css), so each
// batch only does cheap, targeted work.
let domObserver = null;
let hasInvalidatedContext = false;
let mutationFrameId = null;
let _mutationPending = false;
let _mutationSidebarHint = false;
let _mutationChipHint = false;
let _commentsFixApplied = false;

function isExtensionContextValid() {
  try {
    return Boolean(chrome.runtime?.id);
  } catch {
    return false;
  }
}

function collectMatches(root, selector) {
  const matches = new Set();
  const scope = root ?? document;
  if (scope?.matches?.(selector)) {
    matches.add(scope);
  }
  scope?.querySelectorAll?.(selector)?.forEach((node) => {
    if (node) matches.add(node);
  });
  return Array.from(matches);
}

function scrubPlayerAds() {
  PlaybackSafety.check();
  if (!PlaybackSafety.isEnabled()) return;
  const player = document.getElementById("movie_player");
  if (!player?.classList.contains("ad-showing")) return;
  const skipButton = player.querySelector(
    ".ytp-ad-skip-button, .ytp-ad-skip-button-modern, .ytp-skip-ad-button"
  );
  if (
    skipButton &&
    !skipButton.disabled &&
    skipButton.getAttribute("aria-disabled") !== "true" &&
    skipButton.getClientRects().length
  )
    skipButton.click();
  // Let YouTube own time, ad state and playback transitions, including live video.
}

/**
 * Ensures the comments section below the player is visible on watch pages.
 * Runs once per navigation to avoid layout work on every mutation.
 */
function ensureCommentsVisible() {
  if (!isWatchPage()) {
    _commentsFixApplied = false;
    return;
  }
  if (_commentsFixApplied) {
    return;
  }
  let found = false;
  for (const selector of [
    "ytd-comments#comments",
    "ytd-comments.ytd-watch-flexy",
    "#comments.ytd-watch-flexy"
  ]) {
    const element = document.querySelector(selector);
    if (element) {
      element.removeAttribute("hidden");
      element.removeAttribute("collapsed");
      found = true;
    }
  }
  document
    .querySelectorAll("ytd-comments ytd-item-section-renderer")
    .forEach((section) => section.removeAttribute("hidden"));
  if (found) {
    _commentsFixApplied = true;
  }
}

function teardownOnInvalidation() {
  if (hasInvalidatedContext) {
    return;
  }
  hasInvalidatedContext = true;
  try {
    BrowserFeatures.stop();
  } catch {
    // The extension context is already gone.
  }
  if (domObserver) {
    domObserver.disconnect();
    domObserver = null;
  }
  if (mutationFrameId) {
    cancelAnimationFrame(mutationFrameId);
    mutationFrameId = null;
  }
  cancelSidebarWork();
}

function initMutationObserver() {
  domObserver = new MutationObserver((mutations) => {
    // Collect hints from mutations without doing heavy work.
    for (const mutation of mutations) {
      if (mutation.type !== "childList") continue;
      const target = mutation.target;
      if (!(target instanceof Element)) continue;
      if (target.closest("#secondary")) {
        _mutationSidebarHint = true;
      }
      if (
        target.closest(
          "yt-related-chip-cloud-renderer, ytd-related-chip-cloud-renderer"
        )
      ) {
        _mutationChipHint = true;
      }
    }
    if (!_mutationPending) {
      _mutationPending = true;
      mutationFrameId = requestAnimationFrame(processMutationBatch);
    }
  });
  domObserver.observe(document.documentElement, {
    childList: true,
    subtree: true
  });
}

function processMutationBatch() {
  mutationFrameId = null;
  _mutationPending = false;
  if (hasInvalidatedContext) return;
  if (!isExtensionContextValid()) {
    // The extension was reloaded or removed; this copy can no longer use chrome.*.
    teardownOnInvalidation();
    return;
  }
  scrubPlayerAds();
  ensureSuperVolumeControls();
  ensurePlayerButtons();
  if (isWatchPage()) {
    ensureCommentsVisible();
  }
  if (_mutationSidebarHint) {
    _mutationSidebarHint = false;
    if (isWatchPage()) scheduleSidebarCurate();
  }
  if (_mutationChipHint) {
    _mutationChipHint = false;
    scheduleChipSelection();
  }
}

function bootstrap() {
  BrowserFeatures.start();
  loadLoopPreference();
  loadDolbyAtmosPreference();
  bindSidebarCurator();
  processMutationBatch();
  initMutationObserver();
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", bootstrap);
} else {
  bootstrap();
}
