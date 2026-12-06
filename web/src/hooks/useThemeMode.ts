import { useCallback, useEffect, useState } from 'react';

export type ThemeMode = 'light' | 'dark' | 'system';

const STORAGE_KEY = 'dp_theme';

/** 本机保存的选择（用户显式点过的），没有则返回 null 表示「未表态」 */
function readUserMode(): ThemeMode | null {
  const raw = localStorage.getItem(STORAGE_KEY);
  return raw === 'light' || raw === 'dark' || raw === 'system' ? raw : null;
}

function systemPrefersDark(): boolean {
  return typeof window !== 'undefined' && !!window.matchMedia
    ? window.matchMedia('(prefers-color-scheme: dark)').matches
    : false;
}

export const THEME_LABELS: Record<ThemeMode, string> = {
  light: '浅色',
  dark: '深色',
  system: '跟随系统',
};

/**
 * 主题模式：
 * - light / dark：用户显式选择
 * - system：跟随操作系统偏好
 *
 * 优先级：本机显式选择 > 服务端 default_theme > 系统偏好
 * 保留服务端这一层的原因：`default_theme` 早就在设置白名单里，
 * 但前端从未读取过，换台设备/浏览器登录就退回浅色。
 *
 * @param serverDefault 服务端下发的默认主题（来自公开配置，由 SiteContext 统一拉取，
 *                      避免每个用主题的地方各发一次请求）
 */
export function useThemeMode(serverDefault: ThemeMode | null) {
  const [userMode, setUserMode] = useState<ThemeMode | null>(readUserMode);
  const [systemDark, setSystemDark] = useState(systemPrefersDark);

  // 跟随系统：系统配色变化时即时切换（无需刷新）
  useEffect(() => {
    if (!window.matchMedia) return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => setSystemDark(mq.matches);
    // Safari < 14 只有 addListener
    if (mq.addEventListener) mq.addEventListener('change', onChange);
    else mq.addListener(onChange);
    return () => {
      if (mq.removeEventListener) mq.removeEventListener('change', onChange);
      else mq.removeListener(onChange);
    };
  }, []);

  const setMode = useCallback((next: ThemeMode) => {
    setUserMode(next);
    localStorage.setItem(STORAGE_KEY, next);
  }, []);

  const resolved: ThemeMode = userMode ?? serverDefault ?? 'system';
  const dark = resolved === 'dark' || (resolved === 'system' && systemDark);

  return { mode: resolved, setMode, dark };
}

/** 首次渲染前就定好主题，避免浅色闪一帧（FOUC） */
export function applyInitialThemeAttr() {
  const stored = readUserMode();
  const dark = stored === 'dark' || (stored !== 'light' && systemPrefersDark());
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
  // 与 applyCssVars 保持一致：地址栏/状态栏配色不能等到 React 挂载后才变
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', dark ? '#14161a' : '#f5f7fa');
}
