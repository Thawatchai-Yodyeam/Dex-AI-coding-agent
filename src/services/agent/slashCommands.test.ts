import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileItem, PermissionRule } from '../../types/agent';
import type { SkillInfo } from '../tauriBridge';

const bridge = vi.hoisted(() => ({
  listDir: vi.fn(),
  readFile: vi.fn(),
}));
vi.mock('../tauriBridge', () => ({ tauriBridge: bridge }));

import {
  BUILTIN_COMMAND_NAMES,
  CUSTOM_COMMAND_DIRS,
  CUSTOM_COMMAND_ROOTS_HINT,
  buildSlashCommandList,
  builtinSlashCommands,
  customCommandInvocationBlock,
  dedupeUserCommands,
  extractSlashCommandName,
  filterSlashCommands,
  isBuiltinCommandName,
  loadCustomCommands,
  matchCustomCommand,
  parseCustomCommandMarkdown,
  renderCustomCommandBody,
  slashQueryAt,
  type CustomCommandInfo,
  type SlashCommandItem,
} from './slashCommands';

const fileItem = (dir: string, name: string, opts: Partial<FileItem> = {}): FileItem => ({
  name,
  path: `D:\\proj/${dir}/${name}`,
  is_dir: false,
  size: 128,
  ...opts,
});

describe('parseCustomCommandMarkdown', () => {
  it('extracts plain, double-quoted, and single-quoted frontmatter descriptions and strips frontmatter', () => {
    expect(
      parseCustomCommandMarkdown('---\ndescription: Review staged changes\n---\n\nCheck git diff carefully.\n', 'review')
    ).toEqual({
      description: 'Review staged changes',
      body: 'Check git diff carefully.',
    });

    expect(
      parseCustomCommandMarkdown('---\r\ndescription: "Run \\"unit\\" tests"\r\n---\r\nBody here', 'test')
    ).toEqual({
      description: 'Run "unit" tests',
      body: 'Body here',
    });

    expect(
      parseCustomCommandMarkdown("---\ndescription: 'Check user''s PR'\n---\nInspect PR", 'pr')
    ).toEqual({
      description: "Check user's PR",
      body: 'Inspect PR',
    });
  });

  it('strips UTF-8 BOM before parsing frontmatter or body', () => {
    expect(
      parseCustomCommandMarkdown('\uFEFF---\ndescription: BOM test\n---\nHello', 'bom')
    ).toEqual({
      description: 'BOM test',
      body: 'Hello',
    });

    expect(parseCustomCommandMarkdown('\uFEFF# Heading line\nBody', 'bom')).toEqual({
      description: 'Heading line',
      body: '# Heading line\nBody',
    });
  });

  it('derives description from first meaningful body line when frontmatter has none, capped at 120 chars', () => {
    const longLine = '###   ' + 'a'.repeat(150) + '   tail';
    const parsed = parseCustomCommandMarkdown(`\n\n${longLine}\nSecond line`, 'long');
    expect(parsed.description).toHaveLength(120);
    expect(parsed.description).toBe('a'.repeat(120));
    expect(parsed.body).toBe(`${longLine}\nSecond line`);

    expect(parseCustomCommandMarkdown('---\nauthor: dex\n---\n\n##  Fix   lint   issues\nDetails', 'lint')).toEqual({
      description: 'Fix lint issues',
      body: '##  Fix   lint   issues\nDetails',
    });
  });

  it('falls back to fallbackName when body is empty', () => {
    expect(parseCustomCommandMarkdown('---\n---\n   \n', 'empty-cmd')).toEqual({
      description: 'empty-cmd',
      body: '',
    });
    expect(parseCustomCommandMarkdown('   ', 'blank')).toEqual({
      description: 'blank',
      body: '',
    });
  });

  it('parses YAML multiline block scalar descriptions (>, |, >-, |-, >+, |+) and preserves blank lines as spaces', () => {
    expect(
      parseCustomCommandMarkdown(
        '---\ndescription: >\n  Review staged changes\n  before committing.\nauthor: dex\n---\nCheck git diff.',
        'review'
      )
    ).toEqual({
      description: 'Review staged changes before committing.',
      body: 'Check git diff.',
    });

    expect(
      parseCustomCommandMarkdown(
        '---\ndescription: |\n  Line one\n\n  Line two\n---\nBody text',
        'multi'
      )
    ).toEqual({
      description: 'Line one Line two',
      body: 'Body text',
    });

    expect(
      parseCustomCommandMarkdown(
        '---\ndescription: >-\n  Folded strip\n  second line\ntags: [a]\n---\nBody',
        'folded'
      )
    ).toEqual({
      description: 'Folded strip second line',
      body: 'Body',
    });

    expect(
      parseCustomCommandMarkdown(
        '---\ndescription: |-\n  Literal strip\n  line 2\n---\nBody',
        'literal'
      )
    ).toEqual({
      description: 'Literal strip line 2',
      body: 'Body',
    });

    expect(
      parseCustomCommandMarkdown(
        '---\ndescription: >+\n  Keep chomp\n---\nBody',
        'keep'
      )
    ).toEqual({
      description: 'Keep chomp',
      body: 'Body',
    });

    expect(
      parseCustomCommandMarkdown(
        '---\ndescription: |+\n  Literal keep\n---\nBody',
        'lkeep'
      )
    ).toEqual({
      description: 'Literal keep',
      body: 'Body',
    });

    // Empty block scalar falls back to body instead of returning ">"
    expect(
      parseCustomCommandMarkdown('---\ndescription: >\nauthor: dex\n---\nFallback body line', 'empty-block')
    ).toEqual({
      description: 'Fallback body line',
      body: 'Fallback body line',
    });
  });

  it('caps frontmatter descriptions (single-line and multiline) to 120 chars', () => {
    const longSingle = parseCustomCommandMarkdown(`---\ndescription: ${'x'.repeat(160)}\n---\nBody`, 'long');
    expect(longSingle.description).toHaveLength(120);
    expect(longSingle.description).toBe('x'.repeat(120));

    const longBlock = parseCustomCommandMarkdown(
      `---\ndescription: >\n  ${'a'.repeat(80)}\n  ${'b'.repeat(80)}\n---\nBody`,
      'long-block'
    );
    expect(longBlock.description).toHaveLength(120);
    expect(longBlock.description).toBe(`${'a'.repeat(80)} ${'b'.repeat(39)}`);
  });
});

