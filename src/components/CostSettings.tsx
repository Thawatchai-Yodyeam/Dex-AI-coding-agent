import React, { useState } from 'react';
import { RotateCcw, Plus } from 'lucide-react';
import type { AppSettings, PriceOverride } from '../types/agent';
import { PROVIDERS_CATALOG, customModelIds } from '../types/agent';
import type { Translation } from '../utils/i18n';
import {
  DEFAULT_PRICES,
  DEFAULT_USD_TO_THB,
  formatThb,
  normalizeModelId,
  sanitizeBudget,
  sanitizeRate,
  type ModelPrice,
} from '../services/pricing';
import { useTodaySpend } from '../hooks/useTodaySpend';

type PriceField = 'input' | 'output' | 'cacheRead' | 'cacheWrite';
const FIELDS: PriceField[] = ['input', 'output', 'cacheRead', 'cacheWrite'];

/** One row of the price editor: the text the user typed, so half-typed numbers are not lost */
interface PriceRow {
  model: string;
  name: string;
  /** From the model list (kept when cleared) or added by the user (removed when cleared) */
  listed: boolean;
  values: Record<PriceField, string>;
}

const EMPTY_VALUES: Record<PriceField, string> = { input: '', output: '', cacheRead: '', cacheWrite: '' };

function parsePrice(text: string): number | undefined {
  if (!text.trim()) return undefined;
  const n = Number(text);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

function valuesOf(o: PriceOverride | undefined): Record<PriceField, string> {
  if (!o) return { ...EMPTY_VALUES };
  return {
    input: String(o.input),
    output: String(o.output),
    cacheRead: o.cacheRead === undefined ? '' : String(o.cacheRead),
    cacheWrite: o.cacheWrite === undefined ? '' : String(o.cacheWrite),
  };
}

function initialRows(settings: AppSettings): PriceRow[] {
  const overrides = settings.priceOverrides ?? [];
  const byId = new Map(overrides.map((o) => [normalizeModelId(o.model), o]));
  const rows: PriceRow[] = [];
  const seen = new Set<string>();
  const models = [
    ...PROVIDERS_CATALOG.filter((p) => p.id !== 'custom').flatMap((p) => p.models.map((m) => ({ id: m.id, name: m.name }))),
    ...customModelIds(settings).map((id) => ({ id, name: id })),
  ];
  for (const m of models) {
    const key = normalizeModelId(m.id);
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ model: m.id, name: m.name, listed: true, values: valuesOf(byId.get(key)) });
  }
  for (const o of overrides) {
    const key = normalizeModelId(o.model);
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ model: o.model, name: o.model, listed: false, values: valuesOf(o) });
  }
  return rows;
}

/** Rows with both input and output become overrides; the rest are ignored until complete */
function rowsToOverrides(rows: PriceRow[]): PriceOverride[] {
  const out: PriceOverride[] = [];
  for (const row of rows) {
    const input = parsePrice(row.values.input);
    const output = parsePrice(row.values.output);
    if (input === undefined || output === undefined) continue;
    const o: PriceOverride = { model: row.model, input, output };
    const cacheRead = parsePrice(row.values.cacheRead);
    const cacheWrite = parsePrice(row.values.cacheWrite);
    if (cacheRead !== undefined) o.cacheRead = cacheRead;
    if (cacheWrite !== undefined) o.cacheWrite = cacheWrite;
    out.push(o);
  }
  return out;
}

function builtInText(price: ModelPrice | undefined, field: PriceField): string {
  const v = price?.[field];
  return v === undefined ? '' : String(v);
}

