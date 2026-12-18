import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppSettings, ApprovalDecision, PermissionRule, ToolCallRecord } from '../../types/agent';
import { TOOL_IMAGES_KEY, type AgentCallbacks, type PermissionStore } from './types';

const bridge = vi.hoisted(() => ({}));
vi.mock('../tauriBridge', () => ({ tauriBridge: bridge }));
const canvas = vi.hoisted(() => ({ exit: vi.fn() }));
vi.mock('../design/canvas', async (original) => ({ ...(await original<object>()), designCanvas: canvas }));

/** PNG "names" decode to small fake images; drawing returns a fixed JPEG */
const images = vi.hoisted(() => {
  const solid = (width: number, height: number, dark?: { x: number; y: number; w: number; h: number }) => {
    const data = new Uint8ClampedArray(width * height * 4).fill(255);
    if (dark) {
      for (let y = dark.y; y < dark.y + dark.h; y++) for (let x = dark.x; x < dark.x + dark.w; x++) data.set([0, 0, 0, 255], (y * width + x) * 4);
    }
    return { width, height, data };
  };
  return { solid, byName: {} as Record<string, { width: number; height: number; data: Uint8ClampedArray }> };
});
vi.mock('../design/compare', async (original) => ({
  ...(await original<object>()),
  decodePng: vi.fn(async (name: string) => ({ ...images.byName[name], bitmap: { close: () => {} } })),
  drawComparison: vi.fn(async () => 'JPEG'),
}));

import { executeTool } from './tools';
import { baselines } from '../design/visualCheck';
import { blockedInPlanMode } from './planMode';

const base: AppSettings = {
  provider: 'google',
  model: 'm',
  reasoningEffort: 'medium',
  language: 'en',
  autoPilot: true,
  cwd: 'D:\\proj',
  apiKeys: {} as AppSettings['apiKeys'],
  permissionRules: [],
};

function setup(shots: string[], decision: ApprovalDecision = 'once', rules: PermissionRule[] = []) {
  const queue = [...shots];
  const approvals: ToolCallRecord[] = [];
  const records: ToolCallRecord[] = [];
  const driver = {
    navigate: vi.fn(async (_url: string) => null),
    currentUrl: vi.fn(async () => 'http://localhost:5173/'),
    sleep: vi.fn(async () => {}),
    setEmulation: vi.fn(async () => {}),
    cdp: vi.fn(async (method: string, params: Record<string, any> = {}) => {
      if (method === 'Page.captureScreenshot') return { data: queue.shift() };
      if (method === 'Page.getLayoutMetrics') return { cssContentSize: { height: images.byName[queue[0]]?.height ?? 900 } };
      if (method !== 'Runtime.evaluate') return {};
      const expr = String(params.expression ?? '');
      if (expr.includes('__dex_visual_style')) return { result: { value: JSON.stringify({ masked: 0, missing: [], invalid: [] }) } };
      if (expr.startsWith('JSON.stringify({ url')) return { result: { value: JSON.stringify({ url: 'http://localhost:5173/', title: 'App', ready: 'complete' }) } };
      return { result: { value: true } };
    }),
  };
  const callbacks: AgentCallbacks = {
    onTextChunk: () => {},
    onToolStart: () => {},
    onToolUpdate: (r) => records.push({ ...r }),
    onRequestApproval: async (tool) => {
      approvals.push(tool);
      return decision;
    },
  };
  const store: PermissionStore = { rules: () => rules, addRule: () => {} };
  const run = (args: Record<string, any>, settings = base) =>
    executeTool('browser', args, settings, callbacks, store, { browser: driver }) as Promise<any>;
  return { approvals, records, driver, run };
}

