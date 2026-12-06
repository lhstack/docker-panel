/** 通用格式化与工具函数。 */
import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime';
import 'dayjs/locale/zh-cn';

dayjs.extend(relativeTime);
dayjs.locale('zh-cn');

export function formatBytes(bytes: number | null | undefined, digits = 1): string {
  if (bytes === null || bytes === undefined || Number.isNaN(bytes)) return '-';
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const i = Math.min(Math.floor(Math.log(Math.abs(bytes)) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** i;
  return `${value.toFixed(i === 0 ? 0 : digits)} ${units[i]}`;
}

export function formatPercent(v: number | null | undefined, digits = 1): string {
  if (v === null || v === undefined || Number.isNaN(v)) return '-';
  return `${v.toFixed(digits)}%`;
}

export function formatTime(ts: number | null | undefined, template = 'YYYY-MM-DD HH:mm:ss'): string {
  if (!ts) return '-';
  return dayjs(ts * 1000).format(template);
}

export function fromNow(ts: number | null | undefined): string {
  if (!ts) return '-';
  return dayjs(ts * 1000).fromNow();
}

/** 容器状态 -> Ant Design Badge 颜色 */
export function stateColor(state: string): string {
  switch (state) {
    case 'running':
      return 'success';
    case 'paused':
      return 'warning';
    case 'restarting':
      return 'processing';
    case 'exited':
    case 'dead':
      return 'error';
    default:
      return 'default';
  }
}

export function stateLabel(state: string): string {
  const map: Record<string, string> = {
    running: '运行中',
    paused: '已暂停',
    exited: '已停止',
    created: '已创建',
    restarting: '重启中',
    removing: '删除中',
    dead: '异常',
  };
  return map[state] ?? state;
}

export function roleLabel(role: string): string {
  return { admin: '管理员', operator: '运维', viewer: '只读' }[role] ?? role;
}

export function metricLabel(metric: string): string {
  return { cpu: 'CPU', memory: '内存', status: '状态', restart: '重启' }[metric] ?? metric;
}

export function operatorLabel(op: string): string {
  return { gt: '大于', lt: '小于', eq: '等于', ne: '不等于' }[op] ?? op;
}

/** 生成短 ID 展示 */
export function shortId(id: string, len = 12): string {
  return id.replace('sha256:', '').slice(0, len);
}

export function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text);
  // 非 HTTPS 环境回退
  const el = document.createElement('textarea');
  el.value = text;
  el.style.position = 'fixed';
  el.style.opacity = '0';
  document.body.appendChild(el);
  el.select();
  document.execCommand('copy');
  document.body.removeChild(el);
  return Promise.resolve();
}

/** 解析容器创建表单里的端口字符串，如 "8080:80/tcp" */
export function parsePort(input: string): { host?: number; container: number; protocol: string } | null {
  const m = input.trim().match(/^(?:(\d+):)?(\d+)(?:\/(tcp|udp))?$/i);
  if (!m) return null;
  return {
    host: m[1] ? Number(m[1]) : undefined,
    container: Number(m[2]),
    protocol: (m[3] ?? 'tcp').toLowerCase(),
  };
}

/** 解析 "host:container:ro" 形式的挂载 */
export function parseVolume(input: string): { host: string; container: string; readonly: boolean } | null {
  const parts = input.trim().split(':');
  if (parts.length < 2) return null;
  const readonly = parts[2] === 'ro';
  return { host: parts[0], container: parts[1], readonly };
}
