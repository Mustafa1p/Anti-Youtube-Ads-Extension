// Classic content script: shares the isolated-world scope with contentScript.js.
// Volume boost (0-500%), loop button and spatial-audio button for the desktop player.
//
// Audio model: the user hears video.volume x boost gain. Up to 100% only
// video.volume changes (gain stays 1); above 100% video.volume stays at 1 and
// the gain supplies the boost. The Web Audio graph is created only when it is
// needed (boost above 100% or spatial audio on) and only while its context is
// running, because a media element routed into a suspended context is silent.
let superVolumePercent = SUPER_VOLUME_DEFAULT;
let superVolumePreferenceLoaded = false;
let superVolumeLoadStarted = false;
let superVolumeAudioCtx = null;
let superVolumeGainNode = null;
let superVolumeSourceMap = new WeakMap();
let superVolumeHotkeysBound = false;
let volumePanelOwned = false;
let sliderDragActive = false;
let audioUnlockBound = false;
const volumeListenerVideos = new WeakSet();
let videoLoopEnabled = VIDEO_LOOP_DEFAULT;
let loopPreferenceLoaded = false;
let loopAppliedKey = null;
let dolbyAtmosEnabled = false;
let spatialChain = null;
const DOLBY_ATMOS_STORAGE_KEY = "ctf-dolby-atmos-enabled";

function mediaSetting(key) {
  try {
    return PageSettings.get()[key] === true;
  } catch {
    return FeatureSettings.DEFAULTS[key] === true;
  }
}

function getMainVideo() {
  return document.querySelector("#movie_player video.html5-main-video");
}

// ==================== VOLUME PREFERENCE ====================

function clampSuperVolume(value) {
  if (!Number.isFinite(value)) {
    return SUPER_VOLUME_DEFAULT;
  }
  return Math.max(SUPER_VOLUME_MIN, Math.min(SUPER_VOLUME_MAX, value));
}

