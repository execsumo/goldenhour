import { describe, it, expect } from 'vitest';
import { classifyBinaryFrame, prepareWorkflowWithDetails, getRtxUploadFilename, serializeRtxUpscale } from './comfyui';
import { GenerationSettings } from '../types';

// ─── classifyBinaryFrame ─────────────────────────────────────────────────────

/** Raw frame bytes. Layouts per the ComfyUI WS protocol:
 *  event 1: [eventType u32][imageFormat u32][image bytes]        — payload at 8
 *  event 4: [eventType u32][metaLength u32][meta][image bytes]   — payload at 8+metaLength */
function frame(bytes: number[]): ArrayBuffer {
  const buf = new ArrayBuffer(bytes.length);
  new Uint8Array(buf).set(bytes);
  return buf;
}

const u32 = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const JPEG_START = [0xff, 0xd8];
const PNG_BYTES = [1, 2, 3, 4, 5, 6, 7, 8];

describe('classifyBinaryFrame', () => {
  it('ignores frames shorter than the 8-byte header', () => {
    expect(classifyBinaryFrame(new ArrayBuffer(4), 'KSampler').kind).toBe('ignore');
    expect(classifyBinaryFrame(new ArrayBuffer(0), null).kind).toBe('ignore');
  });

  it('ignores unknown event types', () => {
    expect(classifyBinaryFrame(frame([...u32(99), ...PNG_BYTES]), 'KSampler').kind).toBe('ignore');
  });

  it('decodes PREVIEW_IMAGE (event 1) with an explicit JPEG format', () => {
    const result = classifyBinaryFrame(frame([...u32(1), ...u32(1), ...PNG_BYTES]), 'KSampler');
    expect(result.kind).toBe('preview');
    expect(result.blob?.type).toBe('image/jpeg');
  });

  it('decodes PREVIEW_IMAGE with an explicit PNG format', () => {
    const result = classifyBinaryFrame(frame([...u32(1), ...u32(2), ...PNG_BYTES]), 'KSampler');
    expect(result.blob?.type).toBe('image/png');
  });

  it('sniffs the payload when the format field is 0', () => {
    const jpeg = classifyBinaryFrame(frame([...u32(1), ...u32(0), ...JPEG_START, 0x10, 0x20]), 'KSampler');
    expect(jpeg.blob?.type).toBe('image/jpeg');
    const png = classifyBinaryFrame(frame([...u32(1), ...u32(0), ...PNG_BYTES]), 'KSampler');
    expect(png.blob?.type).toBe('image/png');
  });

  it('skips the metadata prefix in PREVIEW_IMAGE_WITH_METADATA (event 4)', () => {
    // 4-byte meta length (6), then 6 bytes of metadata, then the image payload.
    const result = classifyBinaryFrame(
      frame([...u32(4), ...u32(6), 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff, ...JPEG_START, 0x01]),
      'SaveImageWebsocket'
    );
    expect(result.kind).toBe('output');
    expect(result.blob?.type).toBe('image/jpeg');
  });

  it('ignores truncated event-4 frames', () => {
    // Claims 10 bytes of metadata but the frame ends after 2.
    expect(classifyBinaryFrame(frame([...u32(4), ...u32(10), 1, 2]), 'KSampler').kind).toBe('ignore');
  });

  it('classifies as output only for SaveImageWebsocket', () => {
    const f = frame([...u32(1), ...u32(2), ...PNG_BYTES]);
    expect(classifyBinaryFrame(f, 'SaveImageWebsocket').kind).toBe('output');
    expect(classifyBinaryFrame(f, 'KSampler').kind).toBe('preview');
    expect(classifyBinaryFrame(f, null).kind).toBe('preview');
  });
});

// ─── RTX upscale temp-file hygiene ─────────────────────────────────────────

describe('getRtxUploadFilename', () => {
  it('returns a safe rtx_upscale_*.png name', () => {
    // Node test env has no sessionStorage, so this exercises the fallback
    // branch; the shape of the name is what matters here.
    expect(getRtxUploadFilename()).toMatch(/^rtx_upscale_[a-z0-9]+\.png$/);
  });
});

