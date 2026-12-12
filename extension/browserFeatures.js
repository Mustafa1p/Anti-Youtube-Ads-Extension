const BrowserFeatures = (() => {
  let settings = FeatureSettings.normalize();
  let active = false;
  let video = null;
  let videoId = null;
  let generation = 0;
  let segments = [];
  // Segments the user chose to watch again ("Unskip") for the current video.
  let ignoredSegments = new Set();
  let lastSkip = null;
  let clock = null;
  let timer = null;
  let toastTimeout = null;
  const thumbnails = new Map();
  let attemptedThumbnails = new WeakMap();
  const MARKERS_ID = "iptube-sb-markers";
  const CATEGORY_COLORS = Object.freeze({
    sponsor: "#00d400",
    selfpromo: "#ffff00",
    interaction: "#cc00ff",
    intro: "#00ffff",
    outro: "#0202ed",
    preview: "#008fd6",
    music_offtopic: "#ff9900",
    filler: "#7300ff"
  });

  const segmentKey = (item) => `${item.segment[0]}-${item.segment[1]}`;

  function announce(text, action) {
    let toast = document.getElementById("iptube-feature-toast");
    if (!toast) {
      toast = document.createElement("div");
      toast.id = "iptube-feature-toast";
      toast.setAttribute("role", "status");
    }
    const parent = document.fullscreenElement || document.body;
    if (toast.parentElement !== parent) parent.appendChild(toast);
    const label = document.createElement("span");
    label.textContent = text;
    toast.replaceChildren(label);
    if (action) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = action.label;
      button.addEventListener("click", () => {
        clearTimeout(toastTimeout);
        toast.remove();
        action.run();
      });
      toast.append(button);
    }
    clearTimeout(toastTimeout);
    toastTimeout = setTimeout(() => toast.remove(), action ? 6000 : 3500);
  }

  function unskipLast() {
    if (!lastSkip || lastSkip.videoId !== videoId || !video) return;
    for (const key of lastSkip.keys) ignoredSegments.add(key);
    video.currentTime = lastSkip.from;
    lastSkip = null;
    renderMarkers();
  }

  function skipSegment() {
    const player = document.getElementById("movie_player");
    if (
      !settings.sponsorBlock ||
      !video ||
      video.paused ||
      video.seeking ||
      new URLSearchParams(location.search).get("v") !== videoId ||
      location.pathname !== "/watch" ||
      !Number.isFinite(video.duration) ||
      !player ||
      player.classList.contains("ad-showing") ||
      player.classList.contains("ad-interrupting")
    )
      return;
    // Merge overlapping ranges at playback time to avoid repeated partial skips.
    const start = video.currentTime;
    let end = start;
    const keys = [];
    for (const item of segments) {
      if (ignoredSegments.has(segmentKey(item))) continue;
      if (item.segment[0] <= end && item.segment[1] > end) {
        end = item.segment[1];
        keys.push(segmentKey(item));
      }
    }
    if (end > start) {
      video.currentTime = Math.min(end, video.duration);
      lastSkip = { videoId, from: start, keys };
      announce(`Skipped ${Math.round(end - start)}s · SponsorBlock`, {
        label: "Unskip",
        run: unskipLast
      });
    }
  }

  function removeMarkers() {
    document.getElementById(MARKERS_ID)?.remove();
  }

  // Colored ranges on the progress bar for the segments that will be skipped.
  function renderMarkers() {
    const duration = video?.duration;
    const visible = segments.filter(
      (item) => !ignoredSegments.has(segmentKey(item))
    );
    if (
      !settings.sponsorBlock ||
      !visible.length ||
      !Number.isFinite(duration) ||
      duration <= 0
    ) {
      removeMarkers();
      return;
    }
    const bar = document
      .getElementById("movie_player")
      ?.querySelector?.(".ytp-progress-bar");
    if (!bar) return;
    let layer = document.getElementById(MARKERS_ID);
    if (!layer || layer.parentElement !== bar) {
      layer?.remove();
      layer = document.createElement("div");
      layer.id = MARKERS_ID;
      layer.setAttribute("aria-hidden", "true");
      bar.appendChild(layer);
    }
    const signature = `${duration}|${visible.map(segmentKey).join(",")}`;
    if (layer.dataset.signature === signature) return;
    layer.dataset.signature = signature;
    layer.replaceChildren(
      ...visible.map((item) => {
        const mark = document.createElement("span");
        const left = Math.max(0, item.segment[0] / duration) * 100;
        const width =
          (Math.min(item.segment[1], duration) / duration) * 100 - left;
        mark.style.left = `${left}%`;
        mark.style.width = `${Math.max(width, 0.2)}%`;
        mark.style.backgroundColor =
          CATEGORY_COLORS[item.category] || CATEGORY_COLORS.sponsor;
        mark.title = item.category || "sponsor";
        return mark;
      })
    );
  }

  function refreshSegments() {
    const requestGeneration = ++generation;
    segments = [];
    renderMarkers();
    if (!settings.sponsorBlock || !videoId) return;
    chrome.runtime.sendMessage(
      { type: "GET_SPONSOR_SEGMENTS", videoId },
      (response) => {
        const error = chrome.runtime.lastError;
        if (!active || requestGeneration !== generation) return;
        if (error || response?.error) {
          console.debug(
            "[IPTUBE] SponsorBlock unavailable",
            error?.message || response?.error
          );
          return;
        }
        segments = Array.isArray(response?.segments) ? response.segments : [];
        renderMarkers();
        skipSegment();
      }
    );
  }

  function syncVideo() {
    const nextId =
      location.pathname === "/watch"
        ? new URLSearchParams(location.search).get("v")
        : null;
    const nextVideo = nextId
      ? document.querySelector("video.html5-main-video, video")
      : null;
    if (nextVideo !== video) {
      video?.removeEventListener("timeupdate", skipSegment);
      video?.removeEventListener("playing", skipSegment);
      video?.removeEventListener("durationchange", renderMarkers);
      video = nextVideo;
      video?.addEventListener("timeupdate", skipSegment);
      video?.addEventListener("playing", skipSegment);
      video?.addEventListener("durationchange", renderMarkers);
    }
    if (nextId !== videoId) {
      videoId = nextId;
      ignoredSegments = new Set();
      lastSkip = null;
      refreshSegments();
    }
  }

  function upgradeThumbnails() {
    if (!settings.upgradeThumbnails) return;
    for (const image of document.querySelectorAll(
      "ytd-thumbnail img, yt-thumbnail-view-model img"
    )) {
      const original = image.getAttribute("src");
      if (!original || attemptedThumbnails.get(image) === original) continue;
      attemptedThumbnails.set(image, original);
      let url;
      try {
        url = new URL(original);
      } catch {
        continue;
      }
      if (
        url.hostname !== "i.ytimg.com" ||
        !/^\/vi(?:_webp)?\/[\w-]{11}\/(default|mqdefault|hqdefault|sddefault)\.(jpg|webp)$/.test(
          url.pathname
        )
      )
        continue;
      url.pathname = url.pathname.replace(
        /\/[^/]+$/,
        `/maxresdefault.${url.pathname.endsWith(".webp") ? "webp" : "jpg"}`
      );
      url.search = "";
      const probe = new Image();
      probe.onload = () => {
        if (
          !active ||
          !settings.upgradeThumbnails ||
          probe.naturalWidth <= 120 ||
          image.getAttribute("src") !== original
        )
          return;
        thumbnails.set(image, { original, upgraded: url.href });
        attemptedThumbnails.set(image, url.href);
        image.src = url.href;
      };
      probe.src = url.href;
    }
    for (const image of thumbnails.keys())
      if (!image.isConnected) thumbnails.delete(image);
  }

  function restoreThumbnails() {
    for (const [image, { original, upgraded }] of thumbnails) {
      if (image.getAttribute("src") === upgraded) image.src = original;
    }
    thumbnails.clear();
    attemptedThumbnails = new WeakMap();
  }

  function updateClock() {
    if (!settings.showClock) {
      clock?.remove();
      clock = null;
      return;
    }
    if (!clock?.isConnected) {
      clock = document.createElement("time");
      clock.id = "iptube-clock";
      clock.setAttribute("aria-label", "Local time");
      document.body.appendChild(clock);
    }
    const parent = document.fullscreenElement || document.body;
    if (clock.parentElement !== parent) parent.appendChild(clock);
    const now = new Date();
    clock.dateTime = now.toISOString();
    const text = now.toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit"
    });
    if (clock.textContent !== text) clock.textContent = text;
  }

  function applySettings(next) {
    // Root classes for CSS-only features are set early by pageSettings.js.
    settings = FeatureSettings.normalize(next);
    window.postMessage(
      {
        source: "IPTUBE_SETTINGS",
        type: "QUALITY_PREFERENCE",
        enabled: settings.highestQuality
      },
      location.origin
    );
    if (!settings.upgradeThumbnails) restoreThumbnails();
    syncVideo();
    refreshSegments();
    updateClock();
    upgradeThumbnails();
  }

  function onStorageChange(changes, area) {
    if (area === "local" && changes[FeatureSettings.STORAGE_KEY])
      applySettings(changes[FeatureSettings.STORAGE_KEY].newValue);
  }

  function refresh() {
    if (!active) return;
    syncVideo();
    updateClock();
    upgradeThumbnails();
    // YouTube rebuilds its progress bar; restore the markers if they vanished.
    if (segments.length && !document.getElementById(MARKERS_ID))
      renderMarkers();
  }

  function onNavigationStart() {
    generation++;
    segments = [];
    videoId = null;
    removeMarkers();
  }

  function start() {
    if (active) return;
    active = true;
    chrome.storage.onChanged.addListener(onStorageChange);
    document.addEventListener("yt-navigate-finish", refresh);
    document.addEventListener("yt-navigate-start", onNavigationStart);
    FeatureSettings.load()
      .then((value) => {
        if (active) applySettings(value);
      })
      .catch((error) => console.debug("[IPTUBE] Settings unavailable", error));
    timer = setInterval(refresh, 1000);
  }

  function stop() {
    active = false;
    generation++;
    clearInterval(timer);
    clearTimeout(toastTimeout);
    chrome.storage.onChanged.removeListener(onStorageChange);
    document.removeEventListener("yt-navigate-finish", refresh);
    document.removeEventListener("yt-navigate-start", onNavigationStart);
    video?.removeEventListener("timeupdate", skipSegment);
    video?.removeEventListener("playing", skipSegment);
    video?.removeEventListener("durationchange", renderMarkers);
    // Forget the page state so a later start() re-attaches to the video.
    video = null;
    videoId = null;
    segments = [];
    ignoredSegments = new Set();
    lastSkip = null;
    clock?.remove();
    document.getElementById("iptube-feature-toast")?.remove();
    removeMarkers();
    restoreThumbnails();
  }

  return Object.freeze({ start, stop, refresh, getSettings: () => settings });
})();
