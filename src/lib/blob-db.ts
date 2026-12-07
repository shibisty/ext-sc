// Large-blob transfer via IndexedDB.
//
// chrome.runtime.sendMessage has a hard 64MiB cap, which a long recording's
// base64 payload can easily exceed. IndexedDB is available at the same
// extension origin in every page context (service worker, offscreen
// document, the popup/sidepanel, the recorder fallback window, and
// save-helper.html), so only a small string key is passed through
// messaging and the actual blob travels via IndexedDB instead.
//
// This logic used to be copy-pasted near-verbatim into background.js,
// offscreen.js, recorder.js and save-helper.js (four independent copies
// that could drift). It now lives here once, and every page that needs it
// imports from this module instead.

export const BLOB_DB_NAME = "screenrec-blobs-db";
export const BLOB_STORE_NAME = "blobs";
// Second object store (added in DB version 2): the recording itself, written
// piece by piece WHILE it is still being recorded — see the "Streaming a
// recording to disk" section at the bottom of this file.
export const CHUNK_STORE_NAME = "chunks";
const BLOB_DB_VERSION = 2;

export interface BlobRecord {
  blob: Blob;
  createdAt: number;
}

export interface StoredBlobRecord extends BlobRecord {
  id: string;
}

// Firefox's background page (unlike Chrome's service worker, which gets
// torn down and restarted often) stays alive for the entire browser
// session — potentially many hours across many recordings. Every previous
// version of this module opened a fresh IndexedDB connection per call and
// never closed it, which is normally harmless for a page that reloads
// often, but on a long-lived page it leaks one open connection per
// recording forever. Given enough of those (this codebase alone has been
// through dozens of test recordings in a single sitting more than once),
// this is a plausible cause of indexedDB.open() eventually hanging with
// neither onsuccess nor onerror ever firing — silently, with nothing to
// catch it short of an external watchdog (see background.ts's
// FRAME_STITCH_STOP_WATCHDOG_MS). Opening a connection per call is kept
// (simpler than a shared long-lived connection, and each call here is
// infrequent) but every connection is now explicitly closed once its one
// transaction settles, and a hung open() itself is now bounded by a
// timeout instead of being able to wait forever.
const OPEN_TIMEOUT_MS = 5000;

function openBlobDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error("indexedDB.open() timed out after " + OPEN_TIMEOUT_MS + "ms"));
    }, OPEN_TIMEOUT_MS);

    const req = indexedDB.open(BLOB_DB_NAME, BLOB_DB_VERSION);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(BLOB_STORE_NAME)) {
        req.result.createObjectStore(BLOB_STORE_NAME, { keyPath: "id" });
      }
      if (!req.result.objectStoreNames.contains(CHUNK_STORE_NAME)) {
        req.result.createObjectStore(CHUNK_STORE_NAME, { keyPath: ["recId", "seq"] });
      }
    };
    req.onblocked = () => {
      // Fires when another open connection is preventing a version change.
      // Shouldn't normally happen here (the version never changes after
      // first creation), but without this handler the request would just
      // sit pending forever with neither onsuccess nor onerror — this at
      // least gets logged and still hits the timeout above instead of
      // hanging silently.
      console.error("ScreenRec: blob-db open() blocked by another connection");
    };
    req.onsuccess = () => {
      if (settled) {
        // Timed out already — close this connection, nothing needs it.
        req.result.close();
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(req.result);
    };
    req.onerror = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(req.error);
    };
  });
}

async function runTransaction<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T> | void,
  storeName: string = BLOB_STORE_NAME
): Promise<T | undefined> {
  const db = await openBlobDB();
  try {
    return await new Promise<T | undefined>((resolve, reject) => {
      const tx = db.transaction(storeName, mode);
      const req = run(tx.objectStore(storeName));
      let result: T | undefined;
      if (req) req.onsuccess = () => { result = req.result; };
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error("blob-db transaction aborted"));
    });
  } finally {
    db.close();
  }
}

// Written by the offscreen document / recorder fallback window once a
// recording (or clipboard image) finishes.
export async function storeBlobRecord(id: string, record: BlobRecord): Promise<void> {
  await runTransaction("readwrite", (store) => {
    store.put({ id, ...record });
  });
}

// Read by the service worker / save-helper page to fetch the blob back out.
export async function getBlobRecord(id: string): Promise<StoredBlobRecord | null> {
  const result = await runTransaction<StoredBlobRecord>("readonly", (store) => store.get(id));
  return result || null;
}

// Best-effort cleanup once a blob has been consumed; failures are logged,
// not thrown, since a leftover record is harmless and shouldn't block the
// action that triggered the cleanup.
export async function deleteBlobRecord(id: string): Promise<void> {
  try {
    await runTransaction("readwrite", (store) => {
      store.delete(id);
    });
  } catch (e) {
    console.error("ScreenRec: failed to clean up blob record", e);
  }
}

