import { createContext, useContext, useEffect, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { publicApi } from '../api/endpoints';

interface SiteState {
  siteName: string;
  version: string;
  /** 管理员配置的登录公告，未配置则为空串 */
  loginNotice: string;
  /** 服务端默认外观；未配置时为 null，由本地选择/系统偏好接管 */
  defaultTheme: 'light' | 'dark' | 'system' | null;
  /** 桌面端免登录模式 */
  desktop: boolean;
}

const DEFAULT_SITE = 'Docker Panel';
const SiteContext = createContext<SiteState>({
  siteName: DEFAULT_SITE,
  version: '',
  loginNotice: '',
  defaultTheme: null,
  desktop: false,
});

/** 站点级公开配置：登录页与顶栏都依赖它，因此放在最外层且不要求登录。 */
export function SiteProvider({ children }: { children: React.ReactNode }) {
  const { data } = useQuery({
    queryKey: ['public-config'],
    queryFn: publicApi.config,
    staleTime: 5 * 60_000,
    retry: 1,
  });

  const siteName = data?.site_name?.trim() || DEFAULT_SITE;
  const version = data?.version ?? '';
  const loginNotice = data?.login_notice?.trim() ?? '';
  const defaultTheme = data?.default_theme ?? null;
  const desktop = data?.desktop === true;

  useEffect(() => {
    document.title = siteName;
  }, [siteName]);

  const value = useMemo(
    () => ({ siteName, version, loginNotice, defaultTheme, desktop }),
    [siteName, version, loginNotice, defaultTheme, desktop],
  );
  return <SiteContext.Provider value={value}>{children}</SiteContext.Provider>;
}

export function useSite(): SiteState {
  return useContext(SiteContext);
}
