import { HackerNewsService } from './hacker-news.service';
import type { HnStory } from './hacker-news.types';

const DAY = 86400;
const start = Date.UTC(2026, 8, 10) / 1000;
const service = new HackerNewsService();
const methods = service as any;

function story(id: number, time: number, score = 100): HnStory {
  return {
    id, time, title: `Technical story ${id}`, score, descendants: 20,
    by: 'tester', hnUrl: `https://news.ycombinator.com/item?id=${id}`,
    url: `https://example.org/${id}`, kids: [], sources: ['new'], sourceRanks: { new: 1 },
  };
}

describe('Historical period discovery', () => {
  it('splits 7, 30 and 90-day research into complete, non-overlapping windows', () => {
    for (const [days, budget, count] of [[7, 250, 1], [30, 500, 5], [90, 1000, 13]]) {
      const windows = methods.historicalSearchWindows(start, start + days * DAY, budget);
      expect(windows).toHaveLength(count);
      expect(windows[0].startUnix).toBe(start);
      expect(windows[windows.length - 1].endUnix).toBe(start + days * DAY);
      expect(windows.reduce((sum: number, x: { limit: number }) => sum + x.limit, 0)).toBe(budget);
      for (let i = 1; i < windows.length; i += 1) {
        expect(windows[i].startUnix).toBe(windows[i - 1].endUnix);
      }
    }
  });

  it('searches each 90-day segment and retains candidates from quieter weeks', async () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue((start + 90 * DAY) * 1000);
    const search = jest.spyOn(methods, 'searchHistoricalStories').mockImplementation(async (begin: number, _end: number, limit: number) => {
      const week = Math.floor((begin - start) / (7 * DAY));
      const daysInWindow = Math.ceil((_end - begin) / DAY);
      return Array.from({ length: limit }, (_, i) =>
        story(1000 + week * 100 + i, begin + (i % daysInWindow) * DAY + (i + 1), 100 + week * 100 + i),
      );
    });
    try {
      const result = await service.collectHistoricalStories(90, 120);
      expect(search).toHaveBeenCalledTimes(13);
      expect(result.consideredStories).toBe(1000);
      expect(result.stories).toHaveLength(120);
      const weeks = new Set(result.stories.map((s) => Math.floor((s.time - start) / (7 * DAY))));
      expect(weeks.size).toBe(13);
      expect(result.windowStartUnix).toBe(start);
      expect(result.windowEndUnix).toBe(start + 90 * DAY);
    } finally {
      search.mockRestore();
      clock.mockRestore();
    }
  });
});
