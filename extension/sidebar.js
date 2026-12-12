// Classic content script: shares the isolated-world scope with contentScript.js.
// Optional "smart sidebar" (off by default): re-orders watch-page recommendations
// by similarity to the current video. Items are never removed. Order changes use
// CSS `order`, so YouTube keeps its own DOM order and infinite loading intact;
// only exact duplicates are hidden.
let sidebarCurateHandle = null;
let sidebarCuratorBound = false;
let sidebarCurationActive = false;
let pageVideoContext = null;
let lastContextRequest = { videoId: null, at: 0 };
let chipSelectionHandle = null;
let chipSelectedFor = null;

function isWatchPage() {
  return window.location?.pathname?.startsWith("/watch");
}

function getCurrentVideoId() {
  try {
    return new URLSearchParams(window.location.search).get("v");
  } catch {
    return null;
  }
}

function sidebarSetting(key) {
  try {
    return PageSettings.get()[key] === true;
  } catch {
    return false;
  }
}

function normalizeWhitespace(text) {
  return (text ?? "").replace(/\s+/g, " ").trim();
}

function normalizeComparableText(text) {
  return normalizeWhitespace(text).toLowerCase();
}

function matchesAnyPattern(text, patterns) {
  const normalized = normalizeComparableText(text);
  return (
    Boolean(normalized) && patterns.some((regex) => regex.test(normalized))
  );
}

function detectKidsTheme(strings = []) {
  return strings.some((value) => matchesAnyPattern(value, KIDS_HINT_PATTERNS));
}

function detectGenreCluster(strings = []) {
  const values = strings.filter(Boolean);
  for (const cluster of GENRE_CLUSTERS) {
    if (values.some((value) => matchesAnyPattern(value, cluster.patterns))) {
      return cluster.name;
    }
  }
  return null;
}

function detectScriptTag(strings = []) {
  const haystacks = strings.filter(Boolean);
  for (const pattern of SCRIPT_PATTERNS) {
    if (haystacks.some((value) => pattern.regex.test(value))) {
      return pattern.name === "latinExtended" ? "latin" : pattern.name;
    }
  }
  return null;
}

function tokenizeKeywords(input, limit = 5) {
  const normalized = normalizeComparableText(input);
  if (!normalized) {
    return [];
  }
  const unique = [];
  for (const token of normalized.split(/[^\p{L}\p{N}]+/u)) {
    if (token.length > 1 && !KEYWORD_STOP_WORDS.has(token)) {
      if (!unique.includes(token)) unique.push(token);
      if (unique.length >= limit) break;
    }
  }
  return unique;
}

function buildContextKeywords(title, channel, extraSources = []) {
  const keywordSet = new Set(tokenizeKeywords(title, 8));
  tokenizeKeywords(channel, 4).forEach((token) => keywordSet.add(token));
  extraSources.forEach((source) => {
    tokenizeKeywords(source, 6).forEach((token) => keywordSet.add(token));
  });
  return Array.from(keywordSet).slice(0, 20);
}

function deriveYearFromIsoDate(value) {
  const match = String(value ?? "").match(/^(\d{4})-\d{2}/);
  return match ? Number(match[1]) : null;
}

function yearFromRelative(amount, unit) {
  if (!Number.isFinite(amount)) {
    return null;
  }
  const computed = new Date();
  switch (unit?.toLowerCase()) {
    case "year":
      return computed.getFullYear() - amount;
    case "month":
      computed.setMonth(computed.getMonth() - amount, 1);
      return computed.getFullYear();
    case "week":
      computed.setDate(computed.getDate() - amount * 7);
      return computed.getFullYear();
    case "day":
      computed.setDate(computed.getDate() - amount);
      return computed.getFullYear();
    case "hour":
    case "minute":
      return computed.getFullYear();
    default:
      return null;
  }
}

// Only the explicit "N units ago" phrase is used, so numbers in titles or view
// counts are never mistaken for an upload year.
function deriveYearFromText(text) {
  const relative = normalizeWhitespace(text).match(
    /(\d+)\s+(year|month|week|day|hour|minute)s?\s+ago/i
  );
  return relative ? yearFromRelative(Number(relative[1]), relative[2]) : null;
}

function parseDurationSeconds(text) {
  if (!text) {
    return null;
  }
  const normalized = text.trim();
  const hmsMatch = normalized.match(/(?:(\d+):)?(\d{1,2}):(\d{2})/);
  if (hmsMatch) {
    const hours = Number(hmsMatch[1] ?? 0);
    const minutes = Number(hmsMatch[2] ?? 0);
    const seconds = Number(hmsMatch[3] ?? 0);
    return hours * 3600 + minutes * 60 + seconds;
  }
  const minutesMatch = normalized.match(
    /(\d+(?:\.\d+)?)\s*(minutes|minute|min)/i
  );
  if (minutesMatch) {
    return Math.round(Number(minutesMatch[1]) * 60);
  }
  return null;
}

