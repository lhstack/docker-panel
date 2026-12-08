/** 后端数据结构与响应类型定义。 */

export interface UserProfile {
  id: number;
  username: string;
  display_name: string | null;
  role: 'admin' | 'operator' | 'viewer';
  last_login_at: number | null;
}

export interface LoginResp {
  token: string;
  expires_at: number;
  user: UserProfile;
}

export interface Host {
  id: number;
  name: string;
  kind: 'unix' | 'tcp';
  address: string;
  tls: number;
  cert_dir: string | null;
  enabled: number;
  is_default: number;
  remark: string | null;
  /** 逗号分隔的标签，用于分组展示 */
  tags: string;
  /** 最近一次探活成功时间（Unix 秒） */
  last_seen_at: number | null;
  last_latency_ms: number | null;
  last_error: string | null;
  server_version: string | null;
  created_at: number;
  updated_at: number;
  online: boolean;
  containers: number | null;
  containers_running: number | null;
  images: number | null;
  /** 最近一次 host 维度采样的 CPU 使用率（%） */
  cpu: number | null;
  /** 内存使用率（%，已用 / 宿主机总内存） */
  mem: number | null;
  /** 宿主机总内存（字节） */
  mem_limit: number | null;
  /** 已用内存（字节），由百分比反算，用于展示绝对值 */
  mem_used: number | null;
  last_sample_at: number | null;
}

/** 主机创建/更新的请求体 */
export interface HostPayload {
  name: string;
  kind: 'unix' | 'tcp';
  address: string;
  tls: boolean;
  cert_dir?: string;
  enabled: boolean;
  is_default: boolean;
  remark?: string;
  tags?: string;
}

export interface Port {
  host_ip: string | null;
  host_port: number | null;
  container_port: number;
  protocol: string;
}

/** 容器在某个 Docker 网络上的端点信息 */
export interface NetworkEndpoint {
  name: string;
  ip_address: string | null;
  gateway: string | null;
  mac_address: string | null;
  prefix_len: number | null;
  aliases: string[];
}

export interface Container {
  id: string;
  short_id: string;
  name: string;
  image: string;
  image_id: string;
  command: string;
  state: string;
  status: string;
  created: number;
  ports: Port[];
  /** 首个网络的 IPv4 地址（列表页展示） */
  ip: string | null;
  /** 接入的所有网络端点 */
  networks: NetworkEndpoint[];
  labels: Record<string, string>;
}

export interface Image {
  id: string;
  short_id: string;
  tags: string[];
  size: number;
  created: number;
  containers: number;
  dangling: boolean;
}

/** 后台拉取任务的状态快照（与后端 pulls::PullTask 一一对应）。 */
export interface PullTaskLayer {
  id: string;
  status: string;
  current: number;
  total: number;
}

export interface PullTask {
  host_id: number;
  image: string;
  state: 'pending' | 'pulling' | 'done' | 'failed';
  message: string;
  /** 0-100；总大小未知时为 null */
  percent: number | null;
  downloaded: number;
  total: number;
  layers: PullTaskLayer[];
  error: string | null;
  started_at: number;
  finished_at: number | null;
}

/** 单层镜像历史：`created_by` 是构建时执行的命令原文。 */export interface ImageLayer {
  id: string;
  short_id: string;
  created: number;
  created_by: string;
  tags: string[];
  size: number;
  comment: string;
}

/** 镜像详情：inspect 元数据 + 分层历史。 */
/** 由分层历史反解析出的 Dockerfile（Docker 不保存原文，这里是语义等价） */
export interface ReconstructedDockerfile {
  dockerfile: string;
  /** 反解析的局限说明（FROM 是推断的、ADD 源文件丢失等） */
  notes: string[];
  /** 是否包含无法还原、只能留注释的指令 */
  lossy: boolean;
}

export interface ImageDetail {
  id: string;
  short_id: string;
  tags: string[];
  repo_digests: string[];
  digests_digest: string | null;
  size: number;
  virtual_size: number;
  containers: number;
  created: number | null;
  architecture: string | null;
  os: string | null;
  author: string | null;
  comment: string | null;
  docker_version: string | null;
  entrypoint: string[];
  cmd: string[];
  working_dir: string | null;
  user: string | null;
  exposed_ports: string[];
  env: string[];
  labels: Record<string, string>;
  layers: ImageLayer[];
  history_size: number;
  reconstructed: ReconstructedDockerfile;
}

