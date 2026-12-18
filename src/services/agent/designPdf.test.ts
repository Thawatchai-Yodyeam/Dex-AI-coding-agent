import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppSettings, ApprovalDecision, PermissionRule, ToolCallRecord } from '../../types/agent';
import type { BrowserDriver } from '../browser/actions';
import { bytesToBase64 } from '../design/pdf';
import type { AgentCallbacks, PermissionStore } from './types';

const bridge = vi.hoisted(() => ({
  designVersions: vi.fn(async () => [{ version: 1, summary: 'first', at: 1 }]),
  designPreviewUrl: vi.fn(async () => 'http://127.0.0.1:5000/tok/index.html'),
  designCreate: vi.fn(async (_ws: string, title: string) => ({ id: 'talk', title, created_at: 1, updated_at: 1, version: 0 })),
  listDir: vi.fn(async () => []),
  writeBinaryFile: vi.fn(async () => ({ message: 'saved', backup: null })),
  snapshotFile: vi.fn(async (): Promise<string | null> => null),
}));
vi.mock('../tauriBridge', () => ({ tauriBridge: bridge }));
const canvas = vi.hoisted(() => ({
  open: vi.fn(async (): Promise<string | null> => null),
  exit: vi.fn(),
  // The canvas shows page index.html of project "talk"; tests switch it off to check it is not opened
  getState: vi.fn(() => ({ active: true, project: { id: 'talk' }, page: 'index.html', viewing: null as number | null })),
}));
vi.mock('../design/canvas', () => ({ designCanvas: canvas }));

import { executeTool } from './tools';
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

/** Minimal JPEG bytes whose SOF0 header jpegSize can parse */
function fakeJpeg(width: number, height: number): Uint8Array {
  return new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03, 0, 0, 0, 0xff, 0xd9]);
}

/** A pane with two slides, the second cut off, that prints to a two-page PDF */
function fakeDriver(
  options: {
    print?: () => Promise<unknown>;
    screenshot?: () => Promise<unknown>;
  } = {}
): BrowserDriver {
  const print = options.print ?? (async () => ({ data: btoa('%PDF << /Type /Page >> << /Type /Page >>') }));
  const screenshot = options.screenshot ?? (async () => ({ data: bytesToBase64(fakeJpeg(2560, 1440)) }));
  return {
    navigate: vi.fn(async () => null),
    cdp: vi.fn(async (method: string, params?: Record<string, any>) => {
      if (method === 'Runtime.evaluate') {
        return String(params?.expression).startsWith('JSON.stringify')
          ? {
              result: {
                value: JSON.stringify({
                  title: 'Talk',
                  width: 1440,
                  height: 1500,
                  slides: [
                    { x: 0, y: 0, width: 1280, height: 720, overflow: false },
                    { x: 0, y: 744, width: 1280, height: 720, overflow: true },
                  ],
                }),
              },
            }
          : { result: { value: true } };
      }
      if (method === 'Page.printToPDF') return print();
      if (method === 'Page.captureScreenshot') return screenshot();
      return {};
    }),
    currentUrl: vi.fn(async () => null),
    sleep: vi.fn(async () => {}),
    setEmulation: vi.fn(async () => {}),
  };
}

function setup(decision: ApprovalDecision = 'once', rules: PermissionRule[] = []) {
  const approvals: ToolCallRecord[] = [];
  const records: ToolCallRecord[] = [];
  const checkpoints: string[] = [];
  const callbacks: AgentCallbacks = {
    onTextChunk: () => {},
    onToolStart: () => {},
    onToolUpdate: (r) => records.push(r),
    onRequestApproval: async (r) => {
      approvals.push(r);
      return decision;
    },
    onFileCheckpoint: (path) => checkpoints.push(path),
  } as AgentCallbacks;
  const permissions: PermissionStore = { rules: () => rules, addRule: () => {} };
  const driver = fakeDriver();
  const run = (args: Record<string, unknown>, settings: AppSettings = base, browser: BrowserDriver = driver) =>
    executeTool('design', args, settings, callbacks, permissions, { browser }) as Promise<Record<string, any>>;
  return { run, approvals, records, checkpoints, driver };
}

