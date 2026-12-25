import { tauriBridge, type SkillInfo } from '../tauriBridge';
import type { PermissionRule } from '../../types/agent';
import type { AppLanguage } from '../../utils/i18n';
import { evaluateRules } from './permissions';
import { resolveWorkspacePath } from './tools';

/**
 * Slash commands ในช่องแชท:
 * - builtin: คำสั่งในตัวของ Dex (/plan, /learn, /report, /slides, /defense, /undo, /clear, /help)
 * - custom: ไฟล์ .md ใน `.dex/commands/` หรือ `.claude/commands/` ของ workspace
 * - skill: โฟลเดอร์ skill ที่โหลดผ่าน tauriBridge.listSkills
 */

export type SlashCommandKind = 'builtin' | 'custom' | 'skill';

export interface SlashCommandItem {
  /** Command name without leading slash, e.g. 'plan', 'report', 'defense stop', 'review' */
  name: string;
  /** Short localized description shown in the autocomplete menu */
  description: string;
  kind: SlashCommandKind;
  /** Optional argument hint shown beside the command, e.g. '[details]' or '[รายละเอียด]' */
  argHint?: string;
  /** True if picking this command should insert a trailing space for typing arguments */
  takesArgs?: boolean;
  /** Where a custom command or skill comes from */
  source?: 'workspace' | 'user';
}

export interface CustomCommandInfo {
  /** Command name derived from filename (without .md), e.g. 'review' */
  name: string;
  /** Short description from frontmatter `description:` or first meaningful line */
  description: string;
  /** Workspace-relative path using forward slashes, e.g. '.dex/commands/review.md' */
  path: string;
  /** Prompt template body with YAML frontmatter stripped */
  body: string;
}

export const CUSTOM_COMMAND_DIRS = ['.dex/commands', '.claude/commands'] as const;
export const CUSTOM_COMMAND_ROOTS_HINT = '.dex/commands/<name>.md (workspace), .claude/commands/<name>.md';

/** ชื่อรากของคำสั่งในตัวทั้งหมด (ตัวพิมพ์เล็ก) — แหล่งข้อมูลกลางสำหรับ autocomplete, /help และ dispatch */
export const BUILTIN_COMMAND_NAMES: ReadonlySet<string> = new Set([
  'plan',
  'learn',
  'report',
  'slides',
  'defense',
  'undo',
  'clear',
  'help',
]);

export function isBuiltinCommandName(name: string): boolean {
  return BUILTIN_COMMAND_NAMES.has(name.trim().toLowerCase());
}

const SLASH_COMMAND_NAME_RE = /^\/([\w-]+)(?:\s|$)/;
const SLASH_COMMAND_WITH_ARGS_RE = /^\/([\w-]+)(?:\s+([\s\S]*))?$/;

/** แยกชื่อคำสั่งหลัง `/` ต้นข้อความ (เช่น `/plan foo` → `'plan'`) หรือ null ถ้าไม่ใช่รูปคำสั่ง slash */
export function extractSlashCommandName(prompt: string): string | null {
  const match = SLASH_COMMAND_NAME_RE.exec(prompt.trim());
  return match ? match[1] : null;
}

