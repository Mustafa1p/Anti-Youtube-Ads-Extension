// MAIN world, document_start. Registered by adBlockingService.js only while ad
// blocking is saved as on, and runs just before earlyPatch.js. It marks cleanup
// as on immediately, so the first player response of a page load is covered.
// playbackSafety.js still applies live pause/resume changes to the same attribute.
(() => {
  "use strict";
  const attribute = "data-iptube-ad-cleanup";
  const mark = () => {
    const root = document.documentElement;
    if (!root) return false;
    if (!root.hasAttribute(attribute)) root.setAttribute(attribute, "on");
    return true;
  };
  if (!mark()) {
    const observer = new MutationObserver(() => {
      if (mark()) observer.disconnect();
    });
    observer.observe(document, { childList: true });
  }
})();