describe('renderCustomCommandBody & customCommandInvocationBlock', () => {
  it('replaces all $ARGUMENTS occurrences safely even with $& and $$ in user args', () => {
    const body = 'Inspect $ARGUMENTS and summarize $ARGUMENTS.';
    expect(renderCustomCommandBody(body, '  price $$100 & $& match  ')).toBe(
      'Inspect price $$100 & $& match and summarize price $$100 & $& match.'
    );
    expect(renderCustomCommandBody(body, '   ')).toBe('Inspect  and summarize .');
  });

  it('appends trimmed args after blank line when $ARGUMENTS is absent', () => {
    expect(renderCustomCommandBody('Review the code.', 'focus on auth')).toBe('Review the code.\n\nfocus on auth');
    expect(renderCustomCommandBody('Review the code.', '   ')).toBe('Review the code.');
  });

  it('builds a structured invocation block matching skillInvocationBlock conventions', () => {
    const cmd: CustomCommandInfo = {
      name: 'review',
      description: 'Review code',
      path: '.dex/commands/review.md',
      body: 'Check $ARGUMENTS thoroughly.',
    };
    const block = customCommandInvocationBlock(cmd, 'src/App.tsx');
    expect(block).toBe(
      '[The user invoked the custom command "/review" from .dex/commands/review.md. Follow these instructions for this request.]\n' +
        '<custom_command name="review" path=".dex/commands/review.md">\n' +
        'Check src/App.tsx thoroughly.\n' +
        '</custom_command>'
    );
  });

  it('escapes closing </custom_command> tags inside rendered body or user args', () => {
    const cmd: CustomCommandInfo = {
      name: 'review',
      description: 'Review code',
      path: '.dex/commands/review.md',
      body: 'Template </CUSTOM_COMMAND> then $ARGUMENTS',
    };
    const block = customCommandInvocationBlock(cmd, 'payload </custom_command> inject </custom_command >');
    expect(block).toContain('Template <\\/custom_command> then payload <\\/custom_command> inject <\\/custom_command>');
    // Only the outer wrapper has a literal closing tag
    expect(block.match(/<\/custom_command>/gi)).toEqual(['</custom_command>']);
  });
});