const MAX_CUSTOM_COMMAND_BYTES = 64 * 1024;
const MAX_CUSTOM_COMMANDS = 100;
const MAX_CUSTOM_DESC_CHARS = 120;
const MAX_SKILL_DESC_CHARS = 140;
const VALID_COMMAND_NAME = /^[\w-]+$/;
const YAML_BLOCK_SCALAR_RE = /^[>|][-+]?(?:[ \t]+#.*)?$/;

function unquoteYamlString(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\(["\\])/g, '$1')
      .trim();
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed
      .slice(1, -1)
      .replace(/''/g, "'")
      .trim();
  }
  return trimmed;
}

function extractFrontmatterDescription(frontmatter: string): string {
  const lines = frontmatter.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const match = /^description[ \t]*:[ \t]*(.*)$/i.exec(lines[i]);
    if (!match) continue;

    const rawValue = match[1].trim();
    if (rawValue === '' || YAML_BLOCK_SCALAR_RE.test(rawValue)) {
      const parts: string[] = [];
      for (let j = i + 1; j < lines.length; j++) {
        const next = lines[j];
        const trimmed = next.trim();
        if (trimmed === '') continue;
        if (next.startsWith(' ') || next.startsWith('\t')) {
          parts.push(trimmed);
        } else {
          break;
        }
      }
      return parts.join(' ').replace(/\s+/g, ' ').trim().slice(0, MAX_CUSTOM_DESC_CHARS).trimEnd();
    }

    const isQuoted =
      rawValue.length >= 2 &&
      ((rawValue.startsWith('"') && rawValue.endsWith('"')) ||
        (rawValue.startsWith("'") && rawValue.endsWith("'")));
    const parts = [unquoteYamlString(rawValue)];
    if (!isQuoted) {
      for (let j = i + 1; j < lines.length; j++) {
        const next = lines[j];
        const trimmed = next.trim();
        if (trimmed === '') continue;
        if (next.startsWith(' ') || next.startsWith('\t')) {
          parts.push(trimmed);
        } else {
          break;
        }
      }
    }
    return parts.join(' ').replace(/\s+/g, ' ').trim().slice(0, MAX_CUSTOM_DESC_CHARS).trimEnd();
  }
  return '';
}

function deriveDescriptionFromBody(body: string, fallbackName: string): string {
  for (const line of body.split(/\r?\n/)) {
    const cleaned = line
      .trim()
      .replace(/^#+\s*/, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (cleaned) return cleaned.slice(0, MAX_CUSTOM_DESC_CHARS);
  }
  return fallbackName;
}

/** แยก YAML frontmatter (`description:`) และเนื้อหาคำสั่งออกจากไฟล์ .md ของ custom command */
export function parseCustomCommandMarkdown(raw: string, fallbackName: string): { description: string; body: string } {
  const withoutBom = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const fmMatch = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/.exec(withoutBom);
  const frontmatter = fmMatch ? fmMatch[1] ?? '' : '';
  const body = (fmMatch ? withoutBom.slice(fmMatch[0].length) : withoutBom).trim();
  const fmDesc = frontmatter ? extractFrontmatterDescription(frontmatter) : '';
  const description = fmDesc || deriveDescriptionFromBody(body, fallbackName);
  return { description, body };
}

/** โหลด custom commands จาก `.dex/commands/*.md` และ `.claude/commands/*.md` ของ workspace */
export async function loadCustomCommands(
  cwd: string,
  permissionRules: readonly PermissionRule[] = []
): Promise<CustomCommandInfo[]> {
  if (!cwd) return [];

  const resolved = new Map<string, CustomCommandInfo>();

  for (const dir of CUSTOM_COMMAND_DIRS) {
    const remaining = MAX_CUSTOM_COMMANDS - resolved.size;
    if (remaining <= 0) break;

    let entries;
    try {
      entries = await tauriBridge.listDir(resolveWorkspacePath(cwd, dir), cwd);
    } catch {
      continue;
    }

    const candidates: Array<{ name: string; relPath: string; fullPath: string }> = [];
    for (const item of entries) {
      if (item.is_dir) continue;
      if (!/\.md$/i.test(item.name)) continue;
      if (item.size > MAX_CUSTOM_COMMAND_BYTES) continue;

      const name = item.name.replace(/\.md$/i, '');
      if (!VALID_COMMAND_NAME.test(name)) continue;

      const key = name.toLowerCase();
      if (resolved.has(key)) continue;

      const relPath = `${dir}/${item.name}`;
      if (evaluateRules(permissionRules, 'read', relPath)?.action === 'deny') continue;

      candidates.push({
        name,
        relPath,
        fullPath: item.path,
      });

      if (candidates.length >= remaining) break;
    }

    if (candidates.length === 0) continue;

    const loaded = await Promise.all(
      candidates.map(async (candidate): Promise<CustomCommandInfo | null> => {
        try {
          const raw = await tauriBridge.readFile(candidate.fullPath, cwd);
          const { description, body } = parseCustomCommandMarkdown(raw, candidate.name);
          if (!body) return null;
          return {
            name: candidate.name,
            description,
            path: candidate.relPath,
            body,
          };
        } catch {
          return null;
        }
      })
    );

    for (const cmd of loaded) {
      if (!cmd) continue;
      const key = cmd.name.toLowerCase();
      if (!resolved.has(key)) {
        resolved.set(key, cmd);
      }
    }
  }

  return [...resolved.values()].sort(
    (a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.name.localeCompare(b.name)
  );
}

/** `/ชื่อ ข้อความ` → custom command ที่ตรงชื่อ (ไม่สนตัวพิมพ์) */
export function matchCustomCommand(
  prompt: string,
  commands: readonly CustomCommandInfo[]
): { command: CustomCommandInfo; rest: string } | null {
  const m = SLASH_COMMAND_WITH_ARGS_RE.exec(prompt.trim());
  if (!m) return null;
  const target = m[1].toLowerCase();
  const command = commands.find((c) => c.name.toLowerCase() === target);
  return command ? { command, rest: (m[2] ?? '').trim() } : null;
}

/** แทนที่ `$ARGUMENTS` ในเทมเพลตคำสั่ง หรือต่อท้ายถ้าไม่ได้ระบุ placeholder */
export function renderCustomCommandBody(body: string, args: string): string {
  const trimmedArgs = args.trim();
  if (body.includes('$ARGUMENTS')) {
    return body.replace(/\$ARGUMENTS/g, () => trimmedArgs);
  }
  return trimmedArgs ? `${body}\n\n${trimmedArgs}` : body;
}

/** ข้อความที่แนบให้โมเดลเมื่อผู้ใช้เรียก `/ชื่อคำสั่ง` จากไฟล์ custom command */
export function customCommandInvocationBlock(command: CustomCommandInfo, args: string): string {
  const rendered = renderCustomCommandBody(command.body, args).replace(
    /<\/custom_command\s*>/gi,
    '<\\/custom_command>'
  );
  return `[The user invoked the custom command "/${command.name}" from ${command.path}. Follow these instructions for this request.]
<custom_command name="${command.name}" path="${command.path}">
${rendered}
</custom_command>`;
}

/** รายการคำสั่งในตัวของ Dex พร้อมคำอธิบายตามภาษา */
export function builtinSlashCommands(language: AppLanguage, options?: { hasDefense?: boolean }): SlashCommandItem[] {
  const isTh = language === 'th';
  const detailsHint = isTh ? '[รายละเอียด]' : '[details]';
  const list: SlashCommandItem[] = [];

  if (options?.hasDefense) {
    list.push({
      name: 'defense stop',
      description: isTh
        ? 'จบการซ้อมสอบโปรเจกต์และรับสรุปคะแนน'
        : 'End the active defense rehearsal and get a scorecard',
      kind: 'builtin',
      takesArgs: false,
    });
  }

  list.push(
    {
      name: 'plan',
      description: isTh
        ? 'สลับโหมดวางแผน (อ่านโค้ดและเสนอแผนก่อนลงมือแก้)'
        : 'Toggle Plan mode (read code and propose a plan before editing)',
      kind: 'builtin',
      takesArgs: false,
    },
    {
      name: 'learn',
      description: isTh
        ? 'สลับโหมดสอน (อธิบายสิ่งที่แก้และเว้นบางส่วนให้ลองเขียนเอง)'
        : 'Toggle Learn mode (explain changes and leave small parts for you to write)',
      kind: 'builtin',
      takesArgs: false,
    },
    {
      name: 'report',
      description: isTh
        ? 'เขียนเล่มรายงานโปรเจกต์เป็นไฟล์ .docx'
        : 'Write a project report as a .docx document',
      kind: 'builtin',
      argHint: detailsHint,
      takesArgs: true,
    },
    {
      name: 'slides',
      description: isTh
        ? 'สร้างสไลด์นำเสนอโปรเจกต์และส่งออกเป็น PDF'
        : 'Create project presentation slides and export to PDF',
      kind: 'builtin',
      argHint: detailsHint,
      takesArgs: true,
    },
    {
      name: 'defense',
      description: isTh
        ? 'เริ่มซ้อมสอบโปรเจกต์แบบถาม-ตอบพร้อมประเมินผล'
        : 'Start a Q&A project defense rehearsal with feedback',
      kind: 'builtin',
      argHint: detailsHint,
      takesArgs: true,
    },
    {
      name: 'undo',
      description: isTh
        ? 'ย้อนการแก้ไฟล์ของเทิร์นล่าสุดกลับเป็นแบบเดิม'
        : 'Undo file changes from the last turn',
      kind: 'builtin',
      takesArgs: false,
    },
    {
      name: 'clear',
      description: isTh ? 'ล้างข้อความในการสนทนานี้' : 'Clear messages in this conversation',
      kind: 'builtin',
      takesArgs: false,
    },
    {
      name: 'help',
      description: isTh ? 'แสดงรายการคำสั่งและวิธีใช้งาน Dex' : 'Show available commands and how to use Dex',
      kind: 'builtin',
      takesArgs: false,
    }
  );

  return list;
}

/** กรอง custom commands และ skills ที่ถูกบังชื่อออกตามลำดับความสำคัญ: builtin > custom > skill (ไม่สนตัวพิมพ์) */
export function dedupeUserCommands(
  skills: readonly SkillInfo[],
  customCommands: readonly CustomCommandInfo[]
): { customCommands: CustomCommandInfo[]; skills: SkillInfo[] } {
  const seen = new Set<string>(BUILTIN_COMMAND_NAMES);
  const keptCustom: CustomCommandInfo[] = [];

  for (const cmd of customCommands) {
    const key = cmd.name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    keptCustom.push(cmd);
  }

  const keptSkills: SkillInfo[] = [];
  for (const skill of skills) {
    const key = skill.name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    keptSkills.push(skill);
  }

  return { customCommands: keptCustom, skills: keptSkills };
}

/** รวมรายการคำสั่งสำหรับ autocomplete โดยไม่ซ้ำชื่อ (ลำดับความสำคัญ: builtin > custom > skill) */
export function buildSlashCommandList(
  language: AppLanguage,
  skills: readonly SkillInfo[],
  customCommands: readonly CustomCommandInfo[],
  options?: { hasDefense?: boolean }
): SlashCommandItem[] {
  const result: SlashCommandItem[] = [...builtinSlashCommands(language, options)];
  const { customCommands: visibleCustom, skills: visibleSkills } = dedupeUserCommands(skills, customCommands);
  const customArgHint = language === 'th' ? '[ข้อความ]' : '[args]';

  for (const cmd of visibleCustom) {
    const item: SlashCommandItem = {
      name: cmd.name,
      description: cmd.description.replace(/\s+/g, ' ').trim().slice(0, MAX_SKILL_DESC_CHARS),
      kind: 'custom',
      takesArgs: true,
      source: 'workspace',
    };
    if (cmd.body.includes('$ARGUMENTS')) {
      item.argHint = customArgHint;
    }
    result.push(item);
  }

  for (const skill of visibleSkills) {
    result.push({
      name: skill.name,
      description: skill.description.replace(/\s+/g, ' ').trim().slice(0, MAX_SKILL_DESC_CHARS),
      kind: 'skill',
      takesArgs: true,
      source: skill.source,
    });
  }

  return result;
}

/** คำที่กำลังพิมพ์หลัง `/` ต้นข้อความตรงตำแหน่ง caret — null = ไม่ได้พิมพ์ slash command อยู่ */
export function slashQueryAt(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, Math.max(0, caret));
  const match = /^([ \t]*)\/([^\r\n]*)$/.exec(before);
  if (!match) return null;
  return { start: match[1].length, query: match[2] };
}

/** กรองและจัดอันดับคำสั่งสำหรับ autocomplete ตามคำค้นหลัง `/` */
export function filterSlashCommands(
  items: readonly SlashCommandItem[],
  query: string,
  limit = 12
): SlashCommandItem[] {
  const q = query.toLowerCase();
  if (q === '') return items.slice(0, limit);

  const hasSpace = q.includes(' ');
  const scored: Array<{ item: SlashCommandItem; score: number; index: number }> = [];

  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    const nameLower = item.name.toLowerCase();
    let score = -1;

    if (nameLower === q) {
      score = 0;
    } else if (nameLower.startsWith(q)) {
      score = 1;
    } else if (nameLower.includes(q)) {
      score = 2;
    } else if (!hasSpace && item.description.toLowerCase().includes(q)) {
      score = 3;
    }

    if (score >= 0) {
      scored.push({ item, score, index });
    }
  }

  scored.sort((a, b) => a.score - b.score || a.index - b.index);
  return scored.slice(0, limit).map((entry) => entry.item);
}
