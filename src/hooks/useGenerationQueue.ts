import { useCallback, useEffect, useRef, useState } from 'react';
import localforage from 'localforage';
import { ComfyProgress, GenerationSettings, QueueItem, QueueItemStatus } from '../types';
import type { ToastAction } from '../components/Toast';

/**
 * The generation queue, extracted from App.
 *
 * Owns the pending/running/done/failed lifecycle: draining, aborting, retry,
 * batch accounting, and the standard toasts around each transition. The actual
 * generation work is delegated to the caller's `runItem`, which reports what
 * happened via a QueueRunOutcome.
 *
 * Persistence (#4): the queue survives a reload. After every structural
 * change the snapshot is written to IndexedDB (store `queue`); reference-image
 * blobs get their own `qref:<id>` keys because localforage only round-trips
 * Blobs that are the whole stored value. On mount the snapshot is restored and
 * anything still pending resumes automatically -- a `running` item is
 * demoted to `pending` so it is simply regenerated.
 */

const queueStore = localforage.createInstance({
  name: 'goldenHour',
  storeName: 'queue',
});

const SNAPSHOT_KEY = '__snapshot';
const refKey = (id: string) => `qref:${id}`;

interface PersistedQueueItem {
  id: string;
  batchId?: string;
  /** referenceImage is stripped and stored under its own qref: key. */
  settings: Omit<GenerationSettings, 'referenceImage'>;
  status: QueueItemStatus;
  progress?: number;
  error?: string;
  thumbnailDataUrl?: string;
  hasReference: boolean;
}

export interface QueueRunContext {
  signal: AbortSignal;
  onProgress: (p: ComfyProgress) => void;
}

export interface QueueRunOutcome {
  /** The item was aborted by the user; partial results may already be saved. */
  aborted?: boolean;
  imageCount?: number;
  requestedCount?: number;
  /** Per-image failures of a run that otherwise completed. */
  failures?: string[];
  /** Informational messages worth surfacing (e.g. VAE fallbacks). */
  warnings?: string[];
}

interface UseGenerationQueueOptions {
  runItem: (item: QueueItem, ctx: QueueRunContext) => Promise<QueueRunOutcome>;
  showToast: (message: string, type?: 'error' | 'success' | 'info', action?: ToastAction) => void;
}

