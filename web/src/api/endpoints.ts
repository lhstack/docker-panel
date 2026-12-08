/** 领域 API 封装：与后端路由一一对应。 */
import { api, getToken } from './client';
import type {
  AlertEvent,
  HostPayload,
  AlertRule,
  AuditLog,
  Container,
  ContainerInspect,
  ContainerShellList,
  ContainerStats,
  BuildContextUpload,
  DaemonConfigResp,
  BuildHistoryItem,
  ComposeProject,
  ComposeProjectFile,
  ComposeValidateResult,
  ContainerFileContent,
  ContainerFileListing,
  NetworkCreatePayload,
  DiskUsage,
  Host,
  Image,
  ImageDetail,
  ImageDockerfile,
  LoginResp,
  Network,
  NotifyChannel,
  Overview,
  Paged,
  ProcessInfo,
  PullTask,
  SystemInfo,
  TrendPoint,
  SkillsAccess,
  UserProfile,
  Volume,
  VolumeCreatePayload,
} from './types';

export const authApi = {
  login: (username: string, password: string) =>
    api.post<LoginResp>('/auth/login', { username, password }),
  me: () => api.get<UserProfile>('/auth/me'),
  logout: () => api.post<{ ok: boolean }>('/auth/logout'),
  changePassword: (old_password: string, new_password: string) =>
    api.post<{ ok: boolean }>('/auth/password', { old_password, new_password }),
};

export const hostApi = {
  list: () => api.get<Host[]>('/hosts'),
  create: (body: HostPayload) => api.post<Host>('/hosts', body),
  update: (id: number, body: Partial<HostPayload>) => api.put<Host>(`/hosts/${id}`, body),
  remove: (id: number) => api.del<{ ok: boolean }>(`/hosts/${id}`),
  test: (id: number) =>
    api.post<{ ok: boolean; message: string; version: string | null; latency_ms: number }>(
      `/hosts/${id}/test`,
    ),
};

export const containerApi = {
  list: (host_id?: number, all = true, keyword?: string, status?: string) =>
    api.get<Container[]>('/containers', { host_id, all, keyword, status }),
  inspect: (id: string, host_id?: number) =>
    api.get<ContainerInspect>(`/containers/${id}`, { host_id }),
  action: (id: string, action: string, host_id?: number, force?: boolean) =>
    api.post<{ ok: boolean }>(`/containers/${id}/action`, { action, host_id, force }),
  remove: (id: string, host_id?: number, force = false) =>
    api.del<{ ok: boolean }>(`/containers/${id}`, { host_id, force }),
  stats: (id: string, host_id?: number) =>
    api.get<ContainerStats>(`/containers/${id}/stats`, { host_id }),
  processes: (id: string, host_id?: number) =>
    api.get<ProcessInfo>(`/containers/${id}/processes`, { host_id }),
  create: (body: Record<string, unknown>, host_id?: number) =>
    api.post<{ id: string; warnings: string[] }>('/containers', body, { host_id }),
  /**
   * 重建容器（编辑语义：停旧起新）。
   *
   * Docker 不支持原地改配置，所以“编辑”在实现上就是同名重建：
   * 旧容器被转出名字→新容器创建启动→旧容器删除，任一步失败会自动回滚。
   */
  rebuild: (id: string, body: Record<string, unknown>, host_id?: number) =>
    api.post<{
      id: string;
      name: string;
      old_id: string;
      started: boolean;
      /** 新容器启动后没跑住时的原因提示 */
      warning?: string | null;
      /** 出问题时的真实日志尾部 */
      log_tail?: string | null;
    }>(
      `/containers/${id}/rebuild`,
      body,
      { host_id },
    ),
  /** 在容器内探测可用 Shell（只查文件与权限，不启动候选 Shell） */
  shells: (id: string, host_id?: number) =>
    api.get<ContainerShellList>(`/containers/${id}/shells`, { host_id }),
};

