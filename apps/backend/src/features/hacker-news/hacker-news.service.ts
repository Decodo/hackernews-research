import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import * as cheerio from 'cheerio';
import type { HistoricalRangeDays, HnComment, HnSource, HnStory } from './hacker-news.types';

type HnItem = {
  id: number;
  deleted?: boolean;
  type?: 'job' | 'story' | 'comment' | 'poll' | 'pollopt';
  by?: string;
  time?: number;
  text?: string;
  dead?: boolean;
  parent?: number;
  kids?: number[];
  url?: string;
  score?: number;
  title?: string;
  descendants?: number;
};

type AlgoliaStoryHit = {
  objectID?: string;
  title?: string | null;
  url?: string | null;
  author?: string | null;
  points?: number | null;
  num_comments?: number | null;
  story_text?: string | null;
  created_at_i?: number | null;
  _tags?: string[];
};

type AlgoliaSearchResponse = {
  hits?: AlgoliaStoryHit[];
  nbPages?: number;
};

export type HistoricalCollectionResult = {
  stories: HnStory[];
  consideredStories: number;
  windowStartUnix: number;
  windowEndUnix: number;
};

type HistoricalCollectionProfile = {
  considerationLimit: number;
  dailyCap: number;
  weeklyCap?: number;
};

const SOURCE_ENDPOINTS: Record<HnSource, string> = {
  top: 'topstories',
  new: 'newstories',
  ask: 'askstories',
  show: 'showstories',
};

const HN_BASE_URL = 'https://hacker-news.firebaseio.com/v0';
const HN_WEB_URL = 'https://news.ycombinator.com/item?id=';
const HN_ALGOLIA_URL = 'https://hn.algolia.com/api/v1';

const HISTORICAL_COLLECTION_PROFILES: Record<HistoricalRangeDays, HistoricalCollectionProfile> = {
  7: { considerationLimit: 250, dailyCap: 10 },
  30: { considerationLimit: 500, dailyCap: 5, weeklyCap: 25 },
  90: { considerationLimit: 1_000, dailyCap: 3, weeklyCap: 20 },
};