// ==================== CURRENT VIDEO CONTEXT ====================
// The isolated world cannot read YouTube's page variables, so videoContext.js
// (MAIN world) posts the current video's public metadata on request.

function sanitizePageContext(value) {
  if (
    !value ||
    typeof value !== "object" ||
    typeof value.videoId !== "string" ||
    !/^[\w-]{11}$/.test(value.videoId)
  )
    return null;
  const text = (input, max = 300) =>
    typeof input === "string" ? input.slice(0, max) : "";
  const length = Number(value.lengthSeconds);
  return {
    videoId: value.videoId,
    title: text(value.title),
    author: text(value.author, 120),
    category: text(value.category, 80),
    uploadDate: text(value.uploadDate, 40),
    lengthSeconds: Number.isFinite(length) && length > 0 ? length : null,
    keywords: Array.isArray(value.keywords)
      ? value.keywords
          .filter((keyword) => typeof keyword === "string")
          .slice(0, 30)
          .map((keyword) => keyword.slice(0, 80))
      : []
  };
}

function handlePageMessage(event) {
  if (event.source !== window || event.origin !== location.origin) return;
  const data = event.data;
  if (data?.source !== "IPTUBE_PAGE" || data.type !== "VIDEO_CONTEXT") return;
  const context = sanitizePageContext(data.context);
  if (!context) return;
  pageVideoContext = context;
  if (context.videoId === getCurrentVideoId()) scheduleSidebarCurate();
}

function requestPageVideoContext(videoId) {
  const now = Date.now();
  if (
    lastContextRequest.videoId === videoId &&
    now - lastContextRequest.at < 1000
  )
    return;
  lastContextRequest = { videoId, at: now };
  window.postMessage(
    { source: "IPTUBE_SETTINGS", type: "VIDEO_CONTEXT_REQUEST" },
    location.origin
  );
}

function getCurrentVideoContext() {
  const videoId = getCurrentVideoId();
  const page = pageVideoContext?.videoId === videoId ? pageVideoContext : null;
  const title = normalizeWhitespace(
    page?.title ||
      document.querySelector("ytd-watch-metadata h1")?.textContent ||
      document.title.replace(/^\(\d+\)\s*/, "").replace(/ - YouTube$/i, "")
  );
  const channel = normalizeWhitespace(
    page?.author ||
      document.querySelector(
        "ytd-watch-metadata ytd-channel-name a, #owner ytd-channel-name a"
      )?.textContent
  );
  const category = normalizeWhitespace(page?.category);
  const extra = page?.keywords ?? [];
  const keywords = buildContextKeywords(title, channel, extra);
  return {
    videoId,
    title,
    channel,
    category,
    uploadYear: deriveYearFromIsoDate(page?.uploadDate),
    keywords,
    isKids: detectKidsTheme([title, channel, ...extra]),
    durationSeconds: page?.lengthSeconds ?? null,
    genreCluster: detectGenreCluster([title, channel, category, ...extra]),
    scriptTag: detectScriptTag([title, channel])
  };
}

// ==================== RECOMMENDATION METADATA ====================

function extractRecommendationMetadata(node) {
  const link = node.querySelector('a[href*="/watch?"]');
  let videoId = null;
  let isCollection = node.matches(SIDEBAR_COLLECTION_SELECTOR);
  try {
    if (link) {
      const target = new URL(link.getAttribute("href"), location.origin);
      videoId = target.searchParams.get("v");
      if (target.searchParams.get("list")) isCollection = true;
    }
  } catch {
    videoId = null;
  }
  const title = normalizeWhitespace(
    node.querySelector("#video-title, h3")?.textContent ||
      link?.getAttribute("title")
  );
  const channel = normalizeWhitespace(
    node.querySelector(
      "#channel-name #text, #channel-name a, [class*='metadata-row'] [class*='metadata-text']"
    )?.textContent
  );
  const durationText = node.querySelector(
    "ytd-thumbnail-overlay-time-status-renderer #text, badge-shape, [class*='thumbnail-badge'], [class*='time-status']"
  )?.textContent;
  const fullText = normalizeWhitespace(node.textContent);
  return {
    title,
    channel,
    videoId,
    isCollection,
    year: deriveYearFromText(fullText),
    isKids: detectKidsTheme([title, channel]),
    isWatched: Boolean(node.querySelector(WATCHED_OVERLAY_SELECTOR)),
    genreCluster: detectGenreCluster([title, channel]),
    scriptTag: detectScriptTag([title, channel]),
    durationSeconds: parseDurationSeconds(durationText)
  };
}

