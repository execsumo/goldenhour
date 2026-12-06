import { describe, it, expect, vi, beforeEach } from 'vitest';
import { embedMetadataInPngBlob } from './metadata';
import { GenerationSettings, IMAGE_MODEL } from '../types';

// ─── Minimal PNG fixtures ────────────────────────────────────────────────────

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

/** [length u32][type][data][crc u32], big-endian, like the real format. */
function chunk(type: string, data: number[]): number[] {
  const out: number[] = [];
  const len = data.length;
  out.push((len >>> 24) & 0xff, (len >>> 16) & 0xff, (len >>> 8) & 0xff, len & 0xff);
  for (const c of type) out.push(c.charCodeAt(0));
  out.push(...data);
  out.push(0, 0, 0, 0); // CRC placeholder; embedMetadataInPngBlob never validates it
  return out;
}

function minimalPng(): Blob {
  const bytes = [
    ...SIGNATURE,
    ...chunk('IHDR', [0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]), // 13 bytes of data
    ...chunk('IEND', []),
  ];
  return new Blob([new Uint8Array(bytes)], { type: 'image/png' });
}

// ─── Chunk parsing ───────────────────────────────────────────────────────────

interface TextChunk { keyword: string; value: string; crcOk: boolean }

function parseTextChunks(blob: Blob): Promise<TextChunk[]> {
  return blob.arrayBuffer().then((buf) => {
    const bytes = new Uint8Array(buf);
    const view = new DataView(buf);
    const chunks: TextChunk[] = [];
    let pos = 8;
    while (pos + 8 <= bytes.length) {
      const length = view.getUint32(pos, false);
      const type = String.fromCharCode(...bytes.subarray(pos + 4, pos + 8));
      const dataStart = pos + 8;
      const crc = view.getUint32(pos + 8 + length, false);
      if (type === 'tEXt') {
        const data = bytes.subarray(dataStart, dataStart + length);
        const nul = data.indexOf(0);
        chunks.push({
          keyword: new TextDecoder().decode(data.subarray(0, nul)),
          value: new TextDecoder().decode(data.subarray(nul + 1)),
          crcOk: crc === crc32(bytes.subarray(pos + 4, pos + 8 + length)),
        });
      }
      pos = dataStart + length + 4;
    }
    return chunks;
  });
}

