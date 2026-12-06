import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { hostApi } from '../api/endpoints';
import { useAuth } from './AuthContext';
import type { Host } from '../api/types';

interface HostState {
  hosts: Host[];
  hostId?: number;
  host?: Host;
  setHostId: (id: number) => void;
  loading: boolean;
  /** 没有任何集群（或被删至 0 台）：页面应引导用户去「集群管理」添加 */
  empty: boolean;
  refetch: () => void;
}

const HostContext = createContext<HostState | null>(null);
const STORAGE_KEY = 'dp_host_id';

export function HostProvider({ children }: { children: React.ReactNode }) {
  const { user } = useAuth();
  // 未登录时不发起请求，避免登录页出现多余的 401
  const { data: hosts = [], isLoading, isSuccess, refetch } = useQuery({
    queryKey: ['hosts'],
    queryFn: hostApi.list,
    enabled: !!user,
    refetchInterval: 30_000,
    staleTime: 10_000,
  });

  const [hostId, setHostIdState] = useState<number | undefined>(() => {
    const raw = localStorage.getItem(STORAGE_KEY);
    const n = raw ? Number(raw) : NaN;
    return Number.isFinite(n) ? n : undefined;
  });

  /** 上一次见到的默认主机，用于检测「默认主机被改动」 */
  const lastDefaultRef = useRef<number | null>(null);

  useEffect(() => {
    // 只有「确实成功拿到过一次集群列表」时才允许改选择 / 清本地存储。
    //
    // 曾经的 bug：加载中 hosts 是空数组，被当成「集群已被删空」，
    // 于是清掉 localStorage 里的选择，随后回落到默认集群 —— 表现为
    // 「每次刷新页面，用户在集群切换器里选的集群都会被重置」。
    // 登录页同理（未登录时查询是 disabled，hosts 也是空）。
    if (!user || isLoading || !isSuccess) return;

    // 集群确实被删空了：清掉本地选择，否则各页面会拿着不存在的 id 继续请求
    if (!hosts.length) {
      if (hostId !== undefined) {
        setHostIdState(undefined);
        localStorage.removeItem(STORAGE_KEY);
      }
      return;
    }

    const defaultHost = hosts.find((h) => h.is_default === 1);
    const defaultId = defaultHost?.id ?? null;
    const prevDefault = lastDefaultRef.current;
    lastDefaultRef.current = defaultId;

    const current = hosts.find((h) => h.id === hostId);

    // 1) 当前选择已失效（主机被删除）→ 回落到默认主机
    if (!current) {
      const fallback = defaultHost ?? hosts[0];
      setHostIdState(fallback.id);
      localStorage.setItem(STORAGE_KEY, String(fallback.id));
      return;
    }

    // 2) 管理员把另一台主机设为默认 → 前端自动跟随，
    //    避免「后台已切换默认，界面却仍停在旧主机」的困惑
    if (defaultId !== null && prevDefault !== null && defaultId !== prevDefault && defaultId !== hostId) {
      setHostIdState(defaultId);
      localStorage.setItem(STORAGE_KEY, String(defaultId));
    }
  }, [hosts, hostId, isLoading, isSuccess, user]);

  const setHostId = useCallback((id: number) => {
    setHostIdState(id);
    localStorage.setItem(STORAGE_KEY, String(id));
  }, []);

  const value = useMemo<HostState>(
    () => ({
      hosts,
      hostId,
      host: hosts.find((h) => h.id === hostId),
      setHostId,
      loading: isLoading,
      empty: !isLoading && hosts.length === 0,
      refetch,
    }),
    [hosts, hostId, setHostId, isLoading, refetch],
  );

  return <HostContext.Provider value={value}>{children}</HostContext.Provider>;
}

export function useHost(): HostState {
  const ctx = useContext(HostContext);
  if (!ctx) throw new Error('useHost 必须在 HostProvider 内使用');
  return ctx;
}