function computeRecommendationScore(context, metadata) {
  if (!context || !metadata) {
    return 0;
  }
  let score = 0;
  if (metadata.isCollection) {
    score -= 6;
  }
  if (metadata.isWatched) {
    score -= 4;
  }
  if (
    context.channel &&
    metadata.channel &&
    normalizeComparableText(context.channel) ===
      normalizeComparableText(metadata.channel)
  ) {
    score += 4;
  }
  if (context.uploadYear && metadata.year) {
    const delta = Math.abs(context.uploadYear - metadata.year);
    if (delta === 0) {
      score += 3;
    } else if (delta === 1) {
      score += 1;
    } else {
      score -= 1;
    }
  }
  const normalizedTitle = normalizeComparableText(metadata.title);
  context.keywords.forEach((keyword) => {
    if (keyword && normalizedTitle.includes(keyword)) {
      score += 1;
    }
  });
  if (context.isKids) {
    score += metadata.isKids ? 4 : -3;
  }
  if (context.durationSeconds && metadata.durationSeconds) {
    const delta = metadata.durationSeconds - context.durationSeconds;
    if (Math.abs(delta) <= DURATION_SLACK_SECONDS) {
      score += 2;
    } else if (delta < 0 && Math.abs(delta) <= MAX_DURATION_DELTA_SECONDS) {
      score += 1;
    } else if (delta > MAX_DURATION_DELTA_SECONDS) {
      score -= 2;
    }
  }
  if (context.genreCluster && metadata.genreCluster) {
    score += context.genreCluster === metadata.genreCluster ? 2 : -2;
  }
  if (context.scriptTag && metadata.scriptTag) {
    score += context.scriptTag === metadata.scriptTag ? 1 : -2;
  }
  return score;
}

// ==================== CURATION ====================

function getSidebarList() {
  const root = document.querySelector(
    "ytd-watch-next-secondary-results-renderer"
  );
  if (!root) return null;
  const groups = new Map();
  for (const node of root.querySelectorAll(SIDEBAR_ITEM_SELECTOR)) {
    // Skip nested matches (e.g. a lockup inside a compact renderer).
    if (node.parentElement?.closest(SIDEBAR_ITEM_SELECTOR)) continue;
    const container = node.parentElement;
    if (!container) continue;
    if (!groups.has(container)) groups.set(container, []);
    groups.get(container).push(node);
  }
  let best = null;
  for (const [container, items] of groups) {
    if (!best || items.length > best.items.length) best = { container, items };
  }
  return best;
}

function ensureCuratedSidebarBanner(context, curatedCount) {
  const host = document.querySelector("#secondary #related");
  const existing = document.getElementById(CURATED_BADGE_ID);
  if (!curatedCount || !context || !host) {
    existing?.remove();
    return;
  }
  const parts = [];
  if (context.uploadYear) parts.push(context.uploadYear);
  if (context.category) parts.push(context.category);
  const text = `Curated for ${parts.length ? parts.join(" • ") : "similar vibes"}`;
  if (existing) {
    // Avoid rewriting identical text: that would be a DOM change in the sidebar
    // and schedule another curation pass.
    if (existing.textContent !== text) existing.textContent = text;
    return;
  }
  const badge = document.createElement("div");
  badge.id = CURATED_BADGE_ID;
  badge.textContent = text;
  host.insertBefore(badge, host.firstChild);
}

function resetSidebarCuration() {
  document.getElementById(CURATED_BADGE_ID)?.remove();
  if (!sidebarCurationActive) return;
  sidebarCurationActive = false;
  document.querySelectorAll(`[${SIDEBAR_LIST_ATTR}]`).forEach((container) => {
    container.removeAttribute(SIDEBAR_LIST_ATTR);
    for (const child of container.children) child.style.removeProperty("order");
  });
  document
    .querySelectorAll(`[${SIDEBAR_DUPLICATE_ATTR}], [${CURATED_ATTR}]`)
    .forEach((node) => {
      node.removeAttribute(SIDEBAR_DUPLICATE_ATTR);
      node.removeAttribute(CURATED_ATTR);
    });
}

