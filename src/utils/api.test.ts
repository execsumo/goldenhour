import { describe, it, expect, vi, afterEach } from 'vitest';
import { enhancePrompt, geminiGenerateImage } from './api';
import { GenerationSettings } from '../types';

function jsonResponse(
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {}
): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { 'Content-Type': 'application/json', ...init.headers },
  });
}

const textResponse = (text: string) =>
  jsonResponse({ candidates: [{ content: { parts: [{ text }] } }] });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('enhancePrompt', () => {
  it('returns the trimmed enhanced prompt', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => textResponse('  a cinematic meadow  ')));
    expect(await enhancePrompt('key', 'meadow')).toBe('a cinematic meadow');
  });

  it('retries a 429 and succeeds', async () => {
    let calls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        calls++;
        if (calls === 1) {
          return jsonResponse(
            { error: { message: 'rate limited' } },
            { status: 429, headers: { 'Retry-After': '0' } }
          );
        }
        return textResponse('ok');
      })
    );
    expect(await enhancePrompt('key', 'p')).toBe('ok');
    expect(calls).toBe(2);
  });

  it('retries transient network failures', async () => {
    vi.useFakeTimers();
    let calls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        calls++;
        if (calls === 1) throw new TypeError('Failed to fetch');
        return textResponse('ok');
      })
    );
    const pending = enhancePrompt('key', 'p');
    // First backoff is retryDelayMs(0, null) = 2000ms of exponential fallback.
    await vi.advanceTimersByTimeAsync(2000);
    expect(await pending).toBe('ok');
    expect(calls).toBe(2);
  });

  it('does not retry non-transient HTTP errors', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ error: { message: 'bad request' } }, { status: 400 })
    );
    vi.stubGlobal('fetch', fetchMock);
    await expect(enhancePrompt('key', 'p')).rejects.toThrow('bad request');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not retry non-network errors', async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error('boom');
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(enhancePrompt('key', 'p')).rejects.toThrow('boom');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('gives up after three retries', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(
        { error: { message: 'rate limited' } },
        { status: 429, headers: { 'Retry-After': '0' } }
      )
    );
    vi.stubGlobal('fetch', fetchMock);
    await expect(enhancePrompt('key', 'p')).rejects.toThrow('rate limited');
    expect(fetchMock).toHaveBeenCalledTimes(4); // initial + 3 retries
  });

  it('rejects when the response carries no text', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ candidates: [{ content: { parts: [] } }] }))
    );
    await expect(enhancePrompt('key', 'p')).rejects.toThrow(
      'No enhanced prompt was generated'
    );
  });

  it('surfaces an in-body API error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ error: { message: 'API key invalid' } }))
    );
    await expect(enhancePrompt('key', 'p')).rejects.toThrow('API key invalid');
  });

  it('never exceeds four concurrent Gemini requests', async () => {
    let active = 0;
    let maxActive = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active--;
        return textResponse('ok');
      })
    );
    await Promise.all(Array.from({ length: 6 }, () => enhancePrompt('key', 'p')));
    expect(maxActive).toBe(4);
  });
});

describe('geminiGenerateImage', () => {
  const baseSettings: GenerationSettings = {
    prompt: 'test',
    numberOfImages: 6,
    resolution: '1k',
    aspectRatio: '1:1',
    referenceImage: null,
    referenceCrop: null,
  };

  it('caps concurrent image requests at four', async () => {
    let active = 0;
    let maxActive = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith('data:')) {
          // base64ToBlob's data-URL decode: not a Gemini request, don't count it.
          const base64 = url.slice(url.indexOf('base64,') + 'base64,'.length);
          const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
          return new Response(bytes, { headers: { 'Content-Type': 'image/png' } });
        }
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active--;
        return jsonResponse({
          candidates: [
            { content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } }] } },
          ],
        });
      })
    );
    const result = await geminiGenerateImage('key', baseSettings);
    expect(result.images).toHaveLength(6);
    expect(maxActive).toBe(4);
  });
});