describe('serializeRtxUpscale', () => {
  it('runs concurrent calls one at a time, in submission order', async () => {
    const order: string[] = [];
    const task = (id: string, ms: number) => () =>
      new Promise<void>((resolve) => {
        order.push(`start:${id}`);
        setTimeout(() => {
          order.push(`end:${id}`);
          resolve();
        }, ms);
      });
    await Promise.all([serializeRtxUpscale(task('a', 20)), serializeRtxUpscale(task('b', 1))]);
    expect(order).toEqual(['start:a', 'end:a', 'start:b', 'end:b']);
  });

  it('keeps the chain alive after a failed call', async () => {
    await expect(serializeRtxUpscale(() => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    await expect(serializeRtxUpscale(() => Promise.resolve('ok'))).resolves.toBe('ok');
  });
});

// ─── prepareWorkflowWithDetails ──────────────────────────────────────────────

function makeSettings(overrides: Partial<GenerationSettings> = {}): GenerationSettings {
  return {
    prompt: 'a cat',
    numberOfImages: 1,
    resolution: '1k',
    aspectRatio: '1:1',
    referenceImage: null,
    referenceCrop: null,
    ...overrides,
  };
}

/** Classic checkpoint workflow: CheckpointLoaderSimple feeds everything. */
function checkpointWorkflow() {
  return {
    '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'sd15.safetensors' } },
    '2': { class_type: 'CLIPTextEncode', inputs: { text: 'old positive', clip: ['1', 1] } },
    '3': { class_type: 'CLIPTextEncode', inputs: { text: 'old negative', clip: ['1', 1] } },
    '4': { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 512, batch_size: 1 } },
    '5': { class_type: 'KSampler', inputs: { seed: 0, steps: 20, cfg: 7, sampler_name: 'euler', scheduler: 'normal', positive: ['2', 0], negative: ['3', 0], latent_image: ['4', 0], model: ['1', 0] } },
    '6': { class_type: 'VAEDecode', inputs: { samples: ['5', 0], vae: ['1', 2] } },
    '7': { class_type: 'SaveImage', inputs: { filename_prefix: 'gh', images: ['6', 0] } },
  };
}

/** Diffusion-model workflow: separate UNETLoader + CLIPLoader + VAELoader. */
function unetWorkflow() {
  return {
    '1': { class_type: 'UNETLoader', inputs: { unet_name: 'base.unet' } },
    '2': { class_type: 'CLIPLoader', inputs: { clip_name: 'clip.bin', type: 'sd15' } },
    '3': { class_type: 'CLIPTextEncode', inputs: { text: 'old positive', clip: ['2', 0] } },
    '4': { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 512, batch_size: 1 } },
    '5': { class_type: 'KSampler', inputs: { seed: 0, steps: 20, cfg: 7, sampler_name: 'euler', scheduler: 'normal', positive: ['3', 0], negative: ['3', 0], latent_image: ['4', 0], model: ['1', 0] } },
    '8': { class_type: 'VAELoader', inputs: { vae_name: 'default.vae' } },
    '6': { class_type: 'VAEDecode', inputs: { samples: ['5', 0], vae: ['8', 0] } },
    '7': { class_type: 'SaveImage', inputs: { filename_prefix: 'gh', images: ['6', 0] } },
  };
}

describe('prepareWorkflowWithDetails — output nodes', () => {
  it('converts SaveImage and PreviewImage to SaveImageWebsocket', () => {
    const wf = checkpointWorkflow();
    wf['7'].class_type = 'PreviewImage';
    const { workflow } = prepareWorkflowWithDetails(wf, makeSettings());
    expect(workflow['7'].class_type).toBe('SaveImageWebsocket');
  });

  it('does not mutate the input template', () => {
    const wf = checkpointWorkflow();
    prepareWorkflowWithDetails(wf, makeSettings({ comfySeedMode: 'fixed', comfySeed: 42 }));
    expect(wf['5'].inputs.seed).toBe(0);
    expect(wf['7'].class_type).toBe('SaveImage');
  });
});