function readLegacyVolumePreference() {
  // Versions before 2.5 kept the value in YouTube's own localStorage.
  try {
    const raw = localStorage.getItem(SUPER_VOLUME_LEGACY_KEY);
    if (raw === null) return null;
    localStorage.removeItem(SUPER_VOLUME_LEGACY_KEY);
    const value = Number(raw);
    return raw !== "" && Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

function ensureSuperVolumePreferenceLoaded() {
  if (superVolumeLoadStarted) {
    return;
  }
  superVolumeLoadStarted = true;
  chrome.storage.local
    .get([SUPER_VOLUME_STORAGE_KEY])
    .then((result) => {
      // A change made before the read finished wins over the stored value.
      if (superVolumePreferenceLoaded) return;
      let value = Number(result[SUPER_VOLUME_STORAGE_KEY]);
      if (result[SUPER_VOLUME_STORAGE_KEY] === undefined) {
        const legacy = readLegacyVolumePreference();
        if (legacy !== null) {
          value = legacy;
          persistSuperVolumePreference(clampSuperVolume(legacy));
        }
      }
      if (Number.isFinite(value) && value > 0) {
        superVolumePercent = clampSuperVolume(value);
      }
      superVolumePreferenceLoaded = true;
      applyCurrentVolume();
      syncVolumeUi();
    })
    .catch((error) => {
      console.debug("[IPTUBE] volume preference unavailable", error);
      superVolumePreferenceLoaded = true;
    });
}

function persistSuperVolumePreference(value) {
  chrome.storage.local
    .set({ [SUPER_VOLUME_STORAGE_KEY]: value })
    .catch((error) =>
      console.debug("[IPTUBE] volume preference save failed", error)
    );
}

// ==================== AUDIO GRAPH ====================

function audioGraphNeeded() {
  return (
    (mediaSetting("volumeBoost") && superVolumePercent > 100) ||
    dolbyAtmosEnabled
  );
}

function bindAudioUnlock() {
  if (audioUnlockBound) return;
  audioUnlockBound = true;
  const unlock = () => resumeSuperVolumeContext();
  window.addEventListener("pointerdown", unlock, true);
  window.addEventListener("keydown", unlock, true);
}

function resumeSuperVolumeContext() {
  if (superVolumeAudioCtx && superVolumeAudioCtx.state === "suspended") {
    superVolumeAudioCtx
      .resume()
      .then(() => applyCurrentVolume())
      .catch(() => {});
  }
}

function createAudioContext() {
  if (superVolumeAudioCtx) return superVolumeAudioCtx;
  const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextCtor) return null;
  try {
    superVolumeAudioCtx = new AudioContextCtor();
  } catch (error) {
    console.debug("[IPTUBE] audio context unavailable", error);
    return null;
  }
  superVolumeGainNode = superVolumeAudioCtx.createGain();
  superVolumeGainNode.connect(superVolumeAudioCtx.destination);
  superVolumeAudioCtx.addEventListener?.("statechange", () =>
    applyCurrentVolume()
  );
  bindAudioUnlock();
  return superVolumeAudioCtx;
}

// Returns true when the video is routed through the audio graph.
function ensureAudioGraph(video) {
  if (superVolumeSourceMap.has(video)) {
    return true;
  }
  if (!audioGraphNeeded() || !createAudioContext()) {
    return false;
  }
  if (superVolumeAudioCtx.state !== "running") {
    // Keep native playback audible until a user gesture starts the context
    // (bindAudioUnlock); its statechange listener then wires the graph.
    return false;
  }
  try {
    const source = superVolumeAudioCtx.createMediaElementSource(video);
    superVolumeSourceMap.set(video, source);
    routeAudio(video);
    return true;
  } catch (error) {
    console.debug("[IPTUBE] unable to wire audio graph", error);
    return false;
  }
}

// Spatial chain: Bass -> Treble -> (90% dry + 10% short reverb) -> boost gain.
// Built once; toggling only changes where the media source connects.
function getSpatialChain() {
  if (spatialChain) return spatialChain;
  const ctx = superVolumeAudioCtx;
  const bass = ctx.createBiquadFilter();
  bass.type = "lowshelf";
  bass.frequency.value = 150;
  bass.gain.value = 4;
  const treble = ctx.createBiquadFilter();
  treble.type = "highshelf";
  treble.frequency.value = 3000;
  treble.gain.value = 2;
  const reverb = ctx.createConvolver();
  const length = Math.floor(ctx.sampleRate * 0.15);
  const impulse = ctx.createBuffer(2, length, ctx.sampleRate);
  for (let channel = 0; channel < 2; channel++) {
    const data = impulse.getChannelData(channel);
    for (let i = 0; i < length; i++) {
      const decay = Math.exp((-i / ctx.sampleRate) * 20);
      const smoothNoise =
        Math.sin(i * 0.05 + channel) * Math.cos(i * 0.03) * 0.5;
      data[i] = smoothNoise * decay * 0.08;
    }
  }
  reverb.buffer = impulse;
  const dry = ctx.createGain();
  dry.gain.value = 0.9;
  const wet = ctx.createGain();
  wet.gain.value = 0.1;
  bass.connect(treble);
  treble.connect(dry);
  treble.connect(reverb);
  reverb.connect(wet);
  dry.connect(superVolumeGainNode);
  wet.connect(superVolumeGainNode);
  spatialChain = { input: bass };
  return spatialChain;
}

function routeAudio(video) {
  const source = superVolumeSourceMap.get(video);
  if (!source) return;
  source.disconnect();
  source.connect(
    dolbyAtmosEnabled ? getSpatialChain().input : superVolumeGainNode
  );
}

// ==================== APPLY VOLUME ====================

function applyCurrentVolume() {
  const video = getMainVideo();
  if (!video) {
    return;
  }
  const boost = mediaSetting("volumeBoost");
  if (boost && !volumeListenerVideos.has(video)) {
    volumeListenerVideos.add(video);
    video.addEventListener("volumechange", handleNativeVolumeChange, true);
  }
  ensureAudioGraph(video);
  if (superVolumeGainNode) {
    superVolumeGainNode.gain.value = boost
      ? Math.max(1, superVolumePercent / 100)
      : 1;
  }
  if (!boost || !superVolumePreferenceLoaded) {
    return;
  }
  const target = Math.min(superVolumePercent / 100, 1);
  try {
    if (Math.abs(video.volume - target) > 0.0005) video.volume = target;
    video.dataset.ctfSuperVolumePercent = String(superVolumePercent);
  } catch (error) {
    console.debug("[IPTUBE] failed to set volume", error);
  }
}

function handleNativeVolumeChange(event) {
  // The extension owns the level while the boost is on; mute stays YouTube's.
  if (!mediaSetting("volumeBoost") || event.currentTarget?.muted) {
    return;
  }
  applyCurrentVolume();
  syncVolumeUi();
}

function setSuperVolumePercent(value, options = {}) {
  ensureSuperVolumePreferenceLoaded();
  superVolumePreferenceLoaded = true;
  const clamped = clampSuperVolume(value);
  if (clamped === superVolumePercent && !options.force) {
    if (!options.skipUi) {
      syncVolumeUi();
    }
    return;
  }
  superVolumePercent = clamped;
  if (!options.skipPersist) {
    persistSuperVolumePreference(clamped);
  }
  applyCurrentVolume();
  if (!options.skipUi) {
    syncVolumeUi();
  }
}

function ensureSuperVolumeControls(root = document) {
  ensureSuperVolumePreferenceLoaded();
  if (!mediaSetting("volumeBoost")) {
    releaseVolumePanel();
    applyCurrentVolume();
    return;
  }
  enhanceVolumePanel(root);
  ensureVolumeHotkeys();
  applyCurrentVolume();
  syncVolumeUi();
}

// ==================== VOLUME SLIDER UI ====================

function syncVolumeUi() {
  if (!mediaSetting("volumeBoost")) {
    return;
  }
  const panel = document.querySelector(".ytp-volume-panel");
  if (!panel) {
    return;
  }
  const rounded = Math.round(superVolumePercent);
  panel.setAttribute("aria-valuemin", String(SUPER_VOLUME_MIN));
  panel.setAttribute("aria-valuemax", String(SUPER_VOLUME_MAX));
  panel.setAttribute("aria-valuenow", String(rounded));
  panel.setAttribute("aria-valuetext", `${rounded}% volume`);
  panel.setAttribute("data-tooltip-title", `Volume (0-${SUPER_VOLUME_MAX}%)`);

  const slider = panel.querySelector(".ytp-volume-slider");
  if (!slider) {
    return;
  }
  const ratio = superVolumePercent / SUPER_VOLUME_MAX;
  slider.dataset.ctfVolume = String(rounded);
  slider.style.setProperty("--ctf-volume-ratio", ratio.toFixed(4));
}

function enhanceVolumePanel(root = document) {
  collectMatches(root, ".ytp-volume-panel").forEach((panel) => {
    if (!panel.dataset.ctfVolumePanel) {
      panel.dataset.ctfVolumePanel = "true";
      panel.addEventListener("keydown", handlePanelKeyDown, true);
    }
    const slider = panel.querySelector(".ytp-volume-slider");
    if (slider) {
      prepareVolumeSlider(slider);
    }
    volumePanelOwned = true;
  });
}

function releaseVolumePanel() {
  if (!volumePanelOwned) {
    return;
  }
  volumePanelOwned = false;
  document.querySelectorAll("[data-ctf-volume-panel]").forEach((panel) => {
    delete panel.dataset.ctfVolumePanel;
    panel.removeEventListener("keydown", handlePanelKeyDown, true);
  });
  document.querySelectorAll(".ctf-volume-boost-slider").forEach((slider) => {
    slider.classList.remove("ctf-volume-boost-slider");
    delete slider.dataset.ctfVolumeSlider;
    delete slider.dataset.ctfVolume;
    slider.style.removeProperty("--ctf-volume-ratio");
    slider.removeEventListener("pointerdown", handleSliderPointerDown, true);
    slider.removeEventListener("wheel", handleSliderWheel, true);
  });
}

function prepareVolumeSlider(slider) {
  if (slider.dataset.ctfVolumeSlider === "true") {
    return;
  }
  slider.dataset.ctfVolumeSlider = "true";
  slider.classList.add("ctf-volume-boost-slider");
  slider.addEventListener("pointerdown", handleSliderPointerDown, true);
  slider.addEventListener("wheel", handleSliderWheel, {
    passive: false,
    capture: true
  });
}

function handleSliderPointerDown(event) {
  if (
    event.button !== 0 &&
    event.pointerType !== "touch" &&
    event.pointerType !== "pen"
  ) {
    return;
  }
  event.preventDefault();
  event.stopImmediatePropagation();
  const slider = event.currentTarget;
  sliderDragActive = true;
  slider.setPointerCapture?.(event.pointerId);
  slider.dataset.ctfPointerId = String(event.pointerId);
  slider.addEventListener("pointermove", handleSliderPointerMove, true);
  slider.addEventListener("pointerup", handleSliderPointerUp, true);
  slider.addEventListener("pointercancel", handleSliderPointerUp, true);
  updateVolumeFromPointer(slider, event, { skipPersist: true });
}

function handleSliderPointerMove(event) {
  if (!sliderDragActive) {
    return;
  }
  event.preventDefault();
  event.stopImmediatePropagation();
  updateVolumeFromPointer(event.currentTarget, event, { skipPersist: true });
}

function handleSliderPointerUp(event) {
  if (!sliderDragActive) {
    return;
  }
  sliderDragActive = false;
  event.preventDefault();
  event.stopImmediatePropagation();
  const slider = event.currentTarget;
  const pointerId = slider.dataset.ctfPointerId;
  if (pointerId) {
    slider.releasePointerCapture?.(Number(pointerId));
    delete slider.dataset.ctfPointerId;
  }
  slider.removeEventListener("pointermove", handleSliderPointerMove, true);
  slider.removeEventListener("pointerup", handleSliderPointerUp, true);
  slider.removeEventListener("pointercancel", handleSliderPointerUp, true);
  updateVolumeFromPointer(slider, event);
}

function updateVolumeFromPointer(slider, event, options = {}) {
  const rect = slider.getBoundingClientRect();
  if (!rect.width) {
    return;
  }
  const ratio = (event.clientX - rect.left) / rect.width;
  const boundedRatio = Math.max(0, Math.min(1, ratio));
  resumeSuperVolumeContext();
  setSuperVolumePercent(boundedRatio * SUPER_VOLUME_MAX, {
    skipPersist: options.skipPersist
  });
}

function handleSliderWheel(event) {
  event.preventDefault();
  event.stopImmediatePropagation();
  if (!event.deltaY) {
    return;
  }
  const step = event.shiftKey ? SUPER_VOLUME_FAST_STEP : SUPER_VOLUME_STEP;
  const delta = event.deltaY < 0 ? step : -step;
  resumeSuperVolumeContext();
  setSuperVolumePercent(superVolumePercent + delta);
}

function handlePanelKeyDown(event) {
  const actionableKeys = new Set([
    "ArrowUp",
    "ArrowDown",
    "Home",
    "End",
    "PageUp",
    "PageDown"
  ]);
  if (!actionableKeys.has(event.key)) {
    return;
  }
  event.preventDefault();
  event.stopImmediatePropagation();
  resumeSuperVolumeContext();
  const baseStep = event.shiftKey ? SUPER_VOLUME_FAST_STEP : SUPER_VOLUME_STEP;
  switch (event.key) {
    case "ArrowUp":
    case "PageUp":
      setSuperVolumePercent(superVolumePercent + baseStep);
      break;
    case "ArrowDown":
    case "PageDown":
      setSuperVolumePercent(superVolumePercent - baseStep);
      break;
    case "Home":
      setSuperVolumePercent(SUPER_VOLUME_MIN);
      break;
    case "End":
      setSuperVolumePercent(SUPER_VOLUME_MAX);
      break;
    default:
      break;
  }
}

// ==================== KEYBOARD ====================

function ensureVolumeHotkeys() {
  if (superVolumeHotkeysBound) {
    return;
  }
  window.addEventListener("keydown", handleGlobalVolumeKeys, true);
  superVolumeHotkeysBound = true;
}

// Arrow keys change volume only when the player has focus (or is fullscreen),
// matching YouTube. Everywhere else they keep scrolling the page.
function isPlayerKeyTarget(target) {
  const player = document.getElementById("movie_player");
  if (!player) {
    return false;
  }
  if (
    target &&
    typeof player.contains === "function" &&
    player.contains(target)
  )
    return true;
  const fullscreen = document.fullscreenElement;
  return Boolean(fullscreen && fullscreen.contains?.(player));
}

function handleGlobalVolumeKeys(event) {
  if (event.defaultPrevented || !mediaSetting("volumeBoost")) {
    return;
  }
  if (event.key !== "ArrowUp" && event.key !== "ArrowDown") {
    return;
  }
  if (event.altKey || event.ctrlKey || event.metaKey) {
    return;
  }
  if (shouldIgnoreKeyEvent(event) || !isPlayerKeyTarget(event.target)) {
    return;
  }
  event.preventDefault();
  event.stopImmediatePropagation();
  const step = event.shiftKey ? SUPER_VOLUME_FAST_STEP : SUPER_VOLUME_STEP;
  const delta = event.key === "ArrowUp" ? step : -step;
  resumeSuperVolumeContext();
  setSuperVolumePercent(superVolumePercent + delta);
}

function shouldIgnoreKeyEvent(event) {
  const target = event.target;
  if (!target) {
    return false;
  }
  if (target.isContentEditable) {
    return true;
  }
  const tagName = target.tagName;
  return tagName === "INPUT" || tagName === "TEXTAREA" || tagName === "SELECT";
}

// ==================== LOOP ====================

async function loadLoopPreference() {
  try {
    const result = await chrome.storage.local.get([VIDEO_LOOP_STORAGE_KEY]);
    videoLoopEnabled = result[VIDEO_LOOP_STORAGE_KEY] === true;
  } catch (error) {
    console.debug("[IPTUBE] failed to load loop preference", error);
    videoLoopEnabled = VIDEO_LOOP_DEFAULT;
  }
  loopPreferenceLoaded = true;
  applyLoopPreferenceOnce();
  updateLoopButtonState();
}

function persistLoopPreference(enabled) {
  chrome.storage.local
    .set({ [VIDEO_LOOP_STORAGE_KEY]: enabled })
    .catch((error) =>
      console.debug("[IPTUBE] failed to persist loop preference", error)
    );
}

// Apply the saved preference once per loaded video. YouTube's own Loop
// (right-click menu) changes video.loop afterwards and is left alone.
function applyLoopPreferenceOnce() {
  const video = getMainVideo();
  if (!video || !loopPreferenceLoaded) {
    return;
  }
  const videoId = new URLSearchParams(location.search).get("v") || "";
  const key = `${videoId}|${video.currentSrc || ""}`;
  if (loopAppliedKey === key) {
    return;
  }
  loopAppliedKey = key;
  video.loop = videoLoopEnabled;
}

function toggleVideoLoop() {
  const video = getMainVideo();
  videoLoopEnabled = !(video ? video.loop : videoLoopEnabled);
  persistLoopPreference(videoLoopEnabled);
  if (video) {
    video.loop = videoLoopEnabled;
  }
  updateLoopButtonState();
}

function updateLoopButtonState() {
  const loopButton = document.querySelector(".ytp-loop-button");
  if (!loopButton) {
    return;
  }
  const video = getMainVideo();
  const on = video ? video.loop : videoLoopEnabled;
  loopButton.classList.toggle("ytp-loop-enabled", on);
  loopButton.setAttribute("aria-pressed", String(on));
  loopButton.setAttribute("title", on ? "Loop is on" : "Loop is off");
}

// ==================== PLAYER BUTTONS ====================

function getRightControls() {
  return document.querySelector(
    ".ytp-right-controls-left, .ytp-right-controls"
  );
}

function insertPlayerButton(container, button, afterSelector) {
  const anchor = container.querySelector(afterSelector);
  if (anchor && anchor.parentElement === container) {
    container.insertBefore(button, anchor.nextSibling);
    return;
  }
  const settingsButton = container.querySelector(".ytp-settings-button");
  if (settingsButton && settingsButton.parentElement === container) {
    container.insertBefore(button, settingsButton);
  } else {
    container.appendChild(button);
  }
}

function createLoopButton(container) {
  const loopButton = document.createElement("button");
  loopButton.className = "ytp-loop-button ytp-button";
  loopButton.setAttribute("aria-label", "Loop");
  loopButton.setAttribute("data-priority", "6");
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("height", "100%");
  svg.setAttribute("viewBox", "0 0 36 36");
  svg.setAttribute("width", "100%");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute(
    "d",
    "M7 7h10v3l4-4-4-4v3H5v6h2V7zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2v4z"
  );
  path.setAttribute("fill", "#fff");
  path.setAttribute("transform", "translate(6 6)");
  svg.appendChild(path);
  loopButton.appendChild(svg);
  loopButton.addEventListener("click", toggleVideoLoop);
  insertPlayerButton(container, loopButton, ".ytp-subtitles-button");
}

function createSpatialButton(container) {
  const dolbyButton = document.createElement("button");
  dolbyButton.className = "ytp-dolby-atmos-button ytp-button";
  dolbyButton.setAttribute("aria-label", "Spatial audio");
  dolbyButton.setAttribute("data-priority", "7");
  const img = document.createElement("img");
  img.src = chrome.runtime.getURL("spatial-audio.svg");
  img.alt = "";
  dolbyButton.appendChild(img);
  dolbyButton.addEventListener("click", toggleDolbyAtmos);
  insertPlayerButton(container, dolbyButton, ".ytp-loop-button");
}

function removePlayerButtons() {
  document
    .querySelectorAll(".ytp-loop-button, .ytp-dolby-atmos-button")
    .forEach((button) => button.remove());
}

function ensurePlayerButtons() {
  applyLoopPreferenceOnce();
  if (!mediaSetting("playerButtons")) {
    removePlayerButtons();
    return;
  }
  const container = getRightControls();
  if (!container) {
    return;
  }
  // YouTube can rebuild its controls at any time, so check the DOM, not a flag.
  if (!document.querySelector(".ytp-loop-button")) {
    createLoopButton(container);
  }
  if (!document.querySelector(".ytp-dolby-atmos-button")) {
    createSpatialButton(container);
  }
  updateLoopButtonState();
  updateDolbyAtmosButtonState();
}

// ==================== SPATIAL AUDIO ====================

async function loadDolbyAtmosPreference() {
  try {
    const result = await chrome.storage.local.get([DOLBY_ATMOS_STORAGE_KEY]);
    dolbyAtmosEnabled = result[DOLBY_ATMOS_STORAGE_KEY] === true;
  } catch (error) {
    console.debug("[IPTUBE] failed to load spatial audio preference", error);
    dolbyAtmosEnabled = false;
  }
  applySpatialRouting();
  updateDolbyAtmosButtonState();
}

function persistDolbyAtmosPreference(enabled) {
  chrome.storage.local
    .set({ [DOLBY_ATMOS_STORAGE_KEY]: enabled })
    .catch((error) =>
      console.debug(
        "[IPTUBE] failed to persist spatial audio preference",
        error
      )
    );
}

function applySpatialRouting() {
  const video = getMainVideo();
  if (!video) {
    return;
  }
  if (superVolumeSourceMap.has(video)) {
    routeAudio(video);
  } else {
    applyCurrentVolume();
  }
}

function toggleDolbyAtmos() {
  dolbyAtmosEnabled = !dolbyAtmosEnabled;
  persistDolbyAtmosPreference(dolbyAtmosEnabled);
  // The click is a user gesture, so a suspended context can start now.
  resumeSuperVolumeContext();
  applySpatialRouting();
  updateDolbyAtmosButtonState();
}

function updateDolbyAtmosButtonState() {
  const dolbyButton = document.querySelector(".ytp-dolby-atmos-button");
  if (!dolbyButton) {
    return;
  }
  dolbyButton.classList.toggle("ytp-dolby-enabled", dolbyAtmosEnabled);
  dolbyButton.setAttribute("aria-pressed", String(dolbyAtmosEnabled));
  dolbyButton.setAttribute(
    "title",
    dolbyAtmosEnabled ? "Spatial audio is on" : "Spatial audio is off"
  );
}
