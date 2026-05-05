"use strict";

(function installPageBridge() {
  if (window.__XVDL_PAGE_INSTALLED__) {
    return;
  }
  window.__XVDL_PAGE_INSTALLED__ = true;

  const PAGE_SOURCE = "xvdl-page";
  const CONTENT_SOURCE = "xvdl-content";
  const cache = new Map();
  const relevantGlobalKeys = [
    "__INITIAL_STATE__",
    "__INITIAL_DATA__",
    "__SCRIPTS_LOADED__"
  ];

  bootstrap();
  installFetchHook();
  installXhrHook();
  window.addEventListener("message", handleMessage);

  function bootstrap() {
    for (const key of relevantGlobalKeys) {
      const candidate = window[key];
      if (candidate) {
        processPayload(candidate);
      }
    }
  }

  function handleMessage(event) {
    if (event.source !== window) {
      return;
    }

    const data = event.data;
    if (!data || data.source !== CONTENT_SOURCE) {
      return;
    }

    if (data.type === "XVDL_REQUEST_MEDIA") {
      const tweetId = data.payload?.tweetId;
      if (!tweetId) {
        return;
      }

      const media = cache.get(tweetId);
      if (media) {
        emit("XVDL_MEDIA_RESPONSE", media);
        return;
      }

      bootstrap();
      const refreshedMedia = cache.get(tweetId);
      if (refreshedMedia) {
        emit("XVDL_MEDIA_RESPONSE", refreshedMedia);
      }
    }
  }

  function emit(type, payload) {
    window.postMessage(
      {
        source: PAGE_SOURCE,
        type,
        payload
      },
      window.location.origin
    );
  }

  function installFetchHook() {
    const originalFetch = window.fetch;
    if (typeof originalFetch !== "function") {
      return;
    }

    window.fetch = async function xvdlFetchProxy(...args) {
      const response = await originalFetch.apply(this, args);
      inspectResponse(response);
      return response;
    };
  }

  function installXhrHook() {
    const originalOpen = XMLHttpRequest.prototype.open;
    const originalSend = XMLHttpRequest.prototype.send;

    XMLHttpRequest.prototype.open = function xvdlOpen(method, url, ...rest) {
      this.__xvdlUrl = url;
      return originalOpen.call(this, method, url, ...rest);
    };

    XMLHttpRequest.prototype.send = function xvdlSend(...args) {
      this.addEventListener("load", () => {
        try {
          if (!isRelevantUrl(this.__xvdlUrl)) {
            return;
          }

          const contentType = this.getResponseHeader("content-type") || "";
          if (!contentType.includes("application/json")) {
            return;
          }

          const payload = JSON.parse(this.responseText);
          processPayload(payload);
        } catch (error) {
          // Ignore parsing failures on unrelated XHR payloads.
        }
      });

      return originalSend.apply(this, args);
    };
  }

  function inspectResponse(response) {
    try {
      if (!response || !isRelevantUrl(response.url)) {
        return;
      }

      const contentType = response.headers.get("content-type") || "";
      if (!contentType.includes("application/json")) {
        return;
      }

      response
        .clone()
        .json()
        .then((payload) => processPayload(payload))
        .catch(() => {
          // Ignore non-JSON bodies.
        });
    } catch (error) {
      // Ignore fetch inspection errors.
    }
  }

  function isRelevantUrl(urlLike) {
    if (!urlLike) {
      return false;
    }

    try {
      const url = new URL(urlLike, window.location.href);
      const sameHost = url.hostname === "x.com" || url.hostname === "twitter.com";
      return sameHost && (url.pathname.includes("/i/api/") || url.pathname.includes("/graphql/"));
    } catch (error) {
      return false;
    }
  }

  function processPayload(payload) {
    if (!payload || typeof payload !== "object") {
      return;
    }

    const discovered = [];
    const seenObjects = new WeakSet();

    visitNode(payload, {}, 0);

    if (discovered.length) {
      emit("XVDL_MEDIA_DISCOVERED", discovered);
    }

    function visitNode(node, context, depth) {
      if (!node || typeof node !== "object") {
        return;
      }

      if (seenObjects.has(node) || depth > 24) {
        return;
      }
      seenObjects.add(node);

      const nextContext = deriveContext(node, context);
      extractMedia(node, nextContext);

      if (Array.isArray(node)) {
        for (const entry of node) {
          visitNode(entry, nextContext, depth + 1);
        }
        return;
      }

      for (const value of Object.values(node)) {
        visitNode(value, nextContext, depth + 1);
      }
    }

    function extractMedia(node, context) {
      const mediaArrays = [];

      if (Array.isArray(node?.extended_entities?.media)) {
        mediaArrays.push(node.extended_entities.media);
      }
      if (Array.isArray(node?.legacy?.extended_entities?.media)) {
        mediaArrays.push(node.legacy.extended_entities.media);
      }
      if (Array.isArray(node?.mediaDetails)) {
        mediaArrays.push(node.mediaDetails);
      }

      for (const mediaList of mediaArrays) {
        for (const media of mediaList) {
          const mediaType = media?.type || media?.legacy?.type;
          const videoInfo = media?.video_info || media?.legacy?.video_info;
          const variants = normalizeVariants(videoInfo?.variants || []);
          if (!variants.length) {
            continue;
          }

          const tweetId =
            context.tweetId ||
            extractTweetId(media?.expanded_url) ||
            extractTweetId(media?.url) ||
            null;

          if (!tweetId) {
            continue;
          }

          const entry = mergeMedia({
            tweetId,
            mediaType: mediaType || "video",
            authorName: context.authorName || "",
            screenName: context.screenName || "",
            text: context.text || "",
            variants
          });

          if (entry) {
            discovered.push(entry);
          }
        }
      }
    }

    function deriveContext(node, parentContext) {
      const next = { ...parentContext };
      const restId = typeof node?.rest_id === "string" ? node.rest_id : null;
      const legacy = node?.legacy && typeof node.legacy === "object" ? node.legacy : null;
      const typeName = typeof node?.__typename === "string" ? node.__typename : "";
      const userLegacy =
        node?.core?.user_results?.result?.legacy ||
        node?.user_results?.result?.legacy ||
        node?.author?.legacy ||
        null;
      const looksLikeTweet =
        Boolean(legacy?.full_text) ||
        Boolean(legacy?.conversation_id_str) ||
        typeName.toLowerCase().includes("tweet") ||
        Boolean(restId && node?.core?.user_results);

      if (looksLikeTweet && restId && /^\d+$/.test(restId)) {
        next.tweetId = restId;
      }
      if (looksLikeTweet && legacy?.id_str && /^\d+$/.test(legacy.id_str)) {
        next.tweetId = legacy.id_str;
      }
      if (legacy?.full_text) {
        next.text = legacy.full_text;
      }
      if (userLegacy?.name) {
        next.authorName = userLegacy.name;
      }
      if (userLegacy?.screen_name) {
        next.screenName = userLegacy.screen_name;
      }

      return next;
    }
  }

  function mergeMedia(entry) {
    const existing = cache.get(entry.tweetId);
    const variantMap = new Map();

    for (const variant of existing?.variants || []) {
      variantMap.set(variant.url, variant);
    }
    for (const variant of entry.variants || []) {
      variantMap.set(variant.url, variant);
    }

    const merged = {
      tweetId: entry.tweetId,
      mediaType: entry.mediaType || existing?.mediaType || "video",
      authorName: entry.authorName || existing?.authorName || "",
      screenName: entry.screenName || existing?.screenName || "",
      text: entry.text || existing?.text || "",
      variants: [...variantMap.values()].sort(
        (left, right) => Number(right.bitrate || 0) - Number(left.bitrate || 0)
      )
    };

    const previousSerialized = JSON.stringify(existing || null);
    const nextSerialized = JSON.stringify(merged);
    cache.set(entry.tweetId, merged);

    if (previousSerialized === nextSerialized) {
      return null;
    }

    return merged;
  }

  function normalizeVariants(variants) {
    return variants
      .filter(
        (variant) =>
          variant &&
          typeof variant.url === "string" &&
          variant.content_type === "video/mp4"
      )
      .map((variant) => ({
        url: variant.url,
        bitrate: Number(variant.bitrate || 0),
        contentType: variant.content_type
      }));
  }

  function extractTweetId(urlLike) {
    if (typeof urlLike !== "string") {
      return null;
    }

    const match = urlLike.match(/\/status\/(\d+)/);
    return match ? match[1] : null;
  }
})();