export function useGenerationQueue({ runItem, showToast }: UseGenerationQueueOptions) {
  // Held in refs so the drain loop and the restore effect never restart when
  // the caller's closures change identity between renders.
  const runItemRef = useRef(runItem);
  runItemRef.current = runItem;
  const showToastRef = useRef(showToast);
  showToastRef.current = showToast;

  const queueRef = useRef<QueueItem[]>([]);
  const isProcessingQueueRef = useRef(false);
  const runningAbortControllerRef = useRef<AbortController | null>(null);
  // Serializes persistQueue runs so overlapping snapshots can't interleave.
  const persistChainRef = useRef<Promise<void>>(Promise.resolve());
  const [isGenerating, setIsGenerating] = useState(false);
  const [queueItems, setQueueItems] = useState<QueueItem[]>([]);
  const [queueCount, setQueueCount] = useState(0);

  const syncQueue = useCallback(() => {
    setQueueItems([...queueRef.current]);
    setQueueCount(queueRef.current.filter((i) => i.status === 'pending').length);
  }, []);

  // Serialize persistence: overlapping runs would interleave snapshot writes
  // and let a stale live-set drive qref cleanup (peer review #2) -- e.g. a
  // stale run could re-write a snapshot for a just-deleted item after the
  // cleanup run already removed its reference blob. Each run is chained onto
  // the previous one and reads the queue when it actually executes, so the
  // final write always reflects the latest mutation.
  const persistQueue = useCallback(() => {
    persistChainRef.current = persistChainRef.current
      .then(async () => {
        const live = new Set<string>();
        const snapshot: PersistedQueueItem[] = [];
        for (const item of queueRef.current) {
          if (item.status === 'cancelled') continue;
          live.add(item.id);
          const { referenceImage, ...settings } = item.settings;
          if (referenceImage) {
            await queueStore.setItem(refKey(item.id), referenceImage);
          }
          snapshot.push({
            id: item.id,
            batchId: item.batchId,
            settings,
            // A reload cannot resume a half-finished request; demote it so the
            // restore path regenerates it.
            status: item.status === 'running' ? 'pending' : item.status,
            progress: item.progress,
            error: item.error,
            thumbnailDataUrl: item.thumbnailDataUrl,
            hasReference: !!referenceImage,
          });
        }
        await queueStore.setItem(SNAPSHOT_KEY, snapshot);
        // Drop reference blobs no live item claims anymore.
        const keys = await queueStore.keys();
        for (const key of keys) {
          if (key.startsWith('qref:') && !live.has(key.slice('qref:'.length))) {
            await queueStore.removeItem(key);
          }
        }
      })
      .catch((err) => {
        console.warn('Failed to persist queue:', err);
      });
    return persistChainRef.current;
  }, []);

  const processQueue = useCallback(async () => {
    if (isProcessingQueueRef.current) return;
    isProcessingQueueRef.current = true;
    setIsGenerating(true);

    const drainBatchIds = new Set<string>();
    let drainFailed = 0;
    let drainDone = 0;
    let drainImageFailures = 0;
    let drainFirstImageFailure = '';

    try {
      while (true) {
        const itemIndex = queueRef.current.findIndex((i) => i.status === 'pending');
        if (itemIndex === -1) break;

        const item = queueRef.current[itemIndex];
        item.status = 'running';
        const controller = new AbortController();
        runningAbortControllerRef.current = controller;
        syncQueue();
        void persistQueue();

        const onProgress = (p: ComfyProgress) => {
          let percent: number | undefined;
          if (p.phase === 'queued') {
            percent = 0;
          } else if (p.phase === 'finishing') {
            percent = 100;
          } else if (p.step !== undefined && p.maxSteps !== undefined && p.maxSteps > 0) {
            percent = Math.round((p.step / p.maxSteps) * 100);
          }
          item.progress = percent;
          syncQueue();
        };

        try {
          const outcome = await runItemRef.current(item, { signal: controller.signal, onProgress });
          if (runningAbortControllerRef.current === controller) runningAbortControllerRef.current = null;
          item.progress = undefined;
          item.status = 'done';
          if (item.batchId) {
            drainDone++;
            drainBatchIds.add(item.batchId);
          }
          syncQueue();
          void persistQueue();

          // Stopping a multi-image Gemini run keeps whatever already finished;
          // the requests the user cancelled are not failures worth reporting.
          if (outcome.aborted) {
            showToastRef.current(
              `Stopped — kept ${outcome.imageCount ?? 0}/${outcome.requestedCount ?? outcome.imageCount ?? 0}`,
              'info'
            );
          } else if (outcome.failures?.length) {
            if (item.batchId) {
              drainImageFailures += outcome.failures.length;
              drainFirstImageFailure ||= outcome.failures[0];
            } else {
              showToastRef.current(
                `Generated ${outcome.imageCount ?? 0}/${outcome.requestedCount ?? outcome.imageCount ?? 0} — ${outcome.failures.length} failed: ${outcome.failures[0]}`,
                'error'
              );
            }
          }
          if (outcome.warnings?.length) showToastRef.current(outcome.warnings.join(' '), 'info');
        } catch (err: any) {
          if (runningAbortControllerRef.current === controller) runningAbortControllerRef.current = null;
          const cancelled = controller.signal.aborted || err?.name === 'AbortError';
          item.status = cancelled ? 'cancelled' : 'failed';
          item.error = cancelled ? undefined : (err.message || 'Generation failed');
          if (item.batchId && !cancelled) {
            drainFailed++;
            drainBatchIds.add(item.batchId);
          }
          syncQueue();
          void persistQueue();

          if (!cancelled && !item.batchId) {
            showToastRef.current(err.message || 'Generation failed', 'error');
          }
        }
      }
    } finally {
      if (drainBatchIds.size > 0) {
        if (drainFailed === 0 && drainImageFailures === 0) {
          showToastRef.current(`Batch finished: ${drainDone} done, 0 failed`, 'success');
        } else {
          const failureCount = drainFailed + drainImageFailures;
          const detail = drainFirstImageFailure ? `: ${drainFirstImageFailure}` : '';
          showToastRef.current(`Batch finished: ${drainDone} done, ${failureCount} failed${detail}`, 'error');
        }
      }

      // Must run on every path. Leaving these set pins the UI in its generating
      // state forever, preventing the user from trying again.
      isProcessingQueueRef.current = false;
      setIsGenerating(false);
      syncQueue();
    }
  }, [persistQueue, syncQueue]);

  // Restore the persisted queue once on mount and resume anything pending.
  // Safe against the history migration: saveGeneration awaits the same
  // migration promise, so a resumed item cannot write mid-migration.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const snapshot = await queueStore.getItem<PersistedQueueItem[]>(SNAPSHOT_KEY);
        if (cancelled || !snapshot || snapshot.length === 0) return;

        const items: QueueItem[] = [];
        for (const p of snapshot) {
          let referenceImage: Blob | null = null;
          if (p.hasReference) {
            referenceImage = (await queueStore.getItem<Blob>(refKey(p.id))) ?? null;
          }
          items.push({
            id: p.id,
            batchId: p.batchId,
            settings: { ...p.settings, referenceImage },
            status: p.status === 'running' ? 'pending' : p.status,
            progress: p.progress,
            error: p.error,
            thumbnailDataUrl: p.thumbnailDataUrl,
          });
        }
        // Merge instead of replace: an enqueue during the async restore window
        // would otherwise be silently dropped (peer review #1). Restored items
        // come first; anything enqueued meanwhile is appended, deduped by id.
        const restoredIds = new Set(items.map((i) => i.id));
        queueRef.current = [
          ...items,
          ...queueRef.current.filter((i) => !restoredIds.has(i.id)),
        ];
        syncQueue();
        // Snapshot the merged state so a reload sees restored + new items.
        void persistQueue();

        const pending = items.filter((i) => i.status === 'pending');
        if (pending.length > 0) {
          showToastRef.current(
            `Resumed ${pending.length} queued prompt${pending.length === 1 ? '' : 's'} from your last session.`,
            'info'
          );
          void processQueue();
        }
      } catch (err) {
        console.warn('Failed to restore queue:', err);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [processQueue, syncQueue, persistQueue]);

  // beforeunload protection
  useEffect(() => {
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      const hasActive = queueRef.current.some((i) => i.status === 'pending' || i.status === 'running');
      if (hasActive) {
        e.preventDefault();
        e.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, []);

  const enqueue = useCallback((prompts: string[], baseSettings: GenerationSettings, batchId?: string) => {
    // The remix path re-enqueues a stored settings object that may already carry
    // a batchId; only an explicit argument may replace it, never an absent one.
    const effectiveBatchId = batchId ?? baseSettings.batchId;
    // A new batch starts from a clean slate: drop finished items from earlier
    // batches so their thumbnails (~20-30 KB each) don't accumulate for the life
    // of the session (peer review #6). Pending/running/failed items stay -- failed
    // ones remain visible for retry, and finished results live on in History.
    queueRef.current = queueRef.current.filter((i) => i.status !== 'done' && i.status !== 'cancelled');
    prompts.forEach((p) => {
      queueRef.current.push({
        id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        batchId: effectiveBatchId,
        settings: { ...baseSettings, prompt: p, batchId: effectiveBatchId },
        status: 'pending',
      });
    });
    syncQueue();
    void persistQueue();
    void processQueue();
  }, [persistQueue, processQueue, syncQueue]);

  const removeQueueItem = useCallback((id: string) => {
    queueRef.current = queueRef.current.filter((i) => i.id !== id || i.status !== 'pending');
    syncQueue();
    void persistQueue();
  }, [persistQueue, syncQueue]);

  const clearQueue = useCallback(() => {
    queueRef.current = queueRef.current.filter((i) => i.status === 'running');
    syncQueue();
    void persistQueue();
  }, [persistQueue, syncQueue]);

  const cancelRunning = useCallback(() => {
    runningAbortControllerRef.current?.abort();
  }, []);

  const retryFailed = useCallback(() => {
    const failedItems = queueRef.current.filter((i) => i.status === 'failed');
    if (failedItems.length === 0) return;

    queueRef.current = queueRef.current.filter((i) => i.status !== 'failed');

    failedItems.forEach((item) => {
      queueRef.current.push({
        id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        batchId: item.batchId,
        settings: { ...item.settings },
        status: 'pending',
      });
    });

    syncQueue();
    void persistQueue();
    void processQueue();
  }, [persistQueue, processQueue, syncQueue]);

  return {
    queueItems,
    queueCount,
    isGenerating,
    enqueue,
    removeQueueItem,
    clearQueue,
    cancelRunning,
    retryFailed,
  };
}