import React from 'react';
import type { TokenUsage } from '../types/agent';
import type { Translation } from '../utils/i18n';
import { estimateCost, formatThb, type PricingSettings } from '../services/pricing';

/** Estimated cost of one answer, shown next to its token count */
export const MessageCost: React.FC<{
  usage: TokenUsage;
  model?: string;
  pricing: PricingSettings;
  t: Translation;
}> = ({ usage, model, pricing, t }) => {
  const cost = estimateCost(usage, model, pricing);
  if (!cost) {
    return (
      <span className="msg-cost is-unknown" title={t.costUnknownHint}>
        {t.costUnknown}
      </span>
    );
  }
  return (
    <span className="msg-cost" title={`${t.costUsd(`$${cost.usd.toFixed(4)}`)} · ${t.costEstimateHint}`}>
      {formatThb(cost.thb)}
    </span>
  );
};
