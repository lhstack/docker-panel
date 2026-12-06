import { DeleteOutlined, PlusOutlined } from '@ant-design/icons';
import { useQuery } from '@tanstack/react-query';
import {
  Alert,
  AutoComplete,
  Button,
  Divider,
  Form,
  Input,
  InputNumber,
  Select,
  Space,
  Switch,
  Tabs,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import { useMemo, type ReactNode } from 'react';
import { imageApi, networkApi } from '../api/endpoints';
import type { ContainerInspect, NetworkSubnet } from '../api/types';

/**
 * 容器创建 / 编辑共用的表单。
 *
 * 结构化的行编辑器（端口 / 挂载 / 环境变量 / sysctl / ulimit …）取代了原来的
 * 「每行一条文本」TextArea —— 文本框既没法给校验，也表达不了 `ro`、`udp`、
 * `soft:hard` 这些附加属性。表单值保持结构化，由 `toCreatePayload` 序列化成后端 DTO。
 */

export interface PortRow {
  host?: number | null;
  container?: number | null;
  protocol?: string;
}

export interface VolumeRow {
  host?: string;
  container?: string;
  /** rw / ro / z / Z / shared … 留空按读写处理 */
  mode?: string;
}

export interface EnvRow {
  key?: string;
  value?: string;
}

export interface KeyValueRow {
  key?: string;
  value?: string;
}

export interface UlimitRow {
  name?: string;
  soft?: number | null;
  hard?: number | null;
}

export interface TmpfsRow {
  path?: string;
  options?: string;
}

export interface DeviceRow {
  host?: string;
  container?: string;
}

export interface HostMappingRow {
  host?: string;
  ip?: string;
}

/**
 * 一个网络接入行 = 一张网卡。
 *
 * Docker 的 `NetworkingConfig.EndpointsConfig` 本身就是多键 map，
 * 「一个容器接多个网络、各自配静态 IP / 别名」是原生能力；
 * 早期面板把它压成了单个字符串，才让人误以为只能接一张网卡。
 */
export interface NetworkRow {
  name?: string;
  ipv4_address?: string;
  ipv6_address?: string;
  aliases?: string[];
}

export interface ContainerFormValues {
  name?: string;
  image: string;
  cmd?: string;
  entrypoint?: string;
  hostname?: string;
  user?: string;
  working_dir?: string;
  env?: EnvRow[];
  ports?: PortRow[];
  volumes?: VolumeRow[];
  /** 多网卡：每行 = 一个网络端点 */
  networks?: NetworkRow[];
  /**
   * 旧版单网络字段。
   *
   * 表单已经不再用它（改为 `networks` 数组），但 `toCreatePayload` 仍会
   * 透传一次：脚本 / 旧调用方构造的表单值里如果只有 `network`，
   * 不能因此静默丢掉网络接入。
   */
  network?: string;
  ipv4_address?: string;
  ipv6_address?: string;
  aliases?: string[];
  restart_policy: string;
  restart_max_retries?: number | null;
  auto_start: boolean;
  tty?: boolean;
  stdin_open?: boolean;
  privileged?: boolean;
  readonly_rootfs?: boolean;
  auto_remove?: boolean;
  memory_limit_mb?: number | null;
  memory_reservation_mb?: number | null;
  memory_swap_mb?: number | null;
  cpu_limit?: number | null;
  cpu_shares?: number | null;
  cpuset_cpus?: string;
  pids_limit?: number | null;
  shm_size_mb?: number | null;
  sysctls?: KeyValueRow[];
  ulimits?: UlimitRow[];
  tmpfs?: TmpfsRow[];
  devices?: DeviceRow[];
  extra_hosts?: HostMappingRow[];
  dns?: string[];
  cap_add?: string[];
  cap_drop?: string[];
  security_opt?: string[];
  log_driver?: string;
  /** 日志选项：结构化的键值对（`max-size` → `10m`），不再是一整行字符串 */
  log_options?: KeyValueRow[];
}

const trimOrUndef = (s?: string | null): string | undefined => {
  const t = (s ?? '').trim();
  return t === '' ? undefined : t;
};

const numOrNull = (v?: number | null): number | null => (v === undefined ? null : v);

/**
 * 把参数数组编码成一行文本，保证 `decodeArgs(encodeArgs(x)) === x`。
 *
 * 这是编辑容器最容易出错的地方：`Cmd ["nginx","-g","daemon off;"]` 直接用空格
 * 拼成 `nginx -g daemon off;`，再按空格拆回就变成 4 段 —— `off;` 会被 nginx
 * 当成未知选项，容器无限重启（真实日志：`nginx: invalid option: "off;"`）。
 * 所以只要参数里含空格或引号，就整体加引号。
 */
export function encodeArgs(args?: string[] | null): string {
  return (args ?? [])
    .map((a) => (/[\s"']/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a))
    .join(' ');
}

/** 空格分词，但保留引号内的整体（`nginx -g 'daemon off;'` → 3 段）。 */
export function splitArgs(input?: string): string[] {
  const s = (input ?? '').trim();
  if (!s) return [];
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      // 只在「反斜杠 + 引号 / 反斜杠」时才当转义序列（encodeArgs 的产物）。
      // 否则保留原字符：Windows 路径 \`C:\path\with space\` 里的反斜杠不能被吃掉。
      if (ch === '\\' && (s[i + 1] === quote || s[i + 1] === '\\')) {
        cur += s[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) out.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

const hasMode = (mode: string | undefined, want: string): boolean =>
  (mode ?? '')
    .split(',')
    .map((m) => m.trim().toLowerCase())
    .includes(want);

/**
 * 日志选项的兼容展开。
 *
 * 用户常把 `max-size=10m / max-file=3` 整串粘进「名字」那一格（后端也兼容
 * 这种整行写法）。这里按 `/`、`,`、`;`、换行拆开并逐段解析，保证提交出去的
 * 永远是结构化键值对 —— 否则 Docker 会把整串当成一个未知的 option 名。
 */
export function expandLogOptionRows(rows?: KeyValueRow[]): Array<{ key: string; value: string }> {
  const out: Array<{ key: string; value: string }> = [];
  for (const row of rows ?? []) {
    const raw = (row?.key ?? '').trim();
    if (raw === '') continue;
    const value = (row?.value ?? '').trim();
    const parts = raw
      .split(/[\/,;\n]/)
      .map((seg) => seg.trim())
      .filter((seg) => seg !== '');
    // 单段（最常见的写法）直接用格子里的值
    if (parts.length <= 1) {
      out.push({ key: raw, value });
      continue;
    }
    for (const seg of parts) {
      const i = seg.indexOf('=');
      if (i > 0) out.push({ key: seg.slice(0, i).trim(), value: seg.slice(i + 1).trim() });
      else out.push({ key: seg, value: '' });
    }
  }
  return out.filter((r) => r.key !== '');
}

/** 表单值 → 后端请求体。 */
export function toCreatePayload(values: ContainerFormValues) {
  const ports = (values.ports ?? [])
    .filter((p) => p && p.container !== null && p.container !== undefined)
    .map((p) => ({
      host: p.host ?? undefined,
      container: Number(p.container),
      protocol: (p.protocol ?? 'tcp').toLowerCase(),
    }));

  const volumes = (values.volumes ?? [])
    .map((v) => ({
      host: trimOrUndef(v?.host) ?? '',
      container: trimOrUndef(v?.container) ?? '',
      mode: trimOrUndef(v?.mode),
    }))
    // 「点了添加但没填」的行直接丢弃，不该被当成一条挂载提交上去。
    // 只填一半的行由 validateForm 在前面拦下，这里再进行一次兜底过滤。
    .filter((v) => v.host !== '' && v.container !== '')
    .map((v) => ({
      host: v.host,
      container: v.container,
      readonly: hasMode(v.mode, 'ro'),
      mode: v.mode,
    }));

  const env = (values.env ?? [])
    .map((e) => ({ key: trimOrUndef(e?.key) ?? '', value: e?.value ?? '' }))
    .filter((e) => e.key !== '')
    .map((e) => `${e.key}=${e.value}`);

  const kv = (rows?: KeyValueRow[]) =>
    (rows ?? [])
      .map((r) => ({ key: trimOrUndef(r?.key) ?? '', value: (r?.value ?? '').trim() }))
      .filter((r) => r.key !== '')
      .map((r) => ({ key: r.key, value: r.value }));

  const strings = (rows?: (string | undefined)[]) =>
    (rows ?? []).map((s) => trimOrUndef(s) ?? '').filter((s) => s !== '');

  return {
    name: trimOrUndef(values.name),
    image: values.image.trim(),
    cmd: splitArgs(values.cmd),
    // 留空 = 沿用镜像默认。这里不能把空字符串当成「清空 ENTRYPOINT」：
    // 用户「输入后又删空」是最常见的动作，误判会把镜像的入口命令抹掉。
    entrypoint: trimOrUndef(values.entrypoint) ? splitArgs(values.entrypoint) : null,
    hostname: trimOrUndef(values.hostname),
    user: trimOrUndef(values.user),
    working_dir: trimOrUndef(values.working_dir),
    env,
    ports,
    volumes,
    network: trimOrUndef(values.network),
    // 多网卡：只有真正选了网络的行才发出去（行编辑器会留下空行）
    networks: (values.networks ?? [])
      .map((n) => ({
        name: trimOrUndef(n?.name) ?? '',
        ipv4_address: trimOrUndef(n?.ipv4_address),
        ipv6_address: trimOrUndef(n?.ipv6_address),
        aliases: (n?.aliases ?? [])
          .map((s) => (s ?? '').trim())
          .filter((s) => s !== ''),
      }))
      .filter((n) => n.name !== ''),
    ipv4_address: trimOrUndef(values.ipv4_address),
    ipv6_address: trimOrUndef(values.ipv6_address),
    aliases: strings(values.aliases),
    restart_policy: values.restart_policy,
    restart_max_retries:
      values.restart_policy === 'on-failure' ? numOrNull(values.restart_max_retries) : null,
    auto_start: Boolean(values.auto_start),
    tty: Boolean(values.tty),
    stdin_open: Boolean(values.stdin_open),
    privileged: Boolean(values.privileged),
    readonly_rootfs: Boolean(values.readonly_rootfs),
    auto_remove: Boolean(values.auto_remove),
    memory_limit_mb: numOrNull(values.memory_limit_mb),
    memory_reservation_mb: numOrNull(values.memory_reservation_mb),
    memory_swap_mb: numOrNull(values.memory_swap_mb),
    cpu_limit: numOrNull(values.cpu_limit),
    cpu_shares: numOrNull(values.cpu_shares),
    cpuset_cpus: trimOrUndef(values.cpuset_cpus),
    pids_limit: numOrNull(values.pids_limit),
    shm_size_mb: numOrNull(values.shm_size_mb),
    sysctls: kv(values.sysctls),
    ulimits: (values.ulimits ?? [])
      .map((u) => ({
        name: trimOrUndef(u?.name) ?? '',
        soft: numOrNull(u?.soft),
        hard: numOrNull(u?.hard),
      }))
      .filter((u) => u.name !== '')
      .map((u) => ({ name: u.name, soft: u.soft ?? 0, hard: u.hard ?? u.soft ?? 0 })),
    tmpfs: (values.tmpfs ?? [])
      .map((t) => ({ path: trimOrUndef(t?.path) ?? '', options: trimOrUndef(t?.options) }))
      .filter((t) => t.path !== '')
      .map((t) => (t.options ? `${t.path}:${t.options}` : t.path)),
    devices: (values.devices ?? [])
      .map((d) => ({ host: trimOrUndef(d?.host) ?? '', container: trimOrUndef(d?.container) }))
      .filter((d) => d.host !== '')
      .map((d) => (d.container ? `${d.host}:${d.container}` : d.host)),
    extra_hosts: (values.extra_hosts ?? [])
      .map((h) => ({ host: trimOrUndef(h?.host) ?? '', ip: trimOrUndef(h?.ip) ?? '' }))
      .filter((h) => h.host !== '' && h.ip !== '')
      .map((h) => `${h.host}:${h.ip}`),
    dns: strings(values.dns),
    cap_add: strings(values.cap_add),
    cap_drop: strings(values.cap_drop),
    security_opt: strings(values.security_opt),
    log_driver: trimOrUndef(values.log_driver),
    // 日志选项：始终发结构化的键值对（用户整串粘进来也在这里拆开）
    log_options: expandLogOptionRows(values.log_options),
  };
}

/**
 * 校验：端口容器端必填且唯一，挂载源/目标必填，环境变量 KEY 合法。
 * 返回人话错误信息，调用方直接 message.error 即可。
 */
export function validateForm(values: ContainerFormValues): string | null {
  const seen = new Set<string>();
  for (const p of values.ports ?? []) {
    if (p?.container === null || p?.container === undefined) {
      if (p?.host) return '端口映射缺少容器端口';
      continue;
    }
    // Docker 允许多个宿主端口指向同一容器端口（-p 8080:80 -p 9090:80），
    // 所以只有「宿主端口 + 容器端口 + 协议」全相同才算重复。
    const key = `${p.host ?? 'random'}:${p.container}/${(p.protocol ?? 'tcp').toLowerCase()}`;
    if (seen.has(key)) return `端口映射重复：${key}`;
    seen.add(key);
  }

  for (const v of values.volumes ?? []) {
    const host = trimOrUndef(v?.host);
    const container = trimOrUndef(v?.container);
    if (!host && !container) continue;
    if (!host || !container) return '目录挂载的「源」与「容器内路径」都要填';
    if (!container.startsWith('/')) return `挂载目标必须是绝对路径：${container}`;
  }

  for (const e of values.env ?? []) {
    const key = trimOrUndef(e?.key);
    if (key && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      return `环境变量名不合法：${key}（仅允许字母、数字、下划线，且不能以数字开头）`;
    }
  }

  for (const s of values.sysctls ?? []) {
    const key = trimOrUndef(s?.key);
    if (key && !/^[a-z0-9_.-]+$/i.test(key)) return `sysctl 名称不合法：${key}`;
  }

  // 多网卡：同一网络不能接两次（Docker 会拒绝重复端点），
  // host / none 是「网络模式」，与其它网卡互斥。
  const seenNets = new Set<string>();
  for (const n of values.networks ?? []) {
    const name = trimOrUndef(n?.name);
    if (!name) continue;
    if (seenNets.has(name)) return `网络重复接入：${name}`;
    seenNets.add(name);
    if ((name === 'host' || name === 'none') && (values.networks ?? []).some((o) => {
      const other = trimOrUndef(o?.name);
      return other && other !== name;
    })) {
      return `网络模式 ${name} 不能与其它网络同时使用`;
    }
    const v4 = trimOrUndef(n?.ipv4_address);
    if (v4 && !/^((25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(25[0-5]|2[0-4]\d|1?\d?\d)$/.test(v4)) {
      return `静态 IPv4 格式不正确：${v4}`;
    }
    const v6 = trimOrUndef(n?.ipv6_address);
    if (v6 && !/^[0-9a-fA-F:]+$/.test(v6)) {
      return `静态 IPv6 格式不正确：${v6}`;
    }
  }

  // 日志选项：每行必须是 `key=value`（或只有 key 的布尔项），
  // 且日志驱动必须填 —— 只填选项不填驱动时 Docker 会静默忽略。
  // 与提交时用同一套展开逻辑：整串粘贴也按多行校验，不会误报「名称不合法」
  const logRows = expandLogOptionRows(values.log_options);
  if (logRows.length > 0 && !trimOrUndef(values.log_driver)) {
    return '填写了日志选项，请同时选择日志驱动（通常为 json-file）';
  }
  for (const r of logRows) {
    if (!/^[A-Za-z0-9._-]+$/.test(r.key)) {
      return `日志选项名称不合法：${r.key}`;
    }
    if (r.key === 'max-size' && !/^\d+[bkmg]$/i.test(r.value)) {
      return `max-size 需要带单位（如 10m / 1g）：${r.value}`;
    }
    if (r.key === 'max-file' && !/^\d+$/.test(r.value)) {
      return `max-file 必须是正整数：${r.value}`;
    }
  }

  for (const t of values.tmpfs ?? []) {
    const path = trimOrUndef(t?.path);
    if (path && !path.startsWith('/')) return `tmpfs 路径必须是绝对路径：${path}`;
  }

  return null;
}

/**
 * 从容器 inspect 反推表单初始值。
 *
 * inspect 已经是完整的运行参数快照，不需要再存一份面板侧配置
 * （那样反而会与真实容器漂移）。
 */
export function fromInspect(info: ContainerInspect | undefined): Partial<ContainerFormValues> {
  if (!info) return {};

  const cfg = info.Config ?? {};
  const host = info.HostConfig ?? {};

  const ports: PortRow[] = Object.entries(host.PortBindings ?? {}).flatMap(([key, list]) => {
    const [container, proto = 'tcp'] = key.split('/');
    if (!list?.length) {
      return [{ host: null, container: Number(container), protocol: proto }];
    }
    // 一个容器端口可以挂多个宿主端口，逐个展开才不会在编辑时丢掉映射
    return list.map((bind) => ({
      host: bind?.HostPort ? Number(bind.HostPort) : null,
      container: Number(container),
      protocol: proto,
    }));
  });

  const volumes: VolumeRow[] = (host.Binds ?? []).map((bind) => {
    const [src, dst, ...rest] = bind.split(':');
    return { host: src, container: dst, mode: rest.join(',') || 'rw' };
  });

  const env: EnvRow[] = (cfg.Env ?? []).map((line) => {
    const i = line.indexOf('=');
    return i < 0 ? { key: line, value: '' } : { key: line.slice(0, i), value: line.slice(i + 1) };
  });

  const sysctls: KeyValueRow[] = Object.entries(host.Sysctls ?? {}).map(([key, value]) => ({
    key,
    value,
  }));

  const ulimits: UlimitRow[] = (host.Ulimits ?? []).map((u) => ({
    name: u.Name,
    soft: u.Soft ?? null,
    hard: u.Hard ?? null,
  }));

  const tmpfs: TmpfsRow[] = Object.entries(host.Tmpfs ?? {}).map(([path, options]) => ({
    path,
    options,
  }));

  const devices: DeviceRow[] = (host.Devices ?? []).map((d) => ({
    host: d.PathOnHost,
    container: d.PathInContainer,
  }));

  const extraHosts: HostMappingRow[] = (host.ExtraHosts ?? []).map((line) => {
    const i = line.lastIndexOf(':');
    return i < 0 ? { host: line, ip: '' } : { host: line.slice(0, i), ip: line.slice(i + 1) };
  });

  // 多网卡回填：inspect 的 Networks 是「网络名 → 端点」，逐个还原成表单行。
  //
  // 静态 IP 只存在于 IPAMConfig（容器自动获取的地址不会写进这里）。
  // 不回填的话，「编辑 → 保存」会静默把用户配置的静态 IP 丢掉。
  // 别名同理：它是**按网络**存的，不能像以前那样把所有网络的别名揉成一堆
  // 塞进全局字段 —— 那样重建后每个网络都会拿到全部的别名。
  const networks: NetworkRow[] = Object.entries(info.NetworkSettings?.Networks ?? {}).map(
    ([netName, ep]) => ({
      name: netName,
      ipv4_address: ep?.IPAMConfig?.IPv4Address || undefined,
      ipv6_address: ep?.IPAMConfig?.IPv6Address || undefined,
      aliases: (ep?.Aliases ?? []).filter(Boolean),
    }),
  );
  // host / none 属于「网络模式」而非端点：它们不能带静态 IP / 别名，
  // 单独用一行表示，让用户知道当前容器没有独立网卡。
  if (networks.length === 0) {
    const mode = host.NetworkMode;
    if (mode === 'host' || mode === 'none') {
      networks.push({ name: mode, aliases: [] });
    }
  }

  return {
    name: (info.Name ?? '').replace(/^\//, '') || undefined,
    image: cfg.Image ?? '',
    // 必须用可逆编码：直接用空格拼接会把 `daemon off;` 拆成两段
    cmd: encodeArgs(cfg.Cmd),
    entrypoint: cfg.Entrypoint ? encodeArgs(cfg.Entrypoint) : undefined,
    hostname: cfg.Hostname || undefined,
    user: cfg.User || undefined,
    working_dir: cfg.WorkingDir || undefined,
    env,
    ports,
    volumes,
    networks,
    restart_policy: (host.RestartPolicy?.Name as string) ?? 'unless-stopped',
    restart_max_retries: host.RestartPolicy?.MaximumRetryCount || undefined,
    auto_start: info.State?.Running ?? true,
    tty: Boolean(cfg.Tty),
    stdin_open: Boolean(cfg.OpenStdin),
    privileged: Boolean(host.Privileged),
    readonly_rootfs: Boolean(host.ReadonlyRootfs),
    auto_remove: Boolean(host.AutoRemove),
    memory_limit_mb: host.Memory ? Math.round(host.Memory / 1024 / 1024) : undefined,
    memory_reservation_mb: host.MemoryReservation
      ? Math.round(host.MemoryReservation / 1024 / 1024)
      : undefined,
    memory_swap_mb: host.MemorySwap ? Math.round(host.MemorySwap / 1024 / 1024) : undefined,
    cpu_limit: host.NanoCpus ? host.NanoCpus / 1_000_000_000 : undefined,
    cpu_shares: host.CpuShares || undefined,
    cpuset_cpus: host.CpusetCpus || undefined,
    pids_limit: host.PidsLimit ?? undefined,
    shm_size_mb: host.ShmSize ? Math.round(host.ShmSize / 1024 / 1024) : undefined,
    sysctls,
    ulimits,
    tmpfs,
    devices,
    extra_hosts: extraHosts,
    dns: host.Dns ?? [],
    cap_add: host.CapAdd ?? [],
    cap_drop: host.CapDrop ?? [],
    security_opt: host.SecurityOpt ?? [],
    log_driver: host.LogConfig?.Type || undefined,
    log_options: Object.entries(host.LogConfig?.Config ?? {}).map(([key, value]) => ({
      key,
      value,
    })),
  };
}

/** 行编辑器外壳：一组可增删的行 + 空态提示。 */
function EditableRows({
  name,
  addLabel,
  emptyRow,
  hint,
  variant,
  children,
}: {
  name: string;
  addLabel: string;
  emptyRow: Record<string, unknown>;
  hint?: string;
  /** 行类型标记，窄屏下按行类型分别排版（见 global.css 的 .cf-mount 等） */
  variant?: 'mount' | 'device' | 'env' | 'kv';
  children: (fieldName: number, index: number) => ReactNode;
}) {
  return (
    <Form.List name={name}>
      {(fields, { add, remove }) => (
        <div className="cf-rows">
          {fields.length === 0 && hint && (
            <Typography.Text type="secondary" className="cf-empty">
              {hint}
            </Typography.Text>
          )}
          {fields.map((field, index) => (
            <div className="cf-row" key={field.key}>
              <div className={variant ? `cf-row-fields cf-${variant}` : 'cf-row-fields'}>
                {children(field.name, index)}
              </div>
              <Tooltip title="删除该行">
                <Button
                  type="text"
                  size="small"
                  danger
                  aria-label="删除该行"
                  icon={<DeleteOutlined />}
                  onClick={() => remove(field.name)}
                />
              </Tooltip>
            </div>
          ))}
          <Button
            type="dashed"
            size="small"
            block
            icon={<PlusOutlined />}
            onClick={() => add(emptyRow)}
          >
            {addLabel}
          </Button>
        </div>
      )}
    </Form.List>
  );
}

const PROTOCOLS = [
  { value: 'tcp', label: 'TCP' },
  { value: 'udp', label: 'UDP' },
  { value: 'sctp', label: 'SCTP' },
];

const VOLUME_MODES = [
  { value: 'rw', label: 'rw（读写）' },
  { value: 'ro', label: 'ro（只读）' },
  { value: 'z', label: 'z（共享 SELinux 标签）' },
  { value: 'Z', label: 'Z（独占 SELinux 标签）' },
  { value: 'cached', label: 'cached（macOS 缓存）' },
  { value: 'delegated', label: 'delegated（macOS 弱一致）' },
];

const COMMON_SYSCTLS = [
  'net.ipv4.ip_forward',
  'net.ipv4.conf.all.route_localnet',
  'net.core.somaxconn',
  'net.ipv4.tcp_tw_reuse',
  'net.ipv4.ip_local_port_range',
  'vm.max_map_count',
  'fs.inotify.max_user_watches',
  'kernel.msgmax',
];

const COMMON_ULIMITS = ['nofile', 'nproc', 'memlock', 'core', 'stack', 'nofile', 'as', 'rtprio'];

const LOG_OPTION_KEYS = [
  'max-size',
  'max-file',
  'compress',
  'mode',
  'tag',
  'labels',
  'env',
  'env-regex',
  'max-buffer-size',
];

const LOG_DRIVERS = [
  { value: 'json-file', label: 'json-file（默认）' },
  { value: 'local', label: 'local' },
  { value: 'journald', label: 'journald' },
  { value: 'syslog', label: 'syslog' },
  { value: 'none', label: 'none（不记录）' },
];

const FIELD = { marginBottom: 14 } as const;

/**
 * 镜像选择框：antd `Select mode="tags"` 风格 —— 已有镜像可搜索可选，也可自由输入。
 *
 * 为什么不用 `maxCount={1}`：rc-select 在达到 maxCount 后会把输入区锁成只读，
 * 用户已经选了一个镜像后**没法再改成别的**（也删不掉后重打），体验很差。
 * 这里用「数组包裹单个字符串」的方式承载：对外仍是普通字符串，
 * 对内是 tags 数组，取最后一次选择/输入的值，因此永远可输入、可替换。
 */
function ImageSelect({
  value,
  onChange,
  options,
  loading,
  placeholder,
  // Form.Item 会注入 id 供 <label for> 关联；不往下传的话
  // 标签点不动、`getByLabel('镜像')` 之类的无障碍查询也会失效。
  id,
}: {
  value?: string;
  onChange?: (value: string) => void;
  options: { value: string; label: string }[];
  loading?: boolean;
  placeholder?: string;
  id?: string;
}) {
  const current = value ? [value] : [];
  return (
    <Select
      id={id}
      mode="tags"
      value={current}
      onChange={(next: string[]) => {
        // 选择已有项是「追加」，输入新名字是「回车追加」；
        // 两种情况下最后一个才是用户最新意图。
        const last = next.length > 0 ? next[next.length - 1] : '';
        onChange?.(last.trim());
      }}
      showSearch
      allowClear
      placeholder={placeholder}
      loading={loading}
      options={options}
      // 镜像名是单个 token，不能被逗号/空格拆开
      tokenSeparators={[]}
      filterOption={(input, option) =>
        String(option?.value ?? '')
          .toLowerCase()
          .includes(input.trim().toLowerCase())
      }
      notFoundContent="没有匹配的本地镜像，回车即可使用输入的名字"
      style={{ width: '100%' }}
    />
  );
}

function GridItem({
  full,
  className,
  children,
}: {
  full?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      className={['cf-cell', full ? 'cf-full' : '', className ?? ''].filter(Boolean).join(' ')}
    >
      {children}
    </div>
  );
}

/**
 * 表单主体。外层用 `<Form form={form} layout="vertical">` 包住并传 `initialValues`。
 *
 * 用 Tabs 把字段按主题分区：弹窗横向铺开，高度就不会随着字段增加一路拉长。
 */
/**
 * 一张网卡（一行）。
 *
 * 单独抽成组件是为了能对该行用 `Form.useWatch`：用户选了哪张网络，就要立刻
 * 告诉他能填哪个静态 IP —— 否则他得先去别处 `docker network inspect` 查网段，
 * 「设置静态 IP」这个功能等于不可用。
 */
function NetCardRow({
  fieldName,
  networkOptions,
  loading,
  subnetsOf,
  usableRange,
  occupiedOf,
  onRemove,
}: {
  fieldName: number;
  networkOptions: { value: string; label: string }[];
  loading: boolean;
  subnetsOf: (name?: string) => NetworkSubnet[];
  usableRange: (cidr?: string | null, gateway?: string | null) => string | null;
  /** 该网络里已被容器占用的 IPv4，用于避开冲突 */
  occupiedOf: (name?: string) => string[];
  onRemove: () => void;
}) {
  const form = Form.useFormInstance<ContainerFormValues>();
  const selected: string | undefined = Form.useWatch(['networks', fieldName, 'name'], form);
  const subnets = subnetsOf(selected);
  const occupied = occupiedOf(selected);
  const v4 = subnets.find((x) => x.subnet && !x.subnet.includes(':'));
  const v6 = subnets.find((x) => x.subnet && x.subnet.includes(':'));
  const isMode = selected === 'host' || selected === 'none';
  const suggested = v4 ? suggestIp(v4, occupied) : '';

  return (
    <div className="cf-row cf-net-card" data-testid={`net-card-${fieldName}`}>
      <div className="cf-row-fields cf-net">
        <Form.Item name={[fieldName, 'name']} style={{ flex: 1 }}>
          <Select
            showSearch
            placeholder="选择网络"
            options={networkOptions}
            loading={loading}
            aria-label="网络"
          />
        </Form.Item>
        <Form.Item name={[fieldName, 'ipv4_address']} style={{ flex: 1 }}>
          <Input
            placeholder={v4?.subnet ? `静态 IPv4（如 ${suggested}）` : '静态 IPv4（可留空）'}
            allowClear
            aria-label="静态 IPv4"
            disabled={isMode}
          />
        </Form.Item>
      </div>
      <div className="cf-row-fields cf-net">
        <Form.Item name={[fieldName, 'ipv6_address']} style={{ flex: 1 }}>
          <Input
            placeholder={v6?.subnet ? `静态 IPv6（网段 ${v6.subnet}）` : '静态 IPv6（可留空）'}
            allowClear
            aria-label="静态 IPv6"
            disabled={isMode}
          />
        </Form.Item>
        <Form.Item name={[fieldName, 'aliases']} style={{ flex: 1 }}>
          <Select
            mode="tags"
            open={false}
            placeholder="别名，如 web, api"
            tokenSeparators={[',', ' ']}
            aria-label="网络别名"
            disabled={isMode}
          />
        </Form.Item>
      </div>

      {/* 选中网络后立刻给出网段 / 网关 / 可用范围，用户不用去别处查 */}
      {selected && !isMode && (
        <div className="cf-net-hint" data-testid={`net-hint-${fieldName}`}>
          {subnets.length === 0 ? (
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {loading ? '正在读取网段…' : `网络 ${selected} 没有固定网段（Docker 会从地址池动态分配），静态 IP 可能被拒绝`}
            </Typography.Text>
          ) : (
            <Space direction="vertical" size={2} style={{ width: '100%' }}>
              {subnets.map((sn, i) => {
                const range = usableRange(sn.subnet, sn.gateway);
                return (
                  <Typography.Text
                    key={`${sn.subnet}-${i}`}
                    type="secondary"
                    style={{ fontSize: 12 }}
                    className="dp-mono dp-wrap"
                  >
                    网段 {sn.subnet ?? '-'}
                    {sn.gateway ? ` · 网关 ${sn.gateway}` : ''}
                    {range ? ` · 可填 ${range}` : ''}
                  </Typography.Text>
                );
              })}
              <Space size={6} wrap>
                {suggested && (
                  <Button
                    size="small"
                    type="link"
                    style={{ padding: 0, height: 18, fontSize: 12 }}
                    onClick={() => form.setFieldValue(['networks', fieldName, 'ipv4_address'], suggested)}
                  >
                    填入建议地址 {suggested}
                  </Button>
                )}
              </Space>
              {v4?.gateway && (
                <Typography.Text type="secondary" style={{ fontSize: 11 }} className="dp-wrap">
                  别填网关本身（{v4.gateway} 已被 Docker 占用）
                </Typography.Text>
              )}
              {occupied.length > 0 && (
                <Typography.Text
                  type="secondary"
                  style={{ fontSize: 11 }}
                  className="dp-mono dp-wrap"
                >
                  已被占用 {occupied.slice(0, 6).join(', ')}
                  {occupied.length > 6 ? ` 等 ${occupied.length} 个` : ''}（网关已排除）
                </Typography.Text>
              )}
            </Space>
          )}
        </div>
      )}

      <Tooltip title="删除该网卡">
        <Button
          type="text"
          size="small"
          danger
          aria-label="删除该网卡"
          icon={<DeleteOutlined />}
          onClick={onRemove}
        />
      </Tooltip>
    </div>
  );
}

/**
 * 给一个「大概率可用」的静态地址：从网段第 2 个地址（第 1 个通常是网关）开始，
 * 跳过已被其它容器占用的地址。纯 IPv4；解析不了就返回空串（调用方据此不显示）。
 */
export function suggestIp(subnet?: NetworkSubnet | null, occupied: string[] = []): string {
  const cidr = subnet?.subnet;
  if (!cidr || cidr.includes(':')) return '';
  const [addr, bitsRaw] = cidr.split('/');
  const bits = Number(bitsRaw);
  const octets = (addr ?? '').split('.').map(Number);
  if (!Number.isInteger(bits) || bits < 8 || bits > 30 || octets.length !== 4) return '';
  const gateway = subnet?.gateway;
  const base = octets.slice(0, 3).join('.');
  const taken = new Set(occupied.map((ip) => ip.split('/')[0]));
  if (gateway) taken.add(gateway);
  // 优先 .2 起的低位地址；被占了就往后找，最多试到 .40
  for (let host = 2; host <= 40; host += 1) {
    const candidate = `${base}.${host}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base}.2`;
}

export function ContainerFormFields({
  showName = true,
  imagePlaceholder = 'nginx:1.25-alpine',
  hostId,
}: {
  showName?: boolean;
  imagePlaceholder?: string;
  hostId?: number;
}) {
  const netQuery = useQuery({
    queryKey: ['networks', hostId],
    queryFn: () => networkApi.list(hostId),
    staleTime: 30_000,
  });

  /**
   * 网络名 → 网段信息。
   *
   * 用户给容器配静态 IP 时，必须知道这张网卡的地址段（例如 172.20.0.0/16 里
   * 172.20.0.2~172.20.255.254 可用），否则只能去别处翻 `docker network inspect`。
   * 这里把 `IPAM.Config` 的网段 / 网关直接带进下拉选项与行内提示。
   */
  const networkByName = new Map((netQuery.data ?? []).map((n) => [n.name, n]));

  /** 一张网卡的可选地址段（IPv4 / IPv6 分开，含网关） */
  const subnetsOf = (name?: string) => {
    const net = name ? networkByName.get(name) : undefined;
    const rows = net?.subnets ?? [];
    // list 接口在 IPAM 为空时会退化成单段 subnet/gateway，这里兼容一下
    if (rows.length === 0 && net?.subnet) {
      return [{ subnet: net.subnet, gateway: net.gateway, ip_range: null, auxiliary: {} }];
    }
    return rows;
  };

  /**
   * 该网络里已被占用的 IPv4（`docker network inspect` 的 `Containers`）。
   * 静态 IP 冲突时 Docker 会直接报 `Address already in use`，提前列出来最省事。
   */
  const occupiedOf = (name?: string): string[] => {
    const net = name ? networkByName.get(name) : undefined;
    return (net?.endpoints ?? [])
      .map((e) => (e.ipv4 ?? '').split('/')[0])
      .filter((ip) => ip.length > 0);
  };

  /** 把 "172.20.0.0/16" 画成「可用范围」文案；解析失败就原样返回网段 */
  const usableRange = (cidr?: string | null, gateway?: string | null): string | null => {
    if (!cidr) return null;
    const [addr, bitsRaw] = cidr.split('/');
    const bits = Number(bitsRaw);
    const octets = (addr ?? '').split('.').map(Number);
    if (!Number.isInteger(bits) || bits < 0 || bits > 32 || octets.length !== 4 || octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) {
      return null;
    }
    const toInt = (o: number[]) => ((o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3]) >>> 0;
    const toIp = (n: number) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    const network = (toInt(octets) & mask) >>> 0;
    const broadcast = (network | (~mask >>> 0)) >>> 0;
    // /31、/32 没有「网络号 + 广播地址」的损失，可用范围就是全体
    let first = bits >= 31 ? network : network + 1;
    const last = bits >= 31 ? broadcast : broadcast - 1;
    // 网关已被 Docker 占用，从「可填」范围里排除（否则提示与「不要填网关」自相矛盾）
    if (gateway === toIp(first)) first += 1;
    if (last < first) return null;
    return `${toIp(first)} ~ ${toIp(last)}`;
  };

  const networkOptions = [
    { value: 'bridge', label: 'bridge（默认桥接）' },
    { value: 'host', label: 'host（共用宿主网络）' },
    { value: 'none', label: 'none（不联网）' },
    ...(netQuery.data ?? [])
      .filter((n) => !['bridge', 'host', 'none'].includes(n.name))
      .map((n) => {
        const v4 = subnetsOf(n.name).find((x) => x.subnet && !x.subnet.includes(':'));
        return {
          value: n.name,
          label: v4?.subnet ? `${n.name} · ${v4.subnet}` : n.name,
        };
      }),
  ];

  /**
   * 已有镜像列表，供镜像栏下拉选择。
   *
   * 只用 `mode="tags"` 而不加 `options` 的话，用户仍然得凭记忆手打完整 tag；
   * 反过来只用普通 `Select` 又会被「本地还没有的镜像」挡住（面板支持自动拉取）。
   * tags + options 正好是「可选可输入」。
   */
  const imageQuery = useQuery({
    queryKey: ['images', hostId],
    queryFn: () => imageApi.list(hostId),
    staleTime: 60_000,
    enabled: hostId !== undefined,
  });
  const imageOptions = useMemo(
    () =>
      (imageQuery.data ?? [])
        .flatMap((img) => img.tags)
        // `<none>:<none>` 是悬空镜像的占位标签，选中它没有意义
        .filter((t) => t && !t.includes('<none>'))
        .sort((a, b) => a.localeCompare(b))
        .map((tag) => ({ value: tag, label: tag })),
    [imageQuery.data],
  );

  const netForm = Form.useFormInstance<ContainerFormValues>();
  const restartPolicy = Form.useWatch('restart_policy', netForm);
  const privileged = Boolean(Form.useWatch('privileged', netForm));

  return (
    <Tabs
      size="small"
      className="cf-tabs"
      // 切换分区时重置滚动：弹窗主体是固定高度的滚动容器，
      // 不重置会停在上一个分区的位置，新分区看起来像从中途开始。
      onChange={() => {
        const body = document.querySelector('.container-form-modal .ant-modal-body');
        if (body) body.scrollTop = 0;
      }}
      items={[
        {
          key: 'basic',
          label: '基础',
          forceRender: true,
          children: (
            <div className="cf-grid">
              <GridItem full>
                <Form.Item
                  name="image"
                  label="镜像"
                  style={FIELD}
                  rules={[{ required: true, message: '请输入或选择镜像' }]}
                  extra="可从已有镜像中选择，也可直接输入新镜像（本地没有时会自动拉取）"
                >
                  <ImageSelect
                    placeholder={imagePlaceholder}
                    loading={imageQuery.isLoading}
                    options={imageOptions}
                  />
                </Form.Item>
              </GridItem>
              {showName && (
                <GridItem>
                  <Form.Item
                    name="name"
                    label="容器名称"
                    style={FIELD}
                    extra="留空由 Docker 自动生成"
                    rules={[
                      { pattern: /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/, message: '仅允许字母数字与 _ . -' },
                    ]}
                  >
                    <Input placeholder="my-web" allowClear />
                  </Form.Item>
                </GridItem>
              )}
              <GridItem>
                <Form.Item
                  name="hostname"
                  label="主机名"
                  style={FIELD}
                  rules={[{ pattern: /^[a-zA-Z0-9][a-zA-Z0-9.-]*$/, message: '主机名不合法' }]}
                >
                  <Input placeholder="web-01" allowClear />
                </Form.Item>
              </GridItem>
              <GridItem>
                <Form.Item name="user" label="运行用户" style={FIELD} extra="uid / 用户名，如 1000:1000">
                  <Input placeholder="root" allowClear />
                </Form.Item>
              </GridItem>
              <GridItem>
                <Form.Item name="working_dir" label="工作目录" style={FIELD}>
                  <Input placeholder="/app" allowClear />
                </Form.Item>
              </GridItem>
              <GridItem>
                <Form.Item
                  name="cmd"
                  label="启动命令（CMD）"
                  style={FIELD}
                  extra="留空沿用镜像默认；引号内视为一个参数"
                >
                  <Input placeholder="nginx -g 'daemon off;'" allowClear />
                </Form.Item>
              </GridItem>
              <GridItem>
                <Form.Item
                  name="entrypoint"
                  label="入口命令（ENTRYPOINT）"
                  style={FIELD}
                  extra="留空沿用镜像默认；填写则覆盖"
                >
                  <Input placeholder="/docker-entrypoint.sh" allowClear />
                </Form.Item>
              </GridItem>
              <GridItem>
                <Form.Item name="restart_policy" label="重启策略" style={FIELD}>
                  <Select
                    options={[
                      { value: 'no', label: '不自动重启' },
                      { value: 'always', label: '总是重启' },
                      { value: 'unless-stopped', label: '除非手动停止' },
                      { value: 'on-failure', label: '失败时重启' },
                    ]}
                  />
                </Form.Item>
              </GridItem>
              <GridItem>
                <Form.Item
                  name="restart_max_retries"
                  label="最大重试次数"
                  style={FIELD}
                  extra={restartPolicy === 'on-failure' ? '留空表示无限重试' : '仅「失败时重启」有效'}
                >
                  <InputNumber
                    min={0}
                    max={1000}
                    disabled={restartPolicy !== 'on-failure'}
                    style={{ width: '100%' }}
                    placeholder="不限制"
                  />
                </Form.Item>
              </GridItem>
              <GridItem full>
                <div className="cf-switches-row">
                  <Form.Item name="auto_start" label="创建后立即启动" valuePropName="checked" style={{ marginBottom: 0 }}>
                    <Switch />
                  </Form.Item>
                  <Form.Item name="tty" label="分配 TTY" valuePropName="checked" style={{ marginBottom: 0 }}>
                    <Switch />
                  </Form.Item>
                  <Form.Item name="stdin_open" label="保持 stdin" valuePropName="checked" style={{ marginBottom: 0 }}>
                    <Switch />
                  </Form.Item>
                </div>
              </GridItem>
            </div>
          ),
        },
        {
          key: 'network',
          label: '网络与端口',
          forceRender: true,
          children: (
            <div className="cf-grid">
              <GridItem full>
                <Divider orientation="left" plain style={{ marginTop: 0 }}>
                  端口映射
                </Divider>
                <EditableRows
                  name="ports"
                  addLabel="添加端口映射"
                  hint="还没有端口映射。容器端口必填，宿主机端口留空表示随机分配。"
                  emptyRow={{ host: null, container: null, protocol: 'tcp' }}
                >
                  {(field) => (
                    <>
                      <Form.Item
                        name={[field, 'host']}
                        rules={[{ type: 'number', min: 1, max: 65535, message: '1-65535' }]}
                      >
                        <InputNumber
                          min={1}
                          max={65535}
                          placeholder="宿主端口"
                          style={{ width: '100%' }}
                        />
                      </Form.Item>
                      <span className="cf-arrow">→</span>
                      <Form.Item
                        name={[field, 'container']}
                        rules={[{ required: true, message: '容器端口必填' }]}
                      >
                        <InputNumber
                          min={1}
                          max={65535}
                          placeholder="容器端口"
                          style={{ width: '100%' }}
                        />
                      </Form.Item>
                      <Form.Item name={[field, 'protocol']} className="cf-proto">
                        <Select options={PROTOCOLS} popupMatchSelectWidth={false} />
                      </Form.Item>
                    </>
                  )}
                </EditableRows>
              </GridItem>

              <GridItem full>
                <Divider orientation="left" plain>
                  网络（多网卡）
                </Divider>
                <Typography.Text type="secondary" className="cf-empty" style={{ display: 'block', marginBottom: 6 }}>
                  可以添加多行，每行是一张网卡（一个 Docker 网络），静态 IP / 别名按行各自生效。
                  `host` 与 `none` 是网络模式，只能单独使用。
                </Typography.Text>
                <Form.List name="networks">
                  {(fields, { add, remove }) => (
                    <div className="cf-rows">
                      {fields.length === 0 && (
                        <Typography.Text type="secondary" className="cf-empty">
                          未接入任何网络，将由 Docker 接到默认 bridge。
                        </Typography.Text>
                      )}
                      {fields.map((field) => (
                        <NetCardRow
                          key={field.key}
                          fieldName={field.name}
                          networkOptions={networkOptions}
                          loading={netQuery.isLoading}
                          subnetsOf={subnetsOf}
                          usableRange={usableRange}
                          occupiedOf={occupiedOf}
                          onRemove={() => remove(field.name)}
                        />
                      ))}
                      <Button
                        type="dashed"
                        size="small"
                        block
                        icon={<PlusOutlined />}
                        onClick={() => add({ name: '', aliases: [] })}
                      >
                        添加网卡
                      </Button>
                    </div>
                  )}
                </Form.List>
              </GridItem>
            </div>
          ),
        },
        {
          key: 'storage',
          label: '存储',
          forceRender: true,
          children: (
            <div className="cf-grid">
              <GridItem full>
                <Divider orientation="left" plain style={{ marginTop: 0 }}>
                  目录挂载 / 卷
                </Divider>
                <EditableRows
                  name="volumes"
                  variant="mount"
                  addLabel="添加挂载"
                  hint="源以 / 开头是宿主机目录，否则是具名卷；容器内路径必须是绝对路径。"
                  emptyRow={{ host: '', container: '', mode: 'rw' }}
                >
                  {(field) => (
                    <>
                      <Form.Item
                        name={[field, 'host']}
                        rules={[{ required: true, message: '填写源' }]}
                      >
                        <Input placeholder="/srv/www 或 myvolume" />
                      </Form.Item>
                      <span className="cf-arrow">→</span>
                      <Form.Item
                        name={[field, 'container']}
                        rules={[
                          { required: true, message: '填写容器内路径' },
                          { pattern: /^\//, message: '必须是绝对路径' },
                        ]}
                      >
                        <Input placeholder="/usr/share/nginx/html" />
                      </Form.Item>
                      <Form.Item name={[field, 'mode']} className="cf-mode">
                        <Select options={VOLUME_MODES} popupMatchSelectWidth={false} />
                      </Form.Item>
                    </>
                  )}
                </EditableRows>
              </GridItem>

              <GridItem>
                <Divider orientation="left" plain>
                  tmpfs 内存盘
                </Divider>
                <EditableRows
                  name="tmpfs"
                  addLabel="添加 tmpfs"
                  hint="把目录挂到内存，容器停止即丢失。"
                  emptyRow={{ path: '', options: '' }}
                >
                  {(field) => (
                    <>
                      <Form.Item name={[field, 'path']} rules={[{ pattern: /^\//, message: '绝对路径' }]}>
                        <Input placeholder="/tmp" />
                      </Form.Item>
                      <Form.Item name={[field, 'options']}>
                        <Input placeholder="size=64m" />
                      </Form.Item>
                    </>
                  )}
                </EditableRows>
              </GridItem>

              <GridItem>
                <Divider orientation="left" plain>
                  设备透传
                </Divider>
                <EditableRows
                  name="devices"
                  variant="device"
                  addLabel="添加设备"
                  hint="例如 /dev/dri 或 /dev/sda:/dev/xvda"
                  emptyRow={{ host: '', container: '' }}
                >
                  {(field) => (
                    <>
                      <Form.Item name={[field, 'host']} rules={[{ required: true, message: '宿主设备' }]}>
                        <Input placeholder="/dev/dri" />
                      </Form.Item>
                      <span className="cf-arrow">→</span>
                      <Form.Item name={[field, 'container']}>
                        <Input placeholder="容器内同名可留空" />
                      </Form.Item>
                    </>
                  )}
                </EditableRows>
              </GridItem>
            </div>
          ),
        },
        {
          key: 'env',
          label: '环境变量',
          forceRender: true,
          children: (
            <div className="cf-grid">
              <GridItem full>
                <EditableRows
                  name="env"
                  variant="env"
                  addLabel="添加环境变量"
                  hint="还没有环境变量。KEY 只能用字母、数字与下划线。"
                  emptyRow={{ key: '', value: '' }}
                >
                  {(field) => (
                    <>
                      <Form.Item
                        name={[field, 'key']}
                        style={{ maxWidth: 280 }}
                        rules={[
                          {
                            pattern: /^[A-Za-z_][A-Za-z0-9_]*$/,
                            message: '仅允许字母、数字、下划线',
                          },
                        ]}
                      >
                        <Input placeholder="TZ" />
                      </Form.Item>
                      <span className="cf-arrow">=</span>
                      <Form.Item name={[field, 'value']}>
                        <Input placeholder="Asia/Shanghai" />
                      </Form.Item>
                    </>
                  )}
                </EditableRows>
                <Space size={8} wrap style={{ marginTop: 12 }}>
                  <Typography.Text type="secondary">快捷添加：</Typography.Text>
                  {[
                    { key: 'TZ', value: 'Asia/Shanghai' },
                    { key: 'LANG', value: 'C.UTF-8' },
                    { key: 'PUID', value: '1000' },
                    { key: 'PGID', value: '1000' },
                  ].map((preset) => (
                    <Tag
                      key={preset.key}
                      style={{ cursor: 'pointer' }}
                      onClick={() => {
                        const cur = netForm.getFieldValue('env') ?? [];
                        netForm.setFieldValue('env', [
                          ...cur.filter(
                            (e: EnvRow | undefined) => (e?.key ?? '').trim() !== preset.key,
                          ),
                          preset,
                        ]);
                      }}
                    >
                      + {preset.key}
                    </Tag>
                  ))}
                </Space>
              </GridItem>
            </div>
          ),
        },
        {
          key: 'system',
          label: '系统与资源',
          forceRender: true,
          children: (
            <div className="cf-grid">
              <GridItem full>
                <Space size={24} wrap className="cf-switches">
                  <Form.Item
                    name="privileged"
                    label={
                      <Space size={4}>
                        特权模式
                        <Tooltip title="容器获得宿主机的全部能力，等同 root 权限，请谨慎开启">
                          <Typography.Text type="secondary">(?)</Typography.Text>
                        </Tooltip>
                      </Space>
                    }
                    valuePropName="checked"
                    style={FIELD}
                  >
                    <Switch />
                  </Form.Item>
                  <Form.Item name="readonly_rootfs" label="只读根文件系统" valuePropName="checked" style={FIELD}>
                    <Switch />
                  </Form.Item>
                  <Form.Item
                    name="auto_remove"
                    label="退出后自动删除"
                    valuePropName="checked"
                    style={FIELD}
                  >
                    <Switch />
                  </Form.Item>
                </Space>
              </GridItem>

              {privileged && (
                <GridItem full>
                  <Alert
                    type="warning"
                    showIcon
                    style={{ marginBottom: 12 }}
                    message="已开启特权模式：容器将拥有宿主机全部设备与内核能力，仅用于必须的系统级场景。"
                  />
                </GridItem>
              )}

              <GridItem full>
                <Divider orientation="left" plain style={{ marginTop: 0 }}>
                  资源限制
                </Divider>
                {/* 用 cf-grid 而不是 antd Row/Col：Row 的负 margin 会比弹窗内容区宽 8px，
                    内容本身没溢出，却会多出一条横向滚动条。 */}
                <div className="cf-grid cf-grid-compact">
                  <GridItem>
                    <Form.Item name="memory_limit_mb" label="内存上限 (MB)" style={FIELD}>
                      <InputNumber min={6} max={1024 * 512} style={{ width: '100%' }} placeholder="不限制" />
                    </Form.Item>
                  </GridItem>
                  <GridItem>
                    <Form.Item name="memory_swap_mb" label="内存+swap (MB)" style={FIELD} extra="-1 为不限">
                      <InputNumber min={-1} max={1024 * 512} style={{ width: '100%' }} placeholder="不限制" />
                    </Form.Item>
                  </GridItem>
                  <GridItem>
                    <Form.Item name="memory_reservation_mb" label="内存软限制 (MB)" style={FIELD}>
                      <InputNumber min={6} max={1024 * 512} style={{ width: '100%' }} placeholder="不限制" />
                    </Form.Item>
                  </GridItem>
                  <GridItem>
                    <Form.Item name="shm_size_mb" label="shm 大小 (MB)" style={FIELD} extra="默认 64">
                      <InputNumber min={1} max={65536} style={{ width: '100%' }} placeholder="64" />
                    </Form.Item>
                  </GridItem>
                  <GridItem>
                    <Form.Item name="cpu_limit" label="CPU 上限 (核)" style={FIELD}>
                      <InputNumber min={0.1} max={128} step={0.5} style={{ width: '100%' }} placeholder="不限制" />
                    </Form.Item>
                  </GridItem>
                  <GridItem>
                    <Form.Item name="cpu_shares" label="CPU 权重 (shares)" style={FIELD} extra="相对权重，默认 1024">
                      <InputNumber min={2} max={262144} style={{ width: '100%' }} placeholder="1024" />
                    </Form.Item>
                  </GridItem>
                  <GridItem>
                    <Form.Item name="cpuset_cpus" label="绑定 CPU 核" style={FIELD}>
                      <Input placeholder="0-2,4" allowClear />
                    </Form.Item>
                  </GridItem>
                  <GridItem>
                    <Form.Item name="pids_limit" label="进程数上限 (PID)" style={FIELD} extra="-1 为不限">
                      <InputNumber min={-1} max={4194304} style={{ width: '100%' }} placeholder="不限制" />
                    </Form.Item>
                  </GridItem>
                </div>
              </GridItem>

              <GridItem>
                <Divider orientation="left" plain style={{ marginTop: 0 }}>
                  sysctl 内核参数
                </Divider>
                <EditableRows
                  name="sysctls"
                  variant="kv"
                  addLabel="添加 sysctl"
                  hint="例如 net.core.somaxconn = 1024"
                  emptyRow={{ key: '', value: '' }}
                >
                  {(field) => (
                    <>
                      <Form.Item
                        name={[field, 'key']}
                        style={{ flex: 2 }}
                        rules={[
                          { pattern: /^[a-z0-9_.-]+$/i, message: 'sysctl 名称不合法' },
                        ]}
                      >
                        {/* AutoComplete 而非 Select：内核参数成千上万，只给固定几个选项等于禁止自定义 */}
                        <AutoComplete
                          placeholder="net.core.somaxconn"
                          options={COMMON_SYSCTLS.map((v) => ({ value: v }))}
                          filterOption={(input, option) =>
                            (option?.value ?? '').toLowerCase().includes(input.toLowerCase())
                          }
                        />
                      </Form.Item>
                      <span className="cf-arrow">=</span>
                      <Form.Item name={[field, 'value']} style={{ flex: 1 }}>
                        <Input placeholder="1024" />
                      </Form.Item>
                    </>
                  )}
                </EditableRows>
                <Space size={8} wrap style={{ marginTop: 8 }}>
                  <Typography.Text type="secondary">快捷添加：</Typography.Text>
                  {['net.ipv4.ip_forward', 'net.core.somaxconn', 'vm.max_map_count'].map((key) => (
                    <Tag
                      key={key}
                      style={{ cursor: 'pointer' }}
                      onClick={() => {
                        const cur = netForm.getFieldValue('sysctls') ?? [];
                        if (cur.some((r: KeyValueRow | undefined) => r?.key === key)) return;
                        netForm.setFieldValue('sysctls', [...cur, { key, value: '' }]);
                      }}
                    >
                      + {key.split('.').slice(-1)[0]}
                    </Tag>
                  ))}
                </Space>
              </GridItem>

              <GridItem>
                <Divider orientation="left" plain style={{ marginTop: 0 }}>
                  ulimit
                </Divider>
                <EditableRows
                  name="ulimits"
                  variant="kv"
                  addLabel="添加 ulimit"
                  hint="例如 nofile 1024 / 2048（soft / hard）"
                  emptyRow={{ name: '', soft: null, hard: null }}
                >
                  {(field) => (
                    <>
                      <Form.Item
                        name={[field, 'name']}
                        style={{ flex: 1.2 }}
                        rules={[{ required: true, message: '填写 limit 名称' }]}
                      >
                        {/* 同理：ulimit 名称也允许自由输入（各发行版支持的项不完全一致） */}
                        <AutoComplete
                          placeholder="nofile"
                          options={COMMON_ULIMITS.map((v) => ({ value: v }))}
                          filterOption={(input, option) =>
                            (option?.value ?? '').toLowerCase().includes(input.toLowerCase())
                          }
                        />
                      </Form.Item>
                      <Form.Item name={[field, 'soft']} style={{ flex: 1 }}>
                        <InputNumber min={-1} placeholder="soft" style={{ width: '100%' }} />
                      </Form.Item>
                      <Form.Item name={[field, 'hard']} style={{ flex: 1 }}>
                        <InputNumber min={-1} placeholder="hard" style={{ width: '100%' }} />
                      </Form.Item>
                    </>
                  )}
                </EditableRows>
              </GridItem>

            </div>
          ),
        },
        {
          key: 'advanced',
          label: '高级',
          forceRender: true,
          children: (
            <div className="cf-grid">
              <GridItem>
                <Divider orientation="left" plain>
                  能力与安全
                </Divider>
                <Form.Item name="cap_add" label="增加 capabilities" style={FIELD} extra="如 SYS_TIME、NET_ADMIN">
                  <Select mode="tags" open={false} placeholder="NET_ADMIN" tokenSeparators={[',', ' ']} />
                </Form.Item>
                <Form.Item name="cap_drop" label="移除 capabilities" style={FIELD} extra="如 ALL、NET_RAW">
                  <Select mode="tags" open={false} placeholder="ALL" tokenSeparators={[',', ' ']} />
                </Form.Item>
                <Form.Item name="security_opt" label="安全选项" style={FIELD} extra="如 no-new-privileges、seccomp=unconfined">
                  <Select
                    mode="tags"
                    open={false}
                    placeholder="no-new-privileges"
                    tokenSeparators={[',']}
                  />
                </Form.Item>
              </GridItem>

              <GridItem>
                <Divider orientation="left" plain>
                  DNS 与 hosts
                </Divider>
                <Form.Item name="dns" label="DNS 服务器" style={FIELD} extra="留空沿用宿主机配置">
                  <Select mode="tags" open={false} placeholder="223.5.5.5" tokenSeparators={[',', ' ']} />
                </Form.Item>
                <EditableRows
                  name="extra_hosts"
                  variant="kv"
                  addLabel="添加 hosts 记录"
                  hint="相当于 --add-host，例如 db.local → 10.0.0.5"
                  emptyRow={{ host: '', ip: '' }}
                >
                  {(field) => (
                    <>
                      <Form.Item name={[field, 'host']} style={{ flex: 1 }}>
                        <Input placeholder="db.local" />
                      </Form.Item>
                      <span className="cf-arrow">→</span>
                      <Form.Item name={[field, 'ip']} style={{ flex: 1 }}>
                        <Input placeholder="10.0.0.5" />
                      </Form.Item>
                    </>
                  )}
                </EditableRows>
              </GridItem>

              <GridItem full>
                <Divider orientation="left" plain>
                  日志
                </Divider>
                <div className="cf-grid cf-grid-compact">
                  <GridItem>
                    <Form.Item name="log_driver" label="日志驱动" style={FIELD}>
                      <Select allowClear placeholder="默认（json-file）" options={LOG_DRIVERS} />
                    </Form.Item>
                  </GridItem>
                </div>
                <Form.Item
                  label="日志选项"
                  style={FIELD}
                  extra={
                    <span style={{ fontSize: 12 }}>
                      一行一个选项：左边填名字、右边填值，例如 <span className="dp-mono">max-size</span> ={' '}
                      <span className="dp-mono">10m</span>、<span className="dp-mono">max-file</span> ={' '}
                      <span className="dp-mono">3</span>。多个选项就加多行。
                      <br />
                      也兼容把 <span className="dp-mono">max-size=10m / max-file=3</span>{' '}
                      整串粘进「名字」格，会自动按 <span className="dp-mono">/</span>、逗号、换行拆开。
                      <br />
                      只对 json-file / local 驱动生效；不设上限时日志会无限增长。
                    </span>
                  }
                >
                  <Form.List name="log_options">
                    {(fields, { add, remove }) => (
                      <div className="cf-rows">
                        {fields.length === 0 && (
                          <Typography.Text type="secondary" className="cf-empty">
                            还没有日志选项。点下面的「常用组合」一键加上 max-size / max-file。
                          </Typography.Text>
                        )}
                        {fields.map((field) => (
                          <div className="cf-row" key={field.key}>
                            <div className="cf-row-fields cf-kv">
                              <Form.Item name={[field.name, 'key']} style={{ flex: 1 }}>
                                <AutoComplete
                                  placeholder="max-size"
                                  options={LOG_OPTION_KEYS.map((v) => ({ value: v }))}
                                  filterOption={(input, option) =>
                                    (option?.value ?? '').toLowerCase().includes(input.toLowerCase())
                                  }
                                  aria-label="日志选项名"
                                />
                              </Form.Item>
                              <span className="cf-arrow">=</span>
                              <Form.Item name={[field.name, 'value']} style={{ flex: 1 }}>
                                <Input placeholder="10m" aria-label="日志选项值" />
                              </Form.Item>
                            </div>
                            <Tooltip title="删除该选项">
                              <Button
                                type="text"
                                size="small"
                                danger
                                aria-label="删除该日志选项"
                                icon={<DeleteOutlined />}
                                onClick={() => remove(field.name)}
                              />
                            </Tooltip>
                          </div>
                        ))}
                        <Space size={8} wrap>
                          <Button
                            type="dashed"
                            size="small"
                            icon={<PlusOutlined />}
                            onClick={() => add({ key: '', value: '' })}
                          >
                            添加日志选项
                          </Button>
                          <Button
                            size="small"
                            onClick={() => {
                              // 常用组合：轮转 10MB × 3 份。直接覆盖已有同名项，
                              // 避免用户点两次后出现重复的 max-size。
                              const current: KeyValueRow[] =
                                (netForm.getFieldValue('log_options') as KeyValueRow[]) ?? [];
                              const keep = current.filter(
                                (r) => r?.key !== 'max-size' && r?.key !== 'max-file',
                              );
                              netForm.setFieldValue('log_options', [
                                ...keep,
                                { key: 'max-size', value: '10m' },
                                { key: 'max-file', value: '3' },
                              ]);
                              if (!netForm.getFieldValue('log_driver')) {
                                netForm.setFieldValue('log_driver', 'json-file');
                              }
                            }}
                          >
                            常用组合：max-size=10m / max-file=3
                          </Button>
                        </Space>
                      </div>
                    )}
                  </Form.List>
                </Form.Item>
              </GridItem>
            </div>
          ),
        },
      ]}
    />
  );
}

/** 表单默认值（创建与编辑未回填时使用）。 */
export const CONTAINER_FORM_DEFAULTS: Partial<ContainerFormValues> = {
  restart_policy: 'unless-stopped',
  auto_start: true,
  tty: false,
  stdin_open: false,
  privileged: false,
  readonly_rootfs: false,
  auto_remove: false,
  ports: [],
  volumes: [],
  env: [],
  sysctls: [],
  ulimits: [],
  tmpfs: [],
  devices: [],
  extra_hosts: [],
  dns: [],
  aliases: [],
  cap_add: [],
  cap_drop: [],
  security_opt: [],
  networks: [],
  log_options: [],
};
