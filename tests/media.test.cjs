const assert = require("node:assert/strict");
const { test } = require("node:test");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const source = (name) =>
  readFileSync(path.join(__dirname, "..", "extension", name), "utf8");
const tick = () => new Promise((resolve) => setImmediate(resolve));

// Minimal Web Audio graph: connecting the same pair twice is a no-op, as in browsers.
function createAudio(initialState) {
  const contexts = [];
  let sources = 0;
  function node(kind, gain = 1) {
    return {
      kind,
      out: new Set(),
      gain: { value: gain },
      frequency: { value: 0 },
      connect(target) {
        this.out.add(target);
        return target;
      },
      disconnect() {
        this.out.clear();
      }
    };
  }
  class AudioContext {
    constructor() {
      this.state = initialState;
      this.sampleRate = 48000;
      this.destination = node("destination");
      this.listeners = [];
      contexts.push(this);
    }
    addEventListener(type, listener) {
      if (type === "statechange") this.listeners.push(listener);
    }
    async resume() {
      this.state = "running";
      this.listeners.forEach((listener) => listener());
    }
    createGain() {
      return node("gain");
    }
    createBiquadFilter() {
      return node("filter");
    }
    createConvolver() {
      return node("convolver");
    }
    createBuffer() {
      return { getChannelData: () => new Float32Array(16) };
    }
    createMediaElementSource() {
      sources++;
      return node("source");
    }
  }
  // Sum of dry-path amplitudes (paths avoiding the reverb) from a node to the speakers.
  function dryLevel(from, context) {
    if (from === context.destination) return 1;
    if (from.kind === "convolver") return 0;
    let total = 0;
    for (const target of from.out) total += dryLevel(target, context);
    return total * (from.kind === "gain" ? from.gain.value : 1);
  }
  return { AudioContext, contexts, dryLevel, sourceCount: () => sources };
}

function mediaContext({
  settings = {},
  audioState = "running",
  stored = {}
} = {}) {
  const audio = createAudio(audioState);
  const storage = { ...stored };
  const windowListeners = {};
  const playerChild = { tagName: "DIV" };
  const page = { tagName: "BODY" };
  const player = {
    contains: (target) => target === playerChild || target === player
  };
  const video = {
    volume: 0.5,
    muted: false,
    loop: false,
    currentSrc: "blob:first",
    dataset: {},
    addEventListener() {}
  };
  const current = { ...settings };
  const context = vm.createContext({
    console: { debug() {}, warn() {}, error() {} },
    URLSearchParams,
    location: { pathname: "/watch", search: "?v=abcdefghijk" },
    localStorage: { getItem: () => null, removeItem() {}, setItem() {} },
    PageSettings: {
      get: () => ({ volumeBoost: true, playerButtons: true, ...current })
    },
    FeatureSettings: { DEFAULTS: {} },
    chrome: {
      runtime: { getURL: (name) => name },
      storage: {
        local: {
          get: async (keys) =>
            Object.fromEntries(keys.map((key) => [key, storage[key]])),
          set: async (value) => Object.assign(storage, value)
        }
      }
    },
    document: {
      fullscreenElement: null,
      querySelector: (selector) => (selector.includes("video") ? video : null),
      querySelectorAll: () => [],
      getElementById: (id) => (id === "movie_player" ? player : null)
    },
    window: {
      AudioContext: audio.AudioContext,
      addEventListener(type, listener) {
        (windowListeners[type] ||= []).push(listener);
      }
    }
  });
  vm.runInContext(source("contentConfig.js"), context);
  vm.runInContext("function collectMatches() { return []; }", context);
  vm.runInContext(source("mediaControls.js"), context);
  const run = (code) => vm.runInContext(code, context);
  const heard = () => {
    const sourceNode = run("superVolumeSourceMap.get(getMainVideo())");
    if (!sourceNode) return video.volume;
    return video.volume * audio.dryLevel(sourceNode, audio.contexts[0]);
  };
  const key = (name, target) => {
    const event = {
      key: name,
      target,
      defaultPrevented: false,
      shiftKey: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopImmediatePropagation() {}
    };
    for (const listener of windowListeners.keydown || []) listener(event);
    return event;
  };
  return {
    run,
    video,
    audio,
    storage,
    heard,
    key,
    windowListeners,
    playerChild,
    page,
    settings: current
  };
}

