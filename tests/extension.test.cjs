const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

const extension = path.join(__dirname, "..", "extension");
const source = (name) => readFileSync(path.join(extension, name), "utf8");

function createStorage(initial = {}) {
  const values = { ...initial };
  return {
    values,
    local: {
      async get(keys) {
        await new Promise((resolve) => setImmediate(resolve));
        return Object.fromEntries(keys.map((key) => [key, values[key]]));
      },
      async set(update) {
        await new Promise((resolve) => setImmediate(resolve));
        Object.assign(values, update);
      }
    }
  };
}

function loadSettings(initial) {
  const storage = createStorage(initial);
  const context = vm.createContext({ URL, chrome: { storage } });
  vm.runInContext(source("videoSettings.js"), context);
  return { settings: vm.runInContext("VideoSettings", context), storage };
}

// A small fake page: enough DOM for every isolated content script to load.
function fakeElement(tagName = "DIV") {
  const attributes = new Map();
  const classes = new Set();
  return {
    tagName,
    children: [],
    style: {
      setProperty() {},
      removeProperty() {},
      getPropertyValue: () => ""
    },
    classList: {
      add: (...names) => names.forEach((name) => classes.add(name)),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      toggle(name, force) {
        const on = force ?? !classes.has(name);
        if (on) classes.add(name);
        else classes.delete(name);
        return on;
      },
      contains: (name) => classes.has(name)
    },
    setAttribute: (name, value) => attributes.set(name, String(value)),
    getAttribute: (name) => attributes.get(name) ?? null,
    hasAttribute: (name) => attributes.has(name),
    removeAttribute: (name) => attributes.delete(name),
    toggleAttribute(name, force) {
      const on = force ?? !attributes.has(name);
      if (on) attributes.set(name, "");
      else attributes.delete(name);
      return on;
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    addEventListener() {},
    removeEventListener() {},
    contains: () => false
  };
}

test("content scripts load in manifest order with a shared scope", async () => {
  const storage = createStorage({
    iptubeFeatures: { smartSidebar: true, hideShorts: true }
  });
  storage.onChanged = { addListener() {}, removeListener() {} };
  const root = fakeElement("HTML");
  const window = {
    addEventListener() {},
    removeEventListener() {},
    postMessage() {},
    location: { pathname: "/", search: "", origin: "https://www.youtube.com" }
  };
  const context = vm.createContext({
    URL,
    URLSearchParams,
    console: { ...console, info() {}, debug() {} },
    chrome: {
      storage,
      runtime: {
        id: "test",
        getURL: (name) => `chrome-extension://test/${name}`,
        sendMessage() {}
      }
    },
    document: {
      readyState: "loading",
      documentElement: root,
      body: fakeElement("BODY"),
      title: "YouTube",
      dispatchEvent() {},
      addEventListener() {},
      removeEventListener() {},
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => []
    },
    window,
    location: window.location,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    CustomEvent: class {},
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    setInterval: () => 1,
    clearInterval() {},
    setTimeout: () => 1,
    clearTimeout() {}
  });
  const manifest = JSON.parse(source("manifest.json"));
  // Every isolated entry shares one scope; MAIN-world scripts load separately.
  for (const entry of manifest.content_scripts.filter(
    (item) => item.world !== "MAIN"
  )) {
    for (const name of entry.js)
      vm.runInContext(source(name), context, { filename: name });
  }
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  assert.equal(vm.runInContext("clampSuperVolume(700)", context), 500);
  assert.equal(
    vm.runInContext("parseDurationSeconds('1:02:03')", context),
    3723
  );
  assert.equal(vm.runInContext("isWatchPage()", context), false);
  vm.runInContext("curateWatchSidebar()", context);
  // Page layout classes are applied from saved settings at document_start.
  assert.equal(root.classList.contains("iptube-hide-shorts"), true);
  assert.equal(root.classList.contains("iptube-smart-sidebar"), true);
  assert.equal(root.classList.contains("iptube-reduce-motion"), false);
  for (const entry of manifest.content_scripts)
    for (const name of entry.js)
      assert.ok(!["branding.js", "antiBot.js"].includes(name), name);
});

test("video IDs are extracted from supported YouTube URLs only", () => {
  const { settings } = loadSettings();
  const id = "zUYiH1XM1Lc";
  for (const input of [
    id,
    `https://youtu.be/${id}?t=12`,
    `https://www.youtube.com/watch?v=${id}`,
    `https://m.youtube.com/shorts/${id}`,
    `https://youtube.com/embed/${id}`,
    `https://youtube.com/live/${id}`,
    `https://youtube.com/u/1/${id}`
  ]) {
    assert.equal(settings.extractVideoId(input), id, input);
  }
  for (const input of [
    "",
    "invalid",
    `https://youtube.com.evil.test/watch?v=${id}`,
    `https://example.com/${id}`,
    `ftp://youtube.com/watch?v=${id}`
  ]) {
    assert.equal(settings.extractVideoId(input), null, input);
  }
});

test("video settings preserve empty lists, filter corrupt entries, and initialize defaults", async () => {
  const { settings, storage } = loadSettings();
  assert.deepEqual(Array.from(await settings.load()), ["zUYiH1XM1Lc"]);
  await settings.save([]);
  assert.deepEqual(Array.from(await settings.load()), []);
  storage.values.ambilightVideoIds = [
    null,
    "bad",
    "zUYiH1XM1Lc",
    "zUYiH1XM1Lc",
    123
  ];
  assert.deepEqual(Array.from(await settings.load()), ["zUYiH1XM1Lc"]);
  storage.values.ambilightVideoIds = "corrupt";
  assert.deepEqual(Array.from(await settings.load()), ["zUYiH1XM1Lc"]);
});

function loadBackground(initial) {
  const storage = createStorage(initial);
  storage.onChanged = { addListener() {} };
  let onMessage;
  let onRule;
  let onInstalled;
  const context = vm.createContext({
    console,
    chrome: {
      storage,
      runtime: {
        id: "extension-id",
        getURL: (name) => `chrome-extension://extension-id/${name}`,
        onInstalled: {
          addListener(listener) {
            onInstalled = listener;
          }
        },
        onMessage: {
          addListener(listener) {
            onMessage = listener;
          }
        }
      },
      declarativeNetRequest: {
        updateEnabledRulesets: async () => {},
        onRuleMatchedDebug: {
          addListener(listener) {
            onRule = listener;
          }
        }
      }
    }
  });
  context.importScripts = (...files) =>
    files.forEach((name) => vm.runInContext(source(name), context));
  vm.runInContext(source("background.js"), context);
  const popup = {
    id: "extension-id",
    url: "chrome-extension://extension-id/popup.html"
  };
  function send(type, sender = popup) {
    return new Promise((resolve) =>
      assert.equal(onMessage({ type }, sender, resolve), true)
    );
  }
  const block = () => onRule({ rule: { id: 1, rulesetId: "youtube_rules" } });
  return {
    send,
    storage,
    onRule,
    block,
    onMessage,
    install: (details) => onInstalled(details)
  };
}

test("concurrent blocked requests do not lose counter increments", async () => {
  const { send, block } = loadBackground();
  await Promise.all(Array.from({ length: 50 }, block));
  assert.equal((await send("GET_BLOCK_STATS")).blockedRequestCount, 50);
});

test("counter resets and reads respect event ordering", async () => {
  const { send, block } = loadBackground({ blockedRequestCount: 10 });
  const before = block();
  const reset = send("RESET_BLOCK_STATS");
  const after = block();
  await before;
  assert.equal((await reset).ok, true);
  await after;
  assert.equal((await send("GET_BLOCK_STATS")).blockedRequestCount, 1);
});

test("only the popup can reset the counter", async () => {
  const { send, onMessage, storage } = loadBackground({
    blockedRequestCount: 7
  });
  const fromPage = onMessage(
    { type: "RESET_BLOCK_STATS" },
    { id: "extension-id", url: "https://www.youtube.com/watch?v=x", tab: {} },
    () => assert.fail("a page must not reset the counter")
  );
  assert.equal(fromPage, false);
  assert.equal((await send("GET_BLOCK_STATS")).blockedRequestCount, 7);
  assert.equal(storage.values.blockedRequestCount, 7);
});

test("updates of the extension or browser keep the blocked counter", async () => {
  for (const reason of ["update", "chrome_update", "shared_module_update"]) {
    const { install, storage } = loadBackground({ blockedRequestCount: 42 });
    await install({ reason });
    assert.equal(storage.values.blockedRequestCount, 42, reason);
  }
  const { install, storage } = loadBackground({ blockedRequestCount: 42 });
  await install({ reason: "install" });
  assert.equal(storage.values.blockedRequestCount, 0);
});

test("invalid stored counts recover and counters stay within safe integer range", async () => {
  for (const value of [-1, "garbage", Infinity, 0.5]) {
    const { send, block } = loadBackground({ blockedRequestCount: value });
    await block();
    assert.equal((await send("GET_BLOCK_STATS")).blockedRequestCount, 1);
  }
  const { send, block } = loadBackground({
    blockedRequestCount: Number.MAX_SAFE_INTEGER
  });
  await block();
  assert.equal(
    (await send("GET_BLOCK_STATS")).blockedRequestCount,
    Number.MAX_SAFE_INTEGER
  );
});