describe('browser baseline and visual_check', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    baselines.clear();
    images.byName = {
      A1: images.solid(96, 96),
      A2: images.solid(96, 96),
      SAME: images.solid(96, 96),
      CHANGED: images.solid(96, 120, { x: 50, y: 60, w: 30, h: 20 }),
    };
  });

  it('takes a baseline of a localhost page without asking, then reports what changed', async () => {
    const { approvals, records, driver, run } = setup(['A1', 'A2', 'CHANGED']);
    const saved = await run({ action: 'baseline', url: 'http://localhost:5173', name: 'home', device: 'tablet', mask: ['#clock'] });
    expect(approvals).toEqual([]);
    expect(canvas.exit).toHaveBeenCalled();
    expect(driver.navigate).toHaveBeenCalledWith('http://localhost:5173/');
    expect(driver.setEmulation).toHaveBeenCalledWith({ width: 820, height: 1180, deviceScaleFactor: 1, mobile: true, scale: 1 });
    expect(saved).toMatchObject({ name: 'home', device: 'tablet', unstable_areas: 0, note: expect.stringMatching(/visual_check with name "home"/) });
    expect(records.at(-1)).toMatchObject({ status: 'completed', output: 'home' });

    const res = await run({ action: 'visual_check', name: 'home' });
    expect(res.regions).toEqual([{ n: 1, x: 48, y: 48, width: 48, height: 48, changed: expect.stringMatching(/%$/) }]);
    expect(res.page_height).toEqual({ before: 96, after: 120 });
    expect(res.compared_height).toBe(96);
    expect(res.note).toMatch(/height changed from 96 px to 120 px \(\+24 px\)/);
    expect(res.note).toMatch(/say whether you meant to change it/);
    expect(res[TOOL_IMAGES_KEY]).toEqual([{ mediaType: 'image/jpeg', data: 'JPEG' }]);
    expect(records.at(-1)).toMatchObject({ status: 'completed', preview: { mediaType: 'image/jpeg', data: 'JPEG' } });
  });

  it('says when nothing changed, and sends only numbers to a model that cannot see images', async () => {
    const { run } = setup(['A1', 'A2', 'SAME']);
    await run({ action: 'baseline', url: 'http://localhost:5173/' });
    const res = await run({ action: 'visual_check' }, { ...base, provider: 'deepseek' });
    expect(res.name).toBe('http://localhost:5173/ @ desktop');
    expect(res.regions).toEqual([]);
    expect(res.note).toMatch(/Nothing changed visibly/);
    expect(res.note).toMatch(/cannot view images/);
    expect(res[TOOL_IMAGES_KEY]).toBeUndefined();
  });

  it('finds a baseline by url', async () => {
    const { run } = setup(['A1', 'A2', 'SAME']);
    await run({ action: 'baseline', url: 'http://localhost:5173', device: 'mobile' });
    expect(await run({ action: 'visual_check', url: 'http://localhost:5173' })).toMatchObject({ device: 'mobile' });
  });

  it('finds a baseline by the post-redirect url returned by baseline', async () => {
    const { driver, run } = setup(['A1', 'A2', 'SAME']);
    const baseCdp = driver.cdp;
    driver.cdp = vi.fn(async (method: string, params: Record<string, any> = {}) => {
      if (method === 'Runtime.evaluate' && String(params.expression ?? '').startsWith('JSON.stringify({ url')) {
        return { result: { value: JSON.stringify({ url: 'http://localhost:5173/dashboard', title: 'Dashboard', ready: 'complete' }) } };
      }
      return baseCdp(method, params);
    });
    const saved = await run({ action: 'baseline', url: 'http://localhost:5173/' });
    expect(saved.url).toBe('http://localhost:5173/dashboard');
    const checked = await run({ action: 'visual_check', url: saved.url });
    expect(checked).toMatchObject({ url: 'http://localhost:5173/dashboard', regions: [] });
  });

  it('asks before opening a page that is not on this computer', async () => {
    const { approvals, driver, run } = setup([], 'reject');
    const res = await run({ action: 'baseline', url: 'https://example.com/' });
    expect(approvals[0].approvalReason).toBe('browser_open');
    expect(res.error).toMatch(/rejected/);
    expect(driver.navigate).not.toHaveBeenCalled();
  });

  it('checks its arguments before opening anything', async () => {
    const { driver, run } = setup([]);
    expect((await run({ action: 'baseline', url: 'file:///C:/x.html' })).error).toMatch(/needs url/);
    expect((await run({ action: 'baseline', url: 'http://localhost:5173', device: 'watch' })).error).toMatch(/device/);
    expect((await run({ action: 'baseline', url: 'http://localhost:5173', mask: [3] })).error).toMatch(/CSS selectors/);
    expect((await run({ action: 'visual_check', name: 'nope' })).error).toMatch(/no baselines yet/);
    expect(driver.navigate).not.toHaveBeenCalled();
  });

  it('is allowed in Plan mode', () => {
    expect(blockedInPlanMode('browser', { action: 'baseline', url: 'http://localhost:5173' })).toBe(false);
    expect(blockedInPlanMode('browser', { action: 'visual_check' })).toBe(false);
  });
});