/** 网络视角下的接入容器端点 */
export interface NetworkMember {
  container_id: string;
  name: string;
  ipv4: string | null;
  ipv6: string | null;
  mac: string | null;
  endpoint_id: string | null;
}

/** 一段 IPAM 配置（一个网络可能同时有 IPv4 与 IPv6 段） */
export interface NetworkSubnet {
  subnet: string | null;
  gateway: string | null;
  ip_range: string | null;
  auxiliary: Record<string, string>;
}

export interface Network {
  id: string;
  name: string;
  driver: string;
  scope: string;
  created: string | null;
  internal: boolean;
  attachable: boolean;
  enable_ipv6: boolean;
  ingress: boolean;
  containers: number;
  subnet: string | null;
  gateway: string | null;
  subnets: NetworkSubnet[];
  options: Record<string, string>;
  labels: Record<string, string>;
  endpoints: NetworkMember[];
}

export interface Volume {
  name: string;
  driver: string;
  mountpoint: string;
  created: string | null;
  scope: string;
  in_use: boolean;
  driver_opts: Record<string, string>;
  labels: Record<string, string>;
}

/** 创建存储卷：驱动选项用于 NFS/CIFS 等远端卷 */
export interface VolumeCreatePayload {
  name: string;
  driver?: string;
  driver_opts?: Record<string, string>;
  labels?: Record<string, string>;
}

export interface ContainerStats {
  cpu_percent: number;
  mem_usage: number;
  mem_limit: number;
  mem_percent: number;
  net_rx: number;
  net_tx: number;
  blk_read: number;
  blk_write: number;
  pids: number;
}

export interface Overview {
  host: {
    id: number;
    name: string;
    address: string;
    online: boolean;
    server_version: string | null;
    operating_system: string | null;
    architecture: string | null;
    cpus: number | null;
    mem_total: number | null;
    driver: string | null;
  };
  containers: { total: number; running: number; paused: number; stopped: number };
  images: number;
  resources: {
    cpu_percent: number;
    mem_usage: number;
    mem_limit: number;
    mem_percent: number;
    net_rx: number;
    net_tx: number;
    blk_read: number;
    blk_write: number;
  };
  top: Array<{
    id: string;
    name: string;
    image: string;
    state: string;
    status: string;
    cpu: number;
    mem: number;
    mem_usage: number;
    mem_limit: number;
  }>;
  generated_at: number;
}

export interface TrendPoint {
  ts: number;
  cpu: number;
  mem: number;
  rx: number;
  tx: number;
}

export interface SystemInfo {
  name: string | null;
  server_version: string | null;
  operating_system: string | null;
  architecture: string | null;
  cpus: number | null;
  mem_total: number | null;
  containers: number;
  containers_running: number;
  containers_paused: number;
  containers_stopped: number;
  images: number;
  driver: string | null;
  logging_driver: string | null;
  cgroup_version: string | null;
}

/** 守护进程参数：当前生效值（来自 docker info，凭据已被 Docker 打码） */
export interface DaemonCurrentConfig {
  http_proxy: string | null;
  https_proxy: string | null;
  no_proxy: string | null;
  logging_driver: string | null;
  storage_driver: string | null;
  data_root: string | null;
  registry_mirrors: string[];
  live_restore: boolean | null;
  cgroup_version: string | null;
  kernel_version: string | null;
  operating_system: string | null;
  swarm: boolean;
}

export interface DaemonExtraRow {
  key: string;
  value: string;
}

/** daemon.json 编辑表单的字段 */
export interface DaemonConfigForm {
  http_proxy?: string;
  https_proxy?: string;
  no_proxy?: string;
  log_driver?: string;
  log_max_size?: string;
  log_max_file?: string;
  registry_mirrors?: string[];
  data_root?: string;
  live_restore?: boolean;
  ipv6?: boolean;
  extra?: DaemonExtraRow[];
}

export interface DaemonConfigResp {
  current: DaemonCurrentConfig;
  /** 面板保存的草稿（daemon.json 文本），没有则为 null */
  draft: string | null;
  apply_hint: string;
  /** 读不到引擎信息时的原因（引擎离线时仍能编辑 / 复制草稿） */
  error: string | null;
}

export interface DiskUsage {
  layers_size: number;
  images_size: number;
  images_count: number;
  containers_size: number;
  volumes_size: number;
  build_cache_size: number;
}