export const imageApi = {
  list: (host_id?: number, all = true) => api.get<Image[]>('/images', { host_id, all }),
  detail: (id: string, host_id?: number) =>
    api.get<ImageDetail>(`/images/${encodeURIComponent(id)}`, { host_id }),
  /**
   * 取「构建这个镜像时用的 Dockerfile 原文」。
   * Docker API 不保存原文，来源是面板构建时写下的 build_history。
   */
  dockerfile: (tag: string, host_id?: number) =>
    api.get<ImageDockerfile>('/images/dockerfile', { tag, host_id }),
  remove: (id: string, host_id?: number, force = false) =>
    api.del<{ ok: boolean }>(`/images/${encodeURIComponent(id)}`, { host_id, force }),
  /**
   * 发起后台拉取。立即返回任务快照（202），不等拉完；
   * 拉取在服务端后台继续，关掉页面也会跑完。
   */
  pull: (image: string, host_id?: number) =>
    api.post<PullTask>('/images/pull', { image }, { host_id }),
  /** 查询拉取任务：不传 image 返回该集群全部任务 */
  pulls: (host_id?: number, image?: string) =>
    api.get<{ tasks?: PullTask[]; task?: PullTask | null }>('/images/pulls', { host_id, image }),
  prune: (host_id?: number) =>
    api.post<{ deleted: unknown[]; space_reclaimed: number }>('/images/prune', undefined, { host_id }),
};

export const networkApi = {
  list: (host_id?: number) => api.get<Network[]>('/networks', { host_id }),
  detail: (id: string, host_id?: number) =>
    api.get<Network>(`/networks/${encodeURIComponent(id)}`, { host_id }),
  create: (body: NetworkCreatePayload, host_id?: number) =>
    api.post<{ id: string }>('/networks', body, { host_id }),
  remove: (id: string, host_id?: number) => api.del<{ ok: boolean }>(`/networks/${encodeURIComponent(id)}`, { host_id }),
  prune: (host_id?: number) => api.post<{ deleted: string[] }>('/networks/prune', undefined, { host_id }),
};

export const composeApi = {
  projects: (host_id?: number) => api.get<ComposeProject[]>('/compose/projects', { host_id }),
  validate: (yaml: string, project: string | undefined, host_id?: number) =>
    api.post<ComposeValidateResult>('/compose/validate', { yaml, project }, { host_id }),
  up: (yaml: string, project: string | undefined, host_id?: number) =>
    api.post<{ project: string; services: { service: string; container: string; id: string }[] }>(
      '/compose/up',
      { yaml, project },
      { host_id },
    ),
  down: (project: string, host_id?: number, volumes = false) =>
    api.post<{ project: string; removed: number }>(
      '/compose/down',
      { project, volumes },
      { host_id },
    ),
  /** 面板保存的原始 compose 文件；未保存过时后端返回 404 */
  projectFile: (project: string, host_id?: number) =>
    api.get<ComposeProjectFile>(`/compose/projects/${encodeURIComponent(project)}/file`, {
      host_id,
    }),
};

export const volumeApi = {
  list: (host_id?: number) => api.get<Volume[]>('/volumes', { host_id }),
  detail: (name: string, host_id?: number) =>
    api.get<Volume>(`/volumes/${encodeURIComponent(name)}`, { host_id }),
  create: (body: VolumeCreatePayload, host_id?: number) =>
    api.post<Volume>('/volumes', body, { host_id }),
  remove: (name: string, host_id?: number, force = false) =>
    api.del<{ ok: boolean }>(`/volumes/${encodeURIComponent(name)}`, { host_id, force }),
  prune: (host_id?: number) =>
    api.post<{ deleted: string[]; space_reclaimed: number }>('/volumes/prune', undefined, { host_id }),
};

/**
 * 容器文件系统。所有路径都是容器内的绝对路径。
 *
 * 下载接口返回的是字节流而非 JSON，所以这里直接用 fetch 拉 blob，
 * 绕开 api.get 的 JSON 解析（否则会把 tar.gz 当成坏 JSON）。
 */
