import React, { useState } from 'react';
import { Folder, TerminalSquare, Eraser, Zap, ShieldCheck, AppWindow, Palette, ListChecks, GraduationCap, Gavel } from 'lucide-react';
import type { Translation } from '../utils/i18n';

interface TopBarProps {
  title: string;
  cwd: string;
  autoPilot: boolean;
  planMode: boolean;
  learnMode: boolean;
  terminalOpen: boolean;
  browserOpen: boolean;
  designOpen: boolean;
  hasMessages: boolean;
  t: Translation;
  onSelectWorkspace: () => void;
  onToggleAutoPilot: () => void;
  onTogglePlanMode: () => void;
  onToggleLearnMode: () => void;
  onToggleTerminal: () => void;
  onToggleBrowser: () => void;
  onToggleDesign: () => void;
  onClearChat: () => void;
  /** The `/defense` rehearsal running in this chat: the question it is on, out of the total */
  defense?: { question: number; total: number } | null;
  /** Ends the rehearsal with a scorecard (undefined while the agent is working) */
  onStopDefense?: () => void;
}

export const TopBar: React.FC<TopBarProps> = ({
  title,
  cwd,
  autoPilot,
  planMode,
  learnMode,
  terminalOpen,
  browserOpen,
  designOpen,
  hasMessages,
  t,
  onSelectWorkspace,
  onToggleAutoPilot,
  onTogglePlanMode,
  onToggleLearnMode,
  onToggleTerminal,
  onToggleBrowser,
  onToggleDesign,
  onClearChat,
  defense,
  onStopDefense,
}) => {
  const [confirmClear, setConfirmClear] = useState(false);

  const handleClear = () => {
    if (!confirmClear) {
      setConfirmClear(true);
      setTimeout(() => setConfirmClear(false), 3000);
      return;
    }
    setConfirmClear(false);
    onClearChat();
  };

  return (
    <header className="topbar">
      <div className="topbar-title" title={title}>
        {hasMessages ? title : ''}
      </div>
      <div className="topbar-actions">
        <button type="button" className="chip-btn chip-outline workspace-chip" onClick={onSelectWorkspace} title={`${t.workspaceTitle}\n${cwd}`}>
          <Folder size={14} aria-hidden="true" />
          <span className="workspace-chip-text">{cwd || t.chooseWorkspace}</span>
        </button>
        <button
          type="button"
          className={`chip-btn chip-outline mode-chip ${autoPilot ? 'is-auto' : ''}`}
          onClick={onToggleAutoPilot}
          aria-pressed={autoPilot}
          title={autoPilot ? t.modeAutoPilotTooltip : t.modeSupervisedTooltip}
        >
          {autoPilot ? <Zap size={14} aria-hidden="true" /> : <ShieldCheck size={14} aria-hidden="true" />}
          <span className="mode-chip-text">{autoPilot ? t.modeAutoPilot : t.modeSupervised}</span>
        </button>
        <button
          type="button"
          className={`chip-btn chip-outline mode-chip ${planMode ? 'is-plan' : ''}`}
          onClick={onTogglePlanMode}
          aria-pressed={planMode}
          title={planMode ? t.modePlanOnTooltip : t.modePlanOffTooltip}
        >
          <ListChecks size={14} aria-hidden="true" />
          <span className="mode-chip-text">{t.modePlan}</span>
        </button>
        <button
          type="button"
          className={`chip-btn chip-outline mode-chip ${learnMode ? 'is-learn' : ''}`}
          onClick={onToggleLearnMode}
          aria-pressed={learnMode}
          title={learnMode ? t.modeLearnOnTooltip : t.modeLearnOffTooltip}
        >
          <GraduationCap size={14} aria-hidden="true" />
          <span className="mode-chip-text">{t.modeLearn}</span>
        </button>
        {defense && (
          <button
            type="button"
            className="chip-btn chip-outline mode-chip is-defense"
            onClick={onStopDefense}
            disabled={!onStopDefense}
            title={t.defenseChipTooltip}
          >
            <Gavel size={14} aria-hidden="true" />
            <span className="mode-chip-text">
              {t.modeDefense} · {t.defenseProgress(defense.question, defense.total)}
            </span>
          </button>
        )}
        {hasMessages && (
          <button
            type="button"
            className={`icon-btn ${confirmClear ? 'is-danger' : ''}`}
            onClick={handleClear}
            aria-label={confirmClear ? t.confirmClearChat : t.clearChat}
            title={confirmClear ? t.confirmClearChat : t.clearChat}
          >
            <Eraser size={18} aria-hidden="true" />
          </button>
        )}
        <button
          type="button"
          className={`icon-btn ${terminalOpen ? 'is-active' : ''}`}
          onClick={onToggleTerminal}
          aria-pressed={terminalOpen}
          aria-label={t.terminalToggle}
          title={t.terminalToggle}
        >
          <TerminalSquare size={18} aria-hidden="true" />
        </button>
        <button
          type="button"
          className={`icon-btn ${browserOpen ? 'is-active' : ''}`}
          onClick={onToggleBrowser}
          aria-pressed={browserOpen}
          aria-label={t.browserToggle}
          title={t.browserToggle}
        >
          <AppWindow size={18} aria-hidden="true" />
        </button>
        <button
          type="button"
          className={`icon-btn ${designOpen ? 'is-active' : ''}`}
          onClick={onToggleDesign}
          aria-pressed={designOpen}
          aria-label={t.designToggle}
          title={t.designToggle}
        >
          <Palette size={18} aria-hidden="true" />
        </button>
      </div>
    </header>
  );
};
