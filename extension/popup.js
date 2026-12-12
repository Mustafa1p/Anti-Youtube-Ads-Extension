document.addEventListener("DOMContentLoaded", () => {
  const videoInput = document.getElementById("videoInput");
  const addButton = document.getElementById("addBtn");
  const videoList = document.getElementById("videoList");
  const statusMessage = document.getElementById("statusMsg");
  let statusTimeout;
  let pendingUpdate = Promise.resolve();
  const adBlockingInput = document.getElementById("adBlockingEnabled");
  chrome.storage.local
    .get(["adBlockingEnabled"])
    .then((saved) => {
      adBlockingInput.checked = saved.adBlockingEnabled !== false;
      adBlockingInput.disabled = false;
    })
    .catch(() =>
      showStatus("Could not load ad blocking settings. Reopen the popup.")
    );
  const reloadTabsButton = document.getElementById("reloadTabs");
  const blockedCount = document.getElementById("blockedCount");
  const resetCountButton = document.getElementById("resetCount");
  const numberFormat = new Intl.NumberFormat();

  async function refreshBlockedCount() {
    try {
      const reply = await chrome.runtime.sendMessage({
        type: "GET_BLOCK_STATS"
      });
      const count = Number(reply?.blockedRequestCount);
      blockedCount.textContent = `Blocked requests: ${numberFormat.format(Number.isFinite(count) ? count : 0)}`;
    } catch {
      blockedCount.textContent = "Blocked requests: unavailable";
    }
  }
  resetCountButton.addEventListener("click", async () => {
    resetCountButton.disabled = true;
    try {
      await chrome.runtime.sendMessage({ type: "RESET_BLOCK_STATS" });
    } finally {
      resetCountButton.disabled = false;
      refreshBlockedCount();
    }
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.blockedRequestCount) refreshBlockedCount();
  });
  refreshBlockedCount();

  // Reloading discards responses and page state from before the change.
  reloadTabsButton.addEventListener("click", async () => {
    reloadTabsButton.disabled = true;
    try {
      const tabs = await chrome.tabs.query({
        url: "https://www.youtube.com/*"
      });
      await Promise.all(tabs.map((tab) => chrome.tabs.reload(tab.id)));
      reloadTabsButton.hidden = true;
      showStatus(
        tabs.length
          ? `Reloaded ${tabs.length} YouTube tab${tabs.length === 1 ? "" : "s"}.`
          : "No open YouTube tabs to reload."
      );
    } catch {
      showStatus("Could not reload YouTube tabs. Refresh them manually.");
    } finally {
      reloadTabsButton.disabled = false;
    }
  });

  adBlockingInput.addEventListener("change", async () => {
    const enabled = adBlockingInput.checked;
    adBlockingInput.disabled = true;
    try {
      const result = await chrome.runtime.sendMessage({
        type: "SET_AD_BLOCKING",
        enabled
      });
      if (!result?.ok) throw new Error("Could not change blocking");
      reloadTabsButton.hidden = false;
      showStatus("Saved. Reload open YouTube tabs to finish applying.");
    } catch {
      adBlockingInput.checked = !enabled;
      showStatus("Could not save ad blocking settings. Try again.");
    } finally {
      adBlockingInput.disabled = false;
    }
  });
  const featureInputs = new Map();
  const categoryInputs = new Map();
  // [key, title, hint, list element id]
  const featureDefinitions = [
    [
      "sponsorBlock",
      "SponsorBlock",
      "Skip community-marked segments · optional service",
      "featureList"
    ],
    [
      "highestQuality",
      "Highest available quality",
      "Request the best resolution offered by the player",
      "featureList"
    ],
    [
      "volumeBoost",
      "Volume boost up to 500%",
      "Extended player slider; arrow keys work while the player has focus",
      "featureList"
    ],
    [
      "playerButtons",
      "Loop & spatial audio buttons",
      "Extra buttons in the player controls",
      "featureList"
    ],
    [
      "audioOnly",
      "Audio mode",
      "Hide the picture; keep audio and playback controls",
      "featureList"
    ],
    [
      "upgradeThumbnails",
      "Sharper thumbnails",
      "Load higher-resolution artwork when available",
      "featureList"
    ],
    [
      "showClock",
      "On-screen clock",
      "Your local time, always within view",
      "featureList"
    ],
    ["hideLogo", "Hide header logo", "A quieter YouTube header", "featureList"],
    [
      "reduceMotion",
      "Reduce theme motion",
      "Stop decorative theme animations",
      "featureList"
    ],
    [
      "cinematicEffects",
      "Cinematic effects",
      "Stranger Things timeline + your ambilight playlist",
      "featureList"
    ],
    [
      "hideShorts",
      "Hide Shorts",
      "Shorts shelves, cards, search results and the Shorts menu entry",
      "layoutList"
    ],
    [
      "hideEndScreens",
      "Hide end screens",
      "Cards and video walls that cover the end of a video",
      "layoutList"
    ],
    [
      "commentsBelowVideo",
      "Comments below the video",
      "Hide the side comments panel in the wide two-column layout",
      "layoutList"
    ],
    [
      "fourColumnGrid",
      "Four-column home grid",
      "Applies to wide windows (1280px and up)",
      "layoutList"
    ],
    [
      "smartSidebar",
      "Smart sidebar order",
      "Move recommendations similar to the current video to the top",
      "layoutList"
    ],
    [
      "autoRelatedChip",
      "Open the Related filter",
      "Select the sidebar's Related chip once per video",
      "layoutList"
    ]
  ];

  function renderSettings(settings) {
    for (const [key, input] of featureInputs) input.checked = settings[key];
    for (const [category, input] of categoryInputs)
      input.checked = settings.sponsorCategories.includes(category);
  }

  function saveSetting(key, value) {
    enqueueUpdate(async () => {
      const settings = await FeatureSettings.load();
      settings[key] = value;
      const next = FeatureSettings.normalize(settings);
      await chrome.storage.local.set({ [FeatureSettings.STORAGE_KEY]: next });
      renderSettings(next);
      showStatus("Settings saved · applies to open YouTube tabs");
    });
  }

  for (const [key, title, hint, listId] of featureDefinitions) {
    const row = document.createElement("label");
    row.className = "feature-row";
    const copy = document.createElement("span");
    copy.className = "feature-copy";
    const heading = document.createElement("span");
    heading.className = "feature-title";
    heading.textContent = title;
    const description = document.createElement("span");
    description.className = "feature-hint";
    description.textContent = hint;
    copy.append(heading, description);
    const input = document.createElement("input");
    input.type = "checkbox";
    input.checked = FeatureSettings.DEFAULTS[key];
    input.setAttribute("aria-label", title);
    input.addEventListener("change", () => saveSetting(key, input.checked));
    featureInputs.set(key, input);
    row.append(copy, input);
    document.getElementById(listId).appendChild(row);
  }

  const categoryLabels = {
    sponsor: "Sponsors",
    intro: "Intros",
    outro: "Outros",
    selfpromo: "Self promotion",
    interaction: "Interaction reminders",
    music_offtopic: "Non-music sections",
    preview: "Recaps / previews",
    filler: "Filler / tangents"
  };
  for (const category of FeatureSettings.CATEGORIES) {
    const label = document.createElement("label");
    const input = document.createElement("input");
    input.type = "checkbox";
    input.checked =
      FeatureSettings.DEFAULTS.sponsorCategories.includes(category);
    input.addEventListener("change", () =>
      saveSetting(
        "sponsorCategories",
        Array.from(categoryInputs)
          .filter(([, checkbox]) => checkbox.checked)
          .map(([key]) => key)
      )
    );
    categoryInputs.set(category, input);
    label.append(input, document.createTextNode(categoryLabels[category]));
    document.getElementById("sponsorCategories").appendChild(label);
  }

  function showStatus(message) {
    clearTimeout(statusTimeout);
    statusMessage.textContent = message;
    statusTimeout = setTimeout(() => {
      statusMessage.textContent = "";
    }, 3000);
  }

  // Serialize read/modify/write operations so rapid clicks cannot lose changes.
  function enqueueUpdate(operation) {
    pendingUpdate = pendingUpdate.then(operation).catch((error) => {
      console.error("[IPTUBE] Settings update failed", error);
      showStatus(
        "Could not save settings. Please reopen the popup and try again."
      );
    });
  }

  function renderList(ids) {
    videoList.replaceChildren();
    for (const id of ids) {
      const item = document.createElement("li");
      item.className = "video-item";
      const label = document.createElement("span");
      label.className = "video-id";
      label.textContent = id;
      const removeButton = document.createElement("button");
      removeButton.className = "delete-btn";
      removeButton.textContent = "×";
      removeButton.title = "Remove";
      removeButton.setAttribute("aria-label", `Remove video ${id}`);
      removeButton.addEventListener("click", () =>
        enqueueUpdate(async () => {
          const ids = (await VideoSettings.load()).filter(
            (value) => value !== id
          );
          await VideoSettings.save(ids);
          renderList(ids);
          showStatus("Video Removed");
        })
      );
      item.append(label, removeButton);
      videoList.appendChild(item);
    }
  }

  function addVideo() {
    const input = videoInput.value.trim();
    if (!input) return;
    const id = VideoSettings.extractVideoId(input);
    if (!id) {
      showStatus("Invalid YouTube Link/ID");
      return;
    }
    enqueueUpdate(async () => {
      const ids = await VideoSettings.load();
      if (ids.includes(id)) {
        showStatus("Video already in the loop");
        return;
      }
      ids.push(id);
      await VideoSettings.save(ids);
      renderList(ids);
      if (videoInput.value.trim() === input) videoInput.value = "";
      showStatus("Video Added to Reality");
    });
  }

  enqueueUpdate(async () => renderList(await VideoSettings.load()));
  enqueueUpdate(async () => renderSettings(await FeatureSettings.load()));
  // Keep switches in sync if settings change in another window.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes[FeatureSettings.STORAGE_KEY])
      renderSettings(
        FeatureSettings.normalize(changes[FeatureSettings.STORAGE_KEY].newValue)
      );
  });
  addButton.addEventListener("click", addVideo);
  videoInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") addVideo();
  });
});
