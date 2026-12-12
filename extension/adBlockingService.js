const AdBlockingService = (() => {
  const KEY = "adBlockingEnabled";
  // The MAIN-world response cleanup is registered only while blocking is on, so
  // it runs at document_start of the very first page load (before YouTube's
  // inline player data) instead of waiting for an asynchronous storage read.
  const SCRIPT_ID = "iptube-early-ad-cleanup";
  const SCRIPT_FILES = Object.freeze(["earlyCleanupFlag.js", "earlyPatch.js"]);
  let pending = Promise.resolve();
  function enqueue(operation) {
    const result = pending.then(operation);
    pending = result.catch(() => {});
    return result;
  }
  async function updateScripts(enabled) {
    const scripting = chrome.scripting;
    if (!scripting?.registerContentScripts) return;
    const existing = await scripting.getRegisteredContentScripts({
      ids: [SCRIPT_ID]
    });
    const current = existing[0];
    const upToDate =
      current && JSON.stringify(current.js) === JSON.stringify(SCRIPT_FILES);
    if (current && (!enabled || !upToDate))
      await scripting.unregisterContentScripts({ ids: [SCRIPT_ID] });
    if (enabled && !upToDate)
      await scripting.registerContentScripts([
        {
          id: SCRIPT_ID,
          js: [...SCRIPT_FILES],
          matches: ["https://www.youtube.com/*"],
          runAt: "document_start",
          world: "MAIN",
          allFrames: false,
          persistAcrossSessions: true
        }
      ]);
  }
  async function updateRules(enabled) {
    await chrome.declarativeNetRequest.updateEnabledRulesets({
      enableRulesetIds: enabled ? ["youtube_rules"] : [],
      disableRulesetIds: enabled ? [] : ["youtube_rules"]
    });
    await updateScripts(enabled);
  }
  function sync() {
    return enqueue(async () => {
      const saved = await chrome.storage.local.get([KEY]);
      await updateRules(saved[KEY] !== false);
    });
  }
  function setEnabled(enabled) {
    return enqueue(async () => {
      const previous = await chrome.storage.local.get([KEY]);
      // A successful reply means both network and page blocking can be paused.
      try {
        await updateRules(enabled);
      } catch (error) {
        await updateRules(previous[KEY] !== false).catch(() => {});
        throw error;
      }
      try {
        await chrome.storage.local.set({ [KEY]: enabled });
      } catch (error) {
        await updateRules(previous[KEY] !== false);
        throw error;
      }
    });
  }
  if (chrome.declarativeNetRequest?.updateEnabledRulesets) {
    sync().catch(console.error);
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && changes[KEY]) sync().catch(console.error);
    });
  }
  return Object.freeze({ SCRIPT_ID, SCRIPT_FILES, sync, setEnabled });
})();
