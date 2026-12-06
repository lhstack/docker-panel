import { StrictMode, useEffect, useMemo } from 'react';
import { createRoot } from 'react-dom/client';
import { App as AntApp, ConfigProvider, theme as antdTheme } from 'antd';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import zhCN from 'antd/locale/zh_CN';
import { BrowserRouter } from 'react-router-dom';

import App from './App';
import ErrorBoundary from './components/ErrorBoundary';
import { AuthProvider } from './contexts/AuthContext';
import { HostProvider } from './contexts/HostContext';
import { SiteProvider, useSite } from './contexts/SiteContext';
import { applyCssVars, buildTheme } from './styles/theme';
import { applyInitialThemeAttr, useThemeMode } from './hooks/useThemeMode';
import './styles/global.css';

// 在 React 挂载前先套上主题，避免从浅色闪到深色
applyInitialThemeAttr();

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      refetchOnWindowFocus: true,
      staleTime: 5_000,
    },
  },
});

/**
 * 主题与站点配置的关系是「主题要用站点配置里的 default_theme」，
 * 因此 SiteProvider 必须在 ConfigProvider 外层：ConfigProvider 的 props
 * 在渲染时就定好了，没法等内层 Provider 的数据。
 */
function Themed() {
  const { defaultTheme } = useSite();
  const { mode, setMode, dark } = useThemeMode(defaultTheme);

  useEffect(() => {
    applyCssVars(dark);
  }, [dark]);

  const themeConfig = useMemo(
    () => ({
      ...buildTheme(dark),
      algorithm: dark ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm,
    }),
    [dark],
  );

  return (
    <ConfigProvider
      locale={zhCN}
      theme={themeConfig}
      componentSize="middle"
    >
      <AntApp>
        <ErrorBoundary>
          <BrowserRouter>
            <AuthProvider>
              <HostProvider>
                <App dark={dark} themeMode={mode} onThemeModeChange={setMode} />
              </HostProvider>
            </AuthProvider>
          </BrowserRouter>
        </ErrorBoundary>
      </AntApp>
    </ConfigProvider>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <SiteProvider>
        <Themed />
      </SiteProvider>
    </QueryClientProvider>
  </StrictMode>,
);
