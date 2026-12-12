// Runs in the service worker. Accepts video IDs, never caller-provided URLs.
const SponsorBlockService = (() => {
  const cache = new Map();
  const inFlight = new Map();
  const CACHE_TTL_MS = 30 * 60 * 1000;
  const SERVERS = Object.freeze([
    "https://sponsor.ajay.app",
    "https://sponsorblock.inf.re"
  ]);

  function normalizeSegments(segments, categories) {
    if (!Array.isArray(segments)) return [];
    return segments
      .filter(
        (item) =>
          item &&
          categories.includes(item.category) &&
          (item.actionType === undefined || item.actionType === "skip") &&
          Array.isArray(item.segment) &&
          item.segment.length === 2 &&
          item.segment.every(Number.isFinite) &&
          item.segment[0] >= 0 &&
          item.segment[1] > item.segment[0]
      )
      .map((item) => ({
        category: item.category,
        segment: item.segment.slice()
      }))
      .sort((a, b) => a.segment[0] - b.segment[0]);
  }

  async function lookup(videoId, categories) {
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(videoId)
    );
    const prefix = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, "0")
    )
      .join("")
      .slice(0, 4);
    let lastError;
    // The official API first; the mirror only when it is unreachable or overloaded.
    for (const server of SERVERS) {
      const url = new URL(`${server}/api/skipSegments/${prefix}`);
      url.searchParams.set("categories", JSON.stringify(categories));
      let response;
      try {
        response = await fetch(url.href, {
          credentials: "omit",
          signal: AbortSignal.timeout(8000)
        });
      } catch (error) {
        lastError = error;
        continue;
      }
      if (response.status === 404) return [];
      if (!response.ok) {
        lastError = new Error(`SponsorBlock HTTP ${response.status}`);
        if (response.status === 429 || response.status >= 500) continue;
        throw lastError;
      }
      const data = await response.json();
      if (!Array.isArray(data))
        throw new Error("Invalid SponsorBlock response");
      return normalizeSegments(
        data.find((item) => item?.videoID === videoId)?.segments,
        categories
      );
    }
    throw lastError ?? new Error("SponsorBlock unavailable");
  }

  async function getSegments(videoId) {
    if (typeof videoId !== "string" || !/^[\w-]{11}$/.test(videoId))
      throw new Error("Invalid video ID");
    const settings = await FeatureSettings.load();
    const categories = settings.sponsorCategories;
    if (!settings.sponsorBlock || !categories.length) return [];
    const key = `${videoId}:${categories.slice().sort().join(",")}`;
    const cached = cache.get(key);
    if (cached && cached.expires > Date.now()) return cached.segments;
    if (inFlight.has(key)) return inFlight.get(key);
    const request = lookup(videoId, categories)
      .then((segments) => {
        if (cache.size >= 100) cache.delete(cache.keys().next().value);
        cache.set(key, { segments, expires: Date.now() + CACHE_TTL_MS });
        return segments;
      })
      .finally(() => inFlight.delete(key));
    inFlight.set(key, request);
    return request;
  }

  return Object.freeze({ SERVERS, getSegments, normalizeSegments });
})();
