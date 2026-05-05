"use strict";

function sanitizeFilenamePart(value) {
  return String(value || "")
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
}

function extractQualityLabel(url, bitrate) {
  try {
    const parsed = new URL(url);
    const resolutionMatch = parsed.pathname.match(/\/(\d{2,4})x(\d{2,4})\//);
    if (resolutionMatch) {
      return `${resolutionMatch[2]}p`;
    }
  } catch (error) {
    // Ignore URL parsing failures and fall back to bitrate.
  }

  if (Number.isFinite(bitrate) && bitrate > 0) {
    return `${Math.round(bitrate / 1000)}k`;
  }

  return "video";
}

function chooseBestVariant(variants) {
  return [...variants]
    .filter((variant) => variant && typeof variant.url === "string")
    .sort((left, right) => {
      const leftBitrate = Number(left.bitrate || 0);
      const rightBitrate = Number(right.bitrate || 0);
      return rightBitrate - leftBitrate;
    })[0];
}

async function startDownload(media) {
  const bestVariant = chooseBestVariant(media.variants || []);
  if (!bestVariant) {
    throw new Error("No downloadable MP4 variant was found for this post.");
  }

  const handle = sanitizeFilenamePart(media.screenName || media.authorName || "x");
  const quality = sanitizeFilenamePart(extractQualityLabel(bestVariant.url, bestVariant.bitrate));
  const filename = [
    "x-videos",
    `${handle}-${media.tweetId || "post"}-${quality}.mp4`
  ].join("/");

  const downloadId = await chrome.downloads.download({
    url: bestVariant.url,
    filename,
    conflictAction: "uniquify",
    saveAs: false
  });

  return {
    downloadId,
    filename,
    url: bestVariant.url
  };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type !== "XVDL_DOWNLOAD") {
    return false;
  }

  startDownload(message.media)
    .then((result) => sendResponse({ ok: true, result }))
    .catch((error) => sendResponse({ ok: false, error: error.message || String(error) }));

  return true;
});