export interface AuditLog {
  id: number;
  user_id: number | null;
  username: string | null;
  action: string;
  target: string | null;
  detail: string | null;
  ip: string | null;
  status: string;
  created_at: number;
}

export interface Paged<T> {
  items: T[];
  total: number;
  page: number;
  page_size: number;
}

export interface AlertRule {
  id: number;
  name: string;
  host_id: number | null;
  metric: 'cpu' | 'memory' | 'status' | 'restart';
  operator: 'gt' | 'lt' | 'eq' | 'ne';
  threshold: number;
  duration_s: number;
  cooldown_s: number;
  channel_id: number | null;
  enabled: number;
  created_at: number;
  updated_at: number;
}

export interface AlertEvent {
  id: number;
  rule_id: number | null;
  rule_name: string | null;
  host_id: number | null;
  container: string | null;
  metric: string | null;
  value: number | null;
  level: 'warning' | 'critical';
  message: string;
  resolved_at: number | null;
  created_at: number;
}

export interface NotifyChannel {
  id: number;
  name: string;
  kind: 'webhook' | 'dingtalk' | 'wecom';
  url: string;
  enabled: number;
  created_at: number;
}

export interface ProcessInfo {
  titles: string[];
  processes: string[][];
}

export interface ContainerInspect {
  Id?: string;
  Name?: string;
  Created?: string;
  State?: {
    Status?: string;
    Running?: boolean;
    Paused?: boolean;
    Pid?: number;
    ExitCode?: number;
    StartedAt?: string;
    FinishedAt?: string;
  };
  Config?: {
    Image?: string;
    Cmd?: string[] | null;
    Entrypoint?: string[] | null;
    Env?: string[];
    Labels?: Record<string, string>;
    WorkingDir?: string;
    User?: string;
    Hostname?: string;
    Domainname?: string;
    MacAddress?: string;
    StopSignal?: string;
    StopTimeout?: number | null;
    Tty?: boolean;
    OpenStdin?: boolean;
    StdinOnce?: boolean;
    AttachStdin?: boolean;
    AttachStdout?: boolean;
    AttachStderr?: boolean;
    ExposedPorts?: Record<string, unknown>;
    Healthcheck?: {
      Test?: string[] | null;
      Interval?: number;
      Timeout?: number;
      StartPeriod?: number;
      StartInterval?: number;
      Retries?: number;
    } | null;
  };
  HostConfig?: {
    NetworkMode?: string;
    RestartPolicy?: { Name?: string; MaximumRetryCount?: number };
    Binds?: string[] | null;
    PortBindings?: Record<string, Array<{ HostIp?: string; HostPort?: string }>>;
    Memory?: number;
    MemoryReservation?: number;
    MemorySwap?: number;
    NanoCpus?: number;
    CpuShares?: number;
    CpusetCpus?: string;
    PidsLimit?: number | null;
    ShmSize?: number;
    Privileged?: boolean;
    ReadonlyRootfs?: boolean;
    AutoRemove?: boolean;
    CapAdd?: string[] | null;
    CapDrop?: string[] | null;
    SecurityOpt?: string[] | null;
    Dns?: string[] | null;
    ExtraHosts?: string[] | null;
    Sysctls?: Record<string, string> | null;
    Tmpfs?: Record<string, string> | null;
    Devices?: Array<{ PathOnHost?: string; PathInContainer?: string; CgroupPermissions?: string }> | null;
    Ulimits?: Array<{ Name?: string; Soft?: number; Hard?: number }> | null;
    LogConfig?: { Type?: string; Config?: Record<string, string> };
    // ---- 详情页「系统与资源 / 高级」用到的其余运行参数 ----
    IpcMode?: string;
    PidMode?: string;
    UTSMode?: string;
    UsernsMode?: string;
    CgroupParent?: string;
    Runtime?: string;
    Isolation?: string;
    Init?: boolean | null;
    OomScoreAdj?: number;
    OomKillDisable?: boolean;
    CpuQuota?: number;
    CpuPeriod?: number;
    CpuRealtimePeriod?: number;
    CpuRealtimeRuntime?: number;
    CgroupnsMode?: string;
    BlkioWeight?: number;
    MemorySwappiness?: number | null;
    MaskedPaths?: string[] | null;
    ReadonlyPaths?: string[] | null;
    DnsOptions?: string[] | null;
    DnsSearch?: string[] | null;
    GroupAdd?: string[] | null;
  };
  NetworkSettings?: {
    IPAddress?: string;
    IPPrefixLen?: number;
    MacAddress?: string;
    Gateway?: string;
    Ports?: Record<string, Array<{ HostIp?: string; HostPort?: string }> | null>;
    Networks?: Record<
      string,
      {
        IPAddress?: string;
        IPPrefixLen?: number;
        Gateway?: string;
        MacAddress?: string;
        NetworkID?: string;
        Aliases?: string[] | null;
        /** 仅在创建时显式指定了静态地址时才会出现 */
        IPAMConfig?: { IPv4Address?: string; IPv6Address?: string } | null;
      }
    >;
  };
  Mounts?: Array<{ Type?: string; Source?: string; Destination?: string; Mode?: string; RW?: boolean }>;
}