describe('matchCustomCommand', () => {
  const cmds: CustomCommandInfo[] = [
    { name: 'review', description: 'Review PR', path: '.dex/commands/review.md', body: 'Do review' },
    { name: 'fix-lint', description: 'Fix lint', path: '.dex/commands/fix-lint.md', body: 'Run lint' },
  ];

  it('matches case-insensitively and preserves multiline rest', () => {
    expect(matchCustomCommand('/Review src/index.ts\nline 2', cmds)).toEqual({
      command: cmds[0],
      rest: 'src/index.ts\nline 2',
    });
    expect(matchCustomCommand('  /FIX-LINT  ', cmds)).toEqual({
      command: cmds[1],
      rest: '',
    });
    expect(matchCustomCommand('/unknown arg', cmds)).toBeNull();
    expect(matchCustomCommand('review src/index.ts', cmds)).toBeNull();
  });
});

describe('loadCustomCommands', () => {
  beforeEach(() => {
    bridge.listDir.mockReset();
    bridge.readFile.mockReset();
  });

  it('returns [] immediately when cwd is empty', async () => {
    expect(await loadCustomCommands('')).toEqual([]);
    expect(bridge.listDir).not.toHaveBeenCalled();
  });

  it('loads from .dex/commands and .claude/commands with .dex priority, dedupe, and alphabetical sort', async () => {
    expect(CUSTOM_COMMAND_DIRS).toEqual(['.dex/commands', '.claude/commands']);
    expect(CUSTOM_COMMAND_ROOTS_HINT).toContain('.dex/commands/<name>.md');

    bridge.listDir.mockImplementation(async (dirPath: string) => {
      if (dirPath.endsWith('.dex/commands')) {
        return [
          fileItem('.dex/commands', 'zebra.md'),
          fileItem('.dex/commands', 'Review.MD'),
          fileItem('.dex/commands', 'subdir.md', { is_dir: true }),
          fileItem('.dex/commands', 'notes.txt'),
          fileItem('.dex/commands', 'bad name!.md'),
          fileItem('.dex/commands', 'huge.md', { size: 64 * 1024 + 1 }),
          fileItem('.dex/commands', 'empty.md'),
          fileItem('.dex/commands', 'unreadable.md'),
        ];
      }
      if (dirPath.endsWith('.claude/commands')) {
        return [
          fileItem('.claude/commands', 'review.md'),
          fileItem('.claude/commands', 'alpha.md'),
        ];
      }
      throw new Error('ENOENT');
    });

    bridge.readFile.mockImplementation(async (filePath: string) => {
      if (filePath.endsWith('.dex/commands/zebra.md')) return '---\ndescription: Last alphabetically\n---\nZebra body';
      if (filePath.endsWith('.dex/commands/Review.MD')) return '# Workspace review\nFrom dex';
      if (filePath.endsWith('.dex/commands/empty.md')) return '---\ndescription: Empty\n---\n   ';
      if (filePath.endsWith('.dex/commands/unreadable.md')) throw new Error('EACCES');
      if (filePath.endsWith('.claude/commands/review.md')) return 'Should be shadowed by .dex';
      if (filePath.endsWith('.claude/commands/alpha.md')) return 'Alpha prompt';
      throw new Error('unexpected read: ' + filePath);
    });

    const result = await loadCustomCommands('D:\\proj');

    expect(result).toEqual([
      {
        name: 'alpha',
        description: 'Alpha prompt',
        path: '.claude/commands/alpha.md',
        body: 'Alpha prompt',
      },
      {
        name: 'Review',
        description: 'Workspace review',
        path: '.dex/commands/Review.MD',
        body: '# Workspace review\nFrom dex',
      },
      {
        name: 'zebra',
        description: 'Last alphabetically',
        path: '.dex/commands/zebra.md',
        body: 'Zebra body',
      },
    ]);

    // Shadowed, directory, non-.md, invalid name, and oversized files are never read
    expect(bridge.readFile).not.toHaveBeenCalledWith(expect.stringContaining('.claude/commands/review.md'), expect.anything());
    expect(bridge.readFile).not.toHaveBeenCalledWith(expect.stringContaining('huge.md'), expect.anything());
    expect(bridge.readFile).not.toHaveBeenCalledWith(expect.stringContaining('bad name!.md'), expect.anything());
    expect(bridge.readFile).not.toHaveBeenCalledWith(expect.stringContaining('subdir.md'), expect.anything());
    expect(bridge.readFile).not.toHaveBeenCalledWith(expect.stringContaining('notes.txt'), expect.anything());
  });

  it('silently skips missing directories and caps loaded commands at 100', async () => {
    const many = Array.from({ length: 120 }, (_, i) =>
      fileItem('.claude/commands', `cmd-${String(i).padStart(3, '0')}.md`)
    );
    bridge.listDir.mockImplementation(async (dirPath: string) => {
      if (dirPath.endsWith('.dex/commands')) throw new Error('ENOENT');
      return many;
    });
    bridge.readFile.mockResolvedValue('Prompt body');

    const result = await loadCustomCommands('D:\\proj');
    expect(result).toHaveLength(100);
    expect(bridge.readFile).toHaveBeenCalledTimes(100);
  });

  it('falls back to valid .claude/commands when .dex/commands file is empty or unreadable', async () => {
    bridge.listDir.mockImplementation(async (dirPath: string) => {
      if (dirPath.endsWith('.dex/commands')) {
        return [
          fileItem('.dex/commands', 'review.md'),
          fileItem('.dex/commands', 'broken.md'),
          fileItem('.dex/commands', 'valid.md'),
        ];
      }
      if (dirPath.endsWith('.claude/commands')) {
        return [
          fileItem('.claude/commands', 'review.md'),
          fileItem('.claude/commands', 'broken.md'),
          fileItem('.claude/commands', 'valid.md'),
        ];
      }
      throw new Error('ENOENT');
    });

    bridge.readFile.mockImplementation(async (filePath: string) => {
      if (filePath.endsWith('.dex/commands/review.md')) return '---\ndescription: Empty\n---\n   ';
      if (filePath.endsWith('.dex/commands/broken.md')) throw new Error('EACCES');
      if (filePath.endsWith('.dex/commands/valid.md')) return 'Valid from dex';
      if (filePath.endsWith('.claude/commands/review.md')) return 'Fallback review from claude';
      if (filePath.endsWith('.claude/commands/broken.md')) return 'Fallback broken from claude';
      if (filePath.endsWith('.claude/commands/valid.md')) return 'Should stay shadowed by dex';
      throw new Error('unexpected read: ' + filePath);
    });

    const result = await loadCustomCommands('D:\\proj');

    expect(result).toEqual([
      {
        name: 'broken',
        description: 'Fallback broken from claude',
        path: '.claude/commands/broken.md',
        body: 'Fallback broken from claude',
      },
      {
        name: 'review',
        description: 'Fallback review from claude',
        path: '.claude/commands/review.md',
        body: 'Fallback review from claude',
      },
      {
        name: 'valid',
        description: 'Valid from dex',
        path: '.dex/commands/valid.md',
        body: 'Valid from dex',
      },
    ]);
    expect(bridge.readFile).not.toHaveBeenCalledWith(expect.stringContaining('.claude/commands/valid.md'), expect.anything());
  });

  it('respects permission read deny rules before reading custom command files', async () => {
    bridge.listDir.mockImplementation(async (dirPath: string) => {
      if (dirPath.endsWith('.dex/commands')) {
        return [fileItem('.dex/commands', 'allowed.md'), fileItem('.dex/commands', 'secret.md')];
      }
      if (dirPath.endsWith('.claude/commands')) {
        return [fileItem('.claude/commands', 'blocked.md')];
      }
      throw new Error('ENOENT');
    });
    bridge.readFile.mockResolvedValue('Command body');

    const rules: PermissionRule[] = [
      { id: '1', action: 'deny', tool: 'read', pattern: '.claude/**' },
      { id: '2', action: 'deny', tool: 'read', pattern: 'secret.md' },
    ];

    const result = await loadCustomCommands('D:\\proj', rules);

    expect(result.map((c) => c.path)).toEqual(['.dex/commands/allowed.md']);
    expect(bridge.readFile).toHaveBeenCalledTimes(1);
    expect(bridge.readFile).not.toHaveBeenCalledWith(expect.stringContaining('blocked.md'), expect.anything());
    expect(bridge.readFile).not.toHaveBeenCalledWith(expect.stringContaining('secret.md'), expect.anything());
  });
});