function curateWatchSidebar() {
  if (!isWatchPage() || !sidebarSetting("smartSidebar")) {
    resetSidebarCuration();
    return;
  }
  const videoId = getCurrentVideoId();
  if (!videoId) {
    return;
  }
  if (pageVideoContext?.videoId !== videoId) {
    requestPageVideoContext(videoId);
  }
  const list = getSidebarList();
  if (!list || !list.items.length) {
    return;
  }
  const context = getCurrentVideoContext();
  const ranked = list.items
    .map((node, originalIndex) => {
      const metadata = extractRecommendationMetadata(node);
      return {
        node,
        metadata,
        score: computeRecommendationScore(context, metadata),
        originalIndex
      };
    })
    .sort((a, b) => b.score - a.score || a.originalIndex - b.originalIndex);
  const seenVideoIds = new Set([videoId]);
  let curatedCount = 0;
  ranked.forEach(({ node, metadata, score }, rank) => {
    const order = String(rank + 1);
    if (node.style.order !== order) node.style.order = order;
    const duplicate = Boolean(
      metadata.videoId &&
      !metadata.isCollection &&
      seenVideoIds.has(metadata.videoId)
    );
    node.toggleAttribute(SIDEBAR_DUPLICATE_ATTR, duplicate);
    if (metadata.videoId && !metadata.isCollection)
      seenVideoIds.add(metadata.videoId);
    if (!duplicate && score >= CURATED_SCORE_THRESHOLD) {
      node.setAttribute(CURATED_ATTR, "true");
      curatedCount += 1;
    } else {
      node.removeAttribute(CURATED_ATTR);
    }
  });
  // Non-recommendation children (the infinite-scroll loader) stay last.
  const items = new Set(list.items);
  for (const child of list.container.children) {
    if (items.has(child)) continue;
    const order = child.matches("ytd-continuation-item-renderer")
      ? "100000"
      : "0";
    if (child.style.order !== order) child.style.order = order;
  }
  list.container.setAttribute(SIDEBAR_LIST_ATTR, "");
  sidebarCurationActive = true;
  ensureCuratedSidebarBanner(context, curatedCount);
}

function scheduleSidebarCurate() {
  if (sidebarCurateHandle) {
    clearTimeout(sidebarCurateHandle);
  }
  sidebarCurateHandle = setTimeout(() => {
    sidebarCurateHandle = null;
    try {
      curateWatchSidebar();
    } catch (error) {
      console.debug("[IPTUBE] sidebar curation failed", error);
    }
  }, SIDEBAR_CURATE_DEBOUNCE_MS);
}

// ==================== RELATED CHIP (opt-in) ====================
// Selects the "Related" filter once per video. It never re-selects after the
// user picks another chip.
const RELATED_CHIP_PATTERN = /^(related|ذات صلة|similar)/i;

function getChipButton(chipRenderer) {
  if (!chipRenderer) {
    return null;
  }
  return (
    chipRenderer.querySelector("button[role='tab']") ||
    chipRenderer.querySelector("chip-shape button") ||
    chipRenderer.shadowRoot?.querySelector?.("button[role='tab'], button") ||
    null
  );
}

function selectRelatedChip() {
  if (!sidebarSetting("autoRelatedChip") || !isWatchPage()) return;
  const videoId = getCurrentVideoId();
  if (!videoId || chipSelectedFor === videoId) return;
  const chips = document.querySelectorAll(
    "#secondary yt-chip-cloud-chip-renderer"
  );
  for (const chip of chips) {
    if (!RELATED_CHIP_PATTERN.test(normalizeWhitespace(chip.textContent)))
      continue;
    chipSelectedFor = videoId;
    const button = getChipButton(chip) || chip;
    if (
      button.getAttribute("aria-selected") !== "true" &&
      !chip.hasAttribute("selected")
    )
      button.click();
    return;
  }
}

function scheduleChipSelection() {
  if (chipSelectionHandle) {
    clearTimeout(chipSelectionHandle);
  }
  chipSelectionHandle = setTimeout(() => {
    chipSelectionHandle = null;
    try {
      selectRelatedChip();
    } catch (error) {
      console.debug("[IPTUBE] chip selection failed", error);
    }
  }, 150);
}

function cancelSidebarWork() {
  if (sidebarCurateHandle) {
    clearTimeout(sidebarCurateHandle);
    sidebarCurateHandle = null;
  }
  if (chipSelectionHandle) {
    clearTimeout(chipSelectionHandle);
    chipSelectionHandle = null;
  }
  window.removeEventListener("message", handlePageMessage);
}

function bindSidebarCurator() {
  if (sidebarCuratorBound) {
    return;
  }
  sidebarCuratorBound = true;
  window.addEventListener("message", handlePageMessage);
  scheduleSidebarCurate();
  scheduleChipSelection();

  const handleNavigation = () => {
    _commentsFixApplied = false;
    scheduleSidebarCurate();
    scheduleChipSelection();
  };
  // YouTube's navigation events bubble from the app to document and window;
  // one capturing listener on document is enough.
  ["yt-navigate-finish", "yt-page-data-updated"].forEach((eventName) =>
    document.addEventListener(eventName, handleNavigation, true)
  );
  window.addEventListener("popstate", handleNavigation, true);
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes[FeatureSettings.STORAGE_KEY]) {
      scheduleSidebarCurate();
      scheduleChipSelection();
    }
  });
}
