// Prove important tests detect deliberately broken production code in temporary copies.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const assert = require("node:assert/strict");
const { root } = require("./project.cjs");

const cases = [
  {
    name: "lost concurrent counter updates",
    file: "background.js",
    from: "pendingCountOperation.then(operation)",
    to: "Promise.resolve().then(operation)",
    testFile: "extension.test.cjs",
    testName: "concurrent blocked requests do not lose counter increments"
  },
  {
    name: "browser or extension updates erase the blocked counter",
    file: "background.js",
    from: 'if (details?.reason === "install") {',
    to: "if (details) {",
    testFile: "extension.test.cjs",
    testName: "updates of the extension or browser keep the blocked counter"
  },
  {
    name: "volume applied twice (squared loudness)",
    file: "mediaControls.js",
    from: "? Math.max(1, superVolumePercent / 100)",
    to: "? superVolumePercent / 100",
    testFile: "media.test.cjs",
    testName: "the heard level matches the volume slider below and above 100%"
  },
  {
    name: "spatial audio paths stack on every toggle",
    file: "mediaControls.js",
    from: "  source.disconnect();\n",
    to: "\n",
    testFile: "media.test.cjs",
    testName:
      "spatial audio can be toggled repeatedly without stacking audio paths"
  },
  {
    name: "suspended audio context silences playback",
    file: "mediaControls.js",
    from: 'if (superVolumeAudioCtx.state !== "running") {',
    to: "if (false) {",
    testFile: "media.test.cjs",
    testName:
      "a suspended audio context never silences playback before a user gesture"
  },
  {
    name: "arrow keys hijacked outside the player",
    file: "mediaControls.js",
    from: "|| !isPlayerKeyTarget(event.target)",
    to: "",
    testFile: "media.test.cjs",
    testName: "arrow keys change volume only while the player has focus"
  },
  {
    name: "saved loop preference overrides YouTube's own loop",
    file: "mediaControls.js",
    from: "  if (loopAppliedKey === key) {",
    to: "  if (false) {",
    testFile: "media.test.cjs",
    testName:
      "the saved loop preference applies once per video and never overrides YouTube's own loop"
  },
  {
    name: "SponsorBlock gives up when the official server is down",
    file: "sponsorBlockService.js",
    from: "if (response.status === 429 || response.status >= 500) continue;",
    to: "if (response.status === 429 || response.status >= 500) return [];",
    testFile: "features.test.cjs",
    testName:
      "SponsorBlock uses the official API and falls back to the mirror only when it fails"
  },
  {
    name: "smart sidebar keeps its order after being switched off",
    file: "sidebar.js",
    from: 'for (const child of container.children) child.style.removeProperty("order");',
    to: "",
    testFile: "sidebar.test.cjs",
    testName: "the smart sidebar reorders recommendations without removing any"
  },
  {
    name: "SponsorBlock ignores the saved opt-in",
    file: "sponsorBlockService.js",
    from: "if (!settings.sponsorBlock || !categories.length) return [];",
    to: "if (!categories.length) return [];",
    testFile: "features.test.cjs",
    testName:
      "SponsorBlock is opt in and rejects invalid video IDs before networking"
  },
  {
    name: "stale responses affect the next video",
    file: "browserFeatures.js",
    from: "if (!active || requestGeneration !== generation) return;",
    to: "if (!active) return;",
    testFile: "features.test.cjs",
    testName:
      "segment skipping merges overlaps, ignores ads, and discards stale navigation responses"
  }
];

const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "iptube-tests-"));
try {
  for (const [index, mutation] of cases.entries()) {
    const directory = path.join(temporaryRoot, String(index));
    fs.cpSync(path.join(root, "extension"), path.join(directory, "extension"), {
      recursive: true
    });
    fs.cpSync(path.join(root, "tests"), path.join(directory, "tests"), {
      recursive: true
    });
    const target = path.join(directory, "extension", mutation.file);
    const original = fs.readFileSync(target, "utf8");
    assert.ok(
      original.includes(mutation.from),
      `Mutation target changed: ${mutation.file}`
    );
    fs.writeFileSync(target, original.replace(mutation.from, mutation.to));
    const result = spawnSync(
      process.execPath,
      [
        "--test",
        "--test-reporter=tap",
        `--test-name-pattern=${mutation.testName}`,
        path.join(directory, "tests", mutation.testFile)
      ],
      { encoding: "utf8", timeout: 15000 }
    );
    if (result.error) throw result.error;
    assert.notEqual(
      result.status,
      0,
      `A regression escaped the test: ${mutation.name}`
    );
    assert.ok(
      result.stdout.includes("ERR_ASSERTION") &&
        result.stdout.includes(mutation.testName),
      `Failure was not the expected assertion: ${mutation.name}\n${result.stdout}\n${result.stderr}`
    );
    console.log(`Detected regression: ${mutation.name}`);
  }
} finally {
  // Verify the exact temporary directory before recursive cleanup on every OS.
  assert.equal(
    path.dirname(path.resolve(temporaryRoot)),
    path.resolve(os.tmpdir())
  );
  assert.ok(path.basename(temporaryRoot).startsWith("iptube-tests-"));
  fs.rmSync(temporaryRoot, { recursive: true, force: true });
}
console.log(
  `All ${cases.length} deliberately introduced regressions were caught. Production files were unchanged.`
);