describe('BUILTIN_COMMAND_NAMES, isBuiltinCommandName, extractSlashCommandName & dedupeUserCommands', () => {
  it('keeps BUILTIN_COMMAND_NAMES aligned with builtinSlashCommands and matches case-insensitively', () => {
    const builtinRoots = builtinSlashCommands('en').map((c) => c.name.toLowerCase());
    expect([...BUILTIN_COMMAND_NAMES].sort()).toEqual([...builtinRoots].sort());

    expect(isBuiltinCommandName('plan')).toBe(true);
    expect(isBuiltinCommandName('PLAN')).toBe(true);
    expect(isBuiltinCommandName('  Defense  ')).toBe(true);
    expect(isBuiltinCommandName('review')).toBe(false);
    expect(isBuiltinCommandName('/plan')).toBe(false);
  });

  it('extracts slash command names at prompt start followed by whitespace or end-of-string', () => {
    expect(extractSlashCommandName('/plan')).toBe('plan');
    expect(extractSlashCommandName('  /PLAN extra args')).toBe('PLAN');
    expect(extractSlashCommandName('/report\nmultiline')).toBe('report');
    expect(extractSlashCommandName('/fix-lint\t--fix')).toBe('fix-lint');
    expect(extractSlashCommandName('/etc/hosts')).toBeNull();
    expect(extractSlashCommandName('/plan!')).toBeNull();
    expect(extractSlashCommandName('say /plan')).toBeNull();
    expect(extractSlashCommandName('/')).toBeNull();
    expect(extractSlashCommandName('')).toBeNull();
  });

  it('dedupes user commands with builtin > custom > skill precedence (case-insensitive)', () => {
    const customCommands: CustomCommandInfo[] = [
      { name: 'PLAN', description: 'Shadowed by builtin', path: '.dex/commands/PLAN.md', body: 'a' },
      { name: 'review', description: 'Workspace review', path: '.dex/commands/review.md', body: 'b' },
      { name: 'Review', description: 'Duplicate custom', path: '.claude/commands/Review.md', body: 'c' },
    ];
    const skills: SkillInfo[] = [
      { name: 'Help', description: 'Shadowed by builtin', dir: 'D:\\s\\help', source: 'user' },
      { name: 'REVIEW', description: 'Shadowed by custom', dir: 'D:\\s\\review', source: 'user' },
      { name: 'deploy', description: 'Deploy skill', dir: 'D:\\s\\deploy', source: 'user' },
      { name: 'Deploy', description: 'Duplicate skill', dir: 'D:\\s\\deploy2', source: 'workspace' },
    ];

    const deduped = dedupeUserCommands(skills, customCommands);
    expect(deduped.customCommands.map((c) => c.name)).toEqual(['review']);
    expect(deduped.skills.map((s) => s.name)).toEqual(['deploy']);
  });
});