test("the heard level matches the volume slider below and above 100%", async () => {
  const media = mediaContext();
  media.run("ensureSuperVolumeControls()");
  await tick();
  // Go above 100% first so the boost graph exists while lower levels are checked.
  for (const percent of [100, 75, 200, 100, 75, 50, 25, 5, 500]) {
    media.run(`setSuperVolumePercent(${percent})`);
    assert.ok(
      Math.abs(media.heard() - percent / 100) < 0.001,
      `${percent}% slider is heard as ${media.heard()}`
    );
  }
  media.run("setSuperVolumePercent(60)");
  assert.equal(media.storage.iptubeVolumePercent, 60);
});

test("no audio graph is created while the volume stays at or below 100%", async () => {
  const media = mediaContext();
  media.run("ensureSuperVolumeControls(); setSuperVolumePercent(80)");
  await tick();
  assert.equal(media.audio.contexts.length, 0);
  assert.equal(media.video.volume, 0.8);
});

test("spatial audio can be toggled repeatedly without stacking audio paths", async () => {
  const media = mediaContext();
  media.run("ensureSuperVolumeControls()");
  await tick();
  for (let round = 0; round < 4; round++) {
    media.run("toggleDolbyAtmos()");
    assert.ok(
      Math.abs(media.heard() - 0.9) < 0.001,
      `round ${round}: ${media.heard()}`
    );
    media.run("toggleDolbyAtmos()");
    assert.ok(Math.abs(media.heard() - 1) < 0.001);
  }
  assert.equal(media.audio.sourceCount(), 1);
});

test("a suspended audio context never silences playback before a user gesture", async () => {
  const media = mediaContext({
    audioState: "suspended",
    stored: { iptubeVolumePercent: 300 }
  });
  media.run("ensureSuperVolumeControls()");
  await tick();
  // The page keeps native audio at full volume instead of routing it into silence.
  assert.equal(media.audio.sourceCount(), 0);
  assert.equal(media.video.volume, 1);
  for (const listener of media.windowListeners.pointerdown) listener({});
  await tick();
  assert.equal(media.audio.sourceCount(), 1);
  assert.ok(Math.abs(media.heard() - 3) < 0.001);
});

test("arrow keys change volume only while the player has focus", async () => {
  const media = mediaContext();
  media.run("ensureSuperVolumeControls()");
  await tick();
  media.run("setSuperVolumePercent(50)");
  const scroll = media.key("ArrowDown", media.page);
  assert.equal(scroll.defaultPrevented, false, "page scrolling is untouched");
  assert.equal(media.run("superVolumePercent"), 50);
  const volume = media.key("ArrowUp", media.playerChild);
  assert.equal(volume.defaultPrevented, true);
  assert.equal(media.run("superVolumePercent"), 55);
  media.settings.volumeBoost = false;
  const native = media.key("ArrowUp", media.playerChild);
  assert.equal(native.defaultPrevented, false, "YouTube handles keys when off");
});

test("the saved loop preference applies once per video and never overrides YouTube's own loop", async () => {
  const media = mediaContext({ stored: { "ctf-video-loop-enabled": false } });
  await media.run("loadLoopPreference()");
  assert.equal(media.video.loop, false);
  media.video.loop = true; // YouTube's right-click Loop
  for (let batch = 0; batch < 3; batch++) media.run("ensurePlayerButtons()");
  assert.equal(media.video.loop, true);
  media.video.currentSrc = "blob:next-video";
  media.run("ensurePlayerButtons()");
  assert.equal(media.video.loop, false, "the next video uses the saved choice");
  media.run("toggleVideoLoop()");
  assert.equal(media.video.loop, true);
  assert.equal(media.storage["ctf-video-loop-enabled"], true);
});

test("legacy volume stored in YouTube's localStorage migrates to extension storage", async () => {
  const media = mediaContext();
  const removed = [];
  media.run("localStorage").getItem = () => "250";
  media.run("localStorage").removeItem = (key) => removed.push(key);
  media.run("ensureSuperVolumeControls()");
  await tick();
  assert.equal(media.run("superVolumePercent"), 250);
  assert.equal(media.storage.iptubeVolumePercent, 250);
  assert.deepEqual(removed, ["ctf-super-volume-percent"]);
});
