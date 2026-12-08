import type { ThemeConfig } from 'antd';

/** 亮/暗主题令牌。桌面与 H5 共用，卡片圆角更大以贴合移动端观感。 */
export function buildTheme(dark: boolean): ThemeConfig {
  return {
    token: {
      colorPrimary: '#1677ff',
      borderRadius: 8,
      fontSize: 14,
      colorBgLayout: dark ? '#14161a' : '#f5f7fa',
      colorBgContainer: dark ? '#1c1f26' : '#ffffff',
      colorBorderSecondary: dark ? '#2a2f3a' : '#eef1f6',
      fontFamily:
        "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif",
    },
    components: {
      Card: { borderRadiusLG: 12 },
      Table: { headerBg: dark ? '#22262f' : '#fafbfc' },
      Layout: {
        // 侧边栏与内容区用同一个容器色，避免深浅两色在深色主题下形成突兀的分层。
        siderBg: dark ? '#161920' : '#ffffff',
        // Sider 用 theme="light" 时会读 lightSiderBg（默认 = colorBgContainer），
        // 不在这里对齐的话，深色下侧边栏会变成 #1c1f26，与菜单的 #161920 又差一档。
        lightSiderBg: dark ? '#161920' : '#ffffff',
        headerBg: 'transparent',
      },
      Menu: {
        itemBorderRadius: 8,
        itemMarginInline: 8,
        // 深色下必须显式指定 itemBg / subMenuItemBg：
        // 之前用 `theme="dark"`，而 antd 的 dark 菜单主题把背景写死成 #001529（深蓝黑），
        // 与上面 siderBg 的 #161920 不是一个色，于是侧边栏出现「菜单一块黑、
        // 下方留白一块灰」的分层（深色截图里的怪异观感就是这么来的）。
        // 这里跟随容器色，菜单与侧边栏融成一片；浅色端保持默认白底。
        itemBg: dark ? '#161920' : '#ffffff',
        subMenuItemBg: dark ? '#161920' : '#ffffff',
        // 选中/悬浮色也跟着主题走，默认的浅色值在深色下会显脏。
        itemSelectedBg: dark ? 'rgba(22,119,255,0.18)' : '#e6f4ff',
        itemHoverBg: dark ? 'rgba(255,255,255,0.06)' : '#f5f5f5',
      },
    },
  };
}

/** 注入 CSS 变量，供 global.css 使用 */
export function applyCssVars(dark: boolean) {
  const root = document.documentElement;
  root.style.setProperty('--dp-bg', dark ? '#14161a' : '#f5f7fa');
  root.style.setProperty('--dp-header-bg', dark ? 'rgba(22,25,32,0.86)' : 'rgba(255,255,255,0.86)');
  root.style.setProperty('--dp-border', dark ? '#2a2f3a' : '#e8ecf3');
  root.style.setProperty('--dp-card-bg', dark ? '#1c1f26' : '#ffffff');
  // 浅色提示区/代码块底色（表单预览、展开的详情等）
  root.style.setProperty('--dp-subtle-bg', dark ? '#23262e' : '#fafafa');
  // 内嵌日志/终端等「始终深色」的面板
  root.style.setProperty('--dp-code-bg', dark ? '#111317' : '#14161a');
  root.style.setProperty('--dp-text-secondary', dark ? '#9aa4b2' : '#8c93a1');
  root.style.colorScheme = dark ? 'dark' : 'light';
  // 同步到 data-theme，供 global.css / 外部样式与自动化检查使用
  root.dataset.theme = dark ? 'dark' : 'light';
  // 移动端浏览器地址栏 / iOS 状态栏按 theme-color 着色，
  // 固定为品牌蓝的话，深色下会出现一条亮带，所以跟着主题走。
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', dark ? '#14161a' : '#f5f7fa');
}
