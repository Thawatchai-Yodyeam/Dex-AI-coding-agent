import React, { useEffect, useId, useRef, useState } from 'react';
import { ArrowUp, Square, Brain, ChevronDown, ImagePlus, X, FileText, Terminal, FileCode2, Sparkles } from 'lucide-react';
import type { AppSettings, ChatMessage, ImageAttachment, ReasoningEffort, TokenUsage } from '../types/agent';
import { effectiveEffort, findModel, supportsImages } from '../types/agent';
import { ModelOptions, modelOptionValue, parseModelOptionValue } from './ModelOptions';
import type { Translation } from '../utils/i18n';
import {
  ImageAttachError,
  MAX_IMAGES_PER_MESSAGE,
  SUPPORTED_IMAGE_TYPES,
  fileToImageAttachment,
  imageSrc,
} from '../utils/images';
import { TokenUsageChip } from './TokenUsageChip';
import { useFileMentions } from '../hooks/useFileMentions';
import { useSlashCommands } from '../hooks/useSlashCommands';

interface ComposerProps {
  value: string;
  onChange: (value: string) => void;
  onSend: () => void;
  onStop: () => void;
  isRunning: boolean;
  settings: AppSettings;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  sessionTokens: number;
  lastTokenUsage: TokenUsage | null;
  onResetTokens: () => void;
  placeholder: string;
  t: Translation;
  autoFocus?: boolean;
  /** แสดงตัวนับ token (ซ่อนในหน้าแชทว่าง) */
  showTokens?: boolean;
  images: ImageAttachment[];
  onImagesChange: React.Dispatch<React.SetStateAction<ImageAttachment[]>>;
  /** The chat's messages, for the estimated cost on the token chip */
  messages?: readonly ChatMessage[];
  /** True when a /defense rehearsal is currently active in this chat */
  hasDefense?: boolean;
}

const MAX_TEXTAREA_PX = 280;