describe('prepareWorkflowWithDetails — seed injection', () => {
  it('injects a fixed seed into KSampler.seed', () => {
    const { workflow, seed } = prepareWorkflowWithDetails(
      checkpointWorkflow(),
      makeSettings({ comfySeedMode: 'fixed', comfySeed: 42 })
    );
    expect(seed).toBe(42);
    expect(workflow['5'].inputs.seed).toBe(42);
  });

  it('clamps negative fixed seeds to 0', () => {
    const { seed } = prepareWorkflowWithDetails(
      checkpointWorkflow(),
      makeSettings({ comfySeedMode: 'fixed', comfySeed: -5 })
    );
    expect(seed).toBe(0);
  });

  it('uses the legacy seed field when no seed mode is set', () => {
    const { seed } = prepareWorkflowWithDetails(checkpointWorkflow(), makeSettings({ seed: 7 }));
    expect(seed).toBe(7);
  });

  it('generates a random seed in range when mode is random', () => {
    const { seed } = prepareWorkflowWithDetails(
      checkpointWorkflow(),
      makeSettings({ comfySeedMode: 'random', comfySeed: 42 })
    );
    expect(Number.isInteger(seed)).toBe(true);
    expect(seed).toBeGreaterThanOrEqual(0);
    expect(seed).toBeLessThan(2 ** 32);
  });

  it('injects noise_seed into KSamplerAdvanced and SamplerCustom', () => {
    for (const classType of ['KSamplerAdvanced', 'SamplerCustom']) {
      const wf = checkpointWorkflow();
      wf['5'].class_type = classType;
      const { workflow } = prepareWorkflowWithDetails(wf, makeSettings({ comfySeedMode: 'fixed', comfySeed: 11 }));
      expect(workflow['5'].inputs.noise_seed).toBe(11);
    }
  });

  it('injects noise_seed into the upstream RandomNoise node for SamplerCustomAdvanced', () => {
    const wf: Record<string, any> = {
      '1': { class_type: 'RandomNoise', inputs: { noise_seed: 0 } },
      '2': { class_type: 'SamplerCustomAdvanced', inputs: { noise: ['1', 0], guider: ['9', 0] } },
      '9': { class_type: 'SomeGuider', inputs: {} },
    };
    const { workflow } = prepareWorkflowWithDetails(wf, makeSettings({ comfySeedMode: 'fixed', comfySeed: 5 }));
    expect(workflow['1'].inputs.noise_seed).toBe(5);
  });

  it('falls back to any RandomNoise / CLIPTextEncode node when no sampler exists', () => {
    const wf: Record<string, any> = {
      '1': { class_type: 'RandomNoise', inputs: { noise_seed: 0 } },
      '2': { class_type: 'CLIPTextEncode', inputs: { text: 'old' } },
      '3': { class_type: 'SaveImage', inputs: {} },
    };
    const { workflow } = prepareWorkflowWithDetails(wf, makeSettings({ prompt: 'new prompt', comfySeedMode: 'fixed', comfySeed: 9 }));
    expect(workflow['1'].inputs.noise_seed).toBe(9);
    expect(workflow['2'].inputs.text).toBe('new prompt');
  });
});

describe('prepareWorkflowWithDetails — sampler, prompt, and latent injection', () => {
  it('injects steps, cfg, and splits sampler|scheduler', () => {
    const { workflow } = prepareWorkflowWithDetails(
      checkpointWorkflow(),
      makeSettings({ comfySteps: 30, comfyCfg: 4.5, comfySampler: 'euler|simple' })
    );
    expect(workflow['5'].inputs.steps).toBe(30);
    expect(workflow['5'].inputs.cfg).toBe(4.5);
    expect(workflow['5'].inputs.sampler_name).toBe('euler');
    expect(workflow['5'].inputs.scheduler).toBe('simple');
  });

  it('writes the prompt into the CLIPTextEncode connected to the sampler positive input', () => {
    const { workflow } = prepareWorkflowWithDetails(checkpointWorkflow(), makeSettings({ prompt: 'a dog' }));
    expect(workflow['2'].inputs.text).toBe('a dog');
    expect(workflow['3'].inputs.text).toBe('old negative'); // negative untouched
  });

  it('maps aspect ratio and resolution to 8-aligned latent dimensions', () => {
    const cases: Array<[GenerationSettings['aspectRatio'], GenerationSettings['resolution'], number, number]> = [
      ['1:1', '512', 512, 512],
      ['9:16', '512', 432, 768],
      ['1:1', '1k', 1024, 1024],
      ['9:16', '1k', 720, 1280],
      ['16:9', '2k', 2560, 1440],
      ['1:1', '4k', 4096, 4096],
    ];
    for (const [aspectRatio, resolution, width, height] of cases) {
      const { workflow } = prepareWorkflowWithDetails(checkpointWorkflow(), makeSettings({ aspectRatio, resolution }));
      expect(workflow['4'].inputs.width).toBe(width);
      expect(workflow['4'].inputs.height).toBe(height);
      expect(width % 8).toBe(0);
      expect(height % 8).toBe(0);
    }
  });

  it('sets batch_size from numberOfImages', () => {
    const { workflow } = prepareWorkflowWithDetails(checkpointWorkflow(), makeSettings({ numberOfImages: 3 }));
    expect(workflow['4'].inputs.batch_size).toBe(3);
  });
});