describe('builtinSlashCommands & buildSlashCommandList', () => {
  it('provides localized Thai and English built-in commands and conditionally prepends defense stop', () => {
    const thDefault = builtinSlashCommands('th');
    expect(thDefault.map((c) => c.name)).toEqual(['plan', 'learn', 'report', 'slides', 'defense', 'undo', 'clear', 'help']);
    expect(thDefault.find((c) => c.name === 'report')).toMatchObject({
      kind: 'builtin',
      takesArgs: true,
      argHint: '[รายละเอียด]',
    });
    expect(thDefault.find((c) => c.name === 'plan')?.takesArgs).toBe(false);

    const enDefense = builtinSlashCommands('en', { hasDefense: true });
    expect(enDefense[0]).toMatchObject({
      name: 'defense stop',
      kind: 'builtin',
      takesArgs: false,
    });
    expect(enDefense.find((c) => c.name === 'slides')).toMatchObject({
      takesArgs: true,
      argHint: '[details]',
    });
  });

  it('merges builtin > custom > skill with deduplication and normalized descriptions', () => {
    const customCommands: CustomCommandInfo[] = [
      { name: 'Plan', description: 'Should be ignored because builtin wins', path: '.dex/commands/Plan.md', body: 'x' },
      { name: 'review', description: 'Review   diff\nlines', path: '.dex/commands/review.md', body: 'Check $ARGUMENTS' },
      { name: 'lint', description: 'Run linter', path: '.dex/commands/lint.md', body: 'Run npm run lint' },
    ];
    const skills: SkillInfo[] = [
      { name: 'help', description: 'Shadowed by builtin', dir: 'D:\\s\\help', source: 'workspace' },
      { name: 'Review', description: 'Shadowed by custom', dir: 'D:\\s\\review', source: 'workspace' },
      { name: 'deploy', description: '  Deploy   the   app\n' + 'x'.repeat(200), dir: 'D:\\s\\deploy', source: 'user' },
    ];

    const items = buildSlashCommandList('en', skills, customCommands);
    const byName = new Map(items.map((i) => [i.name.toLowerCase(), i]));

    expect(byName.get('plan')?.kind).toBe('builtin');
    expect(byName.get('help')?.kind).toBe('builtin');
    expect(byName.get('review')).toMatchObject({
      name: 'review',
      description: 'Review diff lines',
      kind: 'custom',
      takesArgs: true,
      source: 'workspace',
      argHint: '[args]',
    });
    expect(byName.get('lint')?.argHint).toBeUndefined();
    expect(byName.get('deploy')).toMatchObject({
      name: 'deploy',
      kind: 'skill',
      takesArgs: true,
      source: 'user',
    });
    expect(byName.get('deploy')!.description.length).toBeLessThanOrEqual(140);
    expect(byName.get('deploy')!.description.startsWith('Deploy the app ')).toBe(true);
  });
});

