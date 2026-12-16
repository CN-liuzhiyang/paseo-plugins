import type { RpcOutput } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { useEffect, useRef, useState } from "react";
import { queryRunsRpc, type RunChain, type RunFilters, type RunMember } from "../shared/rpc";

export type Records = RpcOutput<typeof queryRunsRpc>;

export interface RecordsCache {
  filters: RunFilters;
  data: Records | null;
  scroll: number;
  expanded: Map<string, boolean>;
  members: Map<string, RunMember[]>;
}

export const clearRunFilters = (): RunFilters => ({ text: "", timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
export const recordsCache = (): RecordsCache => ({
  filters: clearRunFilters(), data: null, scroll: 0, expanded: new Map(), members: new Map(),
});

export function changeRecordFilters(cache: RecordsCache, filters: RunFilters) {
  cache.filters = filters;
  cache.data = null;
  cache.scroll = 0;
  cache.expanded.clear();
  cache.members.clear();
}

export function useRecords(cache: RecordsCache) {
  const query = useRpc(queryRunsRpc);
  const [, render] = useState(0);
  const update = () => render((version) => version + 1);
  const [revision, setRevision] = useState(0);
  const [latest, setLatest] = useState<Records | null>(cache.data);
  const [error, setError] = useState<string | null>(null);
  const [pageError, setPageError] = useState<string | null>(null);
  const [memberErrors, setMemberErrors] = useState<Record<string, string>>({});
  const mounted = useRef(false);
  const cursorInFlight = useRef<Records | null>(null);
  const membersInFlight = useRef(new Map<string, string>());
  const filters = cache.filters;
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      try {
        const data = await query(filters);
        if (cancelled || filters !== cache.filters) return;
        if (data.state === "ok") {
          setLatest(data);
          if (cache.data?.state !== "ok") cache.data = data;
          setError(null);
        } else if (cache.data?.state === "ok") {
          setError(data.detail);
        } else {
          cache.data = data;
          setLatest(data);
          setError(null);
        }
        render((version) => version + 1);
      } catch (failure) {
        if (!cancelled && filters === cache.filters) setError(String(failure));
      }
      if (!cancelled) timer = setTimeout(tick, 5_000);
    };
    timer = setTimeout(tick, filters.text ? 160 : 0);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [cache, filters, query, revision]);

  const setFilters = (next: RunFilters) => {
    changeRecordFilters(cache, next);
    setPageError(null);
    setError(null);
    setMemberErrors({});
    update();
  };
  const refresh = () => {
    if (latest?.state === "ok" && !error && latest.snapshot !== cache.data?.snapshot) {
      cache.data = latest;
      cache.expanded.clear();
      cache.members.clear();
    }
    setPageError(null);
    setMemberErrors({});
    setRevision((value) => value + 1);
  };
  const more = async () => {
    const base = cache.data;
    if (!base || base.next === null || !base.snapshot || cursorInFlight.current === base) return;
    cursorInFlight.current = base;
    setPageError(null);
    try {
      const page = await query({ ...filters, snapshot: base.snapshot, cursor: base.next });
      if (!mounted.current || cache.data !== base) return;
      if (page.state !== "ok") throw new Error(page.detail);
      cache.data = { ...base, chains: [...base.chains, ...page.chains], next: page.next };
      update();
    } catch (failure) {
      if (mounted.current && cache.data === base) setPageError((failure as Error).message);
    } finally {
      if (cursorInFlight.current === base) cursorInFlight.current = null;
    }
  };
  const loadMembers = async (chain: RunChain) => {
    const snapshot = cache.data?.snapshot;
    if (!snapshot || membersInFlight.current.get(chain.key) === snapshot) return;
    membersInFlight.current.set(chain.key, snapshot);
    setMemberErrors((current) => ({ ...current, [chain.key]: "" }));
    try {
      const page = await query({ ...filters, snapshot, chain: chain.key });
      if (!mounted.current || cache.data?.snapshot !== snapshot || cache.filters !== filters) return;
      if (page.state !== "ok") throw new Error(page.detail);
      cache.members.set(chain.key, page.members);
      update();
    } catch (failure) {
      if (mounted.current && cache.data?.snapshot === snapshot && cache.filters === filters) {
        setMemberErrors((current) => ({ ...current, [chain.key]: (failure as Error).message }));
      }
    } finally {
      if (membersInFlight.current.get(chain.key) === snapshot) membersInFlight.current.delete(chain.key);
    }
  };
  const toggle = (chain: RunChain) => {
    const open = cache.expanded.get(chain.key) ?? Boolean(chain.members);
    cache.expanded.set(chain.key, !open);
    update();
    if (!open && !chain.members && !cache.members.has(chain.key)) void loadMembers(chain);
  };
  useEffect(() => {
    // The detail screen may have opened before the member request completed.
    for (const chain of cache.data?.chains ?? []) {
      if (cache.expanded.get(chain.key) && !chain.members && !cache.members.has(chain.key) && !memberErrors[chain.key]) {
        void loadMembers(chain);
      }
    }
  });
  return {
    data: cache.data, filters, setFilters, latest, error, refresh, more, pageError,
    toggle, loadMembers, memberErrors,
  };
}
