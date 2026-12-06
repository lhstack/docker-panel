import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { authApi } from '../api/endpoints';
import { getStoredUser, getToken, setStoredUser, setToken, onUnauthorized } from '../api/client';
import type { UserProfile } from '../api/types';

interface AuthState {
  user: UserProfile | null;
  loading: boolean;
  login: (username: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  refresh: () => Promise<void>;
  canOperate: boolean;
  canAdmin: boolean;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<UserProfile | null>(() => getStoredUser<UserProfile>());
  const [loading, setLoading] = useState(Boolean(getToken()));

  const refresh = useCallback(async () => {
    if (!getToken()) {
      setUser(null);
      setLoading(false);
      return;
    }
    try {
      const me = await authApi.me();
      setUser(me);
      setStoredUser(me);
    } catch {
      setUser(null);
      setStoredUser(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    // 启动时校验本地 token 是否仍有效
    void refresh();
  }, [refresh]);

  useEffect(() => {
    // 任意请求返回 401 时统一清理登录态
    onUnauthorized(() => {
      setUser(null);
      setStoredUser(null);
    });
  }, []);

  const login = useCallback(async (username: string, password: string) => {
    const res = await authApi.login(username, password);
    setToken(res.token);
    setStoredUser(res.user);
    setUser(res.user);
  }, []);

  const logout = useCallback(async () => {
    try {
      await authApi.logout();
    } catch {
      /* 忽略登出接口异常 */
    }
    setToken(null);
    setStoredUser(null);
    setUser(null);
  }, []);

  const value = useMemo<AuthState>(
    () => ({
      user,
      loading,
      login,
      logout,
      refresh,
      canOperate: user ? user.role === 'admin' || user.role === 'operator' : false,
      canAdmin: user?.role === 'admin',
    }),
    [user, loading, login, logout, refresh],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth 必须在 AuthProvider 内使用');
  return ctx;
}
