import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { authApi } from '../api/endpoints';
import { getStoredUser, getToken, setStoredUser, setToken, onUnauthorized } from '../api/client';
import type { UserProfile } from '../api/types';
import { useSite } from './SiteContext';

interface AuthState {
  user: UserProfile | null;
  loading: boolean;
  login: (username: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  refresh: () => Promise<void>;
  canOperate: boolean;
  canAdmin: boolean;
  /** 桌面端免登录模式：无登录页、无退出登录 */
  desktop: boolean;
}

const AuthContext = createContext<AuthState | null>(null);

/**
 * 桌面端没有 Token 概念，后端对任何请求都注入本地管理员。
 * 前端仍需要一份 `user` 才能渲染布局，所以这里直接拉 `/auth/me` 拿资料。
 */
function useDesktopSession(desktop: boolean) {
  const [user, setUser] = useState<UserProfile | null>(() => (desktop ? null : getStoredUser<UserProfile>()));
  // 桌面端初始也在 loading，避免先闪一下登录页
  const [loading, setLoading] = useState(desktop || Boolean(getToken()));

  const refresh = useCallback(async () => {
    if (desktop) {
      try {
        const me = await authApi.me();
        setUser(me);
      } catch {
        setUser(null);
      } finally {
        setLoading(false);
      }
      return;
    }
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
  }, [desktop]);

  return { user, setUser, loading, setLoading, refresh };
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const { desktop } = useSite();
  const { user, setUser, loading, refresh } = useDesktopSession(desktop);

  useEffect(() => {
    // 启动时校验本地 token 是否仍有效；桌面端则是取隐式身份资料
    void refresh();
  }, [refresh]);

  useEffect(() => {
    // 桌面端不会出现 401，无需统一清理
    if (desktop) return;
    // 任意请求返回 401 时统一清理登录态
    onUnauthorized(() => {
      setUser(null);
      setStoredUser(null);
    });
  }, [desktop, setUser]);

  const login = useCallback(async (username: string, password: string) => {
    const res = await authApi.login(username, password);
    setToken(res.token);
    setStoredUser(res.user);
    setUser(res.user);
  }, [setUser]);

  const logout = useCallback(async () => {
    try {
      await authApi.logout();
    } catch {
      /* 忽略登出接口异常 */
    }
    setToken(null);
    setStoredUser(null);
    setUser(null);
  }, [setUser]);

  const value = useMemo<AuthState>(
    () => ({
      user,
      loading,
      login,
      logout,
      refresh,
      // 桌面端的隐式身份是管理员，后端也会据此放行全部权限
      canOperate: desktop || (user ? user.role === 'admin' || user.role === 'operator' : false),
      canAdmin: desktop || user?.role === 'admin',
      desktop,
    }),
    [user, loading, login, logout, refresh, desktop],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth 必须在 AuthProvider 内使用');
  return ctx;
}
