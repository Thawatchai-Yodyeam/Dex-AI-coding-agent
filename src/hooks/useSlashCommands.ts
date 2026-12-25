import type React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PermissionRule } from '../types/agent';
import type { AppLanguage } from '../utils/i18n';
import type { SkillInfo } from '../services/tauriBridge';
import { loadSkills } from '../services/agent/skills';
import {
  buildSlashCommandList,
  filterSlashCommands,
  loadCustomCommands,
  slashQueryAt,
  type CustomCommandInfo,
  type SlashCommandItem,
} from '../services/agent/slashCommands';

export interface ActiveSlashQuery {
  /** Index of `/` in the composer text */
  start: number;
  query: string;
}

export interface SlashMenuState {
  active: ActiveSlashQuery | null;
  dismissedAt: number | null;
  pickedSuppress: ActiveSlashQuery | null;
}

export const INITIAL_SLASH_MENU_STATE: SlashMenuState = {
  active: null,
  dismissedAt: null,
  pickedSuppress: null,
};

export interface SlashPickResult {
  nextValue: string;
  nextCaret: number;
  nextState: SlashMenuState;
}

export interface SlashCommandsMenu {
  /** True when the popover has matching commands to display */
  open: boolean;
  items: SlashCommandItem[];
  activeIndex: number;
  /** True when user typed a slash token (without spaces) that matches no command */
  noMatch: boolean;
  /** Call when composer value or selectionStart changes */
  update: (text: string, caret: number) => void;
  /** Close the open popover on blur without clearing dismissedAt or pickedSuppress */
  blur: () => void;
  /** True = key event handled by menu (suppress normal Enter-to-send) */
  handleKeyDown: (e: React.KeyboardEvent<HTMLTextAreaElement>) => boolean;
  /** Insert the chosen command into the composer */
  pick: (item: SlashCommandItem) => void;
  setActiveIndex: (index: number) => void;
}

export interface UseSlashCommandsOptions {
  value: string;
  onChange: (value: string) => void;
  cwd: string;
  language: AppLanguage;
  disabledSkills?: readonly string[];
  permissionRules?: readonly PermissionRule[];
  hasDefense?: boolean;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
}

/** ตัด skill ที่ผู้ใช้ปิดไว้ในหน้าตั้งค่า (ตรรกะเดียวกับ AgentService.listSkills) */
export function filterEnabledSkills(
  skills: readonly SkillInfo[],
  disabledSkills?: readonly string[]
): SkillInfo[] {
  if (!disabledSkills || disabledSkills.length === 0) return [...skills];
  const disabled = new Set(disabledSkills.map((s) => s.toLowerCase()));
  return skills.filter((s) => !disabled.has(s.name.toLowerCase()));
}

/** คำนวณสถานะ active / dismissed / pickedSuppress เมื่อข้อความหรือ caret เปลี่ยน */
export function nextSlashMenuState(
  prev: SlashMenuState,
  text: string,
  caret: number
): SlashMenuState {
  const next = slashQueryAt(text, caret);
  if (!next) return INITIAL_SLASH_MENU_STATE;

  if (prev.dismissedAt !== null && next.start === prev.dismissedAt) {
    return { active: null, dismissedAt: prev.dismissedAt, pickedSuppress: null };
  }

  if (
    prev.pickedSuppress !== null &&
    next.start === prev.pickedSuppress.start &&
    next.query === prev.pickedSuppress.query
  ) {
    return { active: null, dismissedAt: null, pickedSuppress: prev.pickedSuppress };
  }

  return { active: next, dismissedAt: null, pickedSuppress: null };
}

/** ปิดเมนูด้วยปุ่ม Escape และจำตำแหน่ง `/` ไว้ไม่ให้เด้งเปิดซ้ำจนกว่าจะลบ `/` */
export function dismissSlashMenuState(prev: SlashMenuState): SlashMenuState {
  if (!prev.active) return prev;
  return { active: null, dismissedAt: prev.active.start, pickedSuppress: null };
}

/** ปิด popover เมื่อช่องพิมพ์เสียโฟกัส โดยคงสถานะ dismissedAt และ pickedSuppress ไว้ไม่ให้เด้งเปิดซ้ำเมื่อคลิกกลับ */
export function blurSlashMenuState(prev: SlashMenuState): SlashMenuState {
  if (prev.active === null) return prev;
  return { active: null, dismissedAt: prev.dismissedAt, pickedSuppress: prev.pickedSuppress };
}

/** ควรรีโหลดรายการคำสั่งและ skill ใหม่เมื่อเมนูเพิ่งเปิดขึ้นและยังอยู่ในส่วนชื่อคำสั่ง (ยังไม่มีช่องว่าง) */
export function shouldRefreshSlashWorkspace(
  prev: SlashMenuState,
  next: SlashMenuState
): boolean {
  return prev.active === null && next.active !== null && !next.active.query.includes(' ');
}

