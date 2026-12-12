const assert = require("node:assert/strict");
const { test } = require("node:test");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const source = (name) =>
  readFileSync(path.join(__dirname, "..", "extension", name), "utf8");

// Just enough of an element for the sidebar curator.
function element(tagName, { text = "", find = {} } = {}) {
  const attributes = new Map();
  const order = new Map();
  return {
    tagName,
    textContent: text,
    parentElement: null,
    children: [],
    style: {
      get order() {
        return order.get("order") ?? "";
      },
      set order(value) {
        order.set("order", value);
      },
      removeProperty: (name) => order.delete(name)
    },
    matches: (selector) =>
      selector.split(",").some((part) => part.trim() === tagName),
    closest: () => null,
    querySelector: (selector) => {
      for (const [key, value] of Object.entries(find))
        if (selector.includes(key)) return value;
      return null;
    },
    setAttribute: (name, value) => attributes.set(name, String(value)),
    getAttribute: (name) => attributes.get(name) ?? null,
    hasAttribute: (name) => attributes.has(name),
    removeAttribute: (name) => attributes.delete(name),
    toggleAttribute(name, force) {
      if (force) attributes.set(name, "");
      else attributes.delete(name);
      return force;
    }
  };
}

function recommendation(videoId, title, channel, { list = false } = {}) {
  const href = `/watch?v=${videoId}${list ? "&list=RD" + videoId : ""}`;
  return element("yt-lockup-view-model", {
    text: `${title} ${channel} 1 year ago`,
    find: {
      'a[href*="/watch?"]': { getAttribute: () => href },
      "#video-title": { textContent: title },
      "#channel-name": { textContent: channel }
    }
  });
}

function sidebarPage(settings) {
  const container = element("div");
  const items = [
    recommendation("aaaaaaaaaaa", "Cooking pasta at home", "Kitchen Daily"),
    recommendation("bbbbbbbbbbb", "Mix playlist", "YouTube", { list: true }),
    recommendation("ccccccccccc", "Space rocket launch live", "Orbit Channel"),
    recommendation("ddddddddddd", "Space rocket landing", "Orbit Channel"),
    recommendation("ccccccccccc", "Space rocket launch live", "Orbit Channel")
  ];
  const loader = element("ytd-continuation-item-renderer");
  container.children = [...items, loader];
  items.forEach((item) => {
    item.parentElement = container;
  });
  let banner = null;
  const host = {
    firstChild: null,
    insertBefore(node) {
      banner = node;
      node.remove = () => {
        banner = null;
      };
    }
  };
  const results = {
    querySelectorAll: () => items
  };
  const context = vm.createContext({
    URL,
    URLSearchParams,
    console,
    Date,
    location: {
      pathname: "/watch",
      search: "?v=zzzzzzzzzzz",
      origin: "https://www.youtube.com"
    },
    window: {
      location: { pathname: "/watch", search: "?v=zzzzzzzzzzz" },
      postMessage() {}
    },
    PageSettings: { get: () => settings },
    document: {
      title: "Rocket launch from orbit - YouTube",
      createElement: () => ({}),
      getElementById: (id) =>
        id === "ctf-curated-sidebar-label" ? banner : null,
      querySelector: (selector) => {
        if (selector === "ytd-watch-next-secondary-results-renderer")
          return results;
        if (selector === "#secondary #related") return host;
        if (selector.includes("watch-metadata h1"))
          return { textContent: "Rocket launch from orbit" };
        if (selector.includes("channel-name"))
          return { textContent: "Orbit Channel" };
        return null;
      },
      querySelectorAll: (selector) =>
        [container, ...items].filter((node) =>
          selector
            .split(",")
            .some((part) => node.hasAttribute(part.trim().slice(1, -1)))
        )
    }
  });
  vm.runInContext(source("contentConfig.js"), context);
  vm.runInContext("let _commentsFixApplied = false;", context);
  vm.runInContext(source("sidebar.js"), context);
  return {
    run: (code) => vm.runInContext(code, context),
    items,
    loader,
    container,
    banner: () => banner
  };
}

test("the smart sidebar reorders recommendations without removing any", () => {
  const settings = { smartSidebar: true };
  const page = sidebarPage(settings);
  page.run("curateWatchSidebar()");
  const [cooking, mix, launch, landing, duplicate] = page.items;
  const order = (node) => Number(node.style.order);
  // Same channel and topic first; mixes and playlists last; the loader stays at the end.
  assert.ok(order(launch) < order(cooking));
  assert.ok(order(landing) < order(cooking));
  assert.ok(order(cooking) < order(mix));
  assert.equal(page.loader.style.order, "100000");
  // Nothing is removed: only an exact repeat is marked for hiding.
  assert.equal(page.container.children.length, 6);
  assert.equal(duplicate.hasAttribute("data-iptube-duplicate"), true);
  assert.equal(launch.hasAttribute("data-iptube-duplicate"), false);
  assert.equal(launch.getAttribute("data-ctf-curated"), "true");
  assert.ok(page.banner());
  // A second pass changes nothing, so it cannot trigger another mutation pass.
  const text = page.banner().textContent;
  page.run("curateWatchSidebar()");
  assert.equal(page.banner().textContent, text);
  // Turning it off restores YouTube's own order.
  settings.smartSidebar = false;
  page.run("curateWatchSidebar()");
  for (const node of [...page.items, page.loader])
    assert.equal(node.style.order, "", node.tagName);
  assert.equal(duplicate.hasAttribute("data-iptube-duplicate"), false);
  assert.equal(page.banner(), null);
});

test("the smart sidebar is off by default and leaves the list untouched", () => {
  const page = sidebarPage({});
  page.run("curateWatchSidebar()");
  for (const node of page.items) assert.equal(node.style.order, "");
  assert.equal(page.banner(), null);
});

test("upload years come only from an explicit 'ago' phrase", () => {
  const page = sidebarPage({});
  const year = new Date().getFullYear();
  assert.equal(
    page.run("deriveYearFromText('Top 2010 hits · 3 years ago')"),
    year - 3
  );
  assert.equal(
    page.run("deriveYearFromText('Top 2010 hits · 1.2M views')"),
    null
  );
});

test("kids hints match whole words only", () => {
  const page = sidebarPage({});
  assert.equal(
    page.run("detectKidsTheme(['Nursery rhymes for toddlers'])"),
    true
  );
  assert.equal(
    page.run("detectKidsTheme(['Learn 123 colors of the abc'])"),
    false
  );
  assert.equal(page.run("detectKidsTheme(['Skidrow live set'])"), false);
});
