// Saves a Blob to the Downloads folder and waits until the browser has
// actually finished writing the file.
//
// chrome.downloads.download() resolves as soon as the download has STARTED.
// The object URL it reads from must stay valid, and the page that created
// it must stay open, until the download has finished — MDN is explicit
// about this for Firefox ("revoke the object URL after the download has been
// completed"). The old code revoked the URL and closed its window a fixed 4
// seconds after the start, which a short clip finishes well inside and a
// long recording of several hundred MB does not: the result was a file cut
// short or no file at all. Everything that saves a recording goes through
// this function instead of repeating that timer.

export interface DownloadOutcome {
  ok: boolean;
  downloadId?: number;
  detail?: string;
  // The person dismissed the browser's own "Save as" prompt or cancelled the
  // download — not a failure worth retrying.
  cancelledByUser?: boolean;
}

const POLL_INTERVAL_MS = 700;
// The download item can briefly be missing from search() right after it was
// created; only a longer absence means it was removed.
const MAX_MISSING_POLLS = 8;

export async function downloadBlobAndWait(
  blob: Blob,
  filename: string,
  onProgress?: (fraction: number | null) => void
): Promise<DownloadOutcome> {
  const objectUrl = URL.createObjectURL(blob);
  try {
    const downloadId = await chrome.downloads.download({ url: objectUrl, filename, saveAs: false });
    let missing = 0;
    for (;;) {
      await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
      const [item] = await chrome.downloads.search({ id: downloadId });
      if (!item) {
        if (++missing >= MAX_MISSING_POLLS) {
          return { ok: false, downloadId, detail: "download item disappeared before completing" };
        }
        onProgress?.(null);
        continue;
      }
      missing = 0;
      if (item.state === "complete") return { ok: true, downloadId };
      if (item.state === "interrupted") {
        const error = item.error || "interrupted";
        return { ok: false, downloadId, detail: `download interrupted: ${error}`, cancelledByUser: /USER_CANCELED/i.test(error) };
      }
      const total = item.totalBytes && item.totalBytes > 0 ? item.totalBytes : blob.size;
      onProgress?.(total > 0 && typeof item.bytesReceived === "number" ? Math.min(1, item.bytesReceived / total) : null);
    }
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message : String(e) };
  } finally {
    // A short grace period on top of "complete", then release the URL.
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
  }
}
