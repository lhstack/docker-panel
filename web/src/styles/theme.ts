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
        siderBg: dark ? '#161920' : '#ffffff',
        headerBg: 'transparent',
      },
      Menu: {
        itemBorderRadius: 8,
        itemMarginInline: 8,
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