export type SlashKeyAction =
  | { type: 'dismiss' }
  | { type: 'move'; delta: 1 | -1 }
  | { type: 'pick' }
  | null;

export interface SlashKeyEventLike {
  key: string;
  shiftKey: boolean;
  isComposing: boolean;
}

/** ตัดสินว่าปุ่มที่กดควรถูกจัดการโดยเมนู slash หรือส่งต่อให้ handler ถัดไป (เช่น @file หรือส่งข้อความ) */
export function resolveSlashKeyAction(
  event: SlashKeyEventLike,
  state: { hasActive: boolean; open: boolean; noMatch: boolean }
): SlashKeyAction {
  if (!state.hasActive || event.isComposing) return null;
  if (!state.open && !state.noMatch) return null;

  if (event.key === 'Escape') {
    return { type: 'dismiss' };
  }

  if (!state.open) return null;

  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    return { type: 'move', delta: event.key === 'ArrowDown' ? 1 : -1 };
  }

  if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') {
    return { type: 'pick' };
  }

  return null;
}

/** โหลด skills (รวม user skills แม้ยังไม่ได้เลือก workspace) และ custom commands ของ workspace โดยเคารพ permissionRules */
export async function loadSlashCommandSources(
  cwd: string,
  permissionRules?: readonly PermissionRule[]
): Promise<{ skills: SkillInfo[]; customCommands: CustomCommandInfo[] }> {
  const [skills, customCommands] = await Promise.all([
    loadSkills(cwd).catch(() => [] as SkillInfo[]),
    cwd
      ? loadCustomCommands(cwd, permissionRules).catch(() => [] as CustomCommandInfo[])
      : Promise.resolve([] as CustomCommandInfo[]),
  ]);
  return { skills, customCommands };
}

/** แทนที่ข้อความหลัง `/` ด้วยคำสั่งที่เลือก (รองรับ caret กลางคำและช่วงข้อความที่เลือกไว้) พร้อมตำแหน่ง caret และสถานะกันเมนูเด้งเปิดซ้ำ */
export function applySlashCommandPick(
  value: string,
  start: number,
  selectionStart: number,
  item: SlashCommandItem,
  selectionEnd: number = selectionStart
): SlashPickResult {
  let replaceEnd = Math.max(start, selectionStart, selectionEnd);
  const endsInWord = replaceEnd <= start + 1 || /[\w-]/.test(value[replaceEnd - 1] ?? '');
  if (endsInWord) {
    while (replaceEnd < value.length && /[\w-]/.test(value[replaceEnd])) {
      replaceEnd++;
    }
  }
  const before = value.slice(0, start);
  const after = value.slice(replaceEnd);
  const hasTrailingSpace = after.startsWith(' ');
  const takesArgs = item.takesArgs === true;
  const insert = `/${item.name}${takesArgs ? (hasTrailingSpace ? '' : ' ') : ''}`;
  const nextValue = before + insert + after;
  const nextCaret = before.length + insert.length + (takesArgs && hasTrailingSpace ? 1 : 0);
  const pickedSuppress: ActiveSlashQuery = {
    start,
    query: takesArgs ? `${item.name} ` : item.name,
  };
  return {
    nextValue,
    nextCaret,
    nextState: { active: null, dismissedAt: null, pickedSuppress },
  };
}

/** คำนวณรายการคำสั่ง, open และ noMatch สำหรับแสดงใน popover */
export function computeSlashMenuView(
  active: ActiveSlashQuery | null,
  allItems: readonly SlashCommandItem[]
): { items: SlashCommandItem[]; open: boolean; noMatch: boolean } {
  if (!active) {
    return { items: [], open: false, noMatch: false };
  }
  const items = filterSlashCommands(allItems, active.query);
  const open = items.length > 0;
  const noMatch = active.query.length > 0 && !active.query.includes(' ') && items.length === 0;
  return { items, open, noMatch };
}

/** เลื่อน activeIndex แบบวนรอบรายการ */
export function stepSlashActiveIndex(current: number, delta: 1 | -1, length: number): number {
  if (length <= 0) return 0;
  const clamped = Math.max(0, Math.min(current, length - 1));
  return (clamped + delta + length) % length;
}

/**
 * พิมพ์ `/` ต้นข้อความในช่องแชทเพื่อเปิดเมนูคำสั่ง (builtin, custom commands และ skills)
 */
