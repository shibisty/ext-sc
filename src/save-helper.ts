// This runs in a real, ordinary extension page — deliberately NOT the
// service worker (which has chrome.downloads but no URL.createObjectURL in
// this browser) and NOT an offscreen document (which has
// URL.createObjectURL but no chrome.downloads). An ordinary page context
// has both, which is exactly what's needed to reliably save a large
// recorded video without ever converting it to a base64 string.
//
// The page stays open until the file has really been written (see
// lib/download.ts for why a fixed delay after the download STARTED was not
// enough for long recordings) and tells background.ts it is alive about
// once a second while it waits, which is what background's save watchdog
// now listens for.

import { loadRecordingBlob, deleteRecordingData } from "./lib/blob-db.js";
import { downloadBlobAndWait } from "./lib/download.js";

interface SaveResult {
  ok: boolean;
  blobId?: string;
  downloadId?: number;
  filename?: string | null;
  mode?: string;
  size?: number;
  detail?: string;
  recovered?: boolean;
}

async function main(): Promise<void> {
  const params = new URLSearchParams(location.search);
  const blobId = params.get("blobId") as string;
  const filename = params.get("filename");
  const mode = params.get("mode") || "unknown";
  // Set when background.ts is saving the leftovers of a recording whose page
  // died (recoverOrphanRecordings()) rather than a recording that just ended.
  const recovered = params.get("recovered") === "1";

  // Logged unconditionally, before anything else can throw: if this line
  // never shows up in the background/service worker console, the helper
  // window itself never actually ran this script at all (see
  // ARCHITECTURE.md on the background.ts save-watchdog this pairs with).
  console.log("ScreenRec save-helper: starting, blobId =", blobId, "mode =", mode, "recovered =", recovered);

  const heartbeat = (progress: number | null): void => {
    chrome.runtime
      .sendMessage({ target: "background", type: "SAVE_RECORDING_PROGRESS", blobId, recovered, progress })
      .catch(() => {});
  };
  heartbeat(null);

  let result: SaveResult = { ok: false, blobId, recovered };
  // Whether the stored recording should be kept for one more attempt by
  // background's recovery. Only for a failure that a retry could plausibly
  // fix; never after a success, an explicit cancel, or a retry that failed.
  let keepData = false;
  try {
    const blob = await loadRecordingBlob(blobId);
    if (!blob) throw new Error("recording not found (id: " + blobId + ")");
    if (blob.size === 0) throw new Error("recorded blob is empty (0 bytes)");
    heartbeat(0);

    const outcome = await downloadBlobAndWait(blob, filename as string, heartbeat);
    if (outcome.ok) {
      result = { ok: true, blobId, downloadId: outcome.downloadId, filename, mode, size: blob.size, recovered };
    } else {
      console.error("ScreenRec save-helper: download did not complete —", outcome.detail);
      result = { ok: false, blobId, detail: outcome.detail, recovered };
      keepData = !recovered && !outcome.cancelledByUser;
    }
  } catch (e) {
    console.error("ScreenRec save-helper: failed to save recording", e);
    const message = e instanceof Error ? e.message : String(e);
    result = { ok: false, blobId, detail: message, recovered };
  } finally {
    if (!keepData) await deleteRecordingData(blobId);
    await chrome.runtime
      .sendMessage({ target: "background", type: "SAVE_RECORDING_RESULT", ...result })
      .catch(() => {});
    setTimeout(() => window.close(), 1500);
  }
}

main();
