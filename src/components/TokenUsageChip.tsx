import React, { useEffect, useMemo, useRef, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import type { AppSettings, ChatMessage, TokenUsage } from '../types/agent';
import type { Translation } from '../utils/i18n';
import { chatCost, formatThb, sanitizeBudget } from '../services/pricing';
import { useTodaySpend } from '../hooks/useTodaySpend';

interface TokenUsageChipProps {
  sessionTokens: number;
  lastTokenUsage?: TokenUsage | null;
  t: Translation;
  onReset?: () => void;
  /** The chat's messages, for its estimated cost */
  messages?: readonly ChatMessage[];
  /** Exchange rate, price overrides and daily budget */
  pricing?: Pick<AppSettings, 'usdToThb' | 'priceOverrides' | 'dailyBudgetThb'>;
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 10_000) return `${(n / 1000).toFixed(1)}k`;
  return n.toLocaleString();
}

export const TokenUsageChip: React.FC<TokenUsageChipProps> = ({ sessionTokens, lastTokenUsage, t, onReset, messages, pricing }) => {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const cost = useMemo(() => (messages ? chatCost(messages, pricing) : null), [messages, pricing]);
  const today = useTodaySpend();
  const budget = sanitizeBudget(pricing?.dailyBudgetThb);
  const overBudget = !!budget && today >= budget;

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div className="token-chip" ref={ref}>
      <button
        type="button"
        className="chip-btn"
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen((v) => !v)}
        title={t.sessionTokens}
      >
        {formatTokens(sessionTokens)} {t.tokens}
        {cost && cost.thb > 0 && <span className="token-chip-cost"> · {formatThb(cost.thb)}</span>}
      </button>

      {open && (
        <div className="popover token-popover" role="dialog" aria-label={t.sessionTokens}>
          <div className="popover-label">{t.sessionTokens}</div>
          <div className="popover-value">{sessionTokens.toLocaleString()}</div>
          {lastTokenUsage ? (
            <dl className="token-breakdown">
              <dt>{t.lastRequest}</dt>
              <dd>{lastTokenUsage.totalTokens.toLocaleString()}</dd>
              <dt>{t.inputTokens}</dt>
              <dd>{lastTokenUsage.promptTokens.toLocaleString()}</dd>
              {!!lastTokenUsage.cachedTokens && (
                <>
                  <dt>{t.cachedTokens}</dt>
                  <dd>{lastTokenUsage.cachedTokens.toLocaleString()}</dd>
                </>
              )}
              <dt>{t.outputTokens}</dt>
              <dd>{lastTokenUsage.completionTokens.toLocaleString()}</dd>
            </dl>
          ) : (
            <p className="popover-hint">{t.noTokensYet}</p>
          )}
          {cost && (
            <dl className="token-breakdown token-costs">
              <dt>{t.costChat}</dt>
              <dd>{cost.thb > 0 || !cost.unknown ? formatThb(cost.thb) : t.costUnknown}</dd>
              <dt>{t.costToday}</dt>
              <dd className={overBudget ? 'is-over-budget' : undefined}>
                {formatThb(today)}
                {budget ? ` / ${formatThb(budget)}` : ''}
              </dd>
            </dl>
          )}
          {cost?.unknown && <p className="popover-hint">{cost.thb > 0 ? t.costPartialHint : t.costUnknownHint}</p>}
          {cost && <p className="popover-hint">{t.costEstimateHint}</p>}
          {onReset && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => {
                onReset();
                setOpen(false);
              }}
            >
              <RotateCcw size={14} aria-hidden="true" />
              {t.resetTokens}
            </button>
          )}
        </div>
      )}
    </div>
  );
};