export const fileApi = {
  list: (id: string, path: string, host_id?: number) =>
    api.get<ContainerFileListing>(`/containers/${id}/files`, { path, host_id }),
  content: (id: string, path: string, host_id?: number) =>
    api.get<ContainerFileContent>(`/containers/${id}/files/content`, { path, host_id }),
  write: (id: string, path: string, content: string, host_id?: number) =>
    api.put<{ ok: boolean; path: string }>(`/containers/${id}/files`, { path, content, host_id }),
  mkdir: (id: string, path: string, host_id?: number) =>
    api.post<{ ok: boolean; path: string }>(`/containers/${id}/files/mkdir`, { path, host_id }),
  rename: (id: string, from: string, to: string, host_id?: number) =>
    api.post<{ ok: boolean; path: string }>(`/containers/${id}/files/rename`, { from, to, host_id }),
  remove: (id: string, path: string, host_id?: number, recursive = true) =>
    api.post<{ ok: boolean }>(`/containers/${id}/files/delete`, { path, recursive, host_id }),
  copyMove: (id: string, from: string, to: string, copy: boolean, host_id?: number) =>
    api.post<{ ok: boolean; path: string }>(`/containers/${id}/files/copy-move`, {
      from,
      to,
      copy,
      host_id,
    }),
  /**
   * 下载文件（原样）或目录（后端打包成 tar.gz）。
   *
   * 用带鉴权头的 fetch 拿 Blob 再触发保存，而不是把 token 拼进 URL：
   * URL 会进浏览器历史与日志，token 不该出现在那里。
   */
  download: async (id: string, path: string, host_id?: number) => {
    const qs = new URLSearchParams({ path });
    if (host_id !== undefined) qs.set('host_id', String(host_id));
    const res = await fetch(`/api/containers/${id}/files/download?${qs.toString()}`, {
      headers: { authorization: `Bearer ${getToken() ?? ''}` },
    });
    if (!res.ok) {
      const text = await res.text();
      let msg = `下载失败 (${res.status})`;
      try {
        msg = JSON.parse(text)?.error?.message ?? msg;
      } catch {
        /* 非 JSON 错误体 */
      }
      throw new Error(msg);
    }
    // 后端用 RFC 5987 的 filename* 传中文名，优先取它
    const disposition = res.headers.get('content-disposition') ?? '';
    const starMatch = disposition.match(/filename\*=UTF-8''([^';]+)/i);
    const plainMatch = disposition.match(/filename="?([^";]+)"?/i);
    const filename = starMatch
      ? decodeURIComponent(starMatch[1])
      : plainMatch
        ? plainMatch[1]
        : path.split('/').filter(Boolean).pop() ?? 'download';
    return { blob: await res.blob(), filename };
  },
};

export const buildApi = {
  /** 上传构建上下文。用 multipart，字段名即上下文内路径。 */
  uploadContext: (files: { path: string; content: Blob }[], filename?: string) => {
    const form = new FormData();
    if (filename) {
      // 单压缩包形态：服务端按扩展名自动解包
      files.forEach((f) => form.append('file', f.content, filename));
    } else {
      files.forEach((f) => form.append(f.path, f.content, f.path.split('/').pop()));
    }
    return fetch('/api/build/context', {
      method: 'POST',
      headers: { authorization: `Bearer ${getToken() ?? ''}` },
      body: form,
    }).then(async (res) => {
      const text = await res.text();
      const data = text ? JSON.parse(text) : null;
      if (!res.ok) throw new Error(data?.error?.message ?? `上传失败 (${res.status})`);
      return data as BuildContextUpload;
    });
  },
  /**
   * 只提交 Dockerfile 内容，服务端在内存里包成单文件上下文。
   *
   * 「只是微调某个镜像」时没有源码可传，强制上传文件纯属添堵；
   * 这条路径与上传链路共用同一份 `pack_context`，后续构建流程完全一致。
   */
  contextFromDockerfile: (content: string, filename = 'Dockerfile') =>
    api.post<BuildContextUpload>('/build/dockerfile', { content, filename }),
  contextInfo: (context_id: string) =>
    api.get<BuildContextUpload>(`/build/contexts/${context_id}`),
  history: (host_id?: number, limit = 50) =>
    api.get<{ items: BuildHistoryItem[] }>('/build/history', { host_id, limit }),
};

export const systemApi = {
  info: (host_id?: number) => api.get<SystemInfo>('/system/info', { host_id }),
  df: (host_id?: number) => api.get<DiskUsage>('/system/df', { host_id }),
  version: (host_id?: number) =>
    api.get<{ panel: string; api: string | null; engine: string | null }>('/system/version', { host_id }),
};

export const daemonApi = {
  /** 当前生效值 + 面板草稿 + 落地提示 */
  get: (host_id?: number) => api.get<DaemonConfigResp>('/system/daemon', { host_id }),
  /**
   * 渲染 daemon.json。刻意不用 PUT：这个接口**不会**改变守护进程，
   * `save` 只把草稿存进面板库。
   */
  render: (body: Record<string, unknown>, host_id?: number) =>
    api.post<{ json: string; saved: boolean }>('/system/daemon', body, { host_id }),
};

export const overviewApi = {
  get: (host_id?: number) => api.get<Overview>('/overview', { host_id }),
  trend: (host_id?: number, hours = 1) => api.get<TrendPoint[]>('/overview/trend', { host_id, hours }),
};

export const auditApi = {
  list: (params: { page?: number; page_size?: number; keyword?: string; action?: string }) =>
    api.get<Paged<AuditLog>>('/audit', params),
};

export const userApi = {
  list: () => api.get<UserProfile[]>('/users'),
  create: (body: { username: string; password: string; display_name?: string; role: string }) =>
    api.post<UserProfile>('/users', body),
  update: (id: number, body: Record<string, unknown>) => api.put<UserProfile>(`/users/${id}`, body),
  remove: (id: number) => api.del<{ ok: boolean }>(`/users/${id}`),
};

export const alertApi = {
  rules: () => api.get<AlertRule[]>('/alerts/rules'),
  createRule: (body: Record<string, unknown>) => api.post<AlertRule>('/alerts/rules', body),
  updateRule: (id: number, body: Record<string, unknown>) => api.put<AlertRule>(`/alerts/rules/${id}`, body),
  removeRule: (id: number) => api.del<{ ok: boolean }>(`/alerts/rules/${id}`),
  events: (limit = 50) => api.get<AlertEvent[]>('/alerts/events', { limit }),
  channels: () => api.get<NotifyChannel[]>('/alerts/channels'),
  createChannel: (body: { name: string; kind: string; url: string; secret?: string }) =>
    api.post<NotifyChannel>('/alerts/channels', body),
  removeChannel: (id: number) => api.del<{ ok: boolean }>(`/alerts/channels/${id}`),
};

export interface PublicConfig {
  site_name: string;
  version: string;
  /** 服务端默认外观（light/dark/system），未设置时为 null */
  default_theme?: 'light' | 'dark' | 'system' | null;
  /** 登录页公告，未设置时为 null */
  login_notice?: string | null;
  /** 桌面端免登录模式：前端据此跳过登录页 */
  desktop?: boolean;
}

export const publicApi = {
  config: () => api.get<PublicConfig>('/public/config'),
};

export const settingsApi = {
  get: () => api.get<Record<string, string>>('/settings'),
  update: (values: Record<string, string>) => api.put<Record<string, string>>('/settings', { values }),
};

export const skillsApi = {
  access: () => api.get<SkillsAccess>('/skills/access'),
  refresh: () => api.post<SkillsAccess>('/skills/access/refresh'),
};
