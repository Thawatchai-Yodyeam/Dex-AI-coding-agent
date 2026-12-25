import React, { useEffect, useRef, useState } from 'react';
import { AlertCircle, Check, CheckCircle2, Loader2, PlugZap, Sparkles } from 'lucide-react';
import type { AppSettings } from '../types/agent';
import { customModelIds, findModel } from '../types/agent';
import type { Translation } from '../utils/i18n';
import {
  AUTO_FILL_MODELS_LIMIT,
  probeCustomEndpoint,
  toggleCustomModel,
  type CustomEndpointProbeResult,
} from '../services/agent/providers/customEndpoint';
import { SecretInput } from './SecretInput';

const MAX_VISIBLE_CHIPS = 40;

interface ProbeState {
  result: CustomEndpointProbeResult;
  autoFilled: boolean;
}

interface CustomEndpointSettingsProps {
  draft: AppSettings;
  patch: (p: Partial<AppSettings>) => void;
  setCustomKey: (value: string) => void;
  t: Translation;
}

export const CustomEndpointSettings: React.FC<CustomEndpointSettingsProps> = ({
  draft,
  patch,
  setCustomKey,
  t,
}) => {
  const [testing, setTesting] = useState(false);
  const [probe, setProbe] = useState<ProbeState | null>(null);
  const [modelFilter, setModelFilter] = useState('');
  const abortRef = useRef<AbortController | null>(null);
  const requestSeqRef = useRef(0);
  const draftRef = useRef(draft);

  useEffect(() => {
    draftRef.current = draft;
  }, [draft]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const cancelProbe = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    requestSeqRef.current += 1;
    setTesting(false);
  };

  const resetProbe = () => {
    if (abortRef.current) cancelProbe();
    setProbe(null);
    setModelFilter('');
  };

  const handleTest = async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++requestSeqRef.current;
    const modelsAtStart = draft.customModels ?? '';

    setTesting(true);
    setProbe(null);
    setModelFilter('');

    try {
      const result = await probeCustomEndpoint(draft.customBaseUrl ?? '', draft.apiKeys.custom, {
        signal: controller.signal,
      });
      if (seq !== requestSeqRef.current) return;

      const latestDraft = draftRef.current;
      const shouldAutoFill =
        result.ok &&
        result.models.length > 0 &&
        result.models.length <= AUTO_FILL_MODELS_LIMIT &&
        (latestDraft.customModels ?? '') === modelsAtStart;

      setProbe({ result, autoFilled: shouldAutoFill });
      if (result.ok) {
        const nextPatch: Partial<AppSettings> = {};
        if (result.appendedV1) nextPatch.customBaseUrl = result.resolvedBaseUrl;
        if (shouldAutoFill) {
          nextPatch.customModels = result.models.join(', ');
          if (latestDraft.provider === 'custom' && !result.models.includes(latestDraft.model)) {
            nextPatch.model = result.models[0];
          }
        }
        if (Object.keys(nextPatch).length > 0) patch(nextPatch);
      }
    } catch (err: unknown) {
      if (seq !== requestSeqRef.current) return;
      if (err instanceof DOMException && err.name === 'AbortError') return;
      const detail = err instanceof Error ? err.message : String(err);
      setProbe({ result: { ok: false, kind: 'network', detail: detail || undefined }, autoFilled: false });
    } finally {
      if (seq === requestSeqRef.current) {
        abortRef.current = null;
        setTesting(false);
      }
    }
  };

  const selectedIds = customModelIds(draft);
  const selectedSet = new Set(selectedIds);
  const activeCustomModel =
    draft.provider === 'custom'
      ? selectedIds.includes(draft.model)
        ? draft.model
        : (selectedIds[0] ?? '')
      : '';

  const probeResult = probe?.result ?? null;
  const fetchedModels = probeResult?.ok ? probeResult.models : [];
  const autoFilled = probe?.autoFilled ?? false;
  const query = modelFilter.trim().toLowerCase();
  const filteredModels = query ? fetchedModels.filter((m) => m.toLowerCase().includes(query)) : fetchedModels;
  const visibleModels = filteredModels.slice(0, MAX_VISIBLE_CHIPS);

  return (
    <fieldset className="field custom-endpoint">
      <legend className="field-label">{t.customEndpointTitle}</legend>
      <p className="field-hint">{t.customEndpointHint}</p>

      <label htmlFor="custom-url" className="field-sublabel">
        Base URL
      </label>
      <input
        id="custom-url"
        className="input input-mono"
        spellCheck={false}
        placeholder={t.customBaseUrlPlaceholder}
        value={draft.customBaseUrl ?? ''}
        onChange={(e) => {
          resetProbe();
          patch({ customBaseUrl: e.target.value });
        }}
      />

      <label htmlFor="key-custom" className="field-sublabel">
        {t.customKeyLabel}
      </label>
      <SecretInput
        id="key-custom"
        value={draft.apiKeys.custom ?? ''}
        onChange={(value) => {
          resetProbe();
          setCustomKey(value);
        }}
        placeholder={t.customKeyPlaceholder}
        showLabel={t.showApiKey}
        hideLabel={t.hideApiKey}
      />

      <div className="custom-endpoint-actions">
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={testing || !(draft.customBaseUrl ?? '').trim()}
          onClick={() => void handleTest()}
        >
          {testing ? <Loader2 size={14} className="spin" aria-hidden="true" /> : <PlugZap size={14} aria-hidden="true" />}
          {testing ? t.customTestingBtn : t.customTestBtn}
        </button>
        {testing && (
          <button type="button" className="btn btn-ghost btn-sm" onClick={cancelProbe}>
            {t.customCancelTestBtn}
          </button>
        )}
        {selectedIds.length > 0 &&
          (draft.provider === 'custom' && activeCustomModel ? (
            <span className="custom-active-badge" title={activeCustomModel}>
              <Check size={13} aria-hidden="true" />
              {t.customActiveModel(activeCustomModel)}
            </span>
          ) : (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() =>
                patch({
                  provider: 'custom',
                  model: selectedIds[0],
                  reasoningEffort: findModel('custom', selectedIds[0])?.defaultEffort ?? 'medium',
                })
              }
            >
              <Sparkles size={14} aria-hidden="true" />
              {t.customUseActiveBtn}
            </button>
          ))}
      </div>

      {probeResult && (
        <p
          className={`custom-probe-status ${
            probeResult.ok ? (probeResult.models.length > 0 ? 'is-ok' : 'is-warn') : 'is-error'
          }`}
          role={probeResult.ok ? 'status' : 'alert'}
          aria-live="polite"
        >
          {probeResult.ok ? <CheckCircle2 size={15} aria-hidden="true" /> : <AlertCircle size={15} aria-hidden="true" />}
          <span>
            {probeResult.ok
              ? probeResult.models.length > 0
                ? t.customProbeSuccess(probeResult.models.length, probeResult.latencyMs, autoFilled, probeResult.appendedV1)
                : t.customProbeEmpty(probeResult.latencyMs, probeResult.appendedV1)
              : t.customProbeError(probeResult.kind, probeResult.status, probeResult.detail)}
          </span>
        </p>
      )}

      {fetchedModels.length > 0 && (
        <div className="custom-model-picker">
          {fetchedModels.length > AUTO_FILL_MODELS_LIMIT && (
            <input
              type="search"
              className="input input-mono custom-model-filter"
              placeholder={t.customFilterModels}
              aria-label={t.customFilterModels}
              value={modelFilter}
              onChange={(e) => setModelFilter(e.target.value)}
            />
          )}
          <div className="custom-model-chips">
            {visibleModels.map((modelId) => {
              const selected = selectedSet.has(modelId);
              return (
                <button
                  key={modelId}
                  type="button"
                  className={`custom-model-chip ${selected ? 'is-selected' : ''}`}
                  aria-pressed={selected}
                  onClick={() => patch({ customModels: toggleCustomModel(draft.customModels, modelId) })}
                >
                  {selected && <Check size={12} aria-hidden="true" />}
                  <span>{modelId}</span>
                </button>
              );
            })}
          </div>
          {filteredModels.length > visibleModels.length && (
            <p className="field-hint">{t.customModelsMore(visibleModels.length, filteredModels.length)}</p>
          )}
        </div>
      )}

      <label htmlFor="custom-models" className="field-sublabel">
        {t.customModelsLabel}
      </label>
      <input
        id="custom-models"
        className="input input-mono"
        spellCheck={false}
        placeholder="llama3.3, qwen3:32b"
        value={draft.customModels ?? ''}
        onChange={(e) => patch({ customModels: e.target.value })}
      />

      <label htmlFor="custom-keep-reasoning" className="checkbox-row">
        <input
          id="custom-keep-reasoning"
          type="checkbox"
          checked={draft.customKeepReasoning !== false}
          onChange={(e) => patch({ customKeepReasoning: e.target.checked })}
        />
        <span>{t.customKeepReasoningLabel}</span>
      </label>
      <p className="field-hint">{t.customKeepReasoningHint}</p>
    </fieldset>
  );
};