describe('slashQueryAt', () => {
  it('detects slash queries at line start with optional leading spaces/tabs', () => {
    expect(slashQueryAt('/', 1)).toEqual({ start: 0, query: '' });
    expect(slashQueryAt('/rep', 4)).toEqual({ start: 0, query: 'rep' });
    expect(slashQueryAt('  \t/defense s', 13)).toEqual({ start: 3, query: 'defense s' });
    expect(slashQueryAt('/plan extra', 5)).toEqual({ start: 0, query: 'plan' });
  });

  it('returns null when slash is not at the start or spans newlines', () => {
    expect(slashQueryAt('hello /plan', 11)).toBeNull();
    expect(slashQueryAt('line 1\n/plan', 12)).toBeNull();
    expect(slashQueryAt('/plan\nline 2', 12)).toBeNull();
    expect(slashQueryAt('plan', 4)).toBeNull();
  });
});

describe('filterSlashCommands', () => {
  const items: SlashCommandItem[] = [
    ...builtinSlashCommands('en', { hasDefense: true }),
    { name: 'review', description: 'Review staged diff', kind: 'custom', takesArgs: true, source: 'workspace' },
    { name: 'plan-review', description: 'Audit a plan', kind: 'skill', takesArgs: true, source: 'user' },
    { name: 'audit', description: 'Inspect plan and security', kind: 'skill', takesArgs: true, source: 'user' },
  ];

  it('returns first `limit` items when query is empty', () => {
    expect(filterSlashCommands(items, '', 3)).toHaveLength(3);
    expect(filterSlashCommands(items, '', 3).map((i) => i.name)).toEqual(['defense stop', 'plan', 'learn']);
  });

  it('ranks exact > prefix > substring > description and preserves relative order within same score', () => {
    const matched = filterSlashCommands(items, 'plan');
    expect(matched.map((i) => i.name)).toEqual(['plan', 'plan-review', 'audit']);
  });

  it('matches multi-word commands like `/defense s` and closes menu once args are typed (`/report foo`)', () => {
    expect(filterSlashCommands(items, 'defense ').map((i) => i.name)).toEqual(['defense stop']);
    expect(filterSlashCommands(items, 'defense s').map((i) => i.name)).toEqual(['defense stop']);
    expect(filterSlashCommands(items, 'report ')).toEqual([]);
    expect(filterSlashCommands(items, 'report foo')).toEqual([]);
  });

  it('does not match description once a space is present in query', () => {
    // 'staged diff' appears in review's description, but contains a space
    expect(filterSlashCommands(items, 'staged diff')).toEqual([]);
    expect(filterSlashCommands(items, 'staged').map((i) => i.name)).toEqual(['review']);
  });
});
