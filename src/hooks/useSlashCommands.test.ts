import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileItem, PermissionRule } from '../types/agent';
import type { SkillInfo } from '../services/tauriBridge';

const bridge = vi.hoisted(() => ({
  listSkills: vi.fn(),
  listDir: vi.fn(),
  readFile: vi.fn(),
}));
vi.mock('../services/tauriBridge', () => ({ tauriBridge: bridge }));

import {
  buildSlashCommandList,
  type CustomCommandInfo,
  type SlashCommandItem,
} from '../services/agent/slashCommands';
import {
  INITIAL_SLASH_MENU_STATE,
  applySlashCommandPick,
  blurSlashMenuState,
  computeSlashMenuView,
  dismissSlashMenuState,
  filterEnabledSkills,
  loadSlashCommandSources,
  nextSlashMenuState,
  resolveSlashKeyAction,
  shouldRefreshSlashWorkspace,
  stepSlashActiveIndex,
} from './useSlashCommands';

const sampleSkills: SkillInfo[] = [
  { name: 'deploy', description: 'Deploy the app', dir: 'D:\\proj/.dex/skills/deploy', source: 'workspace' },
  { name: 'Design-Audit', description: 'Check UI contrast', dir: 'D:\\proj/.dex/skills/design-audit', source: 'user' },
];

const sampleCustom: CustomCommandInfo[] = [
  { name: 'review', description: 'Review staged diff', path: '.dex/commands/review.md', body: 'Review $ARGUMENTS' },
];

describe('filterEnabledSkills', () => {
  it('filters disabled skills case-insensitively matching AgentService.listSkills', () => {
    expect(filterEnabledSkills(sampleSkills)).toEqual(sampleSkills);
    expect(filterEnabledSkills(sampleSkills, [])).toEqual(sampleSkills);
    expect(filterEnabledSkills(sampleSkills, ['design-audit']).map((s) => s.name)).toEqual(['deploy']);
    expect(filterEnabledSkills(sampleSkills, ['DEPLOY', 'Design-Audit'])).toEqual([]);
  });
});

describe('computeSlashMenuView', () => {
  const allItems = buildSlashCommandList('en', sampleSkills, sampleCustom, { hasDefense: true });

  it('returns closed and noMatch=false when inactive', () => {
    expect(computeSlashMenuView(null, allItems)).toEqual({
      items: [],
      open: false,
      noMatch: false,
    });
  });

  it('opens immediately with built-ins + workspace items when query is empty', () => {
    const view = computeSlashMenuView({ start: 0, query: '' }, allItems);
    expect(view.open).toBe(true);
    expect(view.noMatch).toBe(false);
    expect(view.items[0].name).toBe('defense stop');
    expect(view.items.some((i) => i.name === 'review')).toBe(true);
    expect(view.items.some((i) => i.name === 'deploy')).toBe(true);
  });

  it('sets noMatch=true for unknown single-token slash queries and false once arguments with spaces are typed', () => {
    const unknown = computeSlashMenuView({ start: 0, query: 'nonexistent' }, allItems);
    expect(unknown).toEqual({ items: [], open: false, noMatch: true });

    // Typing arguments after a valid command must NOT show "no match"
    const withArgs = computeSlashMenuView({ start: 0, query: 'report CS362' }, allItems);
    expect(withArgs).toEqual({ items: [], open: false, noMatch: false });

    // Multi-word command match still opens while typing `/defense s`
    const multiWord = computeSlashMenuView({ start: 0, query: 'defense s' }, allItems);
    expect(multiWord.open).toBe(true);
    expect(multiWord.noMatch).toBe(false);
    expect(multiWord.items.map((i) => i.name)).toEqual(['defense stop']);
  });
});

