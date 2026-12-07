import { describe, it, expect } from 'vitest';
import { parsePromptList, applyClipModifiers, estimateBatchCost, retryDelayMs, MAX_BATCH_PROMPTS } from './batch';

describe('parsePromptList', () => {
  it('splits on newlines, trims, and drops blank lines', () => {
    expect(parsePromptList('a cat\n\n  a dog  \r\n\r\n')).toEqual(['a cat', 'a dog']);
  });

  it('keeps duplicates and order', () => {
    expect(parsePromptList('b\na\nb')).toEqual(['b', 'a', 'b']);
  });

  it('returns an empty list for empty input', () => {
    expect(parsePromptList('')).toEqual([]);
    expect(parsePromptList('\n \r\n')).toEqual([]);
  });

  it('does not split on spaces or commas', () => {
    expect(parsePromptList('a cat, a dog')).toEqual(['a cat, a dog']);
  });
});

describe('applyClipModifiers', () => {
  it('appends modifiers comma-separated', () => {
    expect(applyClipModifiers('a cat', ['golden hour', 'soft light'])).toBe('a cat, golden hour, soft light');
  });

  it('skips empty and whitespace-only modifiers', () => {
    expect(applyClipModifiers('a cat', ['', '  ', 'soft light'])).toBe('a cat, soft light');
  });

  it('skips modifiers already contained in the prompt', () => {
    expect(applyClipModifiers('a cat in golden hour light', ['golden hour'])).toBe('a cat in golden hour light');
  });

  it('trims the prompt and returns it unchanged when nothing is added', () => {
    expect(applyClipModifiers('  a cat  ', [])).toBe('a cat');
    expect(applyClipModifiers('  a cat  ', ['a cat'])).toBe('a cat');
  });
});

describe('estimateBatchCost', () => {
  it('multiplies prompts × images × per-image cost', () => {
    expect(estimateBatchCost(3, 2, 0.04)).toBeCloseTo(0.24);
    expect(estimateBatchCost(0, 4, 0.04)).toBe(0);
  });
});

describe('retryDelayMs', () => {
  it('honors a numeric Retry-After header in seconds', () => {
    expect(retryDelayMs(0, '3')).toBe(3000);
    expect(retryDelayMs(5, '0')).toBe(0);
  });

  it('caps the header-derived delay at 60s', () => {
    expect(retryDelayMs(0, '120')).toBe(60000);
  });

  it('falls back to exponential backoff when the header is missing or invalid', () => {
    expect(retryDelayMs(0, null)).toBe(2000);
    expect(retryDelayMs(1, null)).toBe(4000);
    expect(retryDelayMs(2, 'not-a-number')).toBe(8000);
    expect(retryDelayMs(2, '-1')).toBe(8000); // negative seconds are not a valid delay
  });

  it('caps exponential backoff at 60s', () => {
    expect(retryDelayMs(10, null)).toBe(60000);
  });
});

describe('MAX_BATCH_PROMPTS', () => {
  it('is the batch cap App and the batch UI enforce', () => {
    // App.tsx rejects oversize batches and PromptWorkspace disables Generate
    // past this count; pin the value so an accidental edit is caught.
    expect(MAX_BATCH_PROMPTS).toBe(100);
  });
});