/** 新建网络的请求体 */
export interface NetworkCreatePayload {
  name: string;
  driver?: string;
  /** CIDR，例如 172.28.0.0/16 */
  subnet?: string;
  gateway?: string;
  internal?: boolean;
  attachable?: boolean;
  enable_ipv6?: boolean;
}

/** compose 项目（带 com.docker.compose.project 标签的容器集合） */
export interface ComposeProject {
  project: string;
  total: number;
  running: number;
  services: {
    service: string;
    name: string;
    id: string;
    image: string;
    state: string;
    status: string;
  }[];
}

export interface ComposeValidateResult {
  project: string;
  services: {
    name: string;
    container_name: string;
    image: string;
    depends_on: string[];
    ports: string[];
    volumes: string[];
    networks: string[];
  }[];
}

/** 容器内可用的 Shell（由服务端在容器里探测得出）。 */
export interface ContainerShell {
  id: string;
  label: string;
  kind: string;
  path: string;
}

export interface ContainerShellList {
  default_shell_id: string | null;
  shells: ContainerShell[];
}

/** 容器内的一个文件/目录条目（文件系统面板用）。 */
export interface ContainerFileEntry {
  name: string;
  /** 绝对路径 */
  path: string;
  is_dir: boolean;
  is_symlink: boolean;
  /** 符号链接指向的目标 */
  link_target: string | null;
  /** 目录为其子项大小之和 */
  size: number;
  /** Unix 秒 */
  modified: number | null;
  /** 形如 rw-r--r-- */
  mode: string | null;
}

export interface ContainerFileListing {
  path: string;
  entries: ContainerFileEntry[];
}

export interface ContainerFileContent {
  path: string;
  size: number;
  mime: string;
  is_text: boolean;
  content: string;
}

/** compose 项目的原始 YAML（面板自己落库保存的那份）。 */
export interface ComposeProjectFile {
  project: string;
  yaml: string;
  created_at: number;
  updated_at: number;
}

/** 构建上下文上传结果 */
export interface BuildContextUpload {
  context_id: string;
  files: string[];
  bytes: number;
  ttl_seconds: number;
}

/** 构建历史的一行（每个集群各一行） */
export interface BuildHistoryItem {
  id: number;
  host_id: number | null;
  host_name: string;
  tag: string;
  /** 上下文内的 Dockerfile 路径（通常就是 "Dockerfile"） */
  dockerfile: string;
  /** Dockerfile 原文；旧记录可能为空字符串 */
  dockerfile_content: string;
  context_files: string[];
  status: string;
  image_id: string | null;
  message: string | null;
  detail: string | null;
  username: string;
  created_at: number;
  duration_ms: number;
}

/** 构建这个 tag 时用的 Dockerfile 原文（来自面板自己的构建历史） */
export interface ImageDockerfile {
  found: boolean;
  tag: string;
  id?: number;
  host_id?: number | null;
  host_name?: string;
  message?: string | null;
  created_at?: number;
  content?: string;
}

/** 构建流里的单集群汇总 */
export interface BuildHostResult {
  host_id: number | null;
  host: string;
  ok: boolean;
  image_id: string | null;
  message: string | null;
}

export interface BuildSummary {
  event: string;
  tag: string;
  total: number;
  success: number;
  failed: number;
  results: BuildHostResult[];
}

/** 技能包直连信息（与后端 skills::AccessInfo 一一对应）。 */
export interface SkillsAccess {
  base_url: string;
  files_url: string;
  zip_url: string;
  token: string;
  expires_at: number;
  ttl_hours: number;
  files: string[];
  desktop: boolean;
}
