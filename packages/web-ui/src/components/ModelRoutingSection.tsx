import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { Icon } from './Icon.tsx';
import { useTranslation } from 'react-i18next';
import type { CapabilityRoutingConfigDTO, ModelCapabilityTypeDTO, CapabilityModelAssignmentDTO } from '../api';
import { ModelSelect, type ModelOption } from './ModelSelect';
import { ConfirmModal } from './ConfirmModal.tsx';
import { isChatCapableModel } from '../lib/modelCapabilities';

interface Props {
  onSave: (data: { capabilityRouting?: Partial<CapabilityRoutingConfigDTO>; routingDefaultModel?: { provider: string; model: string } | null }) => Promise<void>;
  configuredProviders: Array<{ name: string; displayName?: string; model: string; models?: Array<{ id: string; name: string }> }>;
}

type SaveStatus = 'idle' | 'saving' | 'saved' | 'error';

const DEBOUNCE_MS = 500;

const CAPABILITY_GROUPS: { groupKey: string; capabilities: ModelCapabilityTypeDTO[] }[] = [
  { groupKey: 'image', capabilities: ['image_recognition', 'image_generation'] },
  { groupKey: 'audio', capabilities: ['audio_tts', 'audio_stt'] },
  { groupKey: 'video', capabilities: ['video_generation'] },
];

interface Suggestion {
  provider: string;
  model: string;
  tier?: string;
}