export function useSlashCommands({
  value,
  onChange,
  cwd,
  language,
  disabledSkills,
  permissionRules,
  hasDefense,
  textareaRef,
}: UseSlashCommandsOptions): SlashCommandsMenu {
  const [active, setActive] = useState<ActiveSlashQuery | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [customCommands, setCustomCommands] = useState<CustomCommandInfo[]>([]);

  const menuStateRef = useRef<SlashMenuState>(INITIAL_SLASH_MENU_STATE);
  const loadSeqRef = useRef(0);
  const loadedCwdRef = useRef(cwd);
  const isMountedRef = useRef(true);

  const refreshWorkspaceCommands = useCallback(
    (targetCwd: string, rules?: readonly PermissionRule[]) => {
      const seq = ++loadSeqRef.current;
      if (loadedCwdRef.current !== targetCwd) {
        loadedCwdRef.current = targetCwd;
        setSkills([]);
        setCustomCommands([]);
      }
      void loadSlashCommandSources(targetCwd, rules).then(({ skills: loadedSkills, customCommands: loadedCustom }) => {
        if (!isMountedRef.current || loadSeqRef.current !== seq) return;
        setSkills(loadedSkills);
        setCustomCommands(loadedCustom);
      });
    },
    []
  );

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    refreshWorkspaceCommands(cwd, permissionRules);
  }, [cwd, permissionRules, refreshWorkspaceCommands]);

  // ล้างสถานะเมื่อ composer ถูกล้างจากภายนอก (เช่น หลังส่งคำสั่ง /plan หรือกด /clear)
  useEffect(() => {
    if (value !== '') return;
    const prev = menuStateRef.current;
    if (prev.active !== null || prev.dismissedAt !== null || prev.pickedSuppress !== null) {
      menuStateRef.current = INITIAL_SLASH_MENU_STATE;
      setActive(null);
      setActiveIndex(0);
    }
  }, [value]);

  const enabledSkills = useMemo(
    () => filterEnabledSkills(skills, disabledSkills),
    [skills, disabledSkills]
  );

  const allItems = useMemo(
    () => buildSlashCommandList(language, enabledSkills, customCommands, { hasDefense }),
    [language, enabledSkills, customCommands, hasDefense]
  );

  const { items, open, noMatch } = useMemo(
    () => computeSlashMenuView(active, allItems),
    [active, allItems]
  );

  const clampedActiveIndex = items.length > 0 ? Math.min(activeIndex, items.length - 1) : 0;

  const update = (text: string, caret: number) => {
    const prev = menuStateRef.current;
    const next = nextSlashMenuState(prev, text, caret);
    menuStateRef.current = next;

    const activeChanged =
      prev.active?.start !== next.active?.start || prev.active?.query !== next.active?.query;

    if (activeChanged) {
      setActive(next.active);
      setActiveIndex(0);
    }

    if (shouldRefreshSlashWorkspace(prev, next)) {
      refreshWorkspaceCommands(cwd, permissionRules);
    }
  };

  const blur = () => {
    const prev = menuStateRef.current;
    const next = blurSlashMenuState(prev);
    menuStateRef.current = next;
    if (prev.active !== null) {
      setActive(null);
      setActiveIndex(0);
    }
  };

  const pick = (item: SlashCommandItem) => {
    const el = textareaRef.current;
    const currentActive = menuStateRef.current.active;
    if (!currentActive || !el) return;

    const caret = Math.max(currentActive.start, el.selectionStart ?? value.length);
    const selectionEnd = Math.max(caret, el.selectionEnd ?? caret);
    const { nextValue, nextCaret, nextState } = applySlashCommandPick(
      value,
      currentActive.start,
      caret,
      item,
      selectionEnd
    );

    menuStateRef.current = nextState;
    setActive(null);
    setActiveIndex(0);
    onChange(nextValue);

    requestAnimationFrame(() => {
      if (document.activeElement !== el) el.focus();
      el.setSelectionRange(nextCaret, nextCaret);
    });
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>): boolean => {
    const action = resolveSlashKeyAction(
      { key: e.key, shiftKey: e.shiftKey, isComposing: e.nativeEvent.isComposing },
      { hasActive: menuStateRef.current.active !== null, open, noMatch }
    );
    if (!action) return false;

    e.preventDefault();
    if (action.type === 'dismiss') {
      menuStateRef.current = dismissSlashMenuState(menuStateRef.current);
      setActive(null);
      setActiveIndex(0);
      return true;
    }

    if (action.type === 'move') {
      setActiveIndex((i) => stepSlashActiveIndex(i, action.delta, items.length));
      return true;
    }

    const chosen = items[Math.min(activeIndex, items.length - 1)];
    if (chosen) pick(chosen);
    return true;
  };

  return {
    open,
    items,
    activeIndex: clampedActiveIndex,
    noMatch,
    update,
    blur,
    handleKeyDown,
    pick,
    setActiveIndex,
  };
}