async function mapWithConcurrency<T, R>(
  values: T[],
  concurrency: number,
  mapper: (value: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let cursor = 0;

  const worker = async () => {
    while (cursor < values.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await mapper(values[index], index);
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, () => worker()));
  return results;
}

@Injectable()
export class HackerNewsService {
  private readonly logger = new Logger(HackerNewsService.name);

  async collectStories(sources: HnSource[], candidateLimit: number): Promise<HnStory[]> {
    const sourceLists = await Promise.all(
      sources.map(async (source) => ({ source, ids: await this.fetchIdList(source) })),
    );

    const targetIds = new Map<number, { sources: HnSource[]; sourceRanks: Partial<Record<HnSource, number>> }>();
    const cursors = new Map<HnSource, number>(sources.map((source) => [source, 0]));
    const targetPoolSize = Math.ceil(candidateLimit * 1.3);

    while (targetIds.size < targetPoolSize) {
      let advanced = false;
      for (const { source, ids } of sourceLists) {
        const cursor = cursors.get(source) ?? 0;
        const id = ids[cursor];
        if (id === undefined) continue;
        advanced = true;
        cursors.set(source, cursor + 1);

        const existing = targetIds.get(id);
        if (existing) {
          if (!existing.sources.includes(source)) existing.sources.push(source);
          existing.sourceRanks[source] = cursor + 1;
        } else {
          targetIds.set(id, { sources: [source], sourceRanks: { [source]: cursor + 1 } });
        }
      }
      if (!advanced) break;
    }

    const entries = [...targetIds.entries()];
    const items = await mapWithConcurrency(entries, 12, async ([id, attribution]) => {
      const item = await this.fetchItem(id);
      return this.normalizeStory(item, attribution.sources, attribution.sourceRanks);
    });

    const stories = items.filter((story): story is HnStory => story !== null).slice(0, candidateLimit);
    this.logger.log(`Collected ${stories.length} Hacker News stories from ${sources.join(', ')}`);
    return stories;
  }

  async collectHistoricalStories(
    rangeDays: HistoricalRangeDays,
    candidateLimit: number,
  ): Promise<HistoricalCollectionResult> {
    const profile = HISTORICAL_COLLECTION_PROFILES[rangeDays];
    const endUnix = Math.floor(Date.now() / 1000);
    const startUnix = endUnix - rangeDays * 24 * 60 * 60;
    // Pull a bounded set of top stories from EVERY seven-day segment rather than
    // searching the whole period for its globally highest-ranked stories first.
    // A global top-N can omit quiet weeks before temporal caps get a chance to act.
    const windows = this.historicalSearchWindows(startUnix, endUnix, profile.considerationLimit);
    const windowsResults = await mapWithConcurrency(windows, 3, (window) =>
      this.searchHistoricalStories(window.startUnix, window.endUnix, window.limit),
    );
    const byId = new Map<number, HnStory>();
    for (const story of windowsResults.flat()) {
      const existing = byId.get(story.id);
      if (!existing || this.historicalEngagementScore(story) > this.historicalEngagementScore(existing)) {
        byId.set(story.id, story);
      }
    }
    const ranked = [...byId.values()]
      .sort((a, b) => this.historicalEngagementScore(b) - this.historicalEngagementScore(a) || b.time - a.time)
      .slice(0, profile.considerationLimit);
    const stories = this.selectHistoricallyBalancedStories(
      ranked,
      candidateLimit,
      startUnix,
      profile,
    );

    const candidateWeeks = new Set(stories.map((story) =>
      Math.max(0, Math.floor((story.time - startUnix) / (7 * 86400)))));
    this.logger.log(
      `Historical HN collection considered ${ranked.length} ranked stories across ${windows.length} date slices (${rangeDays} days) and retained ${stories.length} candidates spanning ${candidateWeeks.size}/${windows.length} slices`,
    );

    return {
      stories,
      consideredStories: ranked.length,
      windowStartUnix: startUnix,
      windowEndUnix: endUnix,
    };
  }

  private historicalSearchWindows(
    startUnix: number,
    endUnix: number,
    considerationLimit: number,
  ): Array<{ startUnix: number; endUnix: number; limit: number }> {
    const weekSeconds = 7 * 24 * 60 * 60;
    const numberOfWindows = Math.max(1, Math.ceil((endUnix - startUnix) / weekSeconds));
    const baseLimit = Math.floor(considerationLimit / numberOfWindows);
    const remainder = considerationLimit % numberOfWindows;
    return Array.from({ length: numberOfWindows }, (_, index) => ({
      startUnix: startUnix + index * weekSeconds,
      endUnix: Math.min(endUnix, startUnix + (index + 1) * weekSeconds),
      limit: baseLimit + (index < remainder ? 1 : 0),
    }));
  }

  async fetchComments(story: HnStory, maxComments: number, maxDepth = 2): Promise<HnComment[]> {
    const rootKids = story.kids.length
      ? story.kids
      : (await this.fetchItem(story.id))?.kids ?? [];
    const queue = rootKids.map((id) => ({ id, depth: 0 }));
    const comments: HnComment[] = [];

    while (queue.length && comments.length < maxComments) {
      const next = queue.shift();
      if (!next) break;
      const item = await this.fetchItem(next.id);
      if (!item) continue;

      if (next.depth < maxDepth && item.kids?.length) {
        queue.push(...item.kids.map((id) => ({ id, depth: next.depth + 1 })));
      }

      if (item.deleted || item.dead || item.type !== 'comment') continue;

      const text = this.toPlainText(item.text);
      if (text) {
        comments.push({
          id: item.id,
          by: item.by,
          time: item.time,
          text,
          depth: next.depth,
          parent: item.parent,
        });
      }

    }

    return comments;
  }

  private async searchHistoricalStories(
    startUnix: number,
    endUnix: number,
    limit: number,
  ): Promise<HnStory[]> {
    const hitsPerPage = 100;
    const stories: HnStory[] = [];

    for (let page = 0; stories.length < limit; page += 1) {
      const params = new URLSearchParams({
        tags: 'story',
        numericFilters: `created_at_i>=${startUnix},created_at_i<${endUnix}`,
        hitsPerPage: String(Math.min(hitsPerPage, limit - stories.length)),
        page: String(page),
      });
      const response = await fetch(`${HN_ALGOLIA_URL}/search?${params.toString()}`);
      if (!response.ok) {
        throw new ServiceUnavailableException(
          `Hacker News historical search returned ${response.status}.`,
        );
      }
      const payload = (await response.json()) as AlgoliaSearchResponse;
      const hits = Array.isArray(payload.hits) ? payload.hits : [];
      if (!hits.length) break;

      for (const hit of hits) {
        const story = this.normalizeHistoricalStory(hit, stories.length + 1);
        if (story) stories.push(story);
        if (stories.length >= limit) break;
      }

      if (page + 1 >= (payload.nbPages ?? 1)) break;
    }

    return stories;
  }

  private normalizeHistoricalStory(hit: AlgoliaStoryHit, rank: number): HnStory | null {
    const id = Number(hit.objectID);
    const title = this.toPlainText(hit.title ?? undefined);
    const time = hit.created_at_i ?? 0;
    if (!Number.isInteger(id) || id <= 0 || !title || !time) return null;

    const tags = new Set(hit._tags ?? []);
    const sources: HnSource[] = ['new'];
    if (tags.has('ask_hn')) sources.push('ask');
    if (tags.has('show_hn')) sources.push('show');

    return {
      id,
      title,
      url: hit.url?.trim() || undefined,
      hnUrl: `${HN_WEB_URL}${id}`,
      by: hit.author?.trim() || 'unknown',
      time,
      score: Math.max(0, hit.points ?? 0),
      descendants: Math.max(0, hit.num_comments ?? 0),
      text: this.toPlainText(hit.story_text ?? undefined),
      kids: [],
      sources,
      sourceRanks: Object.fromEntries(sources.map((source) => [source, rank])),
    };
  }

  private selectHistoricallyBalancedStories(
    ranked: HnStory[],
    candidateLimit: number,
    startUnix: number,
    profile: HistoricalCollectionProfile,
  ): HnStory[] {
    const selected: HnStory[] = [];
    const selectedIds = new Set<number>();
    const dailyCounts = new Map<string, number>();
    const weeklyCounts = new Map<number, number>();
    const diversityTarget = Math.max(1, Math.round(candidateLimit * 0.18));
    const engagementTarget = Math.max(0, candidateLimit - diversityTarget);

    const tryAdd = (story: HnStory) => {
      if (selectedIds.has(story.id) || selected.length >= candidateLimit) return false;
      const dayKey = new Date(story.time * 1000).toISOString().slice(0, 10);
      const weekKey = Math.max(0, Math.floor((story.time - startUnix) / (7 * 24 * 60 * 60)));
      if ((dailyCounts.get(dayKey) ?? 0) >= profile.dailyCap) return false;
      if (profile.weeklyCap !== undefined && (weeklyCounts.get(weekKey) ?? 0) >= profile.weeklyCap) {
        return false;
      }

      selected.push(story);
      selectedIds.add(story.id);
      dailyCounts.set(dayKey, (dailyCounts.get(dayKey) ?? 0) + 1);
      weeklyCounts.set(weekKey, (weeklyCounts.get(weekKey) ?? 0) + 1);
      return true;
    };

    // Seed at most one credible discovery candidate from each populated week.
    // The rest still compete on engagement, and the final LLM shortlist can
    // reject weak stories. This is candidate diversity, not a story quota.
    if (profile.weeklyCap !== undefined) {
      const bestByWeek = new Map<number, HnStory>();
      for (const story of ranked) {
        const weekKey = Math.max(0, Math.floor((story.time - startUnix) / (7 * 24 * 60 * 60)));
        if (!bestByWeek.has(weekKey)) bestByWeek.set(weekKey, story);
      }
      for (const weekKey of [...bestByWeek.keys()].sort((a, b) => a - b)) {
        const story = bestByWeek.get(weekKey);
        if (story) tryAdd(story);
      }
    }

    for (const story of ranked) {
      if (selected.length >= engagementTarget) break;
      tryAdd(story);
    }

    let diversityCount = selected.filter((story) =>
      story.sources.some((source) => source === 'ask' || source === 'show'),
    ).length;
    for (const story of ranked) {
      if (diversityCount >= diversityTarget || selected.length >= candidateLimit) break;
      if (!story.sources.some((source) => source === 'ask' || source === 'show')) continue;
      if (tryAdd(story)) diversityCount += 1;
    }

    for (const story of ranked) {
      if (selected.length >= candidateLimit) break;
      tryAdd(story);
    }

    return selected.sort((a, b) => this.historicalEngagementScore(b) - this.historicalEngagementScore(a));
  }

  private historicalEngagementScore(story: HnStory): number {
    return story.score + story.descendants * 2;
  }

  private async fetchIdList(source: HnSource): Promise<number[]> {
    const response = await fetch(`${HN_BASE_URL}/${SOURCE_ENDPOINTS[source]}.json`);
    if (!response.ok) {
      throw new ServiceUnavailableException(`Hacker News API returned ${response.status} for ${source} stories.`);
    }
    const payload = (await response.json()) as unknown;
    if (!Array.isArray(payload)) {
      throw new ServiceUnavailableException(`Hacker News API returned an invalid ${source} story list.`);
    }
    return payload.filter((value): value is number => typeof value === 'number' && Number.isInteger(value));
  }

  private async fetchItem(id: number): Promise<HnItem | null> {
    const response = await fetch(`${HN_BASE_URL}/item/${id}.json`);
    if (!response.ok) {
      throw new ServiceUnavailableException(`Hacker News API returned ${response.status} for item ${id}.`);
    }
    const payload = (await response.json()) as HnItem | null;
    return payload;
  }

  private normalizeStory(
    item: HnItem | null,
    sources: HnSource[],
    sourceRanks: Partial<Record<HnSource, number>>,
  ): HnStory | null {
    if (!item || item.deleted || item.dead || item.type !== 'story' || !item.title || !item.id) return null;

    return {
      id: item.id,
      title: this.toPlainText(item.title) ?? item.title,
      url: item.url,
      hnUrl: `${HN_WEB_URL}${item.id}`,
      by: item.by ?? 'unknown',
      time: item.time ?? 0,
      score: item.score ?? 0,
      descendants: item.descendants ?? 0,
      text: this.toPlainText(item.text),
      kids: item.kids ?? [],
      sources,
      sourceRanks,
    };
  }

  private toPlainText(input?: string): string | undefined {
    if (!input?.trim()) return undefined;
    const $ = cheerio.load(`<div id="root">${input}</div>`);
    const text = $('#root').text().replace(/\s+/g, ' ').trim();
    return text || undefined;
  }
}
