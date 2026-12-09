import { DecodoService } from './decodo.service';
import type { SettingsService } from '../settings/settings.service';

describe('DecodoService', () => {
  const endpoint = 'https://data.decodo.com/v1/scrape';
  const key = 'test-web-data-api-key';
  const url = 'https://example.com/story';
  let service: DecodoService;
  let fetchSpy: jest.SpyInstance;

  beforeEach(() => {
    const settingsService = {
      getEffectiveConfig: jest.fn().mockResolvedValue({
        decodoAuthToken: key,
        decodoScraperEndpoint: endpoint,
      }),
    } as unknown as SettingsService;
    service = new DecodoService(settingsService);
    fetchSpy = jest.spyOn(globalThis, 'fetch');
  });

  afterEach(() => jest.restoreAllMocks());

  it('retrieves Markdown with Bearer authentication and the existing scrape payload', async () => {
    const markdown = '# Example story\n\nUseful article content.';
    fetchSpy.mockResolvedValue({
      ok: true,
      text: async () => JSON.stringify({ results: [{ content: markdown }] }),
    } as Response);

    await expect(service.scrapeMarkdown(url)).resolves.toBe(markdown);
    expect(fetchSpy).toHaveBeenCalledWith(endpoint, {
      method: 'POST',
      signal: undefined,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`,
        'x-integration': 'oss-hackernews-research',
      },
      body: JSON.stringify({
        target: 'universal',
        url,
        proxy_pool: 'premium',
        headless: 'html',
        markdown: true,
      }),
    });
  });

  it('rejects missing credentials before sending an HTTP request', async () => {
    service = new DecodoService({
      getEffectiveConfig: jest.fn().mockResolvedValue({
        decodoAuthToken: '',
        decodoScraperEndpoint: endpoint,
      }),
    } as unknown as SettingsService);

    await expect(service.scrapeMarkdown(url)).rejects.toThrow('DECODO_AUTH_TOKEN must be configured.');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('retries a temporary 429, then returns the recovered Markdown', async () => {
    jest.useFakeTimers();
    try {
      fetchSpy
        .mockResolvedValueOnce({
          ok: false,
          status: 429,
          headers: { get: () => '1' },
          text: async () => '{"message":"Requests for this page type are temporarily limited."}',
        } as unknown as Response)
        .mockResolvedValueOnce({
          ok: true,
          text: async () => JSON.stringify({ content: '# Article recovered' }),
        } as Response);

      const request = service.scrapeMarkdown(url);
      await jest.advanceTimersByTimeAsync(5_000);
      await expect(request).resolves.toBe('# Article recovered');
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('honors Retry-After when it exceeds the default backoff', async () => {
    jest.useFakeTimers();
    try {
      fetchSpy
        .mockResolvedValueOnce({
          ok: false,
          status: 429,
          headers: { get: () => '6' },
          text: async () => 'Temporarily limited',
        } as unknown as Response)
        .mockResolvedValueOnce({
          ok: true,
          text: async () => JSON.stringify({ content: '# Recovered after server cooldown' }),
        } as Response);

      const request = service.scrapeMarkdown(url);
      await jest.advanceTimersByTimeAsync(3_000);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(4_000);
      await expect(request).resolves.toBe('# Recovered after server cooldown');
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('stops after three 429 responses instead of retrying indefinitely', async () => {
    jest.useFakeTimers();
    try {
      fetchSpy.mockResolvedValue({
        ok: false,
        status: 429,
        headers: { get: () => null },
        text: async () => 'Temporarily limited',
      } as unknown as Response);

      const request = service.scrapeMarkdown(url);
      const rejected = expect(request).rejects.toThrow('Decodo Web Data API returned 429');
      await jest.advanceTimersByTimeAsync(15_000);
      await rejected;
      expect(fetchSpy).toHaveBeenCalledTimes(3);
    } finally {
      jest.useRealTimers();
    }
  });

  it('never retries non-transient 401 authentication errors', async () => {
    fetchSpy.mockResolvedValue({
      ok: false,
      status: 401,
      text: async () => 'Unauthorized',
    } as Response);

    await expect(service.scrapeMarkdown(url)).rejects.toThrow('Decodo Web Data API returned 401');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('respects a shared cooldown before launching new external page requests', async () => {
    jest.useFakeTimers();
    try {
      fetchSpy
        .mockResolvedValueOnce({
          ok: false,
          status: 429,
          headers: { get: () => '3' },
          text: async () => 'Temporarily limited',
        } as unknown as Response)
        .mockResolvedValue({
          ok: true,
          text: async () => JSON.stringify({ content: '# Successful page' }),
        } as Response);

      const first = service.scrapeMarkdown(url);
      await jest.advanceTimersByTimeAsync(0);
      const second = service.scrapeMarkdown('https://example.com/another-story');
      await jest.advanceTimersByTimeAsync(1_000);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(10_000);
      await expect(first).resolves.toBe('# Successful page');
      await expect(second).resolves.toBe('# Successful page');
      expect(fetchSpy).toHaveBeenCalledTimes(3);
    } finally {
      jest.useRealTimers();
    }
  });

  it('includes the HTTP status when Web Data API rejects a request', async () => {
    fetchSpy.mockResolvedValue({
      ok: false,
      status: 401,
      text: async () => 'Unauthorized',
    } as Response);

    await expect(service.scrapeMarkdown(url)).rejects.toThrow('Decodo Web Data API returned 401');
  });
});
