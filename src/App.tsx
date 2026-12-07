import { useState, useEffect, useCallback, useRef } from 'react';
import { Settings, PanelLeftOpen, PanelLeftClose, Sun, Moon, Download, Cloud, Monitor, RefreshCw } from 'lucide-react';
import {
  Resolution,
  AspectRatio,
  BackendType,
  ClipCategory,
  Clip,
  GenerationSettings,
  GenerationRecord,
  HistoryEntry,
  SessionStats,
  COST_PER_IMAGE,
  BATCH_COST_CONFIRM_THRESHOLD,
  ComfyUISampler,
  COMFYUI_SAMPLER_OPTIONS,
  ComfyProgress,
  QueueItem,
  PromptMode,
  canUpscaleResolution,
} from './types';
import { getApiKey, getBackend, setBackend as persistBackend, getResolution, setResolution as persistResolution, getAspectRatio, setAspectRatio as persistAspectRatio, getAutoUpscale, setAutoUpscale as persistAutoUpscale, getClips, addClip as addClipToStorage, removeClip as removeClipFromStorage, getComfySteps, setComfySteps as persistComfySteps, getComfySampler, setComfySampler as persistComfySampler, getComfyUIConfig, getComfyLora, setComfyLora as persistComfyLora, getComfyLoraStrength, setComfyLoraStrength as persistComfyLoraStrength, getComfyCfg, setComfyCfg as persistComfyCfg, getComfyDiffusionModel, setComfyDiffusionModel as persistComfyDiffusionModel, getComfyClipModel, setComfyClipModel as persistComfyClipModel, getComfySeedMode, setComfySeedMode as persistComfySeedMode, getComfySeed, setComfySeed as persistComfySeed, clampSeed, getRemixRestore, getComfyModelProfileOverrides, setComfyModelProfileOverride, getHistoryLimit } from './utils/settings';
import { resolveModelProfile } from './config';
import { generateImageWithBackend } from './utils/backendProvider';
import { initStorage, saveGeneration, setUpscaled, getAllHistoryEntries, getImageBlob, getReferenceBlob, deleteGeneration, clearAllGenerations, sweepOrphanBlobs, describeStorageError, applyHistoryLimit } from './utils/storage';
import { createThumbnailDataUrl, embedMetadataInPngBlob } from './utils/metadata';
import { cropReferenceImage, upscaleImage } from './utils/image';
import { downloadBlob } from './utils/blob';
import { comfyuiUpscaleImageRTX, comfyuiGetLoras, comfyuiGetDiffusionModels, comfyuiGetClipModels, comfyuiGetVaes, testConnection } from './utils/comfyui';
import { usePersistentSetting } from './hooks/usePersistentSetting';
import { useGenerationQueue, QueueRunContext, QueueRunOutcome } from './hooks/useGenerationQueue';
import SettingsModal from './components/SettingsModal';
import PromptWorkspace from './components/PromptWorkspace';
import GenerationDisplay from './components/GenerationDisplay';
import HistoryDrawer, { HistoryDrawerHandle } from './components/HistoryDrawer';
import Toast, { ToastAction } from './components/Toast';
import QueuePanel from './components/QueuePanel';
import { parsePromptList, applyClipModifiers, estimateBatchCost, MAX_BATCH_PROMPTS } from './utils/batch';

