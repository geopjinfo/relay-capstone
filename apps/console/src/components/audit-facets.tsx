import type { JSX } from 'react';
import {
  AUDIT_ACTOR_FILTERS,
  AUDIT_AREA_FILTERS,
  AUDIT_CHANNEL_FILTERS,
  AUDIT_OUTCOME_FILTERS,
  type AuditFilter,
} from '../app/audit-filter.js';
import { FacetGroup } from './facet-group.js';

/**
 * The audit filter bar's four facets: area, outcome, channel and actor (REQ-257). The workspace
 * and org audit pages share it, each owning what a change does (REQ-735).
 */
export function AuditFacets(props: {
  filter: AuditFilter;
  onChange: (next: Partial<AuditFilter>) => void;
}): JSX.Element {
  const { filter, onChange } = props;
  return (
    <aside aria-label="Filters" className="grid content-start gap-2 border-b border-border pb-3">
      <FacetGroup
        layout="bar"
        legend="Area"
        single
        anyLabel="Any area"
        options={AUDIT_AREA_FILTERS.map((v) => ({ value: v, label: v }))}
        selected={filter.area === null ? [] : [filter.area]}
        onChange={([area]) => {
          onChange({ area: area ?? null });
        }}
      />
      <FacetGroup
        layout="bar"
        legend="Outcome"
        single
        anyLabel="Any outcome"
        options={AUDIT_OUTCOME_FILTERS.map((v) => ({ value: v, label: v }))}
        selected={filter.outcome === null ? [] : [filter.outcome]}
        onChange={([outcome]) => {
          onChange({ outcome: outcome ?? null });
        }}
      />
      <FacetGroup
        layout="bar"
        legend="Channel"
        single
        anyLabel="Any channel"
        options={AUDIT_CHANNEL_FILTERS.map((v) => ({ value: v, label: v }))}
        selected={filter.channel === null ? [] : [filter.channel]}
        onChange={([channel]) => {
          onChange({ channel: channel ?? null });
        }}
      />
      <FacetGroup
        layout="bar"
        legend="Actor"
        single
        anyLabel="Any actor"
        options={AUDIT_ACTOR_FILTERS.map((v) => ({ value: v, label: v }))}
        selected={filter.actorType === null ? [] : [filter.actorType]}
        onChange={([actorType]) => {
          onChange({ actorType: actorType ?? null });
        }}
      />
    </aside>
  );
}
