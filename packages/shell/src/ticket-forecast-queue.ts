import type { ForecastSample, TicketForecast } from '@praxis/contracts';
import type { EstimateReader, EstimateSection } from '@praxis/kanban/http';
import type { Settings } from '@praxis/settings';
import { projectCompletionActuals } from './report-projection.js';
import { TicketForecastService } from './ticket-forecast.js';

const units = ['activeMinutes', 'elapsedMinutes', 'inputTokens', 'outputTokens'] as const;
const labels = {activeMinutes:'Active time (minutes)', elapsedMinutes:'Elapsed time (minutes)', inputTokens:'Input tokens', outputTokens:'Output tokens'};
const row = (label: string, value: string) => ({label, value});
const range = ({low, high}: {low:number; high:number}) => `${low}–${high}`;
const costReason = { unknown_rate:'Unavailable — no applicable tariff', missing_usage:'Unavailable — missing token range',
  subscription:'Unavailable — subscription overage not known', local:'Local execution — no provider charge' };

function estimateSection(heading: string, forecast: TicketForecast, comparison: ReturnType<typeof projectCompletionActuals>['original']): EstimateSection {
  const cost = forecast.cost;
  return {heading, rows:[row('Revision', String(forecast.revision)), row('Confidence', forecast.confidence), row('Basis', forecast.basis),
    ...(forecast.operatorEdit ? [row('Source', 'Operator-supplied baseline')] : []),
    ...units.map(key => {
      const value = forecast.ranges[key];
      const position = key !== 'activeMinutes' && comparison?.comparison[key];
      return row(labels[key], value ? range(value) + (position ? ` · actual ${position} range` : '') : 'Unavailable — no comparable measurement or baseline');
    }), row('Marginal cost', cost.kind === 'priced' ? `${range(cost.range)} ${cost.currency}` +
      (comparison?.cost?.comparison ? ` · actual ${comparison.cost.comparison} range` : '') : costReason[cost.kind])]};
}

/** Only consume candidate IDs admitted by the same selected workspace on this board. */
export const readTicketEstimate = (caps?: Settings['budgets']): EstimateReader => (store, identity, bound, comparableCards, attribution, comparisons) => {
  const service = new TicketForecastService(store.ticketForecasts);
  const history = service.history(identity);
  let latest = history.at(-1)!;
  const dimensions = latest.dimensions ?? attribution?.dimensions;
  if (bound && dimensions) {
    const samples: ForecastSample[] = [];
    for (const cardId of comparableCards()) {
      if (cardId === identity.cardId) continue;
      const candidate = {...identity, cardId};
      const entry = comparisons?.get(cardId) ?? { forecast: service.history(candidate).at(-1) };
      comparisons?.set(cardId, entry);
      const historical = entry.forecast;
      const source = historical?.dimensions;
      if (!source || source.repository !== dimensions.repository || source.ticketClass !== dimensions.ticketClass ||
          source.model !== dimensions.model || source.executor !== dimensions.executor) continue;
      // Comparisons only live for one authorized board response. Keep each card's own report fresh.
      if (entry.sample !== undefined) {
        if (entry.sample) samples.push(entry.sample);
        continue;
      }
      entry.sample = null;
      const {actual, attempts} = projectCompletionActuals(store, candidate);
      if (!attempts.length || attempts.some(a => !a.endedAt || a.runtime !== source.executor ||
          (historical?.dimensionBasis === 'workspace_profile' ? a.model !== source.model : a.model && a.model !== source.model))) continue;
      const sample: ForecastSample = {...source};
      for (const key of ['elapsedMinutes','inputTokens','outputTokens'] as const) {
        const metric = actual[key];
        if (metric.covered === metric.attempts && metric.observed !== null) sample[key] = metric.observed;
      }
      if (sample.elapsedMinutes !== undefined) {
        entry.sample = sample;
        samples.push(sample);
      }
    }
    if (samples.length) {
      const cost = latest.cost;
      const observed = attribution ? { ...latest, dimensionBasis: attribution.dimensionBasis } : latest;
      latest = service.revise({ identity, dimensions, samples, baseline:latest.ranges,
        basis:`${samples.length} comparable completed ticket(s) in this workspace; prior ranges retained for unmeasured units.`,
        pricing:'tariff' in cost ? {kind:'tariff',tariff:cost.tariff} : cost }, observed);
    }
  }
  // An exact native receipt is evidence for this card even without workspace attribution.
  // This is a per-card lookup; unbound cards never enumerate workspace comparables.
  const report = projectCompletionActuals(store,identity);
  const sections = [estimateSection('Original estimate', history[0], report?.original ?? null)];
  if (latest.revision !== history[0].revision) sections.push(estimateSection('Revised estimate', latest, report?.latest ?? null));
  sections.push({heading:'Configured per-task caps', rows:[
    row('Spending limit', !caps ? 'Settings unavailable' : caps.maxTaskUsd === null ? 'Not configured' : `${caps.maxTaskUsd} USD`),
    row('Token limit', !caps ? 'Settings unavailable' : caps.maxTaskTokens === null ? 'Not configured' : String(caps.maxTaskTokens)),
    row('Authority','Limits are not approval to dispatch or spend.')]});
  const unavailable = bound ? 'Unavailable — not measured' : 'Unavailable — workspace unbound';
  sections.push({heading:'Actual usage',rows:[...units.map(key => {
    const metric = report?.actual[key];
    return row(labels[key], key === 'activeMinutes' || metric?.observed == null ? unavailable :
      `${metric.observed} (${metric.covered}/${metric.attempts} attempts)`);
  }), ...(report?.attempts ?? []).map(a => row('Attempt interval',`${a.startedAt} → ${a.endedAt ?? 'end not observed'}`)),
    ...(report?.costs.length ? report.costs.map(c => row('Observed cost',`${c.observed} ${c.currency} (${c.covered}/${c.attempts} attempts)`)) : [row('Observed cost',unavailable)])]});
  return sections;
};