// Best-effort startup cleanup: any record older than this has to be a
// leftover from a recording whose save never completed (a crash, a hung
// save, or — before this round's fixes — the frame-stitch stop bug this
// module's own connection-leak likely contributed to). Left forever,
// these just accumulate large video blobs in the same IndexedDB database,
// which is itself a plausible way to make future opens slower or more
// likely to hang. Called once from background.ts on startup.
const STALE_BLOB_MAX_AGE_MS = 10 * 60 * 1000; // 10 minutes

export async function purgeStaleBlobRecords(skipIds: readonly string[] = []): Promise<void> {
  try {
    const cutoff = Date.now() - STALE_BLOB_MAX_AGE_MS;
    const all = (await runTransaction<StoredBlobRecord[]>("readonly", (store) => store.getAll())) || [];
    // skipIds: records a save-helper window is downloading right now. A big
    // file can still be on its way to the Downloads folder when Chrome
    // restarts this service worker, and deleting the record under it would
    // cut that download short.
    const stale = all.filter((r) => r.createdAt < cutoff && !skipIds.includes(r.id));
    if (stale.length === 0) return;
    console.error(`ScreenRec: purging ${stale.length} stale blob record(s) left over from a previous session`);
    for (const record of stale) {
      await deleteBlobRecord(record.id);
    }
  } catch (e) {
    console.error("ScreenRec: failed to purge stale blob records", e);
  }
}

export async function blobToDataURL(blob: Blob): Promise<string> {
  return await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

// ---------- Streaming a recording to disk while it is being recorded ----------
//
// Every recording used to live only in a `Blob[]` in the recording page's
// memory until Stop was clicked. Two things followed from that for long
// recordings: memory grew for the whole duration, and anything that killed
// the recording page before the save finished (an out-of-memory crash, the
// window being closed, the browser exiting) lost the entire recording with
// nothing left to recover.
//
// ChunkWriter writes the MediaRecorder output into the "chunks" store every
// couple of seconds instead. Once a piece is written the page drops its own
// reference, so memory stays flat, and whatever was recorded up to the last
// write survives the page going away: background.ts looks for leftover
// pieces on startup and saves them as a "recovered" file.

export interface ChunkMeta {
  mimeType: string;
  mode: string;
  startedAt: number;
}

interface StoredChunk extends ChunkMeta {
  recId: string;
  seq: number;
  blob: Blob;
  createdAt: number;
}

export interface ChunkSessionInfo extends ChunkMeta {
  recId: string;
  pieces: number;
  lastWriteAt: number;
}

function chunkRange(recId: string): IDBKeyRange {
  return IDBKeyRange.bound([recId, 0], [recId, Number.MAX_SAFE_INTEGER]);
}

const CHUNK_FLUSH_INTERVAL_MS = 2000;
const CHUNK_FLUSH_BYTES = 4 * 1024 * 1024;

export class ChunkWriter {
  readonly recId: string;
  private meta: ChunkMeta;
  private pending: Blob[] = []; // not yet written
  private pendingBytes = 0;
  private lastFlushAt = Date.now();
  private seq = 0;
  private queue: Promise<void> = Promise.resolve();
  private db: IDBDatabase | null = null;
  // Set after the first failed write (disk full, IndexedDB unavailable...).
  // From then on everything stays in memory, exactly like before this class
  // existed, so a storage problem costs the crash protection, never the
  // recording.
  private degraded = false;
  private memoryTail: Blob[] = [];
  private totalBytes = 0;
  // Set by finish()/discard(). MediaRecorder can still deliver a last
  // `dataavailable` after the recording was wrapped up (or cancelled); a
  // piece written then would sit in the store with nobody left to save or
  // delete it, and later be "recovered" as a broken fragment.
  private closed = false;

  constructor(recId: string, meta: ChunkMeta) {
    this.recId = recId;
    this.meta = meta;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  append(blob: Blob): void {
    if (this.closed || !blob || blob.size === 0) return;
    this.totalBytes += blob.size;
    this.pending.push(blob);
    this.pendingBytes += blob.size;
    const due = Date.now() - this.lastFlushAt >= CHUNK_FLUSH_INTERVAL_MS || this.pendingBytes >= CHUNK_FLUSH_BYTES;
    if (due) this.flush();
  }

  private flush(): void {
    if (this.pending.length === 0) return;
    const piece = new Blob(this.pending, { type: this.meta.mimeType });
    this.pending = [];
    this.pendingBytes = 0;
    this.lastFlushAt = Date.now();
    this.queue = this.queue.then(() => this.writePiece(piece));
  }

  private async writePiece(piece: Blob): Promise<void> {
    if (this.degraded) {
      this.memoryTail.push(piece);
      return;
    }
    try {
      if (!this.db) this.db = await openBlobDB();
      const db = this.db;
      const record: StoredChunk = {
        recId: this.recId,
        seq: this.seq,
        blob: piece,
        createdAt: Date.now(),
        ...this.meta,
      };
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(CHUNK_STORE_NAME, "readwrite");
        tx.objectStore(CHUNK_STORE_NAME).put(record);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error("chunk write aborted"));
      });
      this.seq++;
    } catch (e) {
      console.error("ScreenRec: could not write a recording piece to disk, keeping the rest in memory", e);
      this.degraded = true;
      this.memoryTail.push(piece);
    }
  }

  // Writes whatever is still buffered and returns the whole recording, in
  // order. `onDisk` says whether every byte is in the "chunks" store (the
  // normal case), in which case a save-helper page can read it back by
  // recId alone.
  async finish(): Promise<{ parts: Blob[]; onDisk: boolean }> {
    this.flush();
    this.closed = true;
    await this.queue;
    this.closeDb();
    let diskParts: Blob[] = [];
    try {
      diskParts = await readChunkParts(this.recId);
    } catch (e) {
      console.error("ScreenRec: could not read the recording pieces back from disk", e);
    }
    return { parts: [...diskParts, ...this.memoryTail], onDisk: this.memoryTail.length === 0 };
  }

  // For a cancelled recording: nothing is to be kept.
  async discard(): Promise<void> {
    this.closed = true;
    this.pending = [];
    this.pendingBytes = 0;
    await this.queue.catch(() => {});
    this.memoryTail = [];
    this.closeDb();
    await deleteChunks(this.recId);
  }

  private closeDb(): void {
    try {
      this.db?.close();
    } catch {
      /* already closed */
    }
    this.db = null;
  }
}