describe('applySlashCommandPick & pickedSuppress lifecycle', () => {
  const planItem: SlashCommandItem = {
    name: 'plan',
    description: 'Toggle Plan mode',
    kind: 'builtin',
    takesArgs: false,
  };
  const reportItem: SlashCommandItem = {
    name: 'report',
    description: 'Write report',
    kind: 'builtin',
    takesArgs: true,
    argHint: '[details]',
  };
  const defenseItem: SlashCommandItem = {
    name: 'defense',
    description: 'Start defense rehearsal',
    kind: 'builtin',
    takesArgs: true,
  };

  it('replaces token without trailing space for takesArgs:false and suppresses immediate reopen on onSelect', () => {
    const picked = applySlashCommandPick('/pl', 0, 3, planItem);
    expect(picked.nextValue).toBe('/plan');
    expect(picked.nextCaret).toBe(5);
    expect(picked.nextState.active).toBeNull();
    expect(picked.nextState.pickedSuppress).toEqual({ start: 0, query: 'plan' });

    // Immediate onSelect after setSelectionRange('/plan', 5) must NOT reopen the menu
    const afterSelect = nextSlashMenuState(picked.nextState, '/plan', 5);
    expect(afterSelect.active).toBeNull();
    expect(afterSelect.pickedSuppress).toEqual({ start: 0, query: 'plan' });

    // Backspacing to '/pla' clears suppression and reopens the menu cleanly
    const afterBackspace = nextSlashMenuState(afterSelect, '/pla', 4);
    expect(afterBackspace.active).toEqual({ start: 0, query: 'pla' });
    expect(afterBackspace.pickedSuppress).toBeNull();
  });

  it('preserves leading whitespace and trailing text when picking a no-arg command', () => {
    const picked = applySlashCommandPick('  /pl later', 2, 5, planItem);
    expect(picked.nextValue).toBe('  /plan later');
    expect(picked.nextCaret).toBe(7);

    // onSelect at caret 7 still sees query 'plan' at start 2 -> stays suppressed
    expect(nextSlashMenuState(picked.nextState, '  /plan later', 7).active).toBeNull();
  });

  it('inserts trailing space for takesArgs:true unless one already follows, advancing caret past the space', () => {
    const noSpaceAfter = applySlashCommandPick('/rep', 0, 4, reportItem);
    expect(noSpaceAfter.nextValue).toBe('/report ');
    expect(noSpaceAfter.nextCaret).toBe(8);

    // Already has a space after caret -> do not double-insert space, move caret past existing space
    const spaceAfter = applySlashCommandPick('/rep CS362', 0, 4, reportItem);
    expect(spaceAfter.nextValue).toBe('/report CS362');
    expect(spaceAfter.nextCaret).toBe(8);
  });

  it('keeps menu closed right after picking /defense even when defense stop exists, and reopens on backspace', () => {
    const picked = applySlashCommandPick('/def', 0, 4, defenseItem);
    expect(picked.nextValue).toBe('/defense ');
    expect(picked.nextCaret).toBe(9);

    const afterSelect = nextSlashMenuState(picked.nextState, '/defense ', 9);
    expect(afterSelect.active).toBeNull();

    // Typing 's' changes query to 'defense s' -> unsuppresses so 'defense stop' can match
    const typingStop = nextSlashMenuState(afterSelect, '/defense s', 10);
    expect(typingStop.active).toEqual({ start: 0, query: 'defense s' });

    // Backspacing to '/defense' also unsuppresses and reopens
    const afterBackspace = nextSlashMenuState(afterSelect, '/defense', 8);
    expect(afterBackspace.active).toEqual({ start: 0, query: 'defense' });
  });

  it('clears pickedSuppress when text is cleared or no longer a slash query', () => {
    const picked = applySlashCommandPick('/pl', 0, 3, planItem);
    const cleared = nextSlashMenuState(picked.nextState, '', 0);
    expect(cleared).toEqual(INITIAL_SLASH_MENU_STATE);

    const reopened = nextSlashMenuState(cleared, '/plan', 5);
    expect(reopened.active).toEqual({ start: 0, query: 'plan' });
  });

  it('replaces mid-token carets and non-collapsed selection ranges without leaving stale tail characters', () => {
    // Collapsed caret mid-token: /pl|an -> /plan
    const midToken = applySlashCommandPick('/plan', 0, 3, planItem, 3);
    expect(midToken.nextValue).toBe('/plan');
    expect(midToken.nextCaret).toBe(5);

    // Mid-token with trailing arguments preserved: /pl|an extra -> /plan extra
    const midTokenArgs = applySlashCommandPick('/plan extra', 0, 3, planItem, 3);
    expect(midTokenArgs.nextValue).toBe('/plan extra');
    expect(midTokenArgs.nextCaret).toBe(5);

    // Mid-token on takesArgs:true preserves trailing space + args and advances past space
    const midReport = applySlashCommandPick('/report CS362', 0, 4, reportItem, 4);
    expect(midReport.nextValue).toBe('/report CS362');
    expect(midReport.nextCaret).toBe(8);

    // Non-collapsed selection inside token: /p[la]n -> /plan
    const selectionRange = applySlashCommandPick('/plan', 0, 2, planItem, 4);
    expect(selectionRange.nextValue).toBe('/plan');
    expect(selectionRange.nextCaret).toBe(5);

    // Non-collapsed selection inside token with trailing arguments: /p[la]n extra -> /plan extra
    const selectionRangeArgs = applySlashCommandPick('/plan extra', 0, 2, planItem, 4);
    expect(selectionRangeArgs.nextValue).toBe('/plan extra');
    expect(selectionRangeArgs.nextCaret).toBe(5);

    // Non-collapsed selection ending on whitespace before an argument must not consume the argument
    const selectionThroughSpace = applySlashCommandPick('/plan extra', 0, 2, reportItem, 6);
    expect(selectionThroughSpace.nextValue).toBe('/report extra');
    expect(selectionThroughSpace.nextCaret).toBe(8);

    // Caret immediately after `/` replaces the existing command token cleanly: /|plan extra -> /report extra
    const afterSlash = applySlashCommandPick('/plan extra', 0, 1, reportItem, 1);
    expect(afterSlash.nextValue).toBe('/report extra');
    expect(afterSlash.nextCaret).toBe(8);

    // Hyphenated command token mid-word: /fix-li|nt src/ -> /fix-lint src/
    const fixLintItem: SlashCommandItem = {
      name: 'fix-lint',
      description: 'Fix lint issues',
      kind: 'custom',
      takesArgs: true,
    };
    const midHyphen = applySlashCommandPick('/fix-lint src/', 0, 7, fixLintItem, 7);
    expect(midHyphen.nextValue).toBe('/fix-lint src/');
    expect(midHyphen.nextCaret).toBe(10);
  });
});