export function ModelRoutingSection({ onSave, configuredProviders }: Props) {
  const { t } = useTranslation(['settings', 'common']);
  const [assignments, setAssignments] = useState<Partial<Record<ModelCapabilityTypeDTO, CapabilityModelAssignmentDTO>>>({});
  const [defaultModel, setDefaultModel] = useState<{ provider: string; model: string } | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [candidatesLoading, setCandidatesLoading] = useState(() => fullModelList === null);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>('idle');
  const [fullModelList, setFullModelList] = useState<ModelOption[] | null>(null);
  const [suggestions, setSuggestions] = useState<Record<string, Suggestion | null>>({});
  const [suggestionsLoaded, setSuggestionsLoaded] = useState(false);
  const [restoreStatus, setRestoreStatus] = useState<'idle' | 'working' | 'error'>('idle');
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [confirmRestore, setConfirmRestore] = useState(false);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingSaveRef = useRef<{ capabilityRouting?: Partial<CapabilityRoutingConfigDTO>; routingDefaultModel?: { provider: string; model: string } | null } | null>(null);

  // Parent remounts this component when the default provider changes (key prop).
  // A module-level last-good snapshot survives the remount: when the provider
  // set is unchanged, paint instantly from the cache instead of re-fetching and
  // flashing the loading state.
  const providerKeyForCache = useMemo(
    () => configuredProviders.map(p => p.name).sort().join(','),
    [configuredProviders],
  );
  const candidatesCacheRef = useRef<{ key: string; list: ModelOption[] } | null>(null);
  // Render-phase cache read (setState during render is legal: it re-runs the
  // component immediately with the cached list before painting).
  const cachedList = candidatesCacheRef.current
    && candidatesCacheRef.current.key === providerKeyForCache
    && fullModelList === null
    ? candidatesCacheRef.current.list
    : null;
  if (cachedList) setFullModelList(cachedList);

  const providerKey = useMemo(
    () => configuredProviders.map(p => p.name).sort().join(','),
    [configuredProviders],
  );

  // Load current routing settings; re-run when providers change
  useEffect(() => {
    fetch('/api/settings/llm/routing', { credentials: 'include' })
      .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
      .then((data: { capabilityRouting?: CapabilityRoutingConfigDTO; routingDefaultModel?: { provider: string; model: string } | null }) => {
        setAssignments(data.capabilityRouting?.assignments ?? {});
        setDefaultModel(data.routingDefaultModel ?? null);
        setLoaded(true);
      })
      .catch(e => { setLoadError(String(e)); setLoaded(true); });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [providerKey]);

  // Load full model catalog; refresh when providers change
  useEffect(() => {
    let cancelled = false;
    setCandidatesLoading(true);
    fetch('/api/models/routing-candidates', { credentials: 'include' })
      .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
      .then((data: { providers: Array<{ provider: string; displayName: string; models: Array<{ id: string; name: string; mode?: string; tier?: string; costTier?: string; capabilities?: string[] }> }> }) => {
        if (cancelled) return;
        const models: ModelOption[] = [];
        for (const prov of data.providers) {
          for (const m of prov.models) {
            models.push({
              provider: prov.provider,
              providerLabel: prov.displayName,
              modelId: m.id,
              modelName: m.name,
              mode: m.mode,
              tier: m.tier,
              costTier: m.costTier,
              capabilities: m.capabilities,
            });
          }
        }
        setFullModelList(models);
        // Record the last-good snapshot so a remount (provider switch) paints
        // instantly instead of re-fetching + flashing the loading state.
        candidatesCacheRef.current = { key: providerKeyForCache, list: models };
      })
      .catch(() => { if (!cancelled) setFullModelList(null); })
      .finally(() => { if (!cancelled) setCandidatesLoading(false); });
    return () => { cancelled = true; };
  }, [providerKey]);

  // Load suggested assignments; refresh when providers change
  useEffect(() => {
    fetch('/api/models/suggested-assignments', { credentials: 'include' })
      .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
      .then((data: { suggestions: Record<string, Suggestion | null> }) => {
        setSuggestions(data.suggestions);
        setSuggestionsLoaded(true);
      })
      .catch(() => setSuggestionsLoaded(true));
  }, [providerKey]);

  const doSave = useCallback((payload: { capabilityRouting?: Partial<CapabilityRoutingConfigDTO>; routingDefaultModel?: { provider: string; model: string } | null }) => {
    setSaveStatus('saving');
    onSave(payload)
      .then(() => { setSaveStatus('saved'); setTimeout(() => setSaveStatus(prev => prev === 'saved' ? 'idle' : prev), 2000); })
      .catch(() => { setSaveStatus('error'); setTimeout(() => setSaveStatus(prev => prev === 'error' ? 'idle' : prev), 3000); });
  }, [onSave]);

  const debouncedSave = useCallback((newAssignments?: Partial<Record<ModelCapabilityTypeDTO, CapabilityModelAssignmentDTO>>, rdm?: { provider: string; model: string } | null) => {
    pendingSaveRef.current = {
      capabilityRouting: newAssignments !== undefined ? { assignments: newAssignments } : pendingSaveRef.current?.capabilityRouting,
      routingDefaultModel: rdm !== undefined ? rdm : pendingSaveRef.current?.routingDefaultModel,
    };
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      const payload = pendingSaveRef.current;
      pendingSaveRef.current = null;
      if (!payload) return;
      doSave(payload);
    }, DEBOUNCE_MS);
  }, [doSave]);

  const fallbackModels: ModelOption[] = useMemo(() => configuredProviders.flatMap(p =>
    (p.models ?? [{ id: p.model, name: p.model }]).map(m => ({
      provider: p.name,
      providerLabel: p.displayName ?? p.name,
      modelId: m.id,
      modelName: m.name,
    })),
  ), [configuredProviders]);

  const allModels = fullModelList ?? fallbackModels;

  const assignmentKey = useMemo(
    () => Object.entries(assignments)
      .map(([k, v]) => `${k}:${v?.provider ?? ''}/${v?.model ?? ''}`)
      .sort()
      .join('|'),
    [assignments],
  );

  // Drop capability assignments that are no longer in the catalog for that
  // capability (stale Hub factory defaults). Leave the slot empty — do not
  // auto-fill suggestions; Hub null / missing recs stay blank.
  // Never persist clears while the catalog is still loading / empty — first
  // boot races used to wipe valid assignments into red empty slots.
  useEffect(() => {
    if (!loaded || !fullModelList || fullModelList.length === 0) return;
    // Require at least one concrete model id before treating the catalog as ready.
    if (!fullModelList.some(m => !!m.modelId)) return;
    setAssignments(prev => {
      let changed = false;
      const next: Partial<Record<ModelCapabilityTypeDTO, CapabilityModelAssignmentDTO>> = { ...prev };
      for (const group of CAPABILITY_GROUPS) {
        for (const cap of group.capabilities) {
          const a = next[cap];
          if (!a?.model) continue;
          const filtered = filterModelsForCapability(fullModelList, cap);
          // If this capability has zero candidates, catalog for that facet is
          // not ready — skip (do not clear + persist).
          if (filtered.length === 0) continue;
          const ok = filtered.some(m => m.provider === a.provider && m.modelId === a.model);
          if (!ok) {
            delete next[cap];
            changed = true;
          }
        }
      }
      if (!changed) return prev;
      debouncedSave(next);
      return next;
    });

    // Same heal for sticky text default (chip / routingDefaultModel).
    setDefaultModel(prev => {
      if (!prev?.model) return prev;
      const ok = fullModelList.some(m => m.provider === prev.provider && m.modelId === prev.model);
      if (ok) return prev;
      const markusFirst = fullModelList.find(m => m.provider === 'markus');
      const fallback = markusFirst
        ? { provider: markusFirst.provider, model: markusFirst.modelId }
        : { provider: fullModelList[0]!.provider, model: fullModelList[0]!.modelId };
      void onSave({ routingDefaultModel: fallback });
      return fallback;
    });
    // onSave is stable enough from parent; omit from deps to avoid re-heal loops.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded, fullModelList, providerKey, debouncedSave, assignmentKey]);

  const reloadRouting = useCallback(() => {
    fetch('/api/settings/llm/routing', { credentials: 'include' })
      .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
      .then((data: { capabilityRouting?: CapabilityRoutingConfigDTO; routingDefaultModel?: { provider: string; model: string } | null }) => {
        setAssignments(data.capabilityRouting?.assignments ?? {});
        setDefaultModel(data.routingDefaultModel ?? null);
      })
      .catch(() => { /* keep current form state */ });
    setCandidatesLoading(true);
    fetch('/api/models/routing-candidates', { credentials: 'include' })
      .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
      .then((data: { providers: Array<{ provider: string; displayName: string; models: Array<{ id: string; name: string; mode?: string; tier?: string; costTier?: string; capabilities?: string[] }> }> }) => {
        const models: ModelOption[] = [];
        for (const prov of data.providers) {
          for (const m of prov.models) {
            models.push({
              provider: prov.provider,
              providerLabel: prov.displayName,
              modelId: m.id,
              modelName: m.name,
              mode: m.mode,
              tier: m.tier,
              costTier: m.costTier,
              capabilities: m.capabilities,
            });
          }
        }
        setFullModelList(models);
      })
      .catch(() => { /* ignore */ })
      .finally(() => setCandidatesLoading(false));
  }, []);

  const restoreRecommended = useCallback(async () => {
    if (restoreStatus === 'working') return;
    setRestoreStatus('working');
    setRestoreError(null);
    try {
      const res = await fetch('/api/settings/llm/restore-recommended', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
      });
      const data = await res.json().catch(() => ({})) as {
        ok?: boolean;
        error?: string;
        capabilityRouting?: CapabilityRoutingConfigDTO;
        routingDefaultModel?: { provider: string; model: string } | null;
      };
      if (!res.ok || !data.ok) {
        throw new Error(data.error ?? `HTTP ${res.status}`);
      }
      if (data.capabilityRouting) setAssignments(data.capabilityRouting.assignments ?? {});
      if (data.routingDefaultModel !== undefined) setDefaultModel(data.routingDefaultModel);
      reloadRouting();
      setRestoreStatus('idle');
      setSaveStatus('saved');
      setTimeout(() => setSaveStatus(prev => (prev === 'saved' ? 'idle' : prev)), 2000);
    } catch (e) {
      setRestoreStatus('error');
      setRestoreError(e instanceof Error ? e.message : String(e));
      setTimeout(() => setRestoreStatus('idle'), 4000);
    }
  }, [restoreStatus, reloadRouting]);

  const hasAnyOptions = allModels.length > 0;

  if (!loaded) {
    return (
      <div className="space-y-4">
        <div className="bg-surface-elevated rounded-xl p-5 animate-pulse">
          <div className="h-4 bg-surface-overlay rounded w-1/3 mb-3" />
          <div className="h-3 bg-surface-overlay rounded w-2/3 mb-4" />
          <div className="space-y-2">
            {[1, 2, 3, 4, 5].map(i => <div key={i} className="h-10 bg-surface-overlay rounded-lg" />)}
          </div>
        </div>
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="bg-red-500/10 border border-red-500/30 rounded-xl p-4 text-xs text-red-400">
        {t('modelRouting.loadError', { error: loadError })}
      </div>
    );
  }

  // Candidates (model list) are still in flight and neither the catalog nor the
  // provider fallback has produced any options yet. Render an explicit loading
  // state instead of an empty dropdown that later "fills in" — avoids the
  // misleading "config is not ready" first-visit impression.
  if (candidatesLoading && !hasAnyOptions) {
    return (
      <div className="space-y-4">
        <div className="bg-surface-elevated rounded-xl p-5">
          <div className="flex items-center gap-2 text-xs text-fg-secondary">
            <svg className="w-4 h-4 animate-spin text-brand-500" fill="none" viewBox="0 0 24 24">
              <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
              <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z" />
            </svg>
            <span>{t('modelRouting.loadingModels')}</span>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-3">
        <SaveIndicator status={saveStatus} t={t} />
        <div className="flex flex-col items-end gap-1">
          <button
            type="button"
            onClick={() => setConfirmRestore(true)}
            disabled={restoreStatus === 'working'}
            className="text-xs px-3 py-1.5 rounded-lg border border-border-default text-fg-secondary hover:text-fg-primary hover:border-brand-500/40 disabled:opacity-50 transition-colors"
          >
            {restoreStatus === 'working' ? t('modelRouting.restoreWorking') : t('modelRouting.restoreRecommended')}
          </button>
          {restoreError && (
            <span className="text-[10px] text-red-400 max-w-xs text-right">{restoreError}</span>
          )}
        </div>
      </div>

      {/* Default / Fallback Model */}
      <div className="bg-surface-elevated rounded-xl p-4 md:p-5 space-y-3">
        <div>
          <h3 className="text-sm font-semibold text-fg-primary">{t('modelRouting.defaultModelTitle')}</h3>
          <p className="text-xs text-fg-tertiary mt-1">{t('modelRouting.defaultModelDesc')}</p>
        </div>
        <div className="max-w-md">
          <ModelSelect
            value={defaultModel ? `${defaultModel.provider}/${defaultModel.model}` : ''}
            options={allModels}
            placeholder={t('modelRouting.defaultModelPlaceholder')}
            onChange={val => {
              if (!val) {
                setDefaultModel(null);
                debouncedSave(undefined, null);
              } else {
                const [provider, ...modelParts] = val.split('/');
                const newDefault = { provider, model: modelParts.join('/') };
                setDefaultModel(newDefault);
                // Clear any legacy 'text' capability assignment so default model takes effect
                if (assignments.text) {
                  const newAssignments = { ...assignments };
                  delete newAssignments.text;
                  setAssignments(newAssignments);
                  debouncedSave(newAssignments, newDefault);
                } else {
                  debouncedSave(undefined, newDefault);
                }
              }
            }}
          />
        </div>
      </div>

      {/* Capability-Model Assignment Table */}
      <div className="bg-surface-elevated rounded-xl p-4 md:p-5 space-y-4">
        <div>
          <h3 className="text-sm font-semibold text-fg-primary">{t('modelRouting.capabilityAssignTitle')}</h3>
          <p className="text-xs text-fg-tertiary mt-1">{t('modelRouting.capabilityAssignDesc')}</p>
        </div>

        {configuredProviders.length === 0 && (
          <div className="p-3 bg-yellow-500/10 border border-yellow-500/30 rounded-lg text-xs text-yellow-400">
            {t('modelRouting.noProvidersHint')}
          </div>
        )}

        {configuredProviders.length > 0 && (
          <div className="space-y-4">
            {CAPABILITY_GROUPS.map(group => (
              <CapabilityGroup
                key={group.groupKey}
                groupKey={group.groupKey}
                capabilities={group.capabilities}
                assignments={assignments}
                suggestions={suggestions}
                allModels={allModels}
                configuredProviderNames={new Set(configuredProviders.map(p => p.name))}
                t={t}
                onAssign={(capabilityType, assignment) => {
                  const newAssignments = { ...assignments };
                  if (assignment) {
                    newAssignments[capabilityType] = assignment;
                  } else {
                    delete newAssignments[capabilityType];
                  }
                  setAssignments(newAssignments);
                  debouncedSave(newAssignments);
                }}
              />
            ))}
          </div>
        )}
      </div>
      {confirmRestore && (
        <ConfirmModal
          variant="primary"
          title={t('modelRouting.restoreRecommended')}
          message={t('modelRouting.restoreConfirm')}
          confirmLabel={t('common:confirm')}
          onConfirm={() => {
            setConfirmRestore(false);
            void restoreRecommended();
          }}
          onCancel={() => setConfirmRestore(false)}
        />
      )}
    </div>
  );
}

function CapabilityGroup({
  groupKey,
  capabilities,
  assignments,
  suggestions,
  allModels,
  configuredProviderNames,
  t,
  onAssign,
}: {
  groupKey: string;
  capabilities: ModelCapabilityTypeDTO[];
  assignments: Partial<Record<ModelCapabilityTypeDTO, CapabilityModelAssignmentDTO>>;
  suggestions: Record<string, Suggestion | null>;
  allModels: ModelOption[];
  configuredProviderNames: Set<string>;
  t: (key: string) => string;
  onAssign: (capabilityType: ModelCapabilityTypeDTO, assignment: CapabilityModelAssignmentDTO | null) => void;
}) {
  return (
    <div>
      <div className="text-[10px] font-semibold text-fg-tertiary uppercase tracking-wider mb-2 px-1">
        {t(`modelRouting.capabilityGroups.${groupKey}`)}
      </div>
      <div className="space-y-1">
        {capabilities.map(capabilityType => {
          const assignment = assignments[capabilityType];
          const suggestion = suggestions[capabilityType];
          const currentValue = assignment ? `${assignment.provider}/${assignment.model}` : '';
          const filteredModels = filterModelsForCapability(allModels, capabilityType);
          const suggestionLabel = suggestion
            ? (filteredModels.find(m => m.provider === suggestion.provider && m.modelId === suggestion.model)?.modelName ?? suggestion.model)
            : undefined;
          const hasModels = filteredModels.length > 0;
          const tier = assignment ? getTierForModel(allModels, assignment.provider, assignment.model) : undefined;
          const isStale = assignment && !configuredProviderNames.has(assignment.provider);
          const isMismatch = !!(assignment && hasModels && capabilityType !== 'text' &&
            !filteredModels.some(m => m.provider === assignment.provider && m.modelId === assignment.model));

          return (
            <div
              key={capabilityType}
              className={`flex flex-wrap items-center gap-2 px-3 py-2 rounded-lg md:flex-nowrap md:gap-3 ${
                isMismatch ? 'bg-red-500/10 border border-red-500/30'
                : isStale ? 'bg-yellow-500/10 border border-yellow-500/30'
                : !hasModels && !assignment ? 'bg-amber-500/5 border border-amber-500/20'
                : 'bg-surface-overlay/40'
              }`}
            >
              <div className="w-full shrink-0 md:w-28">
                <span className="text-xs text-fg-primary">{t(`modelRouting.capabilities.${capabilityType}`)}</span>
              </div>
              <div className="flex-1 min-w-0">
                {isMismatch ? (
                  <div className="space-y-1">
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs text-red-400 inline-flex items-center gap-1"><Icon name="alert-triangle" size={11} />{assignment!.model}</span>
                      <span className="text-[10px] text-red-400/70">{t('modelRouting.mismatchHint')}</span>
                    </div>
                    <ModelSelect
                      value=""
                      options={filteredModels}
                      placeholder={t('modelRouting.selectModel')}
                      onChange={val => {
                        if (!val) {
                          onAssign(capabilityType, null);
                        } else {
                          const [provider, ...modelParts] = val.split('/');
                          onAssign(capabilityType, { provider, model: modelParts.join('/') });
                        }
                      }}
                    />
                  </div>
                ) : hasModels ? (
                  <ModelSelect
                    value={currentValue}
                    options={filteredModels}
                    placeholder={suggestionLabel ? `${suggestionLabel} (${t('modelRouting.suggested')})` : t('modelRouting.selectModel')}
                    onChange={val => {
                      if (!val) {
                        onAssign(capabilityType, null);
                      } else {
                        const [provider, ...modelParts] = val.split('/');
                        onAssign(capabilityType, { provider, model: modelParts.join('/') });
                      }
                    }}
                  />
                ) : (
                  <span className="text-xs text-amber-400">
                    {t('modelRouting.noModelAvailable')}
                    <span className="text-fg-tertiary ml-1">— {t('modelRouting.addProviderHint')}</span>
                  </span>
                )}
              </div>
              <div className="w-14 shrink-0 flex justify-end">
                {isMismatch && (
                  <span className="text-[10px] text-red-400 font-medium" title={t('modelRouting.mismatchHint')}><Icon name="alert-triangle" size={10} /></span>
                )}
                {!isMismatch && isStale && (
                  <span className="text-[10px] text-yellow-400 font-medium" title={t('modelRouting.staleProvider')}><Icon name="alert-triangle" size={10} /></span>
                )}
                {!isMismatch && !isStale && tier && <TierBadge tier={tier} />}
                {!isMismatch && !isStale && !tier && assignment && <TierBadge tier="unknown" />}
              </div>
              <div className="w-8 shrink-0 flex justify-end">
                {assignment && (
                  <button
                    onClick={() => onAssign(capabilityType, null)}
                    className="text-fg-tertiary hover:text-red-400 transition-colors"
                    title={t('modelRouting.clear')}
                  >
                    <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                    </svg>
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function getTierForModel(allModels: ModelOption[], provider: string, modelId: string): string | undefined {
  const model = allModels.find(m => m.provider === provider && m.modelId === modelId);
  return model?.tier;
}

function SaveIndicator({ status, t }: { status: SaveStatus; t: (key: string) => string }) {
  if (status === 'idle') return null;
  const styles: Record<SaveStatus, string> = {
    idle: '',
    saving: 'text-fg-tertiary',
    saved: 'text-green-400',
    error: 'text-red-400',
  };
  const labels: Record<SaveStatus, string> = {
    idle: '',
    saving: t('modelRouting.saving'),
    saved: t('modelRouting.saved'),
    error: t('modelRouting.saveError'),
  };
  return (
    <div className={`text-xs font-medium transition-opacity ${styles[status]}`}>
      {labels[status]}
    </div>
  );
}

function TierBadge({ tier }: { tier: string }) {
  const colors: Record<string, string> = {
    max: 'bg-purple-500/20 text-purple-400 border-purple-500/30',
    pro: 'bg-blue-500/20 text-blue-400 border-blue-500/30',
    base: 'bg-gray-500/20 text-gray-400 border-gray-500/30',
    unknown: 'bg-gray-500/10 text-fg-tertiary border-border-default',
  };
  return (
    <span className={`px-1.5 py-0.5 text-[9px] rounded font-semibold uppercase border ${colors[tier] ?? colors.unknown}`}>
      {tier === 'unknown' ? '—' : tier}
    </span>
  );
}

function filterModelsForCapability(models: ModelOption[], capabilityType: ModelCapabilityTypeDTO): ModelOption[] {
  if (capabilityType === 'text') {
    // Chat-capable = explicit 'chat' tag, or no media tag. Shared rule: a model
    // may advertise image generation AND chat (e.g. a local diffusion server
    // that also serves /chat/completions) — see lib/modelCapabilities.
    return models.filter(m => isChatCapableModel(m));
  }

  const modeMap: Record<string, string[]> = {
    image_generation: ['image_generation'],
    audio_tts: ['audio_speech'],
    audio_stt: ['audio_transcription'],
    video_generation: ['video_generation'],
  };

  // Dedicated speech tags only — audioOutput/audioInput alone includes multimodal
  // chat models (e.g. gpt-audio) that are not usable as Markus TTS/STT endpoints.
  const capMap: Record<string, string[]> = {
    image_recognition: ['vision'],
    image_generation: ['imageGeneration'],
    audio_tts: ['tts'],
    audio_stt: ['stt'],
    video_generation: ['videoGeneration'],
  };

  const validModes = modeMap[capabilityType];
  const required = capMap[capabilityType];

  return models.filter(m => {
    // For capabilities that require specific model capabilities (e.g. vision),
    // always check capabilities first
    if (m.capabilities && m.capabilities.length > 0 && required) {
      if (required.some(cap => m.capabilities!.includes(cap))) return true;
    }
    // Mode-based matching (e.g. image_generation mode) — but NOT for image_recognition
    // which requires explicit vision capability
    if (validModes && m.mode && validModes.includes(m.mode)) return true;
    return false;
  });
}
