// Optional integration check. Requires Playwright and its Chromium browser.
const path = require("node:path");
const fs = require("node:fs");
const assert = require("node:assert/strict");
(async () => {
  const playwrightModule = process.env.PLAYWRIGHT_MODULE || "playwright";
  let playwrightPath;
  try {
    playwrightPath = require.resolve(playwrightModule);
  } catch (error) {
    if (error.code !== "MODULE_NOT_FOUND") throw error;
    throw new Error(
      `Cannot load Playwright (${playwrightModule}). ` +
        "Install it with: npm install --no-save playwright\n" +
        "Then install Chromium with: npx playwright install chromium\n" +
        "Run again with: npm run test:browser\n" +
        "If using PLAYWRIGHT_MODULE, check that it points to an installed Playwright module.",
      { cause: error }
    );
  }
  const { chromium } = require(playwrightPath);
  const ext =
    process.env.EXTENSION_UNDER_TEST || path.resolve(__dirname, "../extension");
  fs.mkdirSync(path.resolve("output"), { recursive: true });
  const context = await chromium.launchPersistentContext(
    fs.mkdtempSync(path.resolve("output/iptube-smoke-")),
    {
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
      channel: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
        ? undefined
        : "chromium",
      headless: true,
      args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`]
    }
  );
  try {
    const worker =
      context.serviceWorkers()[0] ||
      (await context.waitForEvent("serviceworker"));
    const id = new URL(worker.url()).host;
    const errors = [];
    worker.on("console", (msg) => {
      if (msg.type() === "error") errors.push(msg.text());
    });
    await context.route("https://www.youtube.com/**", async (route) => {
      if (route.request().isNavigationRequest())
        return route.fulfill({
          contentType: "text/html",
          body: '<!doctype html><html><head></head><body><div id="movie_player"><video class="html5-main-video"></video></div><div id="fixture"></div></body></html>'
        });
      await route.abort();
    });
    await worker.evaluate(() =>
      chrome.storage.local.set({ adBlockingEnabled: true })
    );
    const page = await context.newPage();
    await page.goto("https://www.youtube.com/watch?v=SkcO47UDzzY");
    await page.waitForFunction(
      () =>
        document.documentElement.getAttribute("data-iptube-ad-cleanup") === "on"
    );
    assert.equal(
      await page.evaluate(
        () =>
          JSON.parse(
            '{"playabilityStatus":{"status":"OK"},"streamingData":{},"adPlacements":[1]}'
          ).adPlacements
      ),
      undefined
    );
    assert.equal(
      await page.evaluate(
        () =>
          JSON.parse(
            '{"playabilityStatus":{"status":"UNPLAYABLE","reason":"Ad blockers violate Terms of Service"}}'
          ).playabilityStatus.status
      ),
      "UNPLAYABLE"
    );
    // Home cards must fill their grid cell with or without YouTube's
    // rendered-from-rich-grid attribute. Shelf cards keep YouTube's width, which
    // the default theme's card padding must not enlarge.
    await page.setViewportSize({ width: 1600, height: 900 });
    const grid = await page.evaluate(() => {
      const style = document.createElement("style");
      style.textContent =
        "ytd-rich-grid-renderer, ytd-rich-item-renderer, ytd-rich-section-renderer { display: block }" +
        "ytd-rich-item-renderer { width: calc(100% / var(--ytd-rich-grid-items-per-row) - 16px); margin: 0 8px }";
      document.head.append(style);
      const fixture = document.getElementById("fixture");
      const card = (name, attribute = "") =>
        `<ytd-rich-item-renderer data-card="${name}" ${attribute}><div id="content">video</div></ytd-rich-item-renderer>`;
      fixture.innerHTML =
        '<ytd-rich-grid-renderer style="width:1600px"><div id="contents" class="ytd-rich-grid-renderer">' +
        card("marked", "rendered-from-rich-grid") +
        card("unmarked") +
        `<ytd-rich-grid-row><div id="contents" class="ytd-rich-grid-row">${card("row")}</div></ytd-rich-grid-row>` +
        `<ytd-rich-section-renderer><div id="contents" class="ytd-rich-shelf-renderer">${card("shelf")}</div></ytd-rich-section-renderer>` +
        "</div></ytd-rich-grid-renderer>";
      const widths = Object.fromEntries(
        [...fixture.querySelectorAll("[data-card]")].map((item) => [
          item.dataset.card,
          Math.round(item.getBoundingClientRect().width)
        ])
      );
      fixture.replaceChildren();
      style.remove();
      return widths;
    });
    // (1600 - 3 gaps of 16) / 4 = 388; the shelf card is 1600 / 4 - 16 = 384.
    assert.deepEqual(grid, {
      marked: 388,
      unmarked: 388,
      row: 388,
      shelf: 384
    });
    const popup = await context.newPage();
    await popup.goto(`chrome-extension://${id}/popup.html`);
    await popup.locator("#adBlockingEnabled:not([disabled])").waitFor();
    assert.equal(await popup.locator("#adBlockingEnabled").isChecked(), true);
    await popup.locator("#adBlockingEnabled").uncheck();
    await popup.waitForFunction(
      () => document.getElementById("adBlockingEnabled").disabled === false
    );
    await page.waitForFunction(
      () =>
        document.documentElement.getAttribute("data-iptube-ad-cleanup") ===
        "off"
    );
    assert.deepEqual(
      await worker.evaluate(() =>
        chrome.declarativeNetRequest.getEnabledRulesets()
      ),
      []
    );
    await page.reload();
    await page.waitForFunction(
      () =>
        document.documentElement.getAttribute("data-iptube-ad-cleanup") ===
        "off"
    );
    assert.deepEqual(
      await page.evaluate(
        () =>
          JSON.parse(
            '{"playabilityStatus":{"status":"OK"},"streamingData":{},"adPlacements":[1]}'
          ).adPlacements
      ),
      [1]
    );
    await popup.reload();
    await popup.locator("#adBlockingEnabled:not([disabled])").waitFor();
    assert.equal(await popup.locator("#adBlockingEnabled").isChecked(), false);
    await popup.locator("#adBlockingEnabled").check();
    await popup.waitForFunction(
      () => document.getElementById("adBlockingEnabled").disabled === false
    );
    await page.waitForFunction(
      () =>
        document.documentElement.getAttribute("data-iptube-ad-cleanup") === "on"
    );
    assert.deepEqual(
      await worker.evaluate(() =>
        chrome.declarativeNetRequest.getEnabledRulesets()
      ),
      ["youtube_rules"]
    );
    await page.evaluate(() =>
      document
        .getElementById("fixture")
        .appendChild(
          document.createElement("ytd-enforcement-message-view-model")
        )
    );
    await page.locator("#iptube-playback-recovery button").waitFor();
    await page.screenshot({ path: "output/playback-recovery.png" });
    await page.locator("#iptube-playback-recovery button").click();
    await page.waitForFunction(
      () =>
        document.documentElement.getAttribute("data-iptube-ad-cleanup") ===
        "off"
    );
    assert.deepEqual(
      await worker.evaluate(() =>
        chrome.declarativeNetRequest.getEnabledRulesets()
      ),
      []
    );
    const stored = await worker.evaluate(() =>
      chrome.storage.local.get("adBlockingEnabled")
    );
    assert.equal(stored.adBlockingEnabled, false);
    assert.deepEqual(errors, [], "Service worker console errors occurred");
    console.log(
      JSON.stringify({
        passed: true,
        browserVersion: context.browser().version(),
        checks: [
          "real MV3 worker loaded",
          "scoped pruning",
          "error preservation",
          "home grid card widths",
          "popup pause",
          "DNR disabled",
          "page reload paused",
          "popup persisted",
          "resume DNR",
          "enforcement recovery button"
        ],
        workerErrors: errors
      })
    );
  } finally {
    await context.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