export const Composer: React.FC<ComposerProps> = ({
  value,
  onChange,
  onSend,
  onStop,
  isRunning,
  settings,
  onUpdateSettings,
  sessionTokens,
  lastTokenUsage,
  onResetTokens,
  placeholder,
  t,
  autoFocus,
  showTokens = true,
  images,
  onImagesChange,
  messages,
  hasDefense = false,
}) => {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const slashMenuRef = useRef<HTMLDivElement>(null);
  const mentionMenuRef = useRef<HTMLDivElement>(null);
  const menuIdPrefix = useId();
  const slashMenuId = `${menuIdPrefix}-slash-menu`;
  const slashOptionId = (i: number) => `${menuIdPrefix}-slash-option-${i}`;
  const mentionMenuId = `${menuIdPrefix}-mention-menu`;
  const mentionOptionId = (i: number) => `${menuIdPrefix}-mention-option-${i}`;
  const [imageError, setImageError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const visionOk = supportsImages(settings.provider);
  const mentions = useFileMentions(value, onChange, settings.cwd, textareaRef);
  const slash = useSlashCommands({
    value,
    onChange,
    cwd: settings.cwd,
    language: settings.language,
    disabledSkills: settings.disabledSkills,
    permissionRules: settings.permissionRules,
    hasDefense,
    textareaRef,
  });

  const slashVisible = slash.open || slash.noMatch;
  const mentionsVisible = !slashVisible && (mentions.open || mentions.noMatch);

  useEffect(() => {
    if (!slash.open) return;
    const el = slashMenuRef.current?.querySelector<HTMLElement>(
      `[data-slash-index="${slash.activeIndex}"]`
    );
    if (typeof el?.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest' });
    }
  }, [slash.open, slash.activeIndex]);

  useEffect(() => {
    if (!imageError) return;
    const id = setTimeout(() => setImageError(null), 4000);
    return () => clearTimeout(id);
  }, [imageError]);

  const addFiles = async (files: File[]) => {
    const picked = files.filter((f) => f.type.startsWith('image/'));
    if (picked.length === 0) return;
    if (!visionOk) {
      setImageError(t.imageUnsupportedProvider);
      return;
    }
    const room = MAX_IMAGES_PER_MESSAGE - images.length;
    if (room <= 0) {
      setImageError(t.imageTooMany(MAX_IMAGES_PER_MESSAGE));
      return;
    }
    if (picked.length > room) setImageError(t.imageTooMany(MAX_IMAGES_PER_MESSAGE));
    const added: ImageAttachment[] = [];
    for (const file of picked.slice(0, room)) {
      try {
        added.push(await fileToImageAttachment(file));
      } catch (err) {
        const code = err instanceof ImageAttachError ? err.code : 'decode';
        setImageError(code === 'unsupported' ? t.imageBadType : code === 'too_large' ? t.imageTooLarge : t.imageDecodeFailed);
      }
    }
    // อ่านไฟล์เป็น async — ใช้ updater กันทับรูปที่เพิ่มเข้ามาระหว่างรอ
    if (added.length > 0) onImagesChange((prev) => [...prev, ...added].slice(0, MAX_IMAGES_PER_MESSAGE));
  };

  const canSend = !!value.trim() || images.length > 0;

  // ขยายความสูงตามเนื้อหา
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    // ว่าง = ความสูงปกติ 1 บรรทัด (วัดตอน mount อาจได้ค่าผิดเพราะ placeholder ห่อบรรทัดก่อน layout เสร็จ)
    if (!value) {
      el.style.height = '';
      return;
    }
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, MAX_TEXTAREA_PX)}px`;
  }, [value]);

  useEffect(() => {
    if (autoFocus) textareaRef.current?.focus();
  }, [autoFocus]);

  const modelValue = modelOptionValue(settings.provider, settings.model);
  const currentModel = findModel(settings.provider, settings.model);
  const currentModelName = currentModel?.name ?? (settings.model || t.noModel);

  const effortLabels: Record<ReasoningEffort, string> = {
    none: t.effortNone,
    minimal: t.effortMinimal,
    low: t.effortLow,
    medium: t.effortMedium,
    high: t.effortHigh,
    xhigh: t.effortXhigh,
    max: t.effortMax,
  };
  // แสดงเฉพาะระดับที่โมเดลปัจจุบันรองรับ
  const efforts = currentModel?.efforts ?? [];

  return (
    <div
      className={`composer ${dragOver ? 'is-drag-over' : ''}`}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false);
      }}
      onDrop={(e) => {
        if (!e.dataTransfer.files.length) return;
        e.preventDefault();
        setDragOver(false);
        void addFiles([...e.dataTransfer.files]);
      }}
    >
      {images.length > 0 && (
        <ul className="composer-attachments" aria-label={t.attachedImages}>
          {images.map((img) => (
            <li key={img.id} className="attachment-thumb" title={img.name}>
              <img src={imageSrc(img)} alt={img.name} />
              <button
                type="button"
                className="attachment-remove"
                onClick={() => onImagesChange((prev) => prev.filter((i) => i.id !== img.id))}
                aria-label={`${t.removeImage}: ${img.name}`}
                title={t.removeImage}
              >
                <X size={12} strokeWidth={2.6} aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      )}
      {slashVisible && (
        <div
          ref={slashMenuRef}
          tabIndex={-1}
          className="mention-menu slash-menu"
          id={slashMenuId}
          role="listbox"
          aria-label={t.slashMenu}
          onBlur={(e) => {
            const nextFocus = e.relatedTarget as Node | null;
            if (
              nextFocus &&
              (nextFocus === textareaRef.current || slashMenuRef.current?.contains(nextFocus))
            ) {
              return;
            }
            slash.blur();
            mentions.update('', 0);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              slash.blur();
            }
          }}
        >
          {slash.open ? (
            slash.items.map((item, i) => {
              const kindLabel =
                item.kind === 'builtin'
                  ? t.slashKindBuiltin
                  : item.kind === 'custom'
                    ? t.slashKindCustom
                    : t.slashKindSkill;
              const KindIcon =
                item.kind === 'builtin' ? Terminal : item.kind === 'custom' ? FileCode2 : Sparkles;
              const sourceLabel =
                item.source === 'workspace'
                  ? t.skillSourceWorkspace
                  : item.source === 'user'
                    ? t.skillSourceUser
                    : null;
              const itemTitle = sourceLabel
                ? item.description
                  ? `/${item.name} (${kindLabel} · ${sourceLabel}) — ${item.description}`
                  : `/${item.name} (${kindLabel} · ${sourceLabel})`
                : item.description || `/${item.name}`;
              return (
                <div
                  key={`${item.kind}:${item.name}`}
                  id={slashOptionId(i)}
                  data-slash-index={i}
                  role="option"
                  aria-selected={i === slash.activeIndex}
                  className={`mention-item slash-item ${i === slash.activeIndex ? 'is-active' : ''}`}
                  title={itemTitle}
                  // mousedown + preventDefault: ไม่ให้ช่องพิมพ์เสีย focus ก่อนเลือก
                  onMouseDown={(e) => {
                    e.preventDefault();
                    slash.pick(item);
                  }}
                  onMouseEnter={() => slash.setActiveIndex(i)}
                >
                  <KindIcon size={14} aria-hidden="true" />
                  <span className="slash-cmd">/{item.name}</span>
                  {item.argHint && <span className="slash-arg">{item.argHint}</span>}
                  <span className="slash-desc">{item.description}</span>
                  <span className={`slash-badge is-${item.kind}`}>{kindLabel}</span>
                </div>
              );
            })
          ) : (
            <div className="mention-empty">{t.slashNoMatch}</div>
          )}
        </div>
      )}
      {mentionsVisible && (
        <div
          ref={mentionMenuRef}
          tabIndex={-1}
          className="mention-menu"
          id={mentionMenuId}
          role="listbox"
          aria-label={t.mentionMenu}
          onBlur={(e) => {
            const nextFocus = e.relatedTarget as Node | null;
            if (
              nextFocus &&
              (nextFocus === textareaRef.current || mentionMenuRef.current?.contains(nextFocus))
            ) {
              return;
            }
            slash.blur();
            mentions.update('', 0);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              mentions.update('', 0);
            }
          }}
        >
          {mentions.open ? (
            mentions.items.map((path, i) => {
              const slashIdx = path.lastIndexOf('/');
              return (
                <div
                  key={path}
                  id={mentionOptionId(i)}
                  role="option"
                  aria-selected={i === mentions.activeIndex}
                  className={`mention-item ${i === mentions.activeIndex ? 'is-active' : ''}`}
                  // mousedown + preventDefault: ไม่ให้ช่องพิมพ์เสีย focus ก่อนเลือก
                  onMouseDown={(e) => {
                    e.preventDefault();
                    mentions.pick(path);
                  }}
                  onMouseEnter={() => mentions.setActiveIndex(i)}
                >
                  <FileText size={14} aria-hidden="true" />
                  <span className="mention-name">{path.slice(slashIdx + 1)}</span>
                  {slashIdx > 0 && <span className="mention-dir">{path.slice(0, slashIdx)}</span>}
                </div>
              );
            })
          ) : (
            <div className="mention-empty">{t.mentionNoMatch}</div>
          )}
        </div>
      )}
      <label htmlFor="composer-input" className="sr-only">
        {t.composerLabel}
      </label>
      <textarea
        id="composer-input"
        ref={textareaRef}
        className="composer-input"
        rows={1}
        value={value}
        placeholder={placeholder}
        aria-autocomplete="list"
        aria-controls={slash.open ? slashMenuId : mentionsVisible && mentions.open ? mentionMenuId : undefined}
        aria-expanded={slash.open || (mentionsVisible && mentions.open)}
        aria-activedescendant={
          slash.open
            ? slashOptionId(slash.activeIndex)
            : mentionsVisible && mentions.open
              ? mentionOptionId(mentions.activeIndex)
              : undefined
        }
        onChange={(e) => {
          onChange(e.target.value);
          slash.update(e.target.value, e.target.selectionStart);
          mentions.update(e.target.value, e.target.selectionStart);
        }}
        // caret ขยับ (ลูกศร/คลิก) — เปิด/ปิดรายการคำสั่งหรือไฟล์ตามตำแหน่ง caret
        onSelect={(e) => {
          slash.update(e.currentTarget.value, e.currentTarget.selectionStart);
          mentions.update(e.currentTarget.value, e.currentTarget.selectionStart);
        }}
        onBlur={(e) => {
          const nextFocus = e.relatedTarget as Node | null;
          if (
            nextFocus &&
            (slashMenuRef.current?.contains(nextFocus) || mentionMenuRef.current?.contains(nextFocus))
          ) {
            return;
          }
          slash.blur();
          mentions.update('', 0);
        }}
        onPaste={(e) => {
          const files = [...e.clipboardData.items]
            .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
            .map((item) => item.getAsFile())
            .filter((f): f is File => !!f);
          if (files.length === 0) return;
          // วางรูป: ไม่ให้ชื่อไฟล์/ข้อความแปลก ๆ ติดมาในช่องพิมพ์
          e.preventDefault();
          void addFiles(files);
        }}
        onKeyDown={(e) => {
          if (slash.handleKeyDown(e)) return;
          if (mentions.handleKeyDown(e)) return;
          // isComposing: กำลังเลือกคำจาก IME (ไทย/จีน/ญี่ปุ่น) — Enter ยังไม่ใช่การส่ง
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            if (!isRunning && canSend) onSend();
          }
        }}
      />

      {imageError && (
        <p className="composer-error" role="alert">
          {imageError}
        </p>
      )}

      <div className="composer-toolbar">
        <input
          ref={fileInputRef}
          type="file"
          accept={SUPPORTED_IMAGE_TYPES.join(',')}
          multiple
          hidden
          onChange={(e) => {
            const files = [...(e.target.files ?? [])];
            e.target.value = '';
            void addFiles(files);
          }}
        />
        <button
          type="button"
          className="icon-btn icon-btn-sm composer-attach"
          onClick={() => fileInputRef.current?.click()}
          disabled={!visionOk || images.length >= MAX_IMAGES_PER_MESSAGE}
          aria-label={t.attachImage}
          title={visionOk ? t.attachImageHint : t.imageUnsupportedProvider}
        >
          <ImagePlus size={17} aria-hidden="true" />
        </button>
        <div className="select-pill" title={t.effortLabel}>
          <Brain size={15} aria-hidden="true" />
          <label htmlFor="effort-select" className="sr-only">
            {t.effortLabel}
          </label>
          <select
            id="effort-select"
            value={effectiveEffort(settings)}
            onChange={(e) => onUpdateSettings({ reasoningEffort: e.target.value as ReasoningEffort })}
          >
            {efforts.map((key) => (
              <option key={key} value={key}>
                {effortLabels[key]}
              </option>
            ))}
          </select>
        </div>

        <div className="composer-toolbar-right">
          {showTokens && (
            <TokenUsageChip
              sessionTokens={sessionTokens}
              lastTokenUsage={lastTokenUsage}
              t={t}
              onReset={onResetTokens}
              messages={messages}
              pricing={settings}
            />
          )}

          <div className="select-pill select-pill-plain model-pill">
            <label htmlFor="model-select" className="sr-only">
              {t.modelLabel}
            </label>
            <span className="model-pill-text" aria-hidden="true">
              {currentModelName}
            </span>
            <ChevronDown size={14} aria-hidden="true" />
            {/* select โปร่งใสวางทับ — ได้ dropdown แบบ native (เข้าถึงด้วยคีย์บอร์ดได้) แต่หน้าตาเรียบแบบ Claude */}
            <select
              id="model-select"
              className="overlay-select"
              value={modelValue}
              onChange={(e) => {
                const { provider, model } = parseModelOptionValue(e.target.value);
                // เปลี่ยนโมเดล → ใช้ effort เริ่มต้นของโมเดลนั้น (แต่ละโมเดลรองรับคนละชุด)
                onUpdateSettings({ provider, model, reasoningEffort: findModel(provider, model)?.defaultEffort ?? 'medium' });
              }}
            >
              <ModelOptions settings={settings} />
            </select>
          </div>

          {isRunning ? (
            <button type="button" className="send-btn is-stop" onClick={onStop} aria-label={t.stopBtn} title={t.stopBtn}>
              <Square size={14} fill="currentColor" aria-hidden="true" />
            </button>
          ) : (
            <button
              type="button"
              className="send-btn"
              onClick={onSend}
              disabled={!canSend}
              aria-label={t.send}
              title={t.send}
            >
              <ArrowUp size={18} strokeWidth={2.4} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