describe('blurSlashMenuState', () => {
  const planItem: SlashCommandItem = {
    name: 'plan',
    description: 'Toggle Plan mode',
    kind: 'builtin',
    takesArgs: false,
  };

  it('clears active popover while preserving pickedSuppress so clicking back does not reopen menu', () => {
    const picked = applySlashCommandPick('/pl', 0, 3, planItem);
    const afterBlur = blurSlashMenuState(picked.nextState);
    expect(afterBlur).toEqual({
      active: null,
      dismissedAt: null,
      pickedSuppress: { start: 0, query: 'plan' },
    });

    // Clicking back into `/plan` (onSelect at caret 5) keeps menu suppressed so Enter submits `/plan`
    const afterRefocus = nextSlashMenuState(afterBlur, '/plan', 5);
    expect(afterRefocus.active).toBeNull();
    expect(afterRefocus.pickedSuppress).toEqual({ start: 0, query: 'plan' });
  });

  it('closes an open menu on blur and preserves dismissedAt when already dismissed', () => {
    const opened = nextSlashMenuState(INITIAL_SLASH_MENU_STATE, '/pl', 3);
    expect(blurSlashMenuState(opened)).toEqual({
      active: null,
      dismissedAt: null,
      pickedSuppress: null,
    });

    const dismissed = dismissSlashMenuState(opened);
    const afterBlur = blurSlashMenuState(dismissed);
    expect(afterBlur).toEqual({
      active: null,
      dismissedAt: 0,
      pickedSuppress: null,
    });
    expect(nextSlashMenuState(afterBlur, '/pl', 3).active).toBeNull();
  });
});