/** Independent CRC-32 implementation so the test does not share code with the module. */
function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc ^= data[i];
    for (let j = 0; j < 8; j++) {
      crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function keywordsOf(chunks: TextChunk[]): Record<string, string> {
  return Object.fromEntries(chunks.map((c) => [c.keyword, c.value]));
}

function makeSettings(overrides: Partial<GenerationSettings> = {}): GenerationSettings {
  return {
    prompt: 'a cat',
    numberOfImages: 1,
    resolution: '1k',
    aspectRatio: '9:16',
    referenceImage: null,
    referenceCrop: null,
    ...overrides,
  };
}

const TIMESTAMP = '2026-01-02T03:04:05.000Z';

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('embedMetadataInPngBlob', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('embeds the core chunks for a Gemini generation', async () => {
    const out = await embedMetadataInPngBlob(minimalPng(), makeSettings(), TIMESTAMP);
    const chunks = await parseTextChunks(out);
    const kv = keywordsOf(chunks);

    expect(kv.prompt).toBe('a cat');
    expect(kv.model).toBe(IMAGE_MODEL); // Gemini images must claim the Gemini model
    expect(kv.resolution).toBe('1k');
    expect(kv.aspect_ratio).toBe('9:16');
    expect(kv.reference_image_used).toBe('false');
    expect(kv.timestamp).toBe(TIMESTAMP);
    expect(kv.app).toBe('Golden Hour Image Generator');
  });

  it('reports reference_image_used=true when a reference image is attached', async () => {
    const out = await embedMetadataInPngBlob(
      minimalPng(),
      makeSettings({ referenceImage: new Blob([new Uint8Array([1, 2, 3])]) }),
      TIMESTAMP
    );
    expect(keywordsOf(await parseTextChunks(out)).reference_image_used).toBe('true');
  });

  it('names the ComfyUI diffusion model, not the Gemini model', async () => {
    const out = await embedMetadataInPngBlob(
      minimalPng(),
      makeSettings({ backend: 'comfyui', comfyDiffusionModel: 'flux1-dev.safetensors' }),
      TIMESTAMP
    );
    expect(keywordsOf(await parseTextChunks(out)).model).toBe('flux1-dev.safetensors');
  });

  it('falls back to a workflow-default label when no ComfyUI model is set', async () => {
    const out = await embedMetadataInPngBlob(minimalPng(), makeSettings({ backend: 'comfyui' }), TIMESTAMP);
    expect(keywordsOf(await parseTextChunks(out)).model).toBe('comfyui-workflow-default');
  });

  it('treats the literal "none" diffusion model as unset', async () => {
    const out = await embedMetadataInPngBlob(
      minimalPng(),
      makeSettings({ backend: 'comfyui', comfyDiffusionModel: 'none' }),
      TIMESTAMP
    );
    expect(keywordsOf(await parseTextChunks(out)).model).toBe('comfyui-workflow-default');
  });

  it('embeds ComfyUI sampler details only for the ComfyUI backend', async () => {
    const out = await embedMetadataInPngBlob(
      minimalPng(),
      makeSettings({
        backend: 'comfyui',
        comfySteps: 28,
        comfyCfg: 3.5,
        comfySampler: 'euler|simple',
        comfyLora: 'my.safetensors',
        comfyLoraStrength: 0.8,
      }),
      TIMESTAMP
    );
    const kv = keywordsOf(await parseTextChunks(out));
    expect(kv.comfy_steps).toBe('28');
    expect(kv.comfy_cfg).toBe('3.5');
    expect(kv.comfy_sampler).toBe('euler|simple');
    expect(kv.comfy_lora).toBe('my.safetensors @ 0.8');
  });

  it('omits comfy_lora for "none" and defaults the strength to 1', async () => {
    const out = await embedMetadataInPngBlob(
      minimalPng(),
      makeSettings({ backend: 'comfyui', comfyLora: 'none' }),
      TIMESTAMP
    );
    expect(keywordsOf(await parseTextChunks(out)).comfy_lora).toBeUndefined();

    const out2 = await embedMetadataInPngBlob(
      minimalPng(),
      makeSettings({ backend: 'comfyui', comfyLora: 'x.safetensors' }),
      TIMESTAMP
    );
    expect(keywordsOf(await parseTextChunks(out2)).comfy_lora).toBe('x.safetensors @ 1');
  });

  it('embeds seed and batch_id when present', async () => {
    const out = await embedMetadataInPngBlob(
      minimalPng(),
      makeSettings({ seed: 12345, batchId: 'batch-42' }),
      TIMESTAMP
    );
    const kv = keywordsOf(await parseTextChunks(out));
    expect(kv.seed).toBe('12345');
    expect(kv.batch_id).toBe('batch-42');
  });

  it('produces valid CRC-32 checksums on every tEXt chunk', async () => {
    const out = await embedMetadataInPngBlob(minimalPng(), makeSettings(), TIMESTAMP);
    const chunks = await parseTextChunks(out);
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.every((c) => c.crcOk)).toBe(true);
  });

  it('keeps the IEND chunk last', async () => {
    const out = await embedMetadataInPngBlob(minimalPng(), makeSettings(), TIMESTAMP);
    const bytes = new Uint8Array(await out.arrayBuffer());
    const tail = String.fromCharCode(...bytes.subarray(bytes.length - 8, bytes.length - 4));
    expect(tail).toBe('IEND');
  });

  it('returns non-PNG input untouched', async () => {
    const notPng = new Blob([new TextEncoder().encode('not a png')], { type: 'image/png' });
    const out = await embedMetadataInPngBlob(notPng, makeSettings(), TIMESTAMP);
    expect(out).toBe(notPng);
  });

  it('returns a PNG without IEND untouched', async () => {
    const noIend = new Blob([new Uint8Array([...SIGNATURE, ...chunk('IHDR', [0, 0, 0, 1])])], { type: 'image/png' });
    const out = await embedMetadataInPngBlob(noIend, makeSettings(), TIMESTAMP);
    expect(out).toBe(noIend);
  });
});