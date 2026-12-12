// ISOLATED world, document_start. Mirrors saved feature toggles as root classes
// so CSS-only features (layout.css, browserFeatures.css) apply before YouTube
// renders, and gives the other content scripts one early copy of the settings.
const PageSettings = (() => {
  "use strict";
  const CLASSES = Object.freeze({
    audioOnly: "iptube-audio-only",
    hideLogo: "iptube-hide-logo",
    reduceMotion: "iptube-reduce-motion",
    volumeBoost: "iptube-volume-boost",
    playerButtons: "iptube-player-buttons",
    hideShorts: "iptube-hide-shorts",
    hideEndScreens: "iptube-hide-end-screens",
    commentsBelowVideo: "iptube-comments-below",
    fourColumnGrid: "iptube-four-columns",
    smartSidebar: "iptube-smart-sidebar"
  });
  let settings = FeatureSettings.normalize();
  let loaded = false;
  let revision = 0;

  function publish() {
    const root = document.documentElement;
    if (!root || !loaded) return;
    for (const [key, name] of Object.entries(CLASSES))
      root.classList.toggle(name, settings[key] === true);
  }
  function apply(value) {
    settings = FeatureSettings.normalize(value);
    loaded = true;
    publish();
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes[FeatureSettings.STORAGE_KEY]) {
      revision++;
      apply(changes[FeatureSettings.STORAGE_KEY].newValue);
    }
  });
  const initialRevision = revision;
  FeatureSettings.load()
    .then((value) => {
      if (revision === initialRevision) apply(value);
    })
    .catch(() => apply(undefined));
  // documentElement can be absent at document_start.
  if (!document.documentElement) {
    const observer = new MutationObserver(() => {
      if (document.documentElement) {
        publish();
        observer.disconnect();
      }
    });
    observer.observe(document, { childList: true });
  }

  return Object.freeze({
    CLASSES,
    get: () => settings,
    isLoaded: () => loaded
  });
})();
