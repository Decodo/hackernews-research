import { BadRequestException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { SettingsService } from '../settings/settings.service';

@Injectable()
export class DecodoService {
  private readonly logger = new Logger(DecodoService.name);
  private readonly maxRateLimitRetries = 2;
  private readonly retryDelaysMs = [2_000, 5_000];
  private rateLimitUntil = 0;
  private rateLimitQueue: Promise<void> = Promise.resolve();

  constructor(private readonly settingsService: SettingsService) {}

  async scrapeMarkdown(url: string, signal?: AbortSignal): Promise<string> {
    this.validateUrl(url);

    const config = await this.settingsService.getEffectiveConfig();
    if (!config.decodoAuthToken) {
      throw new BadRequestException('DECODO_AUTH_TOKEN must be configured.');
    }

    let text = '';
    for (let attempt = 0; attempt <= this.maxRateLimitRetries; attempt++) {
      // A 429 can affect several concurrent external-page requests. Use one
      // shared cooldown and pace subsequent requests instead of retrying in a burst.
      await this.waitForRateLimitCooldown(signal);
      const response = await fetch(config.decodoScraperEndpoint, {
        method: 'POST',
        signal,
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.decodoAuthToken}`,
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

      text = await response.text();
      if (response.status === 429 && attempt < this.maxRateLimitRetries) {
        const retryAfterMs = this.getRetryAfterMs(response);
        const backoffMs = Math.min(
          30_000,
          Math.max(this.retryDelaysMs[attempt], retryAfterMs ?? 0),
        );
        this.rateLimitUntil = Math.max(this.rateLimitUntil, Date.now() + backoffMs);
        this.logger.warn(
          `Web Data API returned 429 for ${url}; retrying after shared cooldown ` +
          `(attempt ${attempt + 1}/${this.maxRateLimitRetries}, at least ${Math.ceil(backoffMs / 1000)}s)`,
        );
        continue;
      }
      if (!response.ok) {
        throw new ServiceUnavailableException(
          `Decodo Web Data API returned ${response.status}: ${text.slice(0, 300)}`,
        );
      }
      break;
    }

    let payload: unknown = text;
    try {
      payload = JSON.parse(text);
    } catch {
      // Some successful responses may return the extracted content directly.
    }

    const markdown = this.extractText(payload)?.trim();
    if (!markdown) {
      throw new ServiceUnavailableException('Decodo response did not contain Markdown content.');
    }

    this.logger.log(`Scraped ${url} as Markdown via Web Data API · ${markdown.length.toLocaleString()} chars`);
    return markdown;
  }

  private async waitForRateLimitCooldown(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (Date.now() >= this.rateLimitUntil) return;

    const queued = this.rateLimitQueue.then(async () => {
      const remainingMs = Math.max(0, this.rateLimitUntil - Date.now());
      if (remainingMs > 0) await this.sleepWithAbort(remainingMs, signal);
      signal?.throwIfAborted();
      // Release waiting requests at a measured pace after a shared 429.
      this.rateLimitUntil = Date.now() + 750;
    });
    this.rateLimitQueue = queued.catch(() => undefined);
    await queued;
  }

  private async sleepWithAbort(milliseconds: number, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, milliseconds);
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal?.reason ?? new Error('Decodo request aborted'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private getRetryAfterMs(response: Response): number | undefined {
    const value = response.headers?.get('Retry-After');
    if (!value) return undefined;
    const seconds = Number(value);
    const milliseconds = Number.isFinite(seconds)
      ? seconds * 1000
      : Date.parse(value) - Date.now();
    return Number.isFinite(milliseconds) && milliseconds > 0 ? milliseconds : undefined;
  }

  private validateUrl(value: string): void {
    try {
      const url = new URL(value);
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Unsupported protocol');
    } catch {
      throw new BadRequestException(`Cannot scrape invalid external URL: ${value}`);
    }
  }

  private extractText(value: unknown): string | undefined {
    if (typeof value === 'string') return value.trim() || undefined;
    if (!value || typeof value !== 'object') return undefined;

    if (Array.isArray(value)) {
      for (const item of value) {
        const nested = this.extractText(item);
        if (nested) return nested;
      }
      return undefined;
    }

    const object = value as Record<string, unknown>;
    for (const key of ['content', 'body', 'markdown', 'result', 'results', 'data']) {
      const nested = this.extractText(object[key]);
      if (nested) return nested;
    }
    return undefined;
  }
}