describe('design export_pdf', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('prints the design page to a PDF in the workspace and shows the design again', async () => {
    const { run, approvals, records, checkpoints, driver } = setup();
    const res = await run({ action: 'export_pdf', project: 'talk', path: 'docs/slides/talk.pdf' });
    expect(bridge.designPreviewUrl).toHaveBeenCalledWith('D:\\proj', 'talk', undefined, 'index.html');
    expect(canvas.exit).toHaveBeenCalled();
    expect(driver.navigate).toHaveBeenCalledWith('http://127.0.0.1:5000/tok/index.html');
    expect(bridge.writeBinaryFile).toHaveBeenCalledWith('D:\\proj/docs/slides/talk.pdf', expect.any(String), 'D:\\proj', false, false);
    expect(checkpoints).toEqual(['D:\\proj/docs/slides/talk.pdf']);
    expect(canvas.open).toHaveBeenCalledWith('talk', { page: 'index.html' });
    expect(approvals).toEqual([]);
    expect(res).toMatchObject({ path: 'docs/slides/talk.pdf', pages: 2, slides: 2, method: 'print', cut_off_slides: [2] });
    expect(res.note).toMatch(/cut off on slide 2/);
    expect(records.at(-1)).toMatchObject({ status: 'completed', output: 'docs/slides/talk.pdf · 2 pages' });
  });

  it('does not open the design canvas when it was not showing', async () => {
    canvas.getState.mockReturnValueOnce({ active: false, project: { id: 'talk' }, page: 'index.html', viewing: null });
    const { run } = setup();
    const res = await run({ action: 'export_pdf', project: 'talk' });
    expect(res.path).toBe('docs/slides/talk.pdf');
    expect(canvas.open).not.toHaveBeenCalled();
  });

  it('saves to docs/slides/<project>.pdf by default', async () => {
    const { run } = setup();
    const res = await run({ action: 'export_pdf', project: 'talk' });
    expect(res.path).toBe('docs/slides/talk.pdf');
  });

  it('falls back to pictures and says the text is not selectable', async () => {
    const { run } = setup();
    const res = await run(
      { action: 'export_pdf', project: 'talk' },
      base,
      fakeDriver({ print: async () => Promise.reject(new Error('not implemented')) })
    );
    expect(res).toMatchObject({ path: 'docs/slides/talk.pdf', pages: 2, slides: 2, method: 'images', cut_off_slides: [2] });
    expect(res.note).toMatch(/cannot be selected or searched/);
    expect(res.note).toMatch(/not implemented/);
    expect(bridge.writeBinaryFile).toHaveBeenCalledWith('D:\\proj/docs/slides/talk.pdf', expect.any(String), 'D:\\proj', false, false);
    expect(canvas.open).toHaveBeenCalledWith('talk', { page: 'index.html' });
  });

  it('fails cleanly and restores the canvas when picture capture returns no data', async () => {
    const { run } = setup();
    const res = await run(
      { action: 'export_pdf', project: 'talk' },
      base,
      fakeDriver({
        print: async () => Promise.reject(new Error('not implemented')),
        screenshot: async () => ({}),
      })
    );
    expect(res.error).toMatch(/Could not capture the slides/);
    expect(bridge.writeBinaryFile).not.toHaveBeenCalled();
    expect(canvas.open).toHaveBeenCalledWith('talk', { page: 'index.html' });
  });

  it('checks the project, page and path before doing anything', async () => {
    const { run } = setup();
    expect((await run({ action: 'export_pdf' })).error).toMatch(/needs project/);
    expect((await run({ action: 'export_pdf', project: 'talk', page: 'css/site.css' })).error).toMatch(/HTML file/);
    expect((await run({ action: 'export_pdf', project: 'talk', path: 'docs/talk.pptx' })).error).toMatch(/\.pdf/);
    expect(bridge.designPreviewUrl).not.toHaveBeenCalled();
    expect(bridge.writeBinaryFile).not.toHaveBeenCalled();
  });

  it('follows the edit rules: deny blocks, Supervised asks first', async () => {
    const deny = { id: 'd', action: 'deny' as const, tool: 'edit' as const, pattern: 'docs/*' };
    expect(await setup('once', [deny]).run({ action: 'export_pdf', project: 'talk', path: 'docs/talk.pdf' })).toMatchObject({
      error: expect.stringMatching(/Blocked/),
    });
    const supervised = setup('reject');
    expect(await supervised.run({ action: 'export_pdf', project: 'talk', path: 'talk.pdf' }, { ...base, autoPilot: false })).toMatchObject({
      error: expect.stringMatching(/rejected/),
    });
    expect(supervised.approvals[0].suggestedRule).toEqual({ tool: 'edit', pattern: 'talk.pdf' });
    expect(bridge.writeBinaryFile).not.toHaveBeenCalled();
  });

  it('is blocked in Plan mode, which only lets read-only design actions through', () => {
    expect(blockedInPlanMode('design', { action: 'export_pdf', project: 'talk' })).toBe(true);
    expect(blockedInPlanMode('design', { action: 'open', project: 'talk', slides: true })).toBe(false);
  });

  it('create {slides: true} also returns the slide format', async () => {
    const { run } = setup();
    expect((await run({ action: 'create', title: 'Talk', slides: true })).slide_guidelines).toMatch(/section class="slide"/);
    expect((await run({ action: 'create', title: 'Site' })).slide_guidelines).toBeUndefined();
  });
});
