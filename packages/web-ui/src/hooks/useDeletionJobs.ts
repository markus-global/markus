/**
 * React binding for the deletion-job store (single row set + single poller).
 *
 * Everything that mutates rows lives in `DeletionJobStore`; this file only reads.
 * Component code must never keep its own copy of a job's status — see
 * lib/deletionJobStore.ts for why that would be a second source of truth.
 */
import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { type DeletionJob, type DeletionJobKind } from '../lib/deletionJobs.ts';
import { deletionJobStore, type DeletionJobStore } from '../lib/deletionJobStore.ts';

export interface DeletionJobsFilter {
  /** Restrict the returned rows to one or more kinds (e.g. the team sidebar shows only `team`). */
  kinds?: DeletionJobKind[];
}

export interface UseDeletionJobsResult {
  jobs: DeletionJob[];
  retry: (id: string) => Promise<DeletionJob | null>;
  dismiss: (id: string) => void;
}

export function useDeletionJobs(
  filter?: DeletionJobsFilter,
  store: DeletionJobStore = deletionJobStore,
): UseDeletionJobsResult {
  const all = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const kindsKey = filter?.kinds?.join(',') ?? '';
  const jobs = useMemo(() => {
    const kinds = kindsKey ? (kindsKey.split(',') as DeletionJobKind[]) : null;
    return kinds ? all.filter(j => kinds.includes(j.kind)) : all;
  }, [all, kindsKey]);

  const retry = useCallback((id: string) => store.retry(id), [store]);
  const dismiss = useCallback((id: string) => store.dismiss(id), [store]);
  return { jobs, retry, dismiss };
}