async function readChunkRecords(recId: string): Promise<StoredChunk[]> {
  const all =
    (await runTransaction<StoredChunk[]>("readonly", (store) => store.getAll(chunkRange(recId)), CHUNK_STORE_NAME)) || [];
  return all.sort((a, b) => a.seq - b.seq);
}

export async function readChunkParts(recId: string): Promise<Blob[]> {
  return (await readChunkRecords(recId)).map((r) => r.blob);
}

export async function deleteChunks(recId: string): Promise<void> {
  try {
    await runTransaction("readwrite", (store) => { store.delete(chunkRange(recId)); }, CHUNK_STORE_NAME);
  } catch (e) {
    console.error("ScreenRec: failed to delete recording pieces", e);
  }
}

// One entry per recording that still has pieces in the store.
export async function listChunkSessions(): Promise<ChunkSessionInfo[]> {
  const keys =
    (await runTransaction<IDBValidKey[]>("readonly", (store) => store.getAllKeys(), CHUNK_STORE_NAME)) || [];
  const bounds = new Map<string, { first: number; last: number; pieces: number }>();
  for (const key of keys as [string, number][]) {
    const [recId, seq] = key;
    const b = bounds.get(recId);
    if (!b) bounds.set(recId, { first: seq, last: seq, pieces: 1 });
    else {
      b.first = Math.min(b.first, seq);
      b.last = Math.max(b.last, seq);
      b.pieces++;
    }
  }
  const sessions: ChunkSessionInfo[] = [];
  for (const [recId, b] of bounds) {
    const lastRecord = await runTransaction<StoredChunk>("readonly", (store) => store.get([recId, b.last]), CHUNK_STORE_NAME);
    if (!lastRecord) continue;
    sessions.push({
      recId,
      pieces: b.pieces,
      lastWriteAt: lastRecord.createdAt,
      mimeType: lastRecord.mimeType,
      mode: lastRecord.mode,
      startedAt: lastRecord.startedAt,
    });
  }
  return sessions;
}

// What a save page needs: the finished recording under `id`, whether it was
// stored whole (a cropped result, a recording that fell back to memory) or
// is still sitting in the "chunks" store piece by piece.
export async function loadRecordingBlob(id: string): Promise<Blob | null> {
  const whole = await getBlobRecord(id);
  if (whole && whole.blob) return whole.blob;
  const records = await readChunkRecords(id);
  if (records.length === 0) return null;
  return new Blob(records.map((r) => r.blob), { type: records[0].mimeType || "video/webm" });
}

export async function deleteRecordingData(id: string): Promise<void> {
  await deleteBlobRecord(id);
  await deleteChunks(id);
}

// Stores an already-finished recording (the cropped output, or one that
// had to fall back to memory) in the same "chunks" store as a single piece,
// so that it too is found by recovery if its save fails — a record in the
// "blobs" store is simply purged after a few minutes.
export async function storeWholeAsChunk(recId: string, blob: Blob, meta: ChunkMeta): Promise<void> {
  const record: StoredChunk = { recId, seq: 0, blob, createdAt: Date.now(), ...meta };
  await runTransaction("readwrite", (store) => { store.put(record); }, CHUNK_STORE_NAME);
}

export function newRecordingId(): string {
  return `rec-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}
