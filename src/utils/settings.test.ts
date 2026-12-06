import { describe, it, expect } from 'vitest';
import { validateImportData } from './settings';

describe('validateImportData', () => {
  it('accepts a minimal valid export', () => {
    expect(validateImportData({ version: 1 })).toEqual({ version: 1 });
  });

  it('rejects non-object input', () => {
    expect(() => validateImportData(null)).toThrow();
    expect(() => validateImportData('settings')).toThrow();
    expect(() => validateImportData([1, 2])).toThrow();
  });

  it('rejects a missing or wrong version', () => {
    expect(() => validateImportData({})).toThrow(/version/i);
    expect(() => validateImportData({ version: 2 })).toThrow(/version/i);
    expect(() => validateImportData({ version: '1' })).toThrow(/version/i);
  });

  it('passes a full valid export through', () => {
    const raw = {
      version: 1,
      apiKey: 'sk-test',
      resolution: '2k',
      aspectRatio: '16:9',
      autoUpscale: true,
      backend: 'comfyui',
      comfyuiConfig: { host: '127.0.0.1', port: 8188 },
      comfySteps: 25,
      comfyCfg: 3.5,
      comfyLora: 'my.safetensors',
      comfyLoraStrength: 0.9,
      comfySeedMode: 'fixed',
      comfySeed: 777,
      templates: [{ id: 't1', name: 'Template', prompt: 'hello' }],
    };
    const data = validateImportData(raw);
    expect(data.apiKey).toBe('sk-test');
    expect(data.resolution).toBe('2k');
    expect(data.aspectRatio).toBe('16:9');
    expect(data.autoUpscale).toBe(true);
    expect(data.backend).toBe('comfyui');
    expect(data.comfyuiConfig).toEqual({ host: '127.0.0.1', port: 8188, workflowJson: null, workflowFileName: null });
    expect(data.comfySteps).toBe(25);
    expect(data.comfyCfg).toBe(3.5);
    expect(data.comfySeed).toBe(777);
    expect(data.templates).toHaveLength(1);
  });

  it('rejects unknown enum values instead of letting them reach the app', () => {
    expect(() => validateImportData({ version: 1, resolution: '8k' })).toThrow();
    expect(() => validateImportData({ version: 1, aspectRatio: '4:5' })).toThrow();
    expect(() => validateImportData({ version: 1, backend: 'openai' })).toThrow();
    expect(() => validateImportData({ version: 1, comfySeedMode: 'maybe' })).toThrow();
    expect(() => validateImportData({ version: 1, comfySampler: 'not_a_sampler' })).toThrow();
  });

  it('rejects wrong-typed primitives', () => {
    expect(() => validateImportData({ version: 1, apiKey: 42 })).toThrow();
    expect(() => validateImportData({ version: 1, autoUpscale: 'yes' })).toThrow();
    expect(() => validateImportData({ version: 1, comfySteps: 'twenty' })).toThrow();
    expect(() => validateImportData({ version: 1, comfyLora: 7 })).toThrow();
  });

  it('rejects malformed templates and clips', () => {
    expect(() => validateImportData({ version: 1, templates: 'nope' })).toThrow();
    expect(() => validateImportData({ version: 1, templates: [{ id: 'x', name: 'y' }] })).toThrow(); // missing prompt
    expect(() => validateImportData({ version: 1, clips: { scene: 'nope' } })).toThrow();
    expect(() => validateImportData({ version: 1, clips: { scene: [{ id: 'a' }] } })).toThrow();
  });

  it('rejects a malformed comfyuiConfig', () => {
    expect(() => validateImportData({ version: 1, comfyuiConfig: { host: 'h', port: 'x' } })).toThrow();
    expect(() => validateImportData({ version: 1, comfyuiConfig: { host: 1, port: 80 } })).toThrow();
  });

  it('clamps a negative imported seed to 0', () => {
    expect(validateImportData({ version: 1, comfySeed: -5 }).comfySeed).toBe(0);
  });

  it('keeps apiKey optional — exports without it stay valid', () => {
    const data = validateImportData({ version: 1, resolution: '1k' });
    expect(data.apiKey).toBeUndefined();
  });
});