describe('resolveSlashKeyAction (Escape fallthrough & keyboard gating)', () => {
  const allItems = buildSlashCommandList('en', sampleSkills, sampleCustom);
  const key = (k: string, opts: { shiftKey?: boolean; isComposing?: boolean } = {}) => ({
    key: k,
    shiftKey: opts.shiftKey ?? false,
    isComposing: opts.isComposing ?? false,
  });

  it('returns null for Escape when slash menu is hidden (open=false, noMatch=false) such as `/review @App`', () => {
    const state = nextSlashMenuState(INITIAL_SLASH_MENU_STATE, '/review @App', 12);
    expect(state.active).toEqual({ start: 0, query: 'review @App' });

    const view = computeSlashMenuView(state.active, allItems);
    expect(view).toEqual({ items: [], open: false, noMatch: false });

    // Must fall through so `@file` mention menu closes on first Escape and dismissedAt is untouched
    expect(
      resolveSlashKeyAction(key('Escape'), {
        hasActive: state.active !== null,
        open: view.open,
        noMatch: view.noMatch,
      })
    ).toBeNull();
    expect(resolveSlashKeyAction(key('Enter'), { hasActive: true, open: false, noMatch: false })).toBeNull();
    expect(resolveSlashKeyAction(key('ArrowDown'), { hasActive: true, open: false, noMatch: false })).toBeNull();
    expect(resolveSlashKeyAction(key('Tab'), { hasActive: true, open: false, noMatch: false })).toBeNull();
  });

  it('handles Escape (and only Escape) when noMatch popover is visible', () => {
    const view = computeSlashMenuView({ start: 0, query: 'nonexistent' }, allItems);
    expect(view).toEqual({ items: [], open: false, noMatch: true });

    expect(resolveSlashKeyAction(key('Escape'), { hasActive: true, open: false, noMatch: true })).toEqual({
      type: 'dismiss',
    });
    expect(resolveSlashKeyAction(key('Enter'), { hasActive: true, open: false, noMatch: true })).toBeNull();
    expect(resolveSlashKeyAction(key('Tab'), { hasActive: true, open: false, noMatch: true })).toBeNull();
    expect(resolveSlashKeyAction(key('ArrowDown'), { hasActive: true, open: false, noMatch: true })).toBeNull();
  });

  it('handles navigation, pick, and dismiss when open, and ignores Shift+Enter, IME composing, or inactive ref', () => {
    expect(resolveSlashKeyAction(key('Escape'), { hasActive: true, open: true, noMatch: false })).toEqual({
      type: 'dismiss',
    });
    expect(resolveSlashKeyAction(key('ArrowDown'), { hasActive: true, open: true, noMatch: false })).toEqual({
      type: 'move',
      delta: 1,
    });
    expect(resolveSlashKeyAction(key('ArrowUp'), { hasActive: true, open: true, noMatch: false })).toEqual({
      type: 'move',
      delta: -1,
    });
    expect(resolveSlashKeyAction(key('Enter'), { hasActive: true, open: true, noMatch: false })).toEqual({
      type: 'pick',
    });
    expect(resolveSlashKeyAction(key('Tab'), { hasActive: true, open: true, noMatch: false })).toEqual({
      type: 'pick',
    });
    expect(resolveSlashKeyAction(key('Enter', { shiftKey: true }), { hasActive: true, open: true, noMatch: false })).toBeNull();
    expect(resolveSlashKeyAction(key('Enter', { isComposing: true }), { hasActive: true, open: true, noMatch: false })).toBeNull();
    expect(resolveSlashKeyAction(key('Escape', { isComposing: true }), { hasActive: true, open: true, noMatch: false })).toBeNull();
    // Synchronous second keydown in same tick after Escape/pick (ref already null while React open is still true)
    expect(resolveSlashKeyAction(key('Escape'), { hasActive: false, open: true, noMatch: false })).toBeNull();
    expect(resolveSlashKeyAction(key('Enter'), { hasActive: false, open: true, noMatch: false })).toBeNull();
  });
});

describe('shouldRefreshSlashWorkspace', () => {
  it('returns true only when transitioning inactive -> active without a space in query (works even when cwd is empty)', () => {
    const openedRoot = nextSlashMenuState(INITIAL_SLASH_MENU_STATE, '/', 1);
    expect(shouldRefreshSlashWorkspace(INITIAL_SLASH_MENU_STATE, openedRoot)).toBe(true);

    // Continuing to type while already active must not trigger redundant refreshes
    const typedMore = nextSlashMenuState(openedRoot, '/rev', 4);
    expect(shouldRefreshSlashWorkspace(openedRoot, typedMore)).toBe(false);

    // Typing an argument after picking `/review ` transitions inactive -> active with a space -> must NOT refresh
    const reviewItem: SlashCommandItem = {
      name: 'review',
      description: 'Review diff',
      kind: 'custom',
      takesArgs: true,
    };
    const picked = applySlashCommandPick('/rev', 0, 4, reviewItem);
    const typingArg = nextSlashMenuState(picked.nextState, '/review a', 9);
    expect(typingArg.active).toEqual({ start: 0, query: 'review a' });
    expect(shouldRefreshSlashWorkspace(picked.nextState, typingArg)).toBe(false);

    // Backspacing `/review ` -> `/review` has no space -> refreshes cleanly
    const backspaced = nextSlashMenuState(picked.nextState, '/review', 7);
    expect(shouldRefreshSlashWorkspace(picked.nextState, backspaced)).toBe(true);

    // Closing menu never refreshes
    expect(shouldRefreshSlashWorkspace(openedRoot, INITIAL_SLASH_MENU_STATE)).toBe(false);
  });
});

