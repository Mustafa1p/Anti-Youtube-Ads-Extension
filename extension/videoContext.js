// MAIN world: the isolated-world sidebar curator cannot read YouTube's page
// variables, so this posts the current video's public metadata when asked.
// Only plain strings and numbers are sent; nothing is read from the message.
(() => {
  "use strict";
  function readContext() {
    try {
      const player = document.getElementById("movie_player");
      const response = player?.getPlayerResponse?.();
      const details = response?.videoDetails;
      if (!details || typeof details.videoId !== "string") return null;
      const micro = response.microformat?.playerMicroformatRenderer || {};
      return {
        videoId: details.videoId,
        title: String(details.title || ""),
        author: String(details.author || ""),
        keywords: Array.isArray(details.keywords)
          ? details.keywords.slice(0, 30).map(String)
          : [],
        lengthSeconds: Number(details.lengthSeconds) || null,
        category: String(micro.category || ""),
        uploadDate: String(micro.uploadDate || micro.publishDate || "")
      };
    } catch {
      // Player methods can disappear while YouTube replaces its player.
      return null;
    }
  }
  function publish() {
    const context = readContext();
    if (context)
      window.postMessage(
        { source: "IPTUBE_PAGE", type: "VIDEO_CONTEXT", context },
        location.origin
      );
  }
  window.addEventListener("message", (event) => {
    if (
      event.source !== window ||
      event.origin !== location.origin ||
      event.data?.source !== "IPTUBE_SETTINGS" ||
      event.data.type !== "VIDEO_CONTEXT_REQUEST"
    )
      return;
    publish();
  });
  document.addEventListener("yt-page-data-updated", publish);
})();