function App() {
  // ─── State ──────────────────────────────────────────────────────────────
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(() => localStorage.getItem('goldenHour_historyOpen') !== 'false');
  const [hasApiKey, setHasApiKey] = useState(false);
  const [themeMode, setThemeMode] = useState<'system' | 'dark' | 'light'>(() => {
    const stored = localStorage.getItem('goldenHour_theme') || localStorage.getItem('nanoBanana_theme');
    return stored === 'dark' || stored === 'light' ? stored : 'system';
  });

  // Settings that live in React state *and* localStorage. usePersistentSetting
  // collapses the old paired useState + storage-setter into one setter that
  // can't drift.
  const [activeBackend, setActiveBackend] = usePersistentSetting<BackendType>(getBackend, persistBackend);
  const [resolution, setResolution] = usePersistentSetting<Resolution>(getResolution, persistResolution);
  const [aspectRatio, setAspectRatio] = usePersistentSetting<AspectRatio>(getAspectRatio, persistAspectRatio);
  const [autoUpscale, setAutoUpscale] = usePersistentSetting<boolean>(getAutoUpscale, persistAutoUpscale);

  const [prompt, setPrompt] = useState('');
  const [numberOfImages, setNumberOfImages] = useState(1);
  const [refImage, setRefImage] = useState<Blob | null>(null);
  const [refCropArea, setRefCropArea] = useState<{ x: number; y: number; width: number; height: number } | null>(null);

  const [comfyProgress, setComfyProgress] = useState<ComfyProgress | null>(null);
  const [currentImages, setCurrentImages] = useState<Blob[]>([]);
  const [currentUpscaledImages, setCurrentUpscaledImages] = useState<(Blob | undefined)[]>([]);
  const [currentUpscaleScales, setCurrentUpscaleScales] = useState<(number | undefined)[]>([]);
  // Record ids positionally aligned with currentImages, so the Output panel's
  // Upscale button can find its record without comparing base64 strings.
  const [currentRecordIds, setCurrentRecordIds] = useState<string[]>([]);
  const [currentSettings, setCurrentSettings] = useState<GenerationSettings | null>(null);
  const [canUpscale, setCanUpscale] = useState(false);

  const [comfySteps, setComfySteps] = usePersistentSetting<number>(getComfySteps, persistComfySteps);
  const [comfySampler, setComfySampler] = usePersistentSetting<ComfyUISampler>(getComfySampler, persistComfySampler);
  const [comfyLora, setComfyLora] = usePersistentSetting<string>(getComfyLora, persistComfyLora);
  const [comfyLoraStrength, setComfyLoraStrength] = usePersistentSetting<number>(getComfyLoraStrength, persistComfyLoraStrength);
  const [comfyCfg, setComfyCfg] = usePersistentSetting<number>(getComfyCfg, persistComfyCfg);
  const [comfyDiffusionModel, setComfyDiffusionModel] = usePersistentSetting<string>(getComfyDiffusionModel, persistComfyDiffusionModel);
  // Tracks which ModelProfile family is active so steps/cfg/sampler edits get
  // remembered per family (see applyModelProfileDefaults below).
  const activeProfileIdRef = useRef<string | null>(resolveModelProfile(getComfyDiffusionModel())?.id ?? null);
  const [comfyClipModel, setComfyClipModel] = usePersistentSetting<string>(getComfyClipModel, persistComfyClipModel);
  const [comfySeedMode, setComfySeedMode] = usePersistentSetting<'random' | 'fixed'>(getComfySeedMode, persistComfySeedMode);
  const [comfySeed, setComfySeed] = usePersistentSetting<number>(getComfySeed, persistComfySeed);
  const [lastUsedSeed, setLastUsedSeed] = useState<number | null>(null);
  // Held in state rather than read per render. getComfyUIConfig() is a
  // localStorage read plus a JSON.parse, and this used to sit in the render body
  // where it ran on every single render of App. Refreshed when Settings closes,
  // which is the only place the config is written.
  const [comfyConfig, setComfyConfig] = useState(() => getComfyUIConfig());
  const [availableLoras, setAvailableLoras] = useState<string[]>([]);
  const [availableDiffusionModels, setAvailableDiffusionModels] = useState<string[]>([]);
  const [availableClipModels, setAvailableClipModels] = useState<string[]>([]);
  const [availableVaes, setAvailableVaes] = useState<string[]>([]);

  // Metadata + thumbnails only. Full-size images stay in IndexedDB and are
  // fetched per record on demand -- see HistoryEntry in types.ts.
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  // Non-null only while the one-shot base64 -> Blob conversion is running.
  const [migration, setMigration] = useState<{ done: number; total: number } | null>(null);
  const [session, setSession] = useState<SessionStats>({ totalCost: 0, imageCount: 0 });

  const [toastMessage, setToastMessage] = useState('');
  const [toastType, setToastType] = useState<'error' | 'success' | 'info'>('info');
  const [toastVisible, setToastVisible] = useState(false);
  const [toastAction, setToastAction] = useState<ToastAction | null>(null);
  const toastVisibleRef = useRef(false);
  const toastTypeRef = useRef<'error' | 'success' | 'info'>('info');

  // Clip system
  const [activeClipIds, setActiveClipIds] = useState<Set<string>>(new Set());
  const [allClips, setAllClips] = useState<Record<ClipCategory, Clip[]>>(() => getClips());

  const lastSettingsRef = useRef<GenerationSettings | null>(null);
  const hasGenerated = useRef(false);
  const historyDrawerRef = useRef<HistoryDrawerHandle>(null);

  const [promptMode, setPromptMode] = useState<PromptMode>('single');
  const [batchText, setBatchText] = useState('');

  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const applyTheme = () => {
      const isDark = themeMode === 'system' ? media.matches : themeMode === 'dark';
      document.documentElement.classList.toggle('light', !isDark);
    };
    applyTheme();
    if (themeMode !== 'system') return;
    media.addEventListener('change', applyTheme);
    return () => media.removeEventListener('change', applyTheme);
  }, [themeMode]);

  // Resolves the model family for `modelName`, then either restores that
  // family's remembered steps/cfg/sampler/CLIP model (if it's been selected
  // before in this browser) or seeds them from the family's defaults on
  // first use. Either way, the seed/restored values are written back so
  // later edits via handleComfy{Steps,Cfg,Sampler,ClipModel}Change have
  // something to merge into.
  const applyModelProfileDefaults = useCallback((modelName: string, installedClipModels: string[] = []) => {
    const profile = resolveModelProfile(modelName);
    activeProfileIdRef.current = profile?.id ?? null;
    if (!profile) return;

    const overrides = getComfyModelProfileOverrides();
    // Only seed the family's suggested CLIP file when it's actually
    // installed -- unlike VAE, multiple quantizations of the same encoder
    // are commonly installed side by side, so this is a suggestion, not a
    // forced pick.
    const seedClipModel = profile.defaultClipModel
      && (installedClipModels.length === 0 || installedClipModels.includes(profile.defaultClipModel))
      ? profile.defaultClipModel
      : undefined;
    const values = overrides[profile.id] ?? {
      steps: profile.defaultSteps,
      cfg: profile.defaultCfg,
      sampler: profile.defaultSampler,
      clipModel: seedClipModel,
    };
    setComfyModelProfileOverride(profile.id, values);

    if (values.steps !== undefined) {
      setComfySteps(values.steps);
    }
    if (values.cfg !== undefined) {
      setComfyCfg(values.cfg);
    }
    if (values.sampler !== undefined) {
      setComfySampler(values.sampler);
    }
    if (values.clipModel !== undefined
      && (installedClipModels.length === 0 || installedClipModels.includes(values.clipModel))) {
      setComfyClipModel(values.clipModel);
    }
  }, [setComfySteps, setComfyCfg, setComfySampler, setComfyClipModel]);

  const fetchComfyAssets = useCallback(async () => {
    const config = getComfyUIConfig();
    // Probe reachability first: every comfyuiGetX below swallows its own
    // errors into empty lists, so "all lists empty" was indistinguishable
    // from "host unreachable". A failed probe means the controls can't be
    // populated and the header chip offers a retry.
    const conn = await testConnection(config);
    if (!conn.ok) {
      setComfyConnection('error');
      return;
    }
    setComfyConnection('ok');
    try {
      const [loras, diffModels, clipModels, vaes] = await Promise.all([
        comfyuiGetLoras(config),
        comfyuiGetDiffusionModels(config),
        comfyuiGetClipModels(config),
        comfyuiGetVaes(config),
      ]);

      if (vaes.length > 0) {
        // Not user-selectable -- kept only so generation requests can tell the
        // backend which VAEs are installed, for ModelProfile auto-selection.
        setAvailableVaes(vaes);
      }

      if (clipModels.length > 0) {
        setAvailableClipModels(clipModels);
        const storedClip = getComfyClipModel();
        let nextClip = storedClip;
        if (storedClip === 'none' || !clipModels.includes(storedClip)) {
          if (clipModels.includes('qwen_3_4b.safetensors')) {
            nextClip = 'qwen_3_4b.safetensors';
          } else {
            nextClip = clipModels[0];
          }
        }
        if (nextClip !== storedClip) {
          setComfyClipModel(nextClip);
        }
      }

      if (diffModels.length > 0) {
        setAvailableDiffusionModels(diffModels);
        const storedDiff = getComfyDiffusionModel();
        let nextDiff = storedDiff;
        if (storedDiff === 'none' || !diffModels.includes(storedDiff)) {
          if (diffModels.includes('z_image_turbo_bf16.safetensors')) {
            nextDiff = 'z_image_turbo_bf16.safetensors';
          } else {
            nextDiff = diffModels[0];
          }
        }
        if (nextDiff !== storedDiff) {
          setComfyDiffusionModel(nextDiff);
        }
        // Runs after the CLIP fallback above so a family-specific default
        // (if installed) wins over the generic qwen_3_4b.safetensors pick.
        applyModelProfileDefaults(nextDiff, clipModels);
      }

      if (loras.length > 0) {
        setAvailableLoras(loras);
      }
    } catch (err) {
      console.error('Failed to fetch ComfyUI assets:', err);
    }
  }, [applyModelProfileDefaults, setComfyClipModel, setComfyDiffusionModel]);

  useEffect(() => {
    if (activeBackend === 'comfyui') {
      fetchComfyAssets();
    }
  }, [activeBackend, fetchComfyAssets]);

  const handleComfyStepsChange = useCallback((v: number) => {
    setComfySteps(v);
    if (activeProfileIdRef.current) setComfyModelProfileOverride(activeProfileIdRef.current, { steps: v });
  }, [setComfySteps]);

  const handleComfySamplerChange = useCallback((v: ComfyUISampler) => {
    setComfySampler(v);
    if (activeProfileIdRef.current) setComfyModelProfileOverride(activeProfileIdRef.current, { sampler: v });
  }, [setComfySampler]);

  const handleComfyCfgChange = useCallback((v: number) => {
    setComfyCfg(v);
    if (activeProfileIdRef.current) setComfyModelProfileOverride(activeProfileIdRef.current, { cfg: v });
  }, [setComfyCfg]);

  const handleComfyDiffusionModelChange = useCallback((v: string) => {
    setComfyDiffusionModel(v);
    applyModelProfileDefaults(v, availableClipModels);
  }, [setComfyDiffusionModel, applyModelProfileDefaults, availableClipModels]);

  const handleComfyClipModelChange = useCallback((v: string) => {
    setComfyClipModel(v);
    if (activeProfileIdRef.current) setComfyModelProfileOverride(activeProfileIdRef.current, { clipModel: v });
  }, [setComfyClipModel]);

  const handleComfySeedChange = useCallback((v: number) => {
    setComfySeed(clampSeed(v));
  }, [setComfySeed]);

  const showToast = useCallback((
    message: string,
    type: 'error' | 'success' | 'info' = 'info',
    action?: ToastAction
  ) => {
    // Keep sticky errors visible until dismissed; export progress/success toasts
    // must not replace an error before the user has a chance to read it.
    if (toastVisibleRef.current && toastTypeRef.current === 'error' && type !== 'error') return;
    toastVisibleRef.current = true;
    toastTypeRef.current = type;
    setToastMessage(message);
    setToastType(type);
    setToastAction(action ?? null);
    setToastVisible(true);
  }, []);

  // Stable identity matters here: Toast's auto-dismiss effect depends on
  // onDismiss, so an inline arrow restarted the 5s timer on every App render and
  // the toast could hang around indefinitely.
  const hideToast = useCallback(() => {
    toastVisibleRef.current = false;
    setToastVisible(false);
    setToastAction(null);
  }, []);

  const loadHistory = useCallback(async () => {
    // initStorage runs the legacy import and the one-shot Blob migration, and is
    // memoized -- every other storage call awaits the same promise, so nothing
    // can race it.
    const result = await initStorage((done, total) => setMigration({ done, total }));
    setMigration(null);

    if (result.status === 'completed' && result.converted > 0) {
      if (result.dropped > 0) {
        showToast(
          `History upgraded: ${result.converted} records, ${result.dropped} unreadable and removed`,
          'info'
        );
      } else {
        showToast(`History upgraded (${result.converted} records)`, 'success');
      }
    } else if (result.status === 'aborted') {
      showToast(
        `History upgrade paused (${result.reason}). ${result.converted} done — it resumes next launch.`,
        'error'
      );
    }

    const entries = await getAllHistoryEntries();
    setHistory(entries);
    const latestWithSeed = entries.find((e) => e.settings?.seed !== undefined);
    if (latestWithSeed?.settings?.seed !== undefined) {
      setLastUsedSeed(latestWithSeed.settings.seed);
    }
    // Reclaim payload keys left behind by an interrupted delete. Best effort.
    sweepOrphanBlobs().catch(() => {});
  }, [showToast]);

  useEffect(() => {
    setHasApiKey(!!getApiKey());
    void loadHistory();
  }, [loadHistory]);

  // Retention: apply the configured history limit once at startup. Settings
  // re-applies it whenever the user changes the limit.
  useEffect(() => {
    applyHistoryLimit(getHistoryLimit())
      .then((removed) => {
        if (removed > 0) {
          showToast(`History limit applied — removed ${removed} oldest record${removed === 1 ? '' : 's'}`, 'info');
          void loadHistory();
        }
      })
      .catch(() => {});
  }, [loadHistory, showToast]);


  const handleBackendChange = setActiveBackend;

  const setThemeModeAndPersist = useCallback((mode: 'system' | 'dark' | 'light') => {
    setThemeMode(mode);
    if (mode === 'system') {
      localStorage.removeItem('goldenHour_theme');
    } else {
      localStorage.setItem('goldenHour_theme', mode);
    }
  }, []);

  // ComfyUI reachability, surfaced as a header chip (#7). 'unknown' until the
  // first probe completes; the chip only renders for the comfyui backend.
  const [comfyConnection, setComfyConnection] = useState<'unknown' | 'ok' | 'error'>('unknown');

  // Declared before the callbacks that list it as a dependency -- a `const` read
  // in a dep array is evaluated during render, not deferred like the body.
  const upscaleScale = (activeBackend === 'comfyui' && comfyConfig.rtxUpscale)
    ? (comfyConfig.rtxUpscaleScale ?? 2)
    : 2;

  const performUpscale = useCallback(async (image: Blob): Promise<{ blob: Blob; mechanism: string; scale: number } | null> => {
    if (activeBackend === 'comfyui' && comfyConfig.rtxUpscale) {
      try {
        const scale = comfyConfig.rtxUpscaleScale ?? 2;
        showToast(`Upscaling ${scale}× with NVIDIA RTX Video Super Resolution (VSR)...`, 'info');
        const upscaled = await comfyuiUpscaleImageRTX(comfyConfig, image, scale);
        return { blob: upscaled, mechanism: `NVIDIA RTX VSR (${scale}×)`, scale };
      } catch (err: any) {
        showToast(`RTX VSR Failed: ${err.message || err}. Falling back to browser scaling.`, 'error');
      }
    }
    // Fallback to browser canvas
    const upscaled = await upscaleImage(image, 2);
    return upscaled ? { blob: upscaled, mechanism: 'Browser Canvas', scale: 2 } : null;
  }, [activeBackend, comfyConfig, showToast]);

  // Runs one queue item end-to-end: generation, persistence, display state,
  // auto-upscale, cost. Status transitions, batch accounting, and the standard
  // toasts live in useGenerationQueue -- this only reports what happened.
  const runQueueItem = useCallback(async (
    item: QueueItem,
    { signal, onProgress }: QueueRunContext
  ): Promise<QueueRunOutcome> => {
    const settings = item.settings;
    lastSettingsRef.current = settings;

    try {
      const result = await generateImageWithBackend(settings, signal, {
        onProgress: (p) => {
          setComfyProgress(p);
          onProgress(p);
        },
      });

      const savedSettings: GenerationSettings = { ...settings };
      if (result.comfyVae !== undefined) savedSettings.comfyVae = result.comfyVae;
      else if (settings.backend === 'comfyui') delete savedSettings.comfyVae;
      delete savedSettings.comfyAvailableVaes;
      if (result.seed !== undefined) {
        savedSettings.seed = result.seed;
        setLastUsedSeed(result.seed);
      }
      lastSettingsRef.current = savedSettings;

      const newRecords: GenerationRecord[] = [];
      const newImages: Blob[] = [];

      for (const image of result.images) {
        const record: GenerationRecord = {
          id: `gen-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          timestamp: new Date().toISOString(),
          settings: savedSettings,
          image,
          thumbnailDataUrl: await createThumbnailDataUrl(image),
          backend: settings.backend,
        };
        newRecords.push(record);
        newImages.push(image);
      }

      // A successful generation stays visible even when the browser cannot
      // persist one of its records (for example, after storage quota is full).
      const newEntries: HistoryEntry[] = [];
      const savedRecordIds = new Array(newRecords.length).fill('');
      for (let i = 0; i < newRecords.length; i++) {
        try {
          newEntries.push(await saveGeneration(newRecords[i]));
          savedRecordIds[i] = newRecords[i].id;
        } catch (saveErr) {
          showToast(`Couldn't save to history: ${describeStorageError(saveErr)}`, 'error');
        }
      }

      setCurrentImages(newImages);
      setCurrentRecordIds(savedRecordIds);
      setCurrentSettings(savedSettings);
      setCanUpscale(canUpscaleResolution(settings.resolution));
      // Newest-first for the drawer. Reverse a copy -- reversing newEntries in
      // place mutates the array about to be spread.
      const historyOrder = [...newEntries].reverse();
      setHistory((prev) => [...historyOrder, ...prev]);
      hasGenerated.current = true;

      item.thumbnailDataUrl = newRecords[0]?.thumbnailDataUrl;

      // Auto-upscale if enabled and resolution qualifies
      // Always run as a separate step after generation (not in-graph)
      if (autoUpscale && canUpscaleResolution(settings.resolution)) {
        const upscaledResults: (Blob | undefined)[] = [];
        const upscaleScales: (number | undefined)[] = [];
        const updatedEntries = new Map<string, HistoryEntry>();

        for (let i = 0; i < newImages.length; i++) {
          try {
            const upscaledObj = await performUpscale(newImages[i]);
            upscaledResults.push(upscaledObj?.blob);
            upscaleScales.push(upscaledObj?.scale);

            if (upscaledObj && savedRecordIds[i]) {
              // Persist the upscaled version to the record
              const entry = await setUpscaled(savedRecordIds[i], upscaledObj.blob, upscaledObj.mechanism, upscaledObj.scale);
              if (entry) updatedEntries.set(entry.id, entry);
            }
          } catch (upscaleErr: any) {
            console.error('Auto-upscale failed for image', i, upscaleErr);
            upscaledResults.push(undefined);
            upscaleScales.push(undefined);
          }
        }
        // One update for the whole batch. This used to fire a separate
        // update per image, making the drawer flicker and drop records
        // because React would batch the state updates and only see the
        // last one.
        if (updatedEntries.size > 0) {
          setHistory((prev) => prev.map((r) => updatedEntries.get(r.id) ?? r));
        }
        setCurrentUpscaledImages(upscaledResults);
        setCurrentUpscaleScales(upscaleScales);
      } else {
        setCurrentUpscaledImages(new Array(newImages.length).fill(undefined));
        setCurrentUpscaleScales(new Array(newImages.length).fill(undefined));
      }

      // Only track cost for Gemini backend (ComfyUI is free/local)
      if (settings.backend === 'gemini') {
        const resKey = settings.resolution as Resolution;
        const cost = (COST_PER_IMAGE[resKey]?.cost || 0) * result.images.length;
        setSession((prev) => ({
          totalCost: prev.totalCost + cost,
          imageCount: prev.imageCount + result.images.length,
        }));
      } else {
        setSession((prev) => ({
          ...prev,
          imageCount: prev.imageCount + result.images.length,
        }));
      }

      return {
        aborted: signal.aborted,
        imageCount: result.images.length,
        requestedCount: settings.numberOfImages,
        failures: result.failures,
        warnings: result.warnings,
      };
    } finally {
      setComfyProgress(null);
    }
  }, [autoUpscale, performUpscale, showToast]);

  const {
    queueItems,
    queueCount,
    isGenerating,
    enqueue,
    removeQueueItem,
    clearQueue,
    cancelRunning,
    retryFailed,
  } = useGenerationQueue({ runItem: runQueueItem, showToast });

  const buildBaseSettings = useCallback(async (): Promise<GenerationSettings | null> => {
    // Safe to click -- every storage call awaits the migration -- but a 10 MB
    // payload chokes IndexedDB if written mid-migration. Better to pause the button.
    if (migration) {
      showToast('History upgrade in progress — one moment', 'info');
      return null;
    }
    // Only require API key for Gemini backend
    if (activeBackend === 'gemini') {
      const apiKey = getApiKey();
      if (!apiKey) {
        showToast('Please set your API key in Settings first', 'error');
        setSettingsOpen(true);
        return null;
      }
    }
    const base: GenerationSettings = {
      prompt: '',
      numberOfImages,
      resolution,
      aspectRatio,
      referenceImage: null,
      referenceCrop: refCropArea,
      autoUpscale,
      backend: activeBackend,
      comfySteps,
      comfySampler,
      comfyLora,
      comfyLoraStrength,
      comfyCfg,
      comfyDiffusionModel,
      comfyClipModel,
      comfyAvailableVaes: availableVaes,
      comfySeedMode,
      comfySeed,
    };
    if (refImage) {
      try {
        base.referenceImage = await cropReferenceImage(refImage, refCropArea);
      } catch {
        showToast('Failed to process reference image', 'error');
        return null;
      }
    }
    return base;
  }, [migration, activeBackend, numberOfImages, resolution, aspectRatio, refImage, refCropArea, autoUpscale, comfySteps, comfySampler, comfyLora, comfyLoraStrength, comfyCfg, comfyDiffusionModel, comfyClipModel, availableVaes, comfySeedMode, comfySeed, showToast]);

  const handleGenerate = useCallback(async (overrideSettings?: GenerationSettings) => {
    if (overrideSettings) {
      if (migration) {
        showToast('History upgrade in progress — one moment', 'info');
        return;
      }
      const settings = { ...overrideSettings };
      if (!settings.backend) settings.backend = activeBackend;
      enqueue([settings.prompt], settings);
      return;
    }

    if (!prompt.trim()) {
      showToast('Please enter a prompt', 'error');
      return;
    }

    const base = await buildBaseSettings();
    if (!base) return;

    enqueue([prompt], base);
  }, [migration, activeBackend, prompt, buildBaseSettings, enqueue, showToast]);

  const handleGenerateBatch = useCallback(async () => {
    const prompts = parsePromptList(batchText);
    if (prompts.length === 0) {
      showToast('Please enter at least one prompt', 'error');
      return;
    }
    if (prompts.length > MAX_BATCH_PROMPTS) {
      showToast(`Too many prompts (max ${MAX_BATCH_PROMPTS})`, 'error');
      return;
    }

    const activeModifiers = Array.from(activeClipIds).map(id => {
      for (const cat of Object.values(allClips)) {
        const c = cat.find(x => x.id === id);
        if (c) return c.modifier;
      }
      return '';
    }).filter(Boolean);

    const modifiedPrompts = prompts.map(p => applyClipModifiers(p, activeModifiers));

    if (activeBackend === 'gemini') {
      const resKey = resolution as Resolution;
      const costPerImage = COST_PER_IMAGE[resKey]?.cost || 0;
      const cost = estimateBatchCost(modifiedPrompts.length, numberOfImages, costPerImage);

      if (cost > BATCH_COST_CONFIRM_THRESHOLD) {
        if (!window.confirm(`Queue ${modifiedPrompts.length} prompts (~$${cost.toFixed(2)})?`)) {
          return;
        }
      }
    }

    const base = await buildBaseSettings();
    if (!base) return;

    enqueue(modifiedPrompts, base, `batch-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  }, [batchText, activeClipIds, allClips, activeBackend, resolution, numberOfImages, buildBaseSettings, enqueue, showToast]);

  const handleRerun = useCallback(() => {
    if (lastSettingsRef.current) handleGenerate(lastSettingsRef.current);
  }, [handleGenerate]);

  const handleNew = useCallback(() => {
    setPrompt('');
    setNumberOfImages(1);
    setResolution('512');
    setAspectRatio('9:16');
    setRefImage(null);
    setRefCropArea(null);
    setCurrentImages([]);
    setCurrentUpscaledImages([]);
    setCurrentUpscaleScales([]);
    setCurrentRecordIds([]);
    setCurrentSettings(null);
    setCanUpscale(false);
    setActiveClipIds(new Set());
  }, [setResolution, setAspectRatio]);

  const handleUpscale = useCallback(async (index: number) => {
    const source = currentImages[index];
    if (!source) return;
    const upscaledObj = await performUpscale(source);
    if (!upscaledObj) return;

    // Update local display state
    setCurrentUpscaledImages((prev) => {
      const next = [...prev];
      next[index] = upscaledObj.blob;
      return next;
    });
    setCurrentUpscaleScales((prev) => {
      const next = [...prev];
      next[index] = upscaledObj.scale;
      return next;
    });

    // Persist to the matching record. Matched by id -- history carries no image
    // payload to compare against, and comparing multi-megabyte strings was never
    // a good idea anyway.
    const recordId = currentRecordIds[index];
    if (!recordId) return;
    const entry = await setUpscaled(recordId, upscaledObj.blob, upscaledObj.mechanism, upscaledObj.scale);
    if (entry) setHistory((prev) => prev.map((r) => (r.id === entry.id ? entry : r)));
  }, [currentImages, currentRecordIds, performUpscale]);

  const handleUpscaleRecord = useCallback(async (recordId: string) => {
    const source = await getImageBlob(recordId);
    if (!source) return;
    const upscaledObj = await performUpscale(source);
    if (!upscaledObj) return;

    const entry = await setUpscaled(recordId, upscaledObj.blob, upscaledObj.mechanism, upscaledObj.scale);
    if (entry) setHistory((prev) => prev.map((r) => (r.id === recordId ? entry : r)));
  }, [performUpscale]);

  const handleReusePrompt = useCallback(async (entry: HistoryEntry) => {
    // Read at click time rather than held in state: the checklist lives in the
    // drawer and persists itself, so this always sees the current mask.
    const restore = getRemixRestore();
    const s = entry.settings;
    // Values the record names but the app can no longer honour -- a LoRA since
    // deleted from the ComfyUI host, say. Collected and reported once.
    const dropped: string[] = [];

    // Everything below the reference image is synchronous on purpose. Switching
    // backend schedules fetchComfyAssets, which reads the ComfyUI controls back
    // out of localStorage; awaiting first would let it run against the old
    // values and undo the restore.
    setPrompt(s.prompt);
    // Fill the batch box too, so the mode toggle regenerates either the single
    // image or its whole batch. Batch members are the history rows sharing the
    // batchId (failed/cancelled items left no row, so they can't be recovered).
    const batchPrompts = s.batchId
      ? history
          .filter((h) => h.settings.batchId === s.batchId)
          .sort((a, b) => a.timestamp.localeCompare(b.timestamp))
          .map((h) => h.settings.prompt)
      : [];
    setBatchText((batchPrompts.length > 0 ? batchPrompts : [s.prompt]).join('\n'));

    // Always restored, and first: it decides which controls are even live.
    const recordBackend = entry.backend ?? s.backend;
    if (recordBackend && recordBackend !== activeBackend) handleBackendChange(recordBackend);

    // What the controls will hold once this returns: the current values,
    // overwritten by each setting the mask actually restored. The workspace's
    // Remix replays this ref, so an unticked setting must not creep back in
    // through it after the user has deliberately excluded it.
    const applied: GenerationSettings = {
      prompt: s.prompt,
      numberOfImages,
      resolution,
      aspectRatio,
      referenceImage: null,
      referenceCrop: refCropArea,
      autoUpscale,
      backend: recordBackend ?? activeBackend,
      comfySteps,
      comfySampler,
      comfyLora,
      comfyLoraStrength,
      comfyCfg,
      comfyDiffusionModel,
      comfyClipModel,
      comfySeedMode,
      comfySeed,
    };

    if (restore.numberOfImages) {
      setNumberOfImages(s.numberOfImages || 1);
      applied.numberOfImages = s.numberOfImages || 1;
    }
    // These handlers update React state *and* persist. Calling the bare storage
    // setters here only wrote localStorage, so Remix left the controls unchanged.
    if (restore.resolution) {
      setResolution(s.resolution);
      applied.resolution = s.resolution;
    }
    if (restore.aspectRatio) {
      setAspectRatio(s.aspectRatio);
      applied.aspectRatio = s.aspectRatio;
    }
    if (restore.autoUpscale && s.autoUpscale !== undefined) {
      setAutoUpscale(s.autoUpscale);
      applied.autoUpscale = s.autoUpscale;
    }

    // Model lists come from the ComfyUI host and are empty while it is
    // unreachable -- absence only means "gone" when we actually have a list.
    //
    // Restored before steps/cfg/sampler/CLIP model below: switching models
    // re-applies that family's remembered settings, and we want the explicit
    // values from this history entry to win (and become the new remembered
    // values for the family) rather than get clobbered by it.
    if (restore.comfyDiffusionModel && s.comfyDiffusionModel) {
      if (availableDiffusionModels.length === 0 || availableDiffusionModels.includes(s.comfyDiffusionModel)) {
        handleComfyDiffusionModelChange(s.comfyDiffusionModel);
        applied.comfyDiffusionModel = s.comfyDiffusionModel;
      } else {
        dropped.push('diffusion model');
      }
    }

    if (restore.comfySteps && s.comfySteps !== undefined) {
      handleComfyStepsChange(s.comfySteps);
      applied.comfySteps = s.comfySteps;
    }
    if (restore.comfyCfg && s.comfyCfg !== undefined) {
      handleComfyCfgChange(s.comfyCfg);
      applied.comfyCfg = s.comfyCfg;
    }

    // The sampler renders as chips keyed on the exact enum value, so a value
    // dropped from COMFYUI_SAMPLER_OPTIONS would light none of them.
    if (restore.comfySampler && s.comfySampler) {
      if (COMFYUI_SAMPLER_OPTIONS.some((o) => o.value === s.comfySampler)) {
        handleComfySamplerChange(s.comfySampler);
        applied.comfySampler = s.comfySampler;
      } else {
        dropped.push('sampler');
      }
    }
    if (restore.comfyClipModel && s.comfyClipModel) {
      if (availableClipModels.length === 0 || availableClipModels.includes(s.comfyClipModel)) {
        handleComfyClipModelChange(s.comfyClipModel);
        applied.comfyClipModel = s.comfyClipModel;
      } else {
        dropped.push('CLIP model');
      }
    }
    if (restore.comfyLora && s.comfyLora !== undefined) {
      const lora = s.comfyLora ?? 'none';
      if (lora === 'none' || availableLoras.length === 0 || availableLoras.includes(lora)) {
        setComfyLora(lora);
        applied.comfyLora = lora;
        if (s.comfyLoraStrength !== undefined) {
          setComfyLoraStrength(s.comfyLoraStrength);
          applied.comfyLoraStrength = s.comfyLoraStrength;
        }
      } else {
        dropped.push('LoRA');
      }
    }

    if (restore.seed && s.seed !== undefined) {
      setComfySeedMode('fixed');
      handleComfySeedChange(s.seed);
      applied.comfySeedMode = 'fixed';
      applied.comfySeed = s.seed;
      applied.seed = s.seed;
    }

    if (restore.referenceImage) {
      if (s.hasReferenceImage) {
        const reference = await getReferenceBlob(entry.id);
        if (reference) {
          setRefImage(reference);
          setRefCropArea(s.referenceCrop);
          applied.referenceImage = reference;
          applied.referenceCrop = s.referenceCrop;
        } else {
          dropped.push('reference image');
        }
      } else {
        // The record had none, so neither should the workspace. Untick the row
        // to keep whatever is currently loaded.
        setRefImage(null);
        setRefCropArea(null);
      }
    } else if (refImage) {
      // Excluded, so the loaded reference stays -- but `applied` feeds a
      // regeneration, and that path always wants the cropped copy.
      try {
        applied.referenceImage = await cropReferenceImage(refImage, refCropArea);
      } catch {
        applied.referenceImage = null;
      }
    }

    // `hasReferenceImage` belongs to the stored shape and never reaches
    // `applied` -- it would round-trip into the next saved record.
    lastSettingsRef.current = applied;
    hasGenerated.current = true;

    if (dropped.length > 0) {
      showToast(`Remixed, but couldn't restore: ${dropped.join(', ')}`, 'info');
    }
  }, [
    history,
    activeBackend,
    numberOfImages,
    resolution,
    aspectRatio,
    refImage,
    refCropArea,
    autoUpscale,
    comfySteps,
    comfySampler,
    comfyLora,
    comfyLoraStrength,
    comfyCfg,
    comfyDiffusionModel,
    comfyClipModel,
    comfySeedMode,
    comfySeed,
    availableLoras,
    availableDiffusionModels,
    availableClipModels,
    handleBackendChange,
    setResolution,
    setAspectRatio,
    setAutoUpscale,
    handleComfyStepsChange,
    handleComfySamplerChange,
    handleComfyCfgChange,
    setComfyLora,
    setComfyLoraStrength,
    handleComfyDiffusionModelChange,
    handleComfyClipModelChange,
    setComfySeedMode,
    handleComfySeedChange,
    showToast,
  ]);

  const handleDownload = useCallback(async () => {
    if (currentImages.length === 0 || !currentSettings) return;

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');

    // Download every original and its upscaled copy. No base64 anywhere on this
    // path now -- it used to decode, copy, re-encode and decode again per image.
    try {
      const multiple = currentImages.length > 1;
      let downloads = 0;
      for (let i = 0; i < currentImages.length; i++) {
        const sequence = multiple ? `_${i + 1}` : '';
        const withMetadata = await embedMetadataInPngBlob(
          currentImages[i],
          currentSettings,
          new Date().toISOString()
        );
        if (downloads > 0) await new Promise((resolve) => setTimeout(resolve, 150));
        downloadBlob(withMetadata, `goldenhour_${timestamp}${sequence}.png`);
        downloads++;

        if (currentUpscaledImages[i]) {
          await new Promise((resolve) => setTimeout(resolve, 150));
          downloadBlob(currentUpscaledImages[i]!, `goldenhour_${timestamp}${sequence}_${currentUpscaleScales[i] ?? upscaleScale}x.png`);
          downloads++;
        }
      }
    } catch {
      showToast('Failed to prepare the download', 'error');
      return;
    }
  }, [currentImages, currentUpscaledImages, currentUpscaleScales, currentSettings, upscaleScale, showToast]);

  const handleDeleteHistory = useCallback(async (id: string) => {
    await deleteGeneration(id);
    setHistory((prev) => prev.filter((r) => r.id !== id));
    showToast('Image deleted', 'info');
  }, [showToast]);

  const handleClearHistory = useCallback(async () => {
    await clearAllGenerations();
    setHistory([]);
    setCurrentImages([]);
    setCurrentUpscaledImages([]);
    setCurrentUpscaleScales([]);
    setCurrentRecordIds([]);
    setCurrentSettings(null);
    setCanUpscale(false);
    hasGenerated.current = false;
    showToast('History cleared', 'info');
  }, [showToast]);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        if (promptMode === 'batch') {
          handleGenerateBatch();
        } else {
          handleGenerate();
        }
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [handleGenerate, handleGenerateBatch, promptMode]);

  return (
    <div className="h-screen flex flex-col overflow-hidden">
      {/* ── Top Bar ──────────────────────────────────────────────────── */}
      <header className="glass h-[52px] flex items-center justify-between px-5 shrink-0 z-30">
        <div className="flex items-center gap-3">
          <button
            onClick={() => setDrawerOpen((open) => {
              const next = !open;
              localStorage.setItem('goldenHour_historyOpen', String(next));
              return next;
            })}
            className="icon-btn"
            title="Toggle history"
          >
            {drawerOpen ? <PanelLeftClose size={17} /> : <PanelLeftOpen size={17} />}
          </button>

          <div className="flex items-baseline gap-1.5">
            <span className="text-[15px] font-bold tracking-tight bg-gradient-to-r from-amber-400 to-orange-500 bg-clip-text text-transparent">
              Golden Hour
            </span>
            <span className="text-[11px] font-medium text-amber-500/70 tracking-wide">v2</span>
          </div>

          {/* Backend indicator */}
          <div className="flex items-center gap-1.5 text-[10px] font-medium tracking-wider px-2.5 py-1 rounded-full"
               style={{ color: 'var(--text-secondary)', background: 'var(--icon-btn-hover)', border: '1px solid var(--border-subtle)' }}>
            {activeBackend === 'gemini' ? <Cloud size={11} /> : <Monitor size={11} />}
            {activeBackend === 'gemini' ? 'Gemini' : 'ComfyUI'}
          </div>

          {/* ComfyUI reachability chip (#7): green dot when the host answered
              the probe, a retry button when it didn't. */}
          {activeBackend === 'comfyui' && comfyConnection !== 'unknown' && (
            comfyConnection === 'ok' ? (
              <span
                className="w-[7px] h-[7px] rounded-full shrink-0"
                style={{ background: '#4ade80' }}
                title="ComfyUI reachable"
              />
            ) : (
              <button
                onClick={() => fetchComfyAssets()}
                className="flex items-center gap-1 text-[10px] font-medium px-2 py-1 rounded-full shrink-0"
                style={{ color: '#f87171', background: 'rgba(239,68,68,0.1)', border: '1px solid rgba(239,68,68,0.2)' }}
                title="ComfyUI unreachable — click to retry"
              >
                <span className="w-[7px] h-[7px] rounded-full animate-pulse-soft" style={{ background: '#f87171' }} />
                Offline
                <RefreshCw size={10} />
              </button>
            )
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {migration && (
            <div className="text-[11px] font-mono tracking-wider px-3 py-1 rounded-full"
                 style={{ color: 'var(--text-secondary)', background: 'var(--icon-btn-hover)', border: '1px solid var(--border-subtle)' }}>
              Upgrading history… {migration.done}/{migration.total}
            </div>
          )}

          {session.imageCount > 0 && (
            <div className="text-[11px] font-mono tracking-wider px-3 py-1 rounded-full"
                 style={{ color: 'var(--text-secondary)', background: 'var(--icon-btn-hover)', border: '1px solid var(--border-subtle)' }}>
              ${session.totalCost.toFixed(3)} · {session.imageCount} img{session.imageCount !== 1 ? 's' : ''}
            </div>
          )}

          {history.length > 0 && (
            <button
              onClick={() => historyDrawerRef.current?.downloadAll()}
              className="icon-btn"
              title="Download all images"
            >
              <Download size={16} />
            </button>
          )}

          <div className="seg-control flex" role="group" aria-label="Color theme">
            <button
              type="button"
              onClick={() => setThemeModeAndPersist('system')}
              className={themeMode === 'system' ? 'seg-active' : ''}
              title="Use system theme"
              aria-label="Use system theme"
              aria-pressed={themeMode === 'system'}
            ><Monitor size={14} /></button>
            <button
              type="button"
              onClick={() => setThemeModeAndPersist('light')}
              className={themeMode === 'light' ? 'seg-active' : ''}
              title="Light theme"
              aria-label="Light theme"
              aria-pressed={themeMode === 'light'}
            ><Sun size={14} /></button>
            <button
              type="button"
              onClick={() => setThemeModeAndPersist('dark')}
              className={themeMode === 'dark' ? 'seg-active' : ''}
              title="Dark theme"
              aria-label="Dark theme"
              aria-pressed={themeMode === 'dark'}
            ><Moon size={14} /></button>
          </div>

          <button
            onClick={() => {
              setSettingsOpen(true);
              setHasApiKey(!!getApiKey());
            }}
            className="icon-btn relative"
            title="Settings"
          >
            <Settings size={17} />
            {!hasApiKey && (
              <span className="absolute top-1 right-1 w-[7px] h-[7px] rounded-full animate-pulse-soft"
                    style={{ background: '#d4a017' }} />
            )}
          </button>
        </div>
      </header>

      {/* ── Main Content ─────────────────────────────────────────────── */}
      <div className="flex flex-1 overflow-hidden">
        <HistoryDrawer
          ref={historyDrawerRef}
          open={drawerOpen}
          history={history}
          upscaleScale={upscaleScale}
          onClose={() => {
            localStorage.setItem('goldenHour_historyOpen', 'false');
            setDrawerOpen(false);
          }}
          onReusePrompt={handleReusePrompt}
          onDelete={handleDeleteHistory}
          onClearAll={handleClearHistory}
          onUpscaleRecord={handleUpscaleRecord}
          showToast={showToast}
        />

        <main className="flex-1 flex flex-col lg:flex-row overflow-hidden">
          <div className="lg:w-[46%] xl:w-[44%] p-5 pb-2.5 lg:pr-2.5 lg:pb-5 overflow-y-auto">
            <PromptWorkspace
              prompt={prompt}
              onPromptChange={setPrompt}
              numberOfImages={numberOfImages}
              onNumberOfImagesChange={setNumberOfImages}
              resolution={resolution}
              onResolutionChange={setResolution}
              aspectRatio={aspectRatio}
              onAspectRatioChange={setAspectRatio}
              refImage={refImage}
              onRefImageChange={setRefImage}
              refCropArea={refCropArea}
              onRefCropChange={setRefCropArea}
              isGenerating={isGenerating}
              queueCount={queueCount}
              hasGenerated={hasGenerated.current}
              onGenerate={() => handleGenerate()}
              onRerun={handleRerun}
              onNew={handleNew}
              showToast={showToast}
              activeClipIds={activeClipIds}
              onToggleClip={(clipId) => {
                // Find the clip to get its modifier
                let clipModifier = '';
                for (const clips of Object.values(allClips)) {
                  const found = clips.find((c) => c.id === clipId);
                  if (found) { clipModifier = found.modifier; break; }
                }
                setActiveClipIds((prev) => {
                  const next = new Set(prev);
                  if (next.has(clipId)) {
                    // Deactivate: remove modifier from prompt
                    next.delete(clipId);
                    if (clipModifier && promptMode === 'single') {
                      const withComma = `, ${clipModifier}`;
                      const withCommaLeading = `${clipModifier}, `;
                      if (prompt.includes(withComma)) {
                        setPrompt(prompt.replace(withComma, ''));
                      } else if (prompt.includes(withCommaLeading)) {
                        setPrompt(prompt.replace(withCommaLeading, ''));
                      } else {
                        setPrompt(prompt.replace(clipModifier, '').trim());
                      }
                    }
                  } else {
                    // Activate: append modifier to prompt
                    next.add(clipId);
                    if (clipModifier && promptMode === 'single') {
                      setPrompt(prompt.trim() ? `${prompt.trim()}, ${clipModifier}` : clipModifier);
                    }
                  }
                  return next;
                });
              }}
              allClips={allClips}
              onAddClip={(category, label, modifier) => {
                const updated = addClipToStorage(category, label, modifier);
                setAllClips(updated);
              }}
              onRemoveClip={(category, clipId) => {
                // If the clip being removed was active, also remove its modifier from prompt
                let clipModifier = '';
                const clips = allClips[category];
                if (clips) {
                  const found = clips.find((c) => c.id === clipId);
                  if (found) clipModifier = found.modifier;
                }
                const wasActive = activeClipIds.has(clipId);
                const updated = removeClipFromStorage(category, clipId);
                setAllClips(updated);
                setActiveClipIds((prev) => {
                  const next = new Set(prev);
                  next.delete(clipId);
                  return next;
                });
                if (wasActive && clipModifier && promptMode === 'single') {
                  const withComma = `, ${clipModifier}`;
                  const withCommaLeading = `${clipModifier}, `;
                  if (prompt.includes(withComma)) {
                    setPrompt(prompt.replace(withComma, ''));
                  } else if (prompt.includes(withCommaLeading)) {
                    setPrompt(prompt.replace(withCommaLeading, ''));
                  } else {
                    setPrompt(prompt.replace(clipModifier, '').trim());
                  }
                }
              }}
              autoUpscale={autoUpscale}
              onAutoUpscaleChange={setAutoUpscale}
              upscaleScale={upscaleScale}
              onClearClips={() => setActiveClipIds(new Set())}
              activeBackend={activeBackend}
              comfySteps={comfySteps}
              onComfyStepsChange={handleComfyStepsChange}
              comfySampler={comfySampler}
              onComfySamplerChange={handleComfySamplerChange}
              comfyLora={comfyLora}
              onComfyLoraChange={setComfyLora}
              comfyLoraStrength={comfyLoraStrength}
              onComfyLoraStrengthChange={setComfyLoraStrength}
              availableLoras={availableLoras}
              comfyCfg={comfyCfg}
              onComfyCfgChange={handleComfyCfgChange}
              comfyDiffusionModel={comfyDiffusionModel}
              onComfyDiffusionModelChange={handleComfyDiffusionModelChange}
              comfyClipModel={comfyClipModel}
              onComfyClipModelChange={handleComfyClipModelChange}
              comfySeedMode={comfySeedMode}
              onComfySeedModeChange={setComfySeedMode}
              comfySeed={comfySeed}
              onComfySeedChange={handleComfySeedChange}
              lastUsedSeed={lastUsedSeed}
              availableDiffusionModels={availableDiffusionModels}
              availableClipModels={availableClipModels}
              promptMode={promptMode}
              onPromptModeChange={setPromptMode}
              batchText={batchText}
              onBatchTextChange={setBatchText}
              onGenerateBatch={handleGenerateBatch}
            />
            <QueuePanel queueItems={queueItems} onRemoveItem={removeQueueItem} onClearQueue={clearQueue} onRetryFailed={retryFailed} onCancelRunning={cancelRunning} />
          </div>

          <div className="lg:flex-1 p-5 pt-2.5 lg:pl-2.5 lg:pt-5 overflow-y-auto">
            <GenerationDisplay
              images={currentImages}
              upscaledImages={currentUpscaledImages}
              upscaleScales={currentUpscaleScales}
              isGenerating={isGenerating}
              progress={activeBackend === 'comfyui' ? comfyProgress : null}
              canUpscale={canUpscale}
              upscaleScale={upscaleScale}
              onDownload={handleDownload}
              onUpscale={handleUpscale}
            />
          </div>
        </main>
      </div>

      <SettingsModal
        open={settingsOpen}
        onClose={() => {
          setSettingsOpen(false);
          setHasApiKey(!!getApiKey());
          setComfyConfig(getComfyUIConfig());
          // Endpoint may have just changed; reload model/LoRA lists from it.
          if (activeBackend === 'comfyui') fetchComfyAssets();
        }}
        onClearHistory={handleClearHistory}
        onHistoryPruned={loadHistory}
        activeBackend={activeBackend}
        onBackendChange={handleBackendChange}
        showToast={showToast}
      />

      <Toast
        message={toastMessage}
        type={toastType}
        visible={toastVisible}
        onDismiss={hideToast}
        action={toastAction}
      />
    </div>
  );
}

export default App;