describe('loadSlashCommandSources', () => {
  beforeEach(() => {
    bridge.listSkills.mockReset();
    bridge.listDir.mockReset();
    bridge.readFile.mockReset();
  });

  it('loads user skills even when cwd is empty while skipping workspace custom commands', async () => {
    const userSkill: SkillInfo = {
      name: 'personal-helper',
      description: 'Global user skill',
      dir: 'C:\\Users\\test\\.dex\\skills\\personal-helper',
      source: 'user',
    };
    bridge.listSkills.mockResolvedValue([userSkill]);

    const result = await loadSlashCommandSources('');

    expect(bridge.listSkills).toHaveBeenCalledWith('');
    expect(bridge.listDir).not.toHaveBeenCalled();
    expect(result).toEqual({
      skills: [userSkill],
      customCommands: [],
    });
  });

  it('forwards permissionRules to loadCustomCommands when workspace cwd is set', async () => {
    const fileItem = (dir: string, name: string): FileItem => ({
      name,
      path: `D:\\proj/${dir}/${name}`,
      is_dir: false,
      size: 64,
    });
    bridge.listSkills.mockResolvedValue(sampleSkills);
    bridge.listDir.mockImplementation(async (dirPath: string) => {
      if (dirPath.endsWith('.dex/commands')) return [fileItem('.dex/commands', 'review.md')];
      if (dirPath.endsWith('.claude/commands')) return [fileItem('.claude/commands', 'blocked.md')];
      throw new Error('ENOENT');
    });
    bridge.readFile.mockResolvedValue('---\ndescription: Review diff\n---\nInspect changes');

    const rules: PermissionRule[] = [
      { id: 'deny-claude', action: 'deny', tool: 'read', pattern: '.claude/**' },
    ];

    const result = await loadSlashCommandSources('D:\\proj', rules);

    expect(bridge.listSkills).toHaveBeenCalledWith('D:\\proj');
    expect(result.skills).toEqual(sampleSkills);
    expect(result.customCommands.map((c) => c.path)).toEqual(['.dex/commands/review.md']);
    expect(bridge.readFile).not.toHaveBeenCalledWith(expect.stringContaining('blocked.md'), expect.anything());
  });
});

describe('dismissSlashMenuState (Escape)', () => {
  it('dismisses for the same slash position until slash query becomes null', () => {
    const opened = nextSlashMenuState(INITIAL_SLASH_MENU_STATE, '/pl', 3);
    expect(opened.active).toEqual({ start: 0, query: 'pl' });

    const dismissed = dismissSlashMenuState(opened);
    expect(dismissed).toEqual({ active: null, dismissedAt: 0, pickedSuppress: null });

    // Continuing to type at the same `/` keeps menu dismissed
    const stillDismissed = nextSlashMenuState(dismissed, '/plan', 5);
    expect(stillDismissed.active).toBeNull();
    expect(stillDismissed.dismissedAt).toBe(0);

    // Clearing the slash resets dismissedAt
    const cleared = nextSlashMenuState(stillDismissed, '', 0);
    expect(cleared).toEqual(INITIAL_SLASH_MENU_STATE);

    // Typing `/` again reopens the menu
    const reopened = nextSlashMenuState(cleared, '/', 1);
    expect(reopened.active).toEqual({ start: 0, query: '' });
  });
});

describe('stepSlashActiveIndex', () => {
  it('wraps around cleanly in both directions and handles out-of-range / empty lengths', () => {
    expect(stepSlashActiveIndex(0, 1, 3)).toBe(1);
    expect(stepSlashActiveIndex(2, 1, 3)).toBe(0);
    expect(stepSlashActiveIndex(0, -1, 3)).toBe(2);
    expect(stepSlashActiveIndex(5, 1, 3)).toBe(0);
    expect(stepSlashActiveIndex(5, -1, 3)).toBe(1);
    expect(stepSlashActiveIndex(0, 1, 0)).toBe(0);
  });
});
