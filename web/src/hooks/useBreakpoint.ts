import { Grid } from 'antd';

/**
 * 响应式断点封装：
 * - isMobile:  < 768px  （H5 布局：底部导航、单列卡片、抽屉式详情）
 * - isTablet:  768-1024
 * - isDesktop: >= 1024
 * - isCompact: < 1200px（窄屏语义：**排版吸收不了宽表格**）
 */
export function useBreakpoint() {
  const screens = Grid.useBreakpoint();
  const isMobile = !screens.md;
  const isTablet = Boolean(screens.md) && !screens.lg;
  const isDesktop = Boolean(screens.lg);
  /*
   * 为什么需要和 isMobile 分开：
   * 平板（768~1024）走的是桌面布局，但左侧 Sider 固定占 216px，
   * 内容区只剩 ~550px —— 六列的审计日志、五列的网卡表在这个宽度下
   * 右侧列直接看不见（实测 820px 下「结果」「详情」整列消失）。
   * 所以「表格是否该退化成卡片」要按内容区可用宽度判断，而不是按设备类型。
   * 1200px 以下视口减掉 Sider 后仍不足以容纳 980px 级别的表格，统一走卡片。
   */
  const isCompact = !screens.xl;
  return { isMobile, isTablet, isDesktop, isCompact, screens };
}
