// Classic content script: shares the isolated-world scope with contentScript.js.
// Ad, Shorts and end-screen hiding now lives in layout.css (CSS only, gated by
// root classes/attributes), so YouTube keeps ownership of its DOM nodes.
const SUPER_VOLUME_MAX = 500;
const SUPER_VOLUME_MIN = 0;
const SUPER_VOLUME_DEFAULT = 100;
const SUPER_VOLUME_STEP = 5;
const SUPER_VOLUME_FAST_STEP = 25;
const SUPER_VOLUME_STORAGE_KEY = "iptubeVolumePercent";
const SUPER_VOLUME_LEGACY_KEY = "ctf-super-volume-percent";
const VIDEO_LOOP_STORAGE_KEY = "ctf-video-loop-enabled";
const VIDEO_LOOP_DEFAULT = false;

// Optional "smart sidebar": re-orders recommendations, never removes them.
const SIDEBAR_CURATE_DEBOUNCE_MS = 250;
const CURATED_BADGE_ID = "ctf-curated-sidebar-label";
const CURATED_ATTR = "data-ctf-curated";
const SIDEBAR_LIST_ATTR = "data-iptube-sidebar-list";
const SIDEBAR_DUPLICATE_ATTR = "data-iptube-duplicate";
const CURATED_SCORE_THRESHOLD = 4;
const SIDEBAR_ITEM_SELECTOR =
  "ytd-compact-video-renderer, yt-lockup-view-model, ytd-compact-radio-renderer, ytd-compact-playlist-renderer, ytd-compact-movie-renderer";
const SIDEBAR_COLLECTION_SELECTOR =
  "ytd-compact-radio-renderer, ytd-compact-playlist-renderer, ytd-compact-movie-renderer";
const WATCHED_OVERLAY_SELECTOR =
  "ytd-thumbnail-overlay-resume-playback-renderer, ytd-thumbnail-overlay-playback-status-renderer, yt-thumbnail-overlay-progress-bar-view-model, [class*='resume-playback']";
const MAX_DURATION_DELTA_SECONDS = 60;
const DURATION_SLACK_SECONDS = 15;
const KIDS_KEYWORD_HINTS = [
  "kids",
  "child",
  "children",
  "toddler",
  "toddlers",
  "baby",
  "nursery",
  "nursery rhyme",
  "nursery rhymes",
  "lullaby",
  "phonics",
  "preschool",
  "pre-school",
  "kindergarten",
  "sing along",
  "sing-along",
  "storytime",
  "wheels on the bus",
  "baby shark",
  "cocomelon",
  "pinkfong",
  "kids songs",
  "kids song",
  "nursery song"
];

function escapeKeywordPattern(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Whole-word matching: "rap" must not match "trap" inside "therapy", "kids" not "skids".
function compileKeywords(list) {
  return list.map(
    (hint) =>
      new RegExp(
        `(?:^|[^\\p{L}\\p{N}])${escapeKeywordPattern(hint.toLowerCase())}(?:[^\\p{L}\\p{N}]|$)`,
        "u"
      )
  );
}

const KIDS_HINT_PATTERNS = compileKeywords(KIDS_KEYWORD_HINTS);
// Neutral, genre-level keywords only (no personal names or artists).
const GENRE_CLUSTERS = [
  {
    name: "arabicMusic",
    keywords: ["arabic music", "khaleeji", "اغنية", "أغنية", "خليجي", "طرب"]
  },
  {
    name: "turkishMusic",
    keywords: ["turkish music", "türkçe", "türkü", "müzik"]
  },
  {
    name: "afroBeat",
    keywords: ["amapiano", "afrobeat", "afrobeats", "afro-beat", "gqom"]
  },
  {
    name: "latinUrban",
    keywords: ["reggaeton", "perreo", "urbano", "latin trap", "bachata"]
  },
  {
    name: "hipHop",
    keywords: ["hip hop", "hip-hop", "rap", "trap", "drill", "g-funk"]
  },
  { name: "pop", keywords: ["pop", "k-pop", "r&b", "dance pop"] },
  {
    name: "electronic",
    keywords: [
      "edm",
      "electronic",
      "techno",
      "house music",
      "trance",
      "dubstep"
    ]
  },
  { name: "rock", keywords: ["rock", "metal", "punk", "grunge"] },
  {
    name: "gaming",
    keywords: ["gameplay", "walkthrough", "let's play", "speedrun"]
  }
].map((cluster) =>
  Object.freeze({ ...cluster, patterns: compileKeywords(cluster.keywords) })
);
const SCRIPT_PATTERNS = [
  { name: "arabic", regex: /[؀-ۿ]/ },
  { name: "cyrillic", regex: /[Ѐ-ӿ]/ },
  { name: "latinExtended", regex: /[çğıöşüáéíóúñãõ]/i },
  { name: "latin", regex: /[A-Za-z]/ }
];
const KEYWORD_STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "but",
  "by",
  "for",
  "from",
  "in",
  "into",
  "is",
  "it",
  "of",
  "on",
  "or",
  "that",
  "the",
  "to",
  "was",
  "were",
  "with",
  "official",
  "video",
  "music",
  "lyrics",
  "lyric",
  "hd",
  "4k"
]);