export const CostSettings: React.FC<{
  draft: AppSettings;
  patch: (p: Partial<AppSettings>) => void;
  t: Translation;
}> = ({ draft, patch, t }) => {
  const [rows, setRows] = useState<PriceRow[]>(() => initialRows(draft));
  const [newModel, setNewModel] = useState('');
  const [rateText, setRateText] = useState(draft.usdToThb === undefined ? '' : String(draft.usdToThb));
  const [budgetText, setBudgetText] = useState(draft.dailyBudgetThb === undefined ? '' : String(draft.dailyBudgetThb));
  const today = useTodaySpend();
  const fieldLabels: Record<PriceField, string> = {
    input: t.priceInput,
    output: t.priceOutput,
    cacheRead: t.priceCacheRead,
    cacheWrite: t.priceCacheWrite,
  };

  const updateRows = (next: PriceRow[]) => {
    setRows(next);
    patch({ priceOverrides: rowsToOverrides(next) });
  };
  const setCell = (index: number, field: PriceField, value: string) =>
    updateRows(rows.map((r, i) => (i === index ? { ...r, values: { ...r.values, [field]: value } } : r)));
  const resetRow = (index: number) =>
    updateRows(
      rows[index].listed
        ? rows.map((r, i) => (i === index ? { ...r, values: { ...EMPTY_VALUES } } : r))
        : rows.filter((_, i) => i !== index)
    );
  const addModel = () => {
    const id = newModel.trim();
    if (!id) return;
    if (!rows.some((r) => normalizeModelId(r.model) === normalizeModelId(id))) {
      setRows([...rows, { model: id, name: id, listed: false, values: { ...EMPTY_VALUES } }]);
    }
    setNewModel('');
  };

  return (
    <>
      <p className="field-hint">{t.costsIntro}</p>

      <div className="field">
        <label htmlFor="set-usd-thb" className="field-label">
          {t.usdToThbLabel}
        </label>
        <input
          id="set-usd-thb"
          type="number"
          min={0}
          step="any"
          className="input input-narrow"
          placeholder={String(DEFAULT_USD_TO_THB)}
          value={rateText}
          onChange={(e) => {
            setRateText(e.target.value);
            patch({ usdToThb: sanitizeRate(e.target.value.trim() ? Number(e.target.value) : undefined) });
          }}
        />
        <p className="field-hint">{t.usdToThbHint(DEFAULT_USD_TO_THB)}</p>
      </div>

      <div className="field">
        <label htmlFor="set-budget" className="field-label">
          {t.dailyBudgetLabel}
        </label>
        <input
          id="set-budget"
          type="number"
          min={0}
          step="any"
          className="input input-narrow"
          value={budgetText}
          onChange={(e) => {
            setBudgetText(e.target.value);
            patch({ dailyBudgetThb: sanitizeBudget(e.target.value.trim() ? Number(e.target.value) : undefined) });
          }}
        />
        <p className="field-hint">{t.dailyBudgetHint}</p>
        <p className="field-hint">{t.todaySpent(formatThb(today))}</p>
      </div>

      <div className="field">
        <div className="field-label">{t.priceTableLabel}</div>
        <p className="field-hint">{t.priceTableHint}</p>
        <div className="price-table-wrap">
          <table className="price-table">
            <thead>
              <tr>
                <th scope="col">{t.priceModel}</th>
                {FIELDS.map((f) => (
                  <th key={f} scope="col">
                    {fieldLabels[f]}
                  </th>
                ))}
                <th scope="col">
                  <span className="sr-only">{t.priceReset}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row, i) => {
                const builtIn = DEFAULT_PRICES[normalizeModelId(row.model)];
                const touched = FIELDS.some((f) => row.values[f].trim());
                const incomplete = touched && (parsePrice(row.values.input) === undefined || parsePrice(row.values.output) === undefined);
                return (
                  <tr key={`${row.model}-${i}`} className={incomplete ? 'is-incomplete' : undefined}>
                    <th scope="row" title={row.model}>
                      {row.name}
                      {incomplete && <span className="price-incomplete">{t.priceIncomplete}</span>}
                    </th>
                    {FIELDS.map((f) => (
                      <td key={f}>
                        <input
                          type="number"
                          min={0}
                          step="any"
                          className="input price-input"
                          aria-label={`${row.name} · ${fieldLabels[f]}`}
                          placeholder={builtInText(builtIn, f) || '—'}
                          value={row.values[f]}
                          onChange={(e) => setCell(i, f, e.target.value)}
                        />
                      </td>
                    ))}
                    <td>
                      {(touched || !row.listed) && (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          title={t.priceReset}
                          aria-label={`${t.priceReset}: ${row.name}`}
                          onClick={() => resetRow(i)}
                        >
                          <RotateCcw size={14} aria-hidden="true" />
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="field-row">
          <input
            className="input input-mono"
            placeholder={t.priceAddModel}
            aria-label={t.priceAddModel}
            value={newModel}
            onChange={(e) => setNewModel(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                addModel();
              }
            }}
          />
          <button type="button" className="btn btn-secondary" onClick={addModel} disabled={!newModel.trim()}>
            <Plus size={14} aria-hidden="true" />
            {t.priceAddBtn}
          </button>
        </div>
      </div>
    </>
  );
};