describe('prepareWorkflowWithDetails — model, LoRA, and VAE', () => {
  it('sets unet_name on a UNETLoader when a diffusion model is chosen', () => {
    const { workflow } = prepareWorkflowWithDetails(unetWorkflow(), makeSettings({ comfyDiffusionModel: 'new.unet' }));
    expect(workflow['1'].inputs.unet_name).toBe('new.unet');
  });

  it('does not overwrite a CheckpointLoaderSimple ckpt_name with the diffusion model', () => {
    const { workflow } = prepareWorkflowWithDetails(checkpointWorkflow(), makeSettings({ comfyDiffusionModel: 'some.unet' }));
    expect(workflow['1'].inputs.ckpt_name).toBe('sd15.safetensors');
    expect(workflow['1'].inputs.unet_name).toBeUndefined();
  });

  it('sets clip_name on the CLIPLoader', () => {
    const { workflow } = prepareWorkflowWithDetails(unetWorkflow(), makeSettings({ comfyClipModel: 't5.bin' }));
    expect(workflow['2'].inputs.clip_name).toBe('t5.bin');
  });

  it('inserts a LoraLoader and rewires model/clip links through it', () => {
    const { workflow, warnings } = prepareWorkflowWithDetails(
      unetWorkflow(),
      makeSettings({ comfyLora: 'my.safetensors', comfyLoraStrength: 0.8 })
    );
    expect(warnings).toEqual([]);
    // Highest numeric id in the template is 8, so the LoRA node lands at 9.
    expect(workflow['9'].class_type).toBe('LoraLoader');
    expect(workflow['9'].inputs.lora_name).toBe('my.safetensors');
    expect(workflow['9'].inputs.strength_model).toBe(0.8);
    expect(workflow['9'].inputs.strength_clip).toBe(0.8);
    expect(workflow['9'].inputs.model).toEqual(['1', 0]);
    expect(workflow['9'].inputs.clip).toEqual(['2', 0]);
    // Downstream links now go through the LoRA node.
    expect(workflow['5'].inputs.model).toEqual(['9', 0]);
    expect(workflow['3'].inputs.clip).toEqual(['9', 1]);
  });

  it('warns when LoRA is selected but the workflow has no CLIPLoader', () => {
    const { warnings } = prepareWorkflowWithDetails(checkpointWorkflow(), makeSettings({ comfyLora: 'my.safetensors' }));
    expect(warnings.some((w) => w.includes('LoRA'))).toBe(true);
  });

  it('applies an explicit VAE and reports it as used', () => {
    const { workflow, usedVae } = prepareWorkflowWithDetails(unetWorkflow(), makeSettings({ comfyVae: 'my.vae' }));
    expect(workflow['8'].inputs.vae_name).toBe('my.vae');
    expect(usedVae).toBe('my.vae');
  });

  it('leaves the VAE alone on auto and still reports the resolved name', () => {
    const { workflow, usedVae } = prepareWorkflowWithDetails(unetWorkflow(), makeSettings({ comfyVae: 'auto' }));
    expect(workflow['8'].inputs.vae_name).toBe('default.vae');
    expect(usedVae).toBe('default.vae');
  });

  it('warns when a VAE is selected but the workflow has no VAELoader', () => {
    const { warnings } = prepareWorkflowWithDetails(checkpointWorkflow(), makeSettings({ comfyVae: 'my.vae' }));
    expect(warnings.some((w) => w.includes('VAELoader'))).toBe(true);
  });
});