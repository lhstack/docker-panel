import { useMemo, useState } from 'react';
import { Avatar, Button, Drawer, Dropdown, Layout, Menu, Radio, Space, Typography } from 'antd';
import {
  DeploymentUnitOutlined,
  AppstoreOutlined,
  BellOutlined,
  BuildOutlined,
  CloudServerOutlined,
  ContainerOutlined,
  DashboardOutlined,
  DatabaseOutlined,
  FileSearchOutlined,
  GlobalOutlined,
  LogoutOutlined,
  MenuOutlined,
  MoonOutlined,
  LaptopOutlined,
  SettingOutlined,
  SunOutlined,
  TeamOutlined,
  HddOutlined,
} from '@ant-design/icons';
import { Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { useSite } from '../contexts/SiteContext';
import { useHost } from '../contexts/HostContext';
import { useBreakpoint } from '../hooks/useBreakpoint';
import { HostSwitcher } from './HostSwitcher';
import { PullProgressButton } from './PullProgress';
import ClusterRequired from './ClusterRequired';
import { roleLabel } from '../utils/format';
import { THEME_LABELS, type ThemeMode } from '../hooks/useThemeMode';

const { Header, Sider, Content } = Layout;

interface NavItem {
  key: string;
  label: string;
  icon: React.ReactNode;
  adminOnly?: boolean;
}

const NAV_ITEMS: NavItem[] = [
  { key: '/', label: '概览', icon: <DashboardOutlined /> },
  { key: '/containers', label: '容器', icon: <ContainerOutlined /> },
  { key: '/images', label: '镜像', icon: <AppstoreOutlined /> },
  { key: '/build', label: '构建镜像', icon: <BuildOutlined /> },
  { key: '/networks', label: '网络', icon: <GlobalOutlined /> },
  { key: '/volumes', label: '存储卷', icon: <DatabaseOutlined /> },
  { key: '/compose', label: '编排', icon: <DeploymentUnitOutlined /> },
  { key: '/alerts', label: '告警', icon: <BellOutlined /> },
  { key: '/hosts', label: '集群', icon: <CloudServerOutlined />, adminOnly: true },
  { key: '/users', label: '用户', icon: <TeamOutlined />, adminOnly: true },
  { key: '/audit', label: '审计日志', icon: <FileSearchOutlined />, adminOnly: true },
  { key: '/settings', label: '设置', icon: <SettingOutlined /> },
];

/** 主题三档：桌面下拉与 H5 抽屉共用同一份文案 */
const THEME_MENU = [
  { key: 'light', label: '浅色' },
  { key: 'dark', label: '深色' },
  { key: 'system', label: '跟随系统' },
];

/** H5 底部导航只保留最高频入口 */
const MOBILE_TABS = [
  { key: '/', label: '概览', icon: <DashboardOutlined /> },
  { key: '/containers', label: '容器', icon: <ContainerOutlined /> },
  { key: '/images', label: '镜像', icon: <AppstoreOutlined /> },
  { key: '/system', label: '系统', icon: <HddOutlined /> },
];

/** 这些页面不依赖具体集群，集群被删空时仍可正常使用 */
const CLUSTER_FREE_PATHS = ['/hosts', '/settings', '/users', '/audit'];

/** 集群被删空时，依赖集群的页面统一换成「去添加集群」引导 */
function ClusterGate() {
  const { empty } = useHost();
  const location = useLocation();
  if (empty && !CLUSTER_FREE_PATHS.some((p) => location.pathname.startsWith(p))) {
    return <ClusterRequired />;
  }
  return <Outlet />;
}

export default function AppLayout({
  dark,
  themeMode,
  onThemeModeChange,
}: {
  dark: boolean;
  themeMode: ThemeMode;
  onThemeModeChange: (v: ThemeMode) => void;
}) {
  const { user, logout, canAdmin, desktop } = useAuth();
  const { siteName } = useSite();
  const { isMobile } = useBreakpoint();
  const navigate = useNavigate();
  const location = useLocation();
  const [collapsed, setCollapsed] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);

  const items = useMemo(
    () =>
      NAV_ITEMS.filter((i) => !i.adminOnly || canAdmin).map((i) => ({
        key: i.key,
        icon: i.icon,
        label: i.label,
      })),
    [canAdmin],
  );

  const selectedKey = useMemo(() => {
    const path = location.pathname;
    if (path === '/') return '/';
    // /containers/xxx 也应高亮「容器」
    const match = NAV_ITEMS.find((i) => path.startsWith(i.key) && i.key !== '/');
    return match?.key ?? path;
  }, [location.pathname]);

  const mobileActive = useMemo(() => {
    const path = location.pathname;
    if (path.startsWith('/containers')) return '/containers';
    if (path.startsWith('/images')) return '/images';
    if (path.startsWith('/system') || path.startsWith('/networks') || path.startsWith('/volumes')) {
      return '/system';
    }
    return '/';
  }, [location.pathname]);

  const userMenu = {
    items: [
      {
        key: 'profile',
        label: (
          <div style={{ lineHeight: 1.4 }}>
            <div style={{ fontWeight: 600 }}>{user?.display_name || user?.username}</div>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {user ? roleLabel(user.role) : ''}
            </Typography.Text>
          </div>
        ),
        disabled: true,
      },
      { type: 'divider' as const },
      { key: 'settings', label: '账号设置', icon: <SettingOutlined /> },
      // 桌面端免登录，没有可登出的会话，不必显示这一项
      ...(desktop
        ? []
        : [{ key: 'logout', label: '退出登录', icon: <LogoutOutlined />, danger: true }]),
    ],
    onClick: ({ key }: { key: string }) => {
      if (key === 'logout') void logout();
      if (key === 'settings') navigate('/settings');
    },
  };

  // ---------------- H5 布局 ----------------
  if (isMobile) {
    return (
      <Layout className="dp-app">
        <Header className="dp-header" style={{ paddingInline: 12 }}>
          <Space size={8} style={{ flex: 1, minWidth: 0, overflow: 'hidden' }}>
            <Button
              type="text"
              icon={<MenuOutlined />}
              onClick={() => setDrawerOpen(true)}
              aria-label="打开菜单"
              style={{ flexShrink: 0 }}
            />
            <div className="dp-logo-mark" style={{ flexShrink: 0 }}>
              D
            </div>
          </Space>
          <Space size={10} style={{ flexShrink: 0 }}>
            <PullProgressButton compact />
            <HostSwitcher compact />
            <Dropdown menu={userMenu} trigger={['click']} placement="bottomRight">
              <Avatar size={28} style={{ background: '#1677ff', cursor: 'pointer' }}>
                {(user?.display_name || user?.username || '?').slice(0, 1).toUpperCase()}
              </Avatar>
            </Dropdown>
          </Space>
        </Header>

        <Content className="dp-content dp-content--mobile">
          <ClusterGate />
        </Content>

        <nav className="dp-tabbar">
          {MOBILE_TABS.map((tab) => (
            <button
              key={tab.key}
              type="button"
              className="dp-tabbar-item"
              data-active={mobileActive === tab.key}
              onClick={() => navigate(tab.key)}
            >
              {tab.icon}
              <span>{tab.label}</span>
            </button>
          ))}
        </nav>

        <Drawer
          placement="left"
          open={drawerOpen}
          onClose={() => setDrawerOpen(false)}
          width={248}
          title={
            <Space>
              <div className="dp-logo-mark">D</div>
              <span>{siteName}</span>
            </Space>
          }
          styles={{ body: { padding: 0 } }}
        >
          <Menu
            mode="inline"
            selectedKeys={[selectedKey]}
            items={items}
            style={{ borderInlineEnd: 'none' }}
            onClick={({ key }) => {
              navigate(key);
              setDrawerOpen(false);
            }}
          />
          <div style={{ padding: 16 }}>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              外观主题
            </Typography.Text>
            <Radio.Group
              value={themeMode}
              onChange={(e) => onThemeModeChange(e.target.value as ThemeMode)}
              optionType="button"
              buttonStyle="solid"
              size="small"
              style={{ display: 'flex', marginTop: 8 }}
            >
              <Radio.Button value="light" style={{ flex: 1, textAlign: 'center' }}>
                浅色
              </Radio.Button>
              <Radio.Button value="dark" style={{ flex: 1, textAlign: 'center' }}>
                深色
              </Radio.Button>
              <Radio.Button value="system" style={{ flex: 1, textAlign: 'center' }}>
                跟随
              </Radio.Button>
            </Radio.Group>
          </div>
        </Drawer>
      </Layout>
    );
  }

  // ---------------- 桌面 / 平板布局 ----------------
  return (
    <Layout className="dp-app" hasSider>
      <Sider
        className="dp-sider"
        // 同样不用 theme="dark"：它会给 Sider 铺上 #001529，盖掉主题令牌里的 siderBg。
        // 深/浅色均由 theme.ts 控制（ColorBgContainer 与 siderBg）。
        theme="light"
        collapsible
        collapsed={collapsed}
        onCollapse={setCollapsed}
        width={216}
        collapsedWidth={64}
        trigger={null}
      >
        <div className="dp-logo">
          <div className="dp-logo-mark">D</div>
          {!collapsed && <span>{siteName}</span>}
        </div>
        <Menu
          mode="inline"
          // 不要用 theme="dark"：antd 的 dark 菜单主题把背景写死成 #001529，
          // 会盖掉我们在主题令牌里设的 siderBg，导致侧边栏一黑一灰分层。
          // 深色下的颜色全部由 theme.ts 的 Menu 令牌控制。
          theme="light"
          selectedKeys={[selectedKey]}
          items={items}
          style={{ borderInlineEnd: 'none' }}
          onClick={({ key }) => navigate(key)}
        />
      </Sider>

      <Layout>
        <Header className="dp-header" style={{ paddingInline: 20 }}>
          <Space size={14}>
            <Button
              type="text"
              icon={<MenuOutlined />}
              onClick={() => setCollapsed((c) => !c)}
              aria-label="折叠菜单"
            />
            <HostSwitcher />
          </Space>
          <Space size={16}>
            {/* 后台拉取进度常驻入口：没有任务时它自己隐藏，不占位 */}
            <PullProgressButton />
            {/* 不用 Tooltip：浮层会盖住按钮本身，连点两次会被挡住；
                这里按钮自带文字标签，语义已经足够明确 */}
            <Dropdown
              trigger={['click']}
              placement="bottomRight"
              menu={{
                selectable: true,
                selectedKeys: [themeMode],
                items: THEME_MENU,
                onClick: ({ key }) => onThemeModeChange(key as ThemeMode),
              }}
            >
              <Button
                type="text"
                title="外观主题"
                icon={themeMode === 'system' ? <LaptopOutlined /> : dark ? <MoonOutlined /> : <SunOutlined />}
              >
                {THEME_LABELS[themeMode]}
              </Button>
            </Dropdown>
            <Dropdown menu={userMenu} trigger={['click']} placement="bottomRight">
              <Space style={{ cursor: 'pointer' }} size={8}>
                <Avatar size={30} style={{ background: '#1677ff' }}>
                  {(user?.display_name || user?.username || '?').slice(0, 1).toUpperCase()}
                </Avatar>
                <div style={{ lineHeight: 1.25 }}>
                  <div style={{ fontSize: 13, fontWeight: 500 }}>
                    {user?.display_name || user?.username}
                  </div>
                  <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                    {user ? roleLabel(user.role) : ''}
                  </Typography.Text>
                </div>
              </Space>
            </Dropdown>
          </Space>
        </Header>

        <Content className="dp-content">
          <ClusterGate />
        </Content>
      </Layout>
    </Layout>
  );
}
