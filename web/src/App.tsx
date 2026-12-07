import { Suspense, lazy } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { Spin } from 'antd';
import { useAuth } from './contexts/AuthContext';
import AppLayout from './components/AppLayout';
import type { ThemeMode } from './hooks/useThemeMode';
import LoginPage from './pages/LoginPage';

const OverviewPage = lazy(() => import('./pages/OverviewPage'));
const ContainersPage = lazy(() => import('./pages/ContainersPage'));
const ContainerDetailPage = lazy(() => import('./pages/ContainerDetailPage'));
const ImagesPage = lazy(() => import('./pages/ImagesPage'));
const ImageDetailPage = lazy(() => import('./pages/ImageDetailPage'));
const NetworkDetailPage = lazy(() => import('./pages/NetworkDetailPage'));
const VolumeDetailPage = lazy(() => import('./pages/VolumeDetailPage'));
const NetworksPage = lazy(() => import('./pages/NetworksPage'));
const BuildPage = lazy(() => import('./pages/BuildPage'));
const ComposePage = lazy(() => import('./pages/ComposePage'));
const VolumesPage = lazy(() => import('./pages/VolumesPage'));
const SystemPage = lazy(() => import('./pages/SystemPage'));
const AlertsPage = lazy(() => import('./pages/AlertsPage'));
const HostsPage = lazy(() => import('./pages/HostsPage'));
const UsersPage = lazy(() => import('./pages/UsersPage'));
const AuditPage = lazy(() => import('./pages/AuditPage'));
const SettingsPage = lazy(() => import('./pages/SettingsPage'));

function FullscreenSpin() {
  return (
    <div style={{ display: 'grid', placeItems: 'center', minHeight: '60vh' }}>
      <Spin size="large" tip="加载中…" />
    </div>
  );
}

/** 需要管理员权限的路由守卫 */
function AdminOnly({ children }: { children: React.ReactNode }) {
  const { canAdmin } = useAuth();
  return canAdmin ? <>{children}</> : <Navigate to="/" replace />;
}

export default function App({
  dark,
  themeMode,
  onThemeModeChange,
}: {
  dark: boolean;
  themeMode: ThemeMode;
  onThemeModeChange: (v: ThemeMode) => void;
}) {
  const { user, loading, desktop } = useAuth();

  if (loading) return <FullscreenSpin />;
  // 桌面端后端已免鉴权注入本地管理员，没有登录环节；
  // 若此时仍拿不到 user（例如后端异常），也不能退回登录页。
  if (!user && !desktop) return <LoginPage />;

  return (
    <Suspense fallback={<FullscreenSpin />}>
      <Routes>
        <Route element={<AppLayout dark={dark} themeMode={themeMode} onThemeModeChange={onThemeModeChange} />}>
          <Route path="/" element={<OverviewPage />} />
          <Route path="/containers" element={<ContainersPage />} />
          <Route path="/containers/:id" element={<ContainerDetailPage />} />
          <Route path="/images" element={<ImagesPage />} />
          <Route path="/images/:id" element={<ImageDetailPage />} />
          <Route path="/build" element={<BuildPage />} />
          <Route path="/networks" element={<NetworksPage />} />
          <Route path="/networks/:id" element={<NetworkDetailPage />} />
          <Route path="/volumes" element={<VolumesPage />} />
          <Route path="/volumes/:name" element={<VolumeDetailPage />} />
          <Route path="/compose" element={<ComposePage />} />
          <Route path="/system" element={<SystemPage />} />
          <Route path="/alerts" element={<AlertsPage />} />
          <Route
            path="/hosts"
            element={
              <AdminOnly>
                <HostsPage />
              </AdminOnly>
            }
          />
          <Route
            path="/users"
            element={
              <AdminOnly>
                <UsersPage />
              </AdminOnly>
            }
          />
          <Route
            path="/audit"
            element={
              <AdminOnly>
                <AuditPage />
              </AdminOnly>
            }
          />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
    </Suspense>
  );
}
