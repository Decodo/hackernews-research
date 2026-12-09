import type { HistoricalRangeDays, HnStory } from './hacker-news.types';

const DAY_SECONDS = 24 * 60 * 60;
const SEGMENT_DAYS = 7;

export interface HistoricalCoverage {
  // Exact UTC window used by historical discovery (end exclusive).
  windowStart: string;
  windowEnd: string;
  firstInvestigated: string | null;
  lastInvestigated: string | null;
  calendarDatesRepresented: number;
  // Fixed seven-day segments from the oldest part of the window to the newest.
  segments: Array<{ firstDay: number; lastDay: number; investigatedStories: number }>;
}

export function buildHistoricalCoverage(
  rangeDays: HistoricalRangeDays,
  startUnix: number,
  endUnix: number,
  stories: ReadonlyArray<Pick<HnStory, 'time'>>,
): HistoricalCoverage {
  const segments = Array.from({ length: Math.ceil(rangeDays / SEGMENT_DAYS) }, (_, index) => ({
    firstDay: index * SEGMENT_DAYS + 1,
    lastDay: Math.min(rangeDays, (index + 1) * SEGMENT_DAYS),
    investigatedStories: 0,
  }));
  const dates = new Set<string>();
  const inRange: number[] = [];
  for (const story of stories) {
    const time = story.time;
    // Do not count malformed, missing, or out-of-window timestamps as sampled coverage.
    if (!Number.isFinite(time) || time < startUnix || time >= endUnix) continue;
    const index = Math.floor((time - startUnix) / (SEGMENT_DAYS * DAY_SECONDS));
    if (!segments[index]) continue;
    segments[index].investigatedStories += 1;
    inRange.push(time);
    dates.add(new Date(time * 1000).toISOString().slice(0, 10));
  }
  inRange.sort((a, b) => a - b);
  return {
    windowStart: new Date(startUnix * 1000).toISOString(),
    windowEnd: new Date(endUnix * 1000).toISOString(),
    firstInvestigated: inRange.length ? new Date(inRange[0] * 1000).toISOString() : null,
    lastInvestigated: inRange.length ? new Date(inRange[inRange.length - 1] * 1000).toISOString() : null,
    calendarDatesRepresented: dates.size,
    segments,
  };
}
