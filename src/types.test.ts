import { describe, it, expect } from 'vitest';
import { canUpscaleResolution, UPSCALE_ELIGIBLE_RESOLUTIONS, RESOLUTION_OPTIONS } from './types';

describe('canUpscaleResolution', () => {
  it('allows every resolution in the shared eligibility list', () => {
    for (const r of UPSCALE_ELIGIBLE_RESOLUTIONS) {
      expect(canUpscaleResolution(r)).toBe(true);
    }
  });

  it('covers 512, 1k, and 2k', () => {
    expect(canUpscaleResolution('512')).toBe(true);
    expect(canUpscaleResolution('1k')).toBe(true);
    expect(canUpscaleResolution('2k')).toBe(true);
  });

  it('rejects 4k (already high-res) and unknown values', () => {
    expect(canUpscaleResolution('4k')).toBe(false);
    expect(canUpscaleResolution('8k')).toBe(false);
    expect(canUpscaleResolution('')).toBe(false);
  });

  it('stays in sync with the resolution picker options', () => {
    // Every eligible resolution must be one the UI can actually select.
    const optionValues = RESOLUTION_OPTIONS.map((o) => o.value);
    for (const r of UPSCALE_ELIGIBLE_RESOLUTIONS) {
      expect(optionValues).toContain(r);
    }
  });
});