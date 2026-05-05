"use strict";

(function initContentScript() {
  if (window.__XVDL_CONTENT_INSTALLED__) {
    return;
  }
  window.__XVDL_CONTENT_INSTALLED__ = true;

  const PAGE_SOURCE = "xvdl-page";
  const CONTENT_SOURCE = "xvdl-content";
  const BUTTON_ATTR = "data-xvdl-button";
  const mediaCache = new Map();
  const pendingResolvers = new Map();
  let observerStarted = false;
  let scanScheduled = false;
  let toastElement = null;
  let toastTimer = null;

  injectPageBridge();
  window.addEventListener("message", handleWindowMessage);
  scheduleScan();

  function injectPageBridge() {
    const script = document.createElement("script");
    script.src = chrome.runtime.getURL("page-bridge.js");
    script.dataset.xvdl = "bridge";
    script.async = false;
    script.addEventListener(
      "load",
      () => {
        script.remove();
      },
      { once: true }
    );
    (document.head || document.documentElement).appendChild(script);
  }

  function handleWindowMessage(event) {
    if (event.source !== window) {
      return;
    }

    const data = event.data;
    if (!data || data.source !== PAGE_SOURCE) {
      return;
    }

    if (data.type === "XVDL_MEDIA_DISCOVERED" || data.type === "XVDL_MEDIA_RESPONSE") {
      const items = Array.isArray(data.payload) ? data.payload : [data.payload];
      for (const item of items) {
        if (!item?.tweetId) {
          continue;
        }
        mediaCache.set(item.tweetId, item);
        resolvePending(item.tweetId, item);
      }
      scheduleScan();
    }
  }

  function resolvePending(tweetId, media) {
    const resolvers = pendingResolvers.get(tweetId);
    if (!resolvers?.length) {
      return;
    }

    pendingResolvers.delete(tweetId);
    for (const resolve of resolvers) {
      resolve(media);
    }
  }

  function scheduleScan() {
    if (scanScheduled) {
      return;
    }
    scanScheduled = true;
    requestAnimationFrame(() => {
      scanScheduled = false;
      enhanceTweets();
      ensureObserver();
    });
  }

  function ensureObserver() {
    if (observerStarted || !document.body) {
      return;
    }

    const observer = new MutationObserver(() => scheduleScan());
    observer.observe(document.body, {
      childList: true,
      subtree: true
    });
    observerStarted = true;
  }

  function enhanceTweets() {
    const articles = document.querySelectorAll("article");
    for (const article of articles) {
      const tweetId = getTweetId(article);
      if (!tweetId) {
        continue;
      }

      const host = getMediaHost(article);
      if (!host) {
        continue;
      }

      host.classList.add("xvdl-media-host");

      let button = host.querySelector(`[${BUTTON_ATTR}="true"]`);
      if (!button) {
        button = createButton(tweetId, article);
        host.appendChild(button);
      }

      const media = mediaCache.get(tweetId);
      button.textContent = media ? `下载 ${describeQuality(media)}` : "下载视频";
      button.dataset.tweetId = tweetId;
    }
  }

  function getMediaHost(article) {
    return (
      article.querySelector('[data-testid="videoComponent"]') ||
      article.querySelector('[data-testid="videoPlayer"]') ||
      article.querySelector("video")?.parentElement ||
      null
    );
  }

  function getTweetId(article) {
    const links = article.querySelectorAll('a[href*="/status/"]');
    for (const link of links) {
      const match = link.getAttribute("href")?.match(/\/status\/(\d+)/);
      if (match) {
        return match[1];
      }
    }
    return null;
  }

  function createButton(tweetId, article) {
    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute(BUTTON_ATTR, "true");
    button.className = "xvdl-download-button";
    button.dataset.tweetId = tweetId;
    button.textContent = "下载视频";
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      void handleDownload(button, article);
    });
    return button;
  }

  async function handleDownload(button, article) {
    const tweetId = button.dataset.tweetId || getTweetId(article);
    if (!tweetId) {
      showToast("没拿到这条推文的 ID，先点进详情页再试一次。");
      return;
    }

    button.disabled = true;
    const previousLabel = button.textContent;
    button.textContent = "准备中...";

    try {
      let media = mediaCache.get(tweetId);
      if (!media) {
        media = await requestMedia(tweetId);
      }

      if (!media?.variants?.length) {
        throw new Error("还没捕获到可下载的视频源。先播放一次视频，或刷新页面后再试。");
      }

      const response = await chrome.runtime.sendMessage({
        type: "XVDL_DOWNLOAD",
        media
      });

      if (!response?.ok) {
        throw new Error(response?.error || "下载启动失败。");
      }

      button.textContent = "已开始下载";
      showToast(`已经开始下载 ${response.result.filename}`);
      setTimeout(() => {
        button.textContent = previousLabel;
      }, 1800);
    } catch (error) {
      button.textContent = previousLabel;
      showToast(error.message || String(error));
    } finally {
      button.disabled = false;
    }
  }

  function requestMedia(tweetId) {
    const cached = mediaCache.get(tweetId);
    if (cached) {
      return Promise.resolve(cached);
    }

    return new Promise((resolve, reject) => {
      const timeoutId = window.setTimeout(() => {
        const resolvers = pendingResolvers.get(tweetId) || [];
        const remaining = resolvers.filter((entry) => entry !== wrappedResolve);
        if (remaining.length) {
          pendingResolvers.set(tweetId, remaining);
        } else {
          pendingResolvers.delete(tweetId);
        }
        reject(new Error("没找到视频地址。先播放一次视频，或者刷新当前 X 页面再试。"));
      }, 2500);

      const wrappedResolve = (media) => {
        window.clearTimeout(timeoutId);
        resolve(media);
      };

      const queue = pendingResolvers.get(tweetId) || [];
      queue.push(wrappedResolve);
      pendingResolvers.set(tweetId, queue);

      window.postMessage(
        {
          source: CONTENT_SOURCE,
          type: "XVDL_REQUEST_MEDIA",
          payload: { tweetId }
        },
        window.location.origin
      );
    });
  }

  function describeQuality(media) {
    const best = [...(media.variants || [])]
      .sort((left, right) => Number(right.bitrate || 0) - Number(left.bitrate || 0))[0];

    if (!best) {
      return "视频";
    }

    try {
      const parsed = new URL(best.url);
      const resolutionMatch = parsed.pathname.match(/\/(\d{2,4})x(\d{2,4})\//);
      if (resolutionMatch) {
        return `${resolutionMatch[2]}p`;
      }
    } catch (error) {
      // Ignore URL parsing failures and fall back to bitrate.
    }

    if (Number.isFinite(best.bitrate) && best.bitrate > 0) {
      return `${Math.round(best.bitrate / 1000)}k`;
    }

    return "视频";
  }

  function showToast(message) {
    if (!toastElement) {
      toastElement = document.createElement("div");
      toastElement.className = "xvdl-toast";
      document.documentElement.appendChild(toastElement);
    }

    toastElement.textContent = message;
    toastElement.dataset.visible = "true";

    if (toastTimer) {
      clearTimeout(toastTimer);
    }

    toastTimer = window.setTimeout(() => {
      if (toastElement) {
        toastElement.dataset.visible = "false";
      }
    }, 3200);
  }
})();
