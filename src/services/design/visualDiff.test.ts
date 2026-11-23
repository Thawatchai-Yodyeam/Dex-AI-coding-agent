import { describe, expect, it } from 'vitest';
import { DIFF_CELL_PX, MAX_DIFF_REGIONS, diffPixels, groupRegions, percent } from './visualDiff';

/** A solid RGBA image */
function solid(width: number, height: number, rgb: [number, number, number]): Uint8ClampedArray {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let p = 0; p < width * height; p++) data.set([...rgb, 255], p * 4);
  return data;
}

function paint(data: Uint8ClampedArray, width: number, rect: { x: number; y: number; w: number; h: number }, rgb: [number, number, number]) {
  for (let y = rect.y; y < rect.y + rect.h; y++) {
    for (let x = rect.x; x < rect.x + rect.w; x++) data.set([...rgb, 255], (y * width + x) * 4);
  }
}

describe('diffPixels', () => {
  it('finds nothing in identical images', () => {
    const a = solid(100, 80, [255, 255, 255]);
    const { diff, mask } = diffPixels(a, a.slice(), 100, 80);
    expect(diff.mismatched).toBe(0);
    expect(diff.ratio).toBe(0);
    expect(diff.regions).toEqual([]);
    expect(mask.every((v) => v === 0)).toBe(true);
  });

  it('ignores colour shifts below the threshold', () => {
    const a = solid(50, 50, [200, 200, 200]);
    const b = solid(50, 50, [203, 201, 199]);
    expect(diffPixels(a, b, 50, 50).diff.mismatched).toBe(0);
  });

  it('reports a changed block as one region in CSS px', () => {
    const width = 240;
    const height = 200;
    const a = solid(width, height, [255, 255, 255]);
    const b = a.slice();
    paint(b, width, { x: 48, y: 96, w: 48, h: 24 }, [20, 40, 200]);
    const { diff, mask } = diffPixels(a, b, width, height);
    expect(diff.mismatched).toBe(48 * 24);
    expect(diff.ratio).toBeCloseTo((48 * 24) / (width * height));
    expect(diff.regions).toEqual([{ x: 48, y: 96, width: 48, height: 24, mismatch: 1 }]);
    expect(mask[96 * width + 48]).toBe(1);
    expect(mask[0]).toBe(0);
  });

  it('keeps separate changes apart, largest first', () => {
    const width = 480;
    const height = 240;
    const a = solid(width, height, [255, 255, 255]);
    const b = a.slice();
    paint(b, width, { x: 0, y: 0, w: 24, h: 24 }, [0, 0, 0]);
    paint(b, width, { x: 240, y: 120, w: 96, h: 48 }, [0, 0, 0]);
    const regions = diffPixels(a, b, width, height).diff.regions;
    expect(regions.map((r) => [r.x, r.y, r.width, r.height])).toEqual([
      [240, 120, 96, 48],
      [0, 0, 24, 24],
    ]);
  });

  it('ignores a cell with only a few stray pixels', () => {
    const width = 96;
    const height = 96;
    const a = solid(width, height, [255, 255, 255]);
    const b = a.slice();
    paint(b, width, { x: 30, y: 30, w: 2, h: 2 }, [0, 0, 0]);
    const { diff } = diffPixels(a, b, width, height);
    expect(diff.mismatched).toBe(4);
    expect(diff.regions).toEqual([]);
  });

  it('clips regions at the image edge', () => {
    const width = 50;
    const height = 30;
    const a = solid(width, height, [255, 255, 255]);
    const b = a.slice();
    paint(b, width, { x: 48, y: 24, w: 2, h: 6 }, [0, 0, 0]);
    const [region] = diffPixels(a, b, width, height).diff.regions;
    expect(region.x + region.width).toBe(width);
    expect(region.y + region.height).toBe(height);
  });

  it('refuses buffers smaller than the size given', () => {
    expect(() => diffPixels(new Uint8ClampedArray(4), new Uint8ClampedArray(4), 2, 2)).toThrow(/smaller/);
  });
});

describe('groupRegions', () => {
  it('joins diagonal neighbours', () => {
    const cols = 3;
    const full = DIFF_CELL_PX * DIFF_CELL_PX;
    const counts = [full, 0, 0, 0, full, 0, 0, 0, full];
    const regions = groupRegions(counts, cols, 3, cols * DIFF_CELL_PX, 3 * DIFF_CELL_PX);
    expect(regions).toHaveLength(1);
    expect(regions[0]).toMatchObject({ x: 0, y: 0, width: 3 * DIFF_CELL_PX, height: 3 * DIFF_CELL_PX });
  });

  it(`returns at most ${MAX_DIFF_REGIONS} regions`, () => {
    const cols = 40;
    const full = DIFF_CELL_PX * DIFF_CELL_PX;
    // every other cell in one row: 20 separate regions
    const counts = Array.from({ length: cols }, (_, i) => (i % 2 === 0 ? full : 0));
    expect(groupRegions(counts, cols, 1, cols * DIFF_CELL_PX, DIFF_CELL_PX)).toHaveLength(MAX_DIFF_REGIONS);
  });
});

describe('percent', () => {
  it('rounds to one decimal place', () => {
    expect(percent(0)).toBe('0.0%');
    expect(percent(0.12345)).toBe('12.3%');
    expect(percent(1)).toBe('100.0%');
  });
});
