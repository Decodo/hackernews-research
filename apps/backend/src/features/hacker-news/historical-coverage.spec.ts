import { buildHistoricalCoverage } from './historical-coverage';

const DAY = 24 * 60 * 60;
const start = Date.UTC(2026, 10, 9, 12, 0, 0) / 1000;
const recordAt = (daysAfterStart: number) => ({ time: start + daysAfterStart * DAY });

describe('Historical coverage report statistics', () => {
  it('counts investigated stories across exact seven-day periods, oldest first', () => {
    const coverage = buildHistoricalCoverage(30, start, start + 30 * DAY,
      [recordAt(0), recordAt(1), recordAt(7), recordAt(13), recordAt(20), recordAt(29)]);
    expect(coverage.segments).toEqual([
      { firstDay: 1, lastDay: 7, investigatedStories: 2 },
      { firstDay: 8, lastDay: 14, investigatedStories: 2 },
      { firstDay: 15, lastDay: 21, investigatedStories: 1 },
      { firstDay: 22, lastDay: 28, investigatedStories: 0 },
      { firstDay: 29, lastDay: 30, investigatedStories: 1 },
    ]);
    expect(coverage.calendarDatesRepresented).toBe(6);
    expect(coverage.firstInvestigated).toBe(new Date(start * 1000).toISOString());
    expect(coverage.lastInvestigated).toBe(new Date((start + 29 * DAY) * 1000).toISOString());
    expect(coverage.windowEnd).toBe(new Date((start + 30 * DAY) * 1000).toISOString());
  });

  it('reports two stories on the same UTC day as one represented date', () => {
    const result = buildHistoricalCoverage(7, start, start + 7 * DAY,
      [recordAt(2), recordAt(2.2), recordAt(3)]);
    expect(result.calendarDatesRepresented).toBe(2);
    expect(result.segments).toHaveLength(1);
    expect(result.segments[0].investigatedStories).toBe(3);
  });

  it('does not inflate coverage using outside-period or malformed timestamps', () => {
    const result = buildHistoricalCoverage(7, start, start + 7 * DAY,
      [recordAt(-1), recordAt(0), recordAt(6.9), recordAt(7), { time: Number.NaN }]);
    expect(result.segments[0].investigatedStories).toBe(2);
    expect(result.calendarDatesRepresented).toBe(2);
  });

  it('keeps all thirteen segments visible for 90-day research, including empty ones', () => {
    const result = buildHistoricalCoverage(90, start, start + 90 * DAY,
      [recordAt(0), recordAt(89)]);
    expect(result.segments).toHaveLength(13);
    expect(result.segments[0].investigatedStories).toBe(1);
    expect(result.segments[12]).toEqual({ firstDay: 85, lastDay: 90, investigatedStories: 1 });
    expect(result.segments.reduce((sum, part) => sum + part.investigatedStories, 0)).toBe(2);
  });
});
