#!/usr/bin/env node
/**
 * Docker Panel CLI —— 单文件、零依赖，只用 Node 内置能力（fetch / WebSocket / fs）。
 *
 * 覆盖面板除「修改自己的密码」之外的全部能力：
 * 认证、概览、集群、容器（含终端与容器内文件）、镜像、网络、存储卷、
 * Compose、构建、系统/daemon、指标、告警、审计、用户、设置、技能包直连地址。
 *
 * 用法见同目录 `../SKILL.md` 与 `../references/*.md`，或直接
 *   node docker-panel.mjs --help
 *   node docker-panel.mjs <命令组> --help
 *
 * 配置（优先级从高到低）：
 *   --url / DOCKER_PANEL_URL / 会话文件里保存的地址
 *   --token / DOCKER_PANEL_TOKEN / 会话文件里的令牌
 * 会话文件默认 ~/.config/docker-panel-cli/session.json（0600），可用 DOCKER_PANEL_CONFIG_DIR 改目录。
 *
 * 需要 Node.js >= 22（依赖内置的全局 fetch 与 WebSocket）。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

const CLI_VERSION = '0.0.2';
const API_PREFIX = '/api';

// ---------------------------------------------------------------- 基础工具

function die(message, code = 1) {
  process.stderr.write(`错误: ${message}\n`);
  process.exit(code);
}

function requireNode() {
  const major = Number(process.versions.node.split('.')[0]);
  if (Number.isFinite(major) && major < 22) {
    die(`需要 Node.js >= 22（当前 ${process.versions.node}）。CLI 使用内置 fetch 与 WebSocket。`);
  }
}

function configDir() {
  if (process.env.DOCKER_PANEL_CONFIG_DIR) return process.env.DOCKER_PANEL_CONFIG_DIR;
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'docker-panel-cli');
}

function sessionPath() {
  return path.join(configDir(), 'session.json');
}

function readSession() {
  try {
    return JSON.parse(fs.readFileSync(sessionPath(), 'utf8'));
  } catch {
    return {};
  }
}

function writeSession(data) {
  const file = sessionPath();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    /* Windows 上 chmod 无意义，忽略 */
  }
}

function clearSession() {
  try {
    fs.unlinkSync(sessionPath());
  } catch {
    /* 本来就没有 */
  }
}

/** 规范化服务地址：去掉末尾 / 与 /api 后缀，只保留 origin(+路径前缀)。 */
function normalizeBase(input) {
  let url = String(input || '').trim();
  if (!url) die('必须提供服务地址，例如 --url http://127.0.0.1:8787');
  if (!/^https?:\/\//i.test(url)) url = `http://${url}`;
  url = url.replace(/\/+$/, '');
  url = url.replace(/\/api$/i, '');
  try {
    // eslint-disable-next-line no-new
    new URL(url);
  } catch {
    die(`服务地址不合法: ${input}`);
  }
  return url;
}

function resolveConfig(flags) {
  const session = readSession();
  const origin = normalizeBase(flags.url || process.env.DOCKER_PANEL_URL || session.url);
  const token = flags.token || process.env.DOCKER_PANEL_TOKEN || session.token || '';
  return { origin, token, session };
}

// ---------------------------------------------------------------- 参数解析

/**
 * 全局选项：任何子命令都接受，因此不能只写在各自的 spec 里 ——
 * 否则 `containers list --json` 会把 --json 当成需要一个值的字符串参数而报错。
 */
const GLOBAL_SPEC = { url: 'string', token: 'string', json: 'bool' };

/**
 * 极简参数解析：`--key value` / `--key=value` / 布尔开关 / 重复出现聚合为数组。
 * spec: { key: 'string'|'number'|'bool'|'list' }
 */
function parseArgs(argv, spec = {}) {
  const merged = { ...GLOBAL_SPEC, ...spec };
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '-h' || arg === '--help') {
      flags.help = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      const camel = key.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      const kind = merged[camel] || 'string';
      if (kind === 'bool') {
        if (eq !== -1) {
          const v = arg.slice(eq + 1).toLowerCase();
          flags[camel] = !['0', 'false', 'no', 'off'].includes(v);
        } else {
          flags[camel] = true;
        }
        continue;
      }
      let value;
      if (eq !== -1) value = arg.slice(eq + 1);
      else {
        value = argv[i + 1];
        if (value === undefined) die(`参数 --${key} 缺少值`);
        i += 1;
      }
      if (kind === 'number') {
        const n = Number(value);
        if (!Number.isFinite(n)) die(`参数 --${key} 需要数字，收到 ${value}`);
        value = n;
      }
      if (kind === 'list') {
        flags[camel] = flags[camel] ? [...flags[camel], value] : [value];
      } else {
        flags[camel] = value;
      }
      continue;
    }
    positional.push(arg);
  }
  return { flags, positional };
}

// ---------------------------------------------------------------- HTTP

function apiUrl(cfg, apiPath, params) {
  const url = new URL(`${cfg.origin}${API_PREFIX}${apiPath}`);
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined || v === null || v === '') continue;
      url.searchParams.set(k, String(v));
    }
  }
  return url.toString();
}

async function errorMessage(res, cfg) {
  const text = await res.text();
  try {
    const body = JSON.parse(text);
    if (body?.error?.message) return `${body.error.message}（HTTP ${res.status}）`;
  } catch {
    /* 非 JSON（例如 413 的纯文本） */
  }
  const trimmed = text.trim().slice(0, 400);
  if (res.status === 404 && trimmed.startsWith('<!doctype')) {
    return `接口不存在（HTTP 404）：服务地址可能不对，或面板版本过旧（${cfg.origin}）`;
  }
  return trimmed || `HTTP ${res.status}`;
}

async function request(cfg, method, apiPath, { params, body, raw } = {}) {
  const headers = { accept: 'application/json' };
  if (cfg.token) headers.authorization = `Bearer ${cfg.token}`;
  let payload;
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(apiUrl(cfg, apiPath, params), { method, headers, body: payload });
  } catch (e) {
    const reason = e?.cause?.code || e?.cause?.message || e.message;
    die(`无法连接 ${cfg.origin}：${reason}`);
  }
  if (!res.ok) die(await errorMessage(res, cfg));
  if (raw) return res;
  if (res.status === 204) return {};
  const text = await res.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** 把 set-cookie 之外的简单鉴权：CLI 只用 Bearer 令牌。 */
function authHeaders(cfg) {
  return cfg.token ? { authorization: `Bearer ${cfg.token}` } : {};
}

/** 读取 SSE 流并逐条回调 (event, data)。用于日志、构建。 */
async function streamSse(cfg, apiPath, params, onEvent, { signal } = {}) {
  const res = await fetch(apiUrl(cfg, apiPath, params), {
    headers: { accept: 'text/event-stream', ...authHeaders(cfg) },
    signal,
  });
  if (!res.ok) die(await errorMessage(res, cfg));
  if (!res.body) die('服务端未返回事件流');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx = buffer.indexOf('\n\n');
    while (idx !== -1) {
      const chunk = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      let event = 'message';
      const dataLines = [];
      for (const line of chunk.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
      }
      if (dataLines.length) onEvent(event, dataLines.join('\n'));
      idx = buffer.indexOf('\n\n');
    }
  }
}

// ---------------------------------------------------------------- 输出

function print(value, flags) {
  if (flags.json) {
    process.stdout.write(`${JSON.stringify(value)}\n`);
    return;
  }
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function readStdin() {
  return fs.readFileSync(0, 'utf8');
}

function readSecret(flags, flagName, envName, label) {
  if (flags[flagName]) return flags[flagName];
  if (envName && process.env[envName]) return process.env[envName];
  if (flags.passwordStdin) {
    const value = readStdin().split('\n')[0];
    if (!value) die('标准输入里没有读到密码');
    return value;
  }
  if (process.stdin.isTTY) {
    die(`需要${label}：用 --${flagName.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)} ` +
      `或 --password-stdin（避免密码进 shell 历史）`);
  }
  const value = readStdin().split('\n')[0];
  if (!value) die(`标准输入里没有读到${label}`);
  return value;
}

function requireYes(flags, action) {
  if (flags.yes) return;
  die(`「${action}」是破坏性操作，确认后加 --yes 重试`);
}

/** 把 `--tag k=v` 这类重复参数解析成对象。 */
function keyValues(list) {
  const out = {};
  for (const item of list || []) {
    const idx = item.indexOf('=');
    if (idx === -1) die(`--set 需要 key=value 形式，收到 ${item}`);
    out[item.slice(0, idx)] = item.slice(idx + 1);
  }
  return out;
}

function hostParam(flags) {
  return flags.host === undefined ? undefined : flags.host;
}

// ---------------------------------------------------------------- 帮助

const HELP = `Docker Panel CLI v${CLI_VERSION}

用法：
  node docker-panel.mjs [全局选项] <命令> [子命令] [选项]

全局选项：
  --url <地址>       面板地址，如 http://127.0.0.1:8787（也可用 DOCKER_PANEL_URL）
  --token <令牌>     覆盖会话里保存的登录令牌（也可用 DOCKER_PANEL_TOKEN）
  --json             紧凑单行 JSON 输出（便于管道 / jq）
  --host <id>        目标集群 id，省略则用默认集群
  --yes              确认破坏性操作
  -h, --help         帮助

命令组：
  auth        登录 / 当前身份 / 退出
  config      公开配置与健康检查
  overview    概览与趋势
  hosts       集群（Docker 主机）管理
  containers  容器（含终端、容器内文件）
  images      镜像（拉取、反解析 Dockerfile、清理）
  networks    网络
  volumes     存储卷
  compose     Compose 编排
  build       构建镜像
  system      引擎信息 / 磁盘占用 / daemon.json
  metrics     指标采样与历史
  alerts      告警规则、事件与通知渠道
  audit       审计日志
  users       用户管理
  settings    系统设置
  skills      技能包直连地址

示例：
  node docker-panel.mjs auth login --url http://127.0.0.1:8787 --username admin --password-stdin
  node docker-panel.mjs containers list --all
  node docker-panel.mjs containers logs 2f1c --tail 200 --follow
  node docker-panel.mjs build dockerfile --tag demo:1 --file ./Dockerfile --run

子命令细节见 ../references/ 下的文档，或 <命令> --help。
`;

function groupHelp(name, lines) {
  process.stdout.write(`\n${name}\n\n${lines.join('\n')}\n`);
}

// ---------------------------------------------------------------- 命令实现

const commands = {
  // ---- auth
  'auth login': {
    help: [
      '登录并保存令牌到会话文件（0600）。',
      '  --username <名>        用户名',
      '  --password-stdin       从标准输入读密码（推荐）',
      '  --password <密码>      直接给密码（会进 shell 历史，不推荐）',
    ],
    spec: { url: 'string', username: 'string', password: 'string', passwordStdin: 'bool' },
    async run(flags) {
      const cfg = resolveConfig(flags);
      if (!flags.username) die('缺少 --username');
      const password = readSecret(flags, 'password', 'DOCKER_PANEL_PASSWORD', '密码');
      const res = await request({ ...cfg, token: '' }, 'POST', '/auth/login', {
        body: { username: flags.username, password },
      });
      writeSession({
        url: cfg.origin,
        token: res.token,
        expires_at: res.expires_at,
        username: res.user?.username,
        saved_at: Math.floor(Date.now() / 1000),
      });
      print({ ok: true, url: cfg.origin, user: res.user, expires_at: res.expires_at }, flags);
    },
  },

  'auth whoami': {
    help: ['查看当前令牌对应的账号。'],
    spec: { url: 'string' },
    async run(flags) {
      const cfg = resolveConfig(flags);
      const me = await request(cfg, 'GET', '/auth/me');
      print(me, flags);
    },
  },

  'auth logout': {
    help: ['让服务端令牌失效并删除本地会话文件。'],
    spec: { url: 'string', keepLocal: 'bool' },
    async run(flags) {
      const cfg = resolveConfig(flags);
      let remote = null;
      if (cfg.token) {
        try {
          remote = await request(cfg, 'POST', '/auth/logout');
        } catch (e) {
          remote = { warning: String(e?.message || e) };
        }
      }
      if (!flags.keepLocal) clearSession();
      print({ ok: true, remote }, flags);
    },
  },

  // ---- config
  'config show': {
    help: ['读取公开配置（站点名、版本、登录公告、是否桌面端）。'],
    spec: { url: 'string' },
    async run(flags) {
      print(await request(resolveConfig(flags), 'GET', '/public/config'), flags);
    },
  },

  'config health': {
    help: ['健康检查（数据库连通性、版本、运行时长）。'],
    spec: { url: 'string' },
    async run(flags) {
      print(await request(resolveConfig(flags), 'GET', '/health'), flags);
    },
  },

  // ---- overview
  'overview show': {
    help: ['概览：主机信息、容器统计、资源汇总、Top 容器。'],
    spec: { url: 'string', host: 'number' },
    async run(flags) {
      const cfg = resolveConfig(flags);
      print(await request(cfg, 'GET', '/overview', { params: { host_id: hostParam(flags) } }), flags);
    },
  },

  'overview trend': {
    help: ['资源趋势（最近 N 小时）。', '  --hours <n>   默认 1'],
    spec: { url: 'string', host: 'number', hours: 'number' },
    async run(flags) {
      const cfg = resolveConfig(flags);
      print(
        await request(cfg, 'GET', '/overview/trend', {
          params: { host_id: hostParam(flags), hours: flags.hours },
        }),
        flags,
      );
    },
  },

  // ---- hosts
  'hosts list': {
    help: ['列出集群，含探活结果与最近采样。'],
    spec: { url: 'string' },
    async run(flags) {
      print(await request(resolveConfig(flags), 'GET', '/hosts'), flags);
    },
  },

  'hosts create': {
    help: [
      '新增集群（需要管理员）。',
      '  --name <名>          集群名（唯一）',
      '  --address <地址>     /var/run/docker.sock 或 10.0.0.5:2375',
      '  --kind unix|tcp      默认 unix',
      '  --tls                启用 TLS',
      '  --cert-dir <目录>    存放 ca.pem/cert.pem/key.pem 的目录',
      '  --default            设为默认集群',
      '  --disabled           创建后先禁用',
      '  --remark <备注>',
      '  --tags <a,b,c>',
    ],
    spec: {
      url: 'string', name: 'string', address: 'string', kind: 'string', tls: 'bool',
      certDir: 'string', default: 'bool', disabled: 'bool', remark: 'string', tags: 'string',
    },
    async run(flags) {
      const cfg = resolveConfig(flags);
      if (!flags.name || !flags.address) die('需要 --name 与 --address');
      const body = {
        name: flags.name,
        address: flags.address,
        kind: flags.kind || 'unix',
        tls: Boolean(flags.tls),
        cert_dir: flags.certDir,
        enabled: !flags.disabled,
        is_default: Boolean(flags.default),
        remark: flags.remark,
        tags: flags.tags || '',
      };
      print(await request(cfg, 'POST', '/hosts', { body }), flags);
    },
  },

  'hosts update': {
    help: [
      '修改集群（只提交显式给出的字段）。',
      '  <id>                集群 id',
      '  --name / --address / --kind / --tls / --no-tls / --cert-dir / --remark / --tags',
      '  --enable / --disable / --default',
    ],
    spec: {
      url: 'string', name: 'string', address: 'string', kind: 'string', tls: 'bool', noTls: 'bool',
      certDir: 'string', remark: 'string', tags: 'string', enable: 'bool', disable: 'bool',
      default: 'bool',
    },
    async run(flags, positional) {
      const id = positional[0];
      if (!id) die('用法: hosts update <id> [...字段]');
      const body = {};
      if (flags.name !== undefined) body.name = flags.name;
      if (flags.address !== undefined) body.address = flags.address;
      if (flags.kind !== undefined) body.kind = flags.kind;
      if (flags.tls) body.tls = true;
      if (flags.noTls) body.tls = false;
      if (flags.certDir !== undefined) body.cert_dir = flags.certDir;
      if (flags.remark !== undefined) body.remark = flags.remark;
      if (flags.tags !== undefined) body.tags = flags.tags;
      if (flags.enable) body.enabled = true;
      if (flags.disable) body.enabled = false;
      if (flags.default) body.is_default = true;
      if (!Object.keys(body).length) die('没有要修改的字段');
      const cfg = resolveConfig(flags);
      print(await request(cfg, 'PUT', `/hosts/${id}`, { body }), flags);
    },
  },

  'hosts delete': {
    help: ['删除集群。', '  <id>', '  --yes'],
    spec: { url: 'string', yes: 'bool' },
    async run(flags, positional) {
      const id = positional[0] || die('用法: hosts delete <id> --yes');
      requireYes(flags, '删除集群');
      const cfg = resolveConfig(flags);
      print(await request(cfg, 'DELETE', `/hosts/${id}`), flags);
    },
  },

  'hosts test': {
    help: ['探活指定集群，返回版本与延迟。', '  <id>'],
    spec: { url: 'string' },
    async run(flags, positional) {
      const id = positional[0] || die('用法: hosts test <id>');
      const cfg = resolveConfig(flags);
      print(await request(cfg, 'POST', `/hosts/${id}/test`), flags);
    },
  },

  // ---- containers
  'containers list': {
    help: [
      '列出容器。',
      '  --all            含已停止（默认 true）',
      '  --running        只看运行中',
      '  --keyword <词>   按名称/镜像过滤',
      '  --status <状态>  running|exited|paused ...',
    ],
    spec: { url: 'string', host: 'number', all: 'bool', running: 'bool', keyword: 'string', status: 'string' },
    async run(flags) {
      const cfg = resolveConfig(flags);
      print(
        await request(cfg, 'GET', '/containers', {
          params: {
            host_id: hostParam(flags),
            all: flags.running ? false : true,
            keyword: flags.keyword,
            status: flags.status,
          },
        }),
        flags,
      );
    },
  },

  'containers inspect': {
    help: ['容器详情（Docker inspect 原样返回）。', '  <id>'],
    spec: { url: 'string', host: 'number' },
    async run(flags, positional) {
      const id = positional[0] || die('用法: containers inspect <id>');
      const cfg = resolveConfig(flags);
      print(await request(cfg, 'GET', `/containers/${id}`, { params: { host_id: hostParam(flags) } }), flags);
    },
  },

  'containers create': {
    help: [
      '创建容器。字段与面板「新建容器」弹窗一致。',
      '  --image <镜像>            必填',
      '  --name <名>',
      '  --cmd <参数>              可重复（等价于 CMD 数组）',
      '  --entrypoint <参数>       可重复（覆盖 ENTRYPOINT）',
      '  --env KEY=VALUE           可重复',
      '  --port host:container[/tcp]   可重复，host 可省写为 :80',
      '  --volume host:container[:ro]  可重复',
      '  --network <网络名>',
      '  --ipv4 / --ipv6 / --alias',
      '  --restart no|always|unless-stopped|on-failure[:N]',
      '  --memory <MB> --memory-reservation <MB> --memory-swap <MB>',
      '  --cpus <核数> --cpu-shares <n> --cpuset-cpus 0-2',
      '  --pids-limit <n> --shm-size <MB>',
      '  --privileged --readonly-rootfs --auto-remove --tty --stdin-open',
      '  --cap-add / --cap-drop / --security-opt / --sysctl k=v / --ulimit name:soft:hard',
      '  --extra-host / --dns / --tmpfs / --device / --anonymous-volume',
      '  --log-driver <驱动> --log-opt k=v',
      '  --label k=v --hostname --user --working-dir',
      '  --start                   创建后立即启动（默认不启动）',
      '  --spec <file.json>        直接给完整请求体（优先级最高）',
    ],
    spec: {
      url: 'string', host: 'number', image: 'string', name: 'string', cmd: 'list',
      entrypoint: 'list', env: 'list', port: 'list', volume: 'list', network: 'string',
      ipv4: 'string', ipv6: 'string', alias: 'list', restart: 'string',
      memory: 'number', memoryReservation: 'number', memorySwap: 'number', cpus: 'number',
      cpuShares: 'number', cpusetCpus: 'string', pidsLimit: 'number', shmSize: 'number',
      privileged: 'bool', readonlyRootfs: 'bool', autoRemove: 'bool', tty: 'bool',
      stdinOpen: 'bool', capAdd: 'list', capDrop: 'list', securityOpt: 'list', sysctl: 'list',
      ulimit: 'list', extraHost: 'list', dns: 'list', tmpfs: 'list', device: 'list',
      anonymousVolume: 'list', logDriver: 'string', logOpt: 'list', label: 'list',
      hostname: 'string', user: 'string', workingDir: 'string', start: 'bool', spec: 'string',
    },
    async run(flags) {
      const cfg = resolveConfig(flags);
      let body;
      if (flags.spec) {
        body = JSON.parse(fs.readFileSync(flags.spec, 'utf8'));
      } else {
        if (!flags.image) die('需要 --image');
        body = { image: flags.image };
        if (flags.name) body.name = flags.name;
        if (flags.cmd) body.cmd = flags.cmd;
        if (flags.entrypoint) body.entrypoint = flags.entrypoint;
        if (flags.env) body.env = flags.env;
        if (flags.port) {
          body.ports = flags.port.map((p) => {
            const [left, proto] = p.split('/');
            const [h, c] = left.split(':');
            return h === '' || h === undefined
              ? { container: Number(c), protocol: proto || 'tcp' }
              : { host: Number(h), container: Number(c), protocol: proto || 'tcp' };
          });
        }
        if (flags.volume) {
          body.volumes = flags.volume.map((v) => {
            const parts = v.split(':');
            return {
              host: parts[0],
              container: parts[1],
              readonly: parts[2] === 'ro',
              mode: parts[2] || undefined,
            };
          });
        }
        if (flags.network) body.network = flags.network;
        if (flags.ipv4) body.ipv4_address = flags.ipv4;
        if (flags.ipv6) body.ipv6_address = flags.ipv6;
        if (flags.alias) body.aliases = flags.alias;
        if (flags.restart) {
          const [policy, retries] = flags.restart.split(':');
          body.restart_policy = policy;
          if (retries) body.restart_max_retries = Number(retries);
        }
        if (flags.memory !== undefined) body.memory_limit_mb = flags.memory;
        if (flags.memoryReservation !== undefined) body.memory_reservation_mb = flags.memoryReservation;
        if (flags.memorySwap !== undefined) body.memory_swap_mb = flags.memorySwap;
        if (flags.cpus !== undefined) body.cpu_limit = flags.cpus;
        if (flags.cpuShares !== undefined) body.cpu_shares = flags.cpuShares;
        if (flags.cpusetCpus) body.cpuset_cpus = flags.cpusetCpus;
        if (flags.pidsLimit !== undefined) body.pids_limit = flags.pidsLimit;
        if (flags.shmSize !== undefined) body.shm_size_mb = flags.shmSize;
        if (flags.privileged) body.privileged = true;
        if (flags.readonlyRootfs) body.readonly_rootfs = true;
        if (flags.autoRemove) body.auto_remove = true;
        if (flags.tty) body.tty = true;
        if (flags.stdinOpen) body.stdin_open = true;
        if (flags.capAdd) body.cap_add = flags.capAdd;
        if (flags.capDrop) body.cap_drop = flags.capDrop;
        if (flags.securityOpt) body.security_opt = flags.securityOpt;
        if (flags.sysctl) {
          body.sysctls = flags.sysctl.map((kv) => {
            const i = kv.indexOf('=');
            return { key: kv.slice(0, i), value: kv.slice(i + 1) };
          });
        }
        if (flags.ulimit) {
          body.ulimits = flags.ulimit.map((u) => {
            const [name, soft, hard] = u.split(':');
            return { name, soft: Number(soft), hard: Number(hard ?? soft) };
          });
        }
        if (flags.extraHost) body.extra_hosts = flags.extraHost;
        if (flags.dns) body.dns = flags.dns;
        if (flags.tmpfs) body.tmpfs = flags.tmpfs;
        if (flags.device) body.devices = flags.device;
        if (flags.anonymousVolume) body.anonymous_volumes = flags.anonymousVolume;
        if (flags.logDriver) body.log_driver = flags.logDriver;
        if (flags.logOpt) {
          body.log_options = flags.logOpt.map((kv) => {
            const i = kv.indexOf('=');
            return { key: kv.slice(0, i), value: kv.slice(i + 1) };
          });
        }
        if (flags.label) body.labels = keyValues(flags.label);
        if (flags.hostname) body.hostname = flags.hostname;
        if (flags.user) body.user = flags.user;
        if (flags.workingDir) body.working_dir = flags.workingDir;
        if (flags.start) body.auto_start = true;
      }
      print(
        await request(cfg, 'POST', '/containers', { params: { host_id: hostParam(flags) }, body }),
        flags,
      );
    },
  },

  'containers action': {
    help: [
      '启停容器。',
      '  <id> <start|stop|restart|pause|unpause|kill>',
      '  --force     kill/remove 时强制',
    ],
    spec: { url: 'string', host: 'number', force: 'bool' },
    async run(flags, positional) {
      const [id, action] = positional;
      if (!id || !action) die('用法: containers action <id> <start|stop|restart|pause|unpause|kill>');
      const allowed = ['start', 'stop', 'restart', 'pause', 'unpause', 'kill'];
      if (!allowed.includes(action)) die(`action 只能是 ${allowed.join('/')}`);
      const cfg = resolveConfig(flags);
      print(
        await request(cfg, 'POST', `/containers/${id}/action`, {
          body: { host_id: hostParam(flags), action, force: Boolean(flags.force) },
        }),
        flags,
      );
    },
  },

  'containers rm': {
    help: ['删除容器。', '  <id>', '  --force  运行中也删', '  --volumes  同时删匿名卷', '  --yes'],
    spec: { url: 'string', host: 'number', force: 'bool', volumes: 'bool', yes: 'bool' },
    async run(flags, positional) {
      const id = positional[0] || die('用法: containers rm <id> --yes');
      requireYes(flags, '删除容器');
      const cfg = resolveConfig(flags);
      print(
        await request(cfg, 'DELETE', `/containers/${id}`, {
          params: {
            host_id: hostParam(flags),
            force: flags.force ? 'true' : undefined,
            volumes: flags.volumes ? 'true' : undefined,
          },
        }),
        flags,
      );
    },
  },

  'containers rebuild': {
    help: [
      '按新配置重建容器（停旧起新，保留卷）。',
      '  <id>',
      '  --spec <file.json>   新配置（CreateContainerReq 全量字段）',
      '  --start / --no-start 重建后是否启动（默认启动）',
      '  --name <新名字>',
      '  --yes',
    ],
    spec: { url: 'string', host: 'number', spec: 'string', start: 'bool', noStart: 'bool', name: 'string', yes: 'bool' },
    async run(flags, positional) {
      const id = positional[0] || die('用法: containers rebuild <id> --spec cfg.json --yes');
      if (!flags.spec) die('需要 --spec 提供新配置 JSON');
      requireYes(flags, '重建容器');
      const cfg = resolveConfig(flags);
      const spec = JSON.parse(fs.readFileSync(flags.spec, 'utf8'));
      const body = { ...spec };
      if (flags.noStart) body.start = false;
      else if (flags.start) body.start = true;
      if (flags.name) body.name = flags.name;
      print(
        await request(cfg, 'POST', `/containers/${id}/rebuild`, {
          params: { host_id: hostParam(flags) },
          body,
        }),
        flags,
      );
    },
  },

  'containers logs': {
    help: [
      '日志（SSE 流）。默认只打印文本行，--json 时输出原始事件 JSON。',
      '  <id>',
      '  --tail <n>       默认 200',
      '  --follow         持续跟随（Ctrl+C 结束）',
      '  --timestamps     带时间戳',
      '  --since <unix>   起始时间（秒）',
    ],
    spec: { url: 'string', host: 'number', tail: 'number', follow: 'bool', timestamps: 'bool', since: 'number' },
    async run(flags, positional) {
      const id = positional[0] || die('用法: containers logs <id> [--follow]');
      const cfg = resolveConfig(flags);
      const controller = new AbortController();
      const stop = () => controller.abort();
      process.on('SIGINT', stop);
      await streamSse(
        cfg,
        `/containers/${id}/logs`,
        {
          host_id: hostParam(flags),
          tail: flags.tail,
          follow: flags.follow ? 'true' : undefined,
          timestamps: flags.timestamps ? 'true' : undefined,
          since: flags.since,
        },
        (event, data) => {
          if (flags.json) {
            process.stdout.write(`${JSON.stringify({ event, data })}\n`);
            return;
          }
          try {
            const payload = JSON.parse(data);
            if (payload.error) {
              process.stderr.write(`[error] ${payload.error}\n`);
            } else {
              process.stdout.write(payload.text ?? data);
            }
          } catch {
            process.stdout.write(`${data}\n`);
          }
        },
        { signal: controller.signal },
      ).catch((e) => {
        if (!controller.signal.aborted) die(String(e.message || e));
      });
    },
  },

  'containers stats': {
    help: ['容器实时资源（CPU/内存/网络/磁盘）。', '  <id>', '  --watch <秒>   按间隔轮询'],
    spec: { url: 'string', host: 'number', watch: 'number' },
    async run(flags, positional) {
      const id = positional[0] || die('用法: containers stats <id>');
      const cfg = resolveConfig(flags);
      const once = async () => {
        const data = await request(cfg, 'GET', `/containers/${id}/stats`, {
          params: { host_id: hostParam(flags) },
        });
        print(data, flags);
      };
      if (!flags.watch) return once();
      if (flags.json) {
        for (;;) {
          process.stdout.write(`${JSON.stringify(await request(cfg, 'GET', `/containers/${id}/stats`, {
            params: { host_id: hostParam(flags) },
          }))}\n`);
          await new Promise((r) => setTimeout(r, flags.watch * 1000));
        }
      }
      for (;;) {
        const data = await request(cfg, 'GET', `/containers/${id}/stats`, {
          params: { host_id: hostParam(flags) },
        });
        const memMb = (data.mem_usage / 1024 / 1024).toFixed(1);
        const limMb = (data.mem_limit / 1024 / 1024).toFixed(0);
        process.stdout.write(
          `${new Date().toLocaleTimeString()}  cpu ${data.cpu_percent.toFixed(2)}%  ` +
            `mem ${memMb}/${limMb} MB (${data.mem_percent.toFixed(1)}%)  ` +
            `net ↓${(data.net_rx / 1024).toFixed(0)}KB ↑${(data.net_tx / 1024).toFixed(0)}KB  ` +
            `blk r${(data.blk_read / 1024).toFixed(0)}KB w${(data.blk_write / 1024).toFixed(0)}KB\n`,
        );
        await new Promise((r) => setTimeout(r, flags.watch * 1000));
      }
    },
  },

  'containers top': {
    help: ['容器内进程列表。', '  <id>'],
    spec: { url: 'string', host: 'number' },
    async run(flags, positional) {
      const id = positional[0] || die('用法: containers top <id>');
      const cfg = resolveConfig(flags);
      print(
        await request(cfg, 'GET', `/containers/${id}/processes`, { params: { host_id: hostParam(flags) } }),
        flags,
      );
    },
  },

  'containers shells': {
    help: ['探测容器内可用的 Shell（bash/sh/ash/zsh/fish）。', '  <id>'],
    spec: { url: 'string', host: 'number' },
    async run(flags, positional) {
      const id = positional[0] || die('用法: containers shells <id>');
      const cfg = resolveConfig(flags);
      print(
        await request(cfg, 'GET', `/containers/${id}/shells`, { params: { host_id: hostParam(flags) } }),
        flags,
      );
    },
  },

  'containers exec': {
    help: [
      '在容器内执行命令或进入交互式终端（WebSocket，等价于 docker exec）。',
      '  <id>',
      '  --shell <id>        指定 shell_id（见 containers shells）',
      '  --command <命令>     一次性执行并输出结果（自动追加 exit）',
      '  --cols <n> --rows <n>  终端尺寸（默认 120x32）',
      '  --timeout <秒>       一次性执行的超时（默认 30）',
    ],
    spec: {
      url: 'string', host: 'number', shell: 'string', command: 'string',
      cols: 'number', rows: 'number', timeout: 'number',
    },
    async run(flags, positional) {
      const id = positional[0] || die('用法: containers exec <id> [--command "ls -l"]');
      const cfg = resolveConfig(flags);
      await runExec(cfg, id, flags);
    },
  },

  // ---- 容器内文件
  'files list': {
    help: ['列目录。', '  <容器id> --path /etc'],
    spec: { url: 'string', host: 'number', path: 'string' },
    async run(flags, positional) {
      const id = positional[0] || die('用法: files list <容器id> --path /');
      const cfg = resolveConfig(flags);
      print(
        await request(cfg, 'GET', `/containers/${id}/files`, {
          params: { host_id: hostParam(flags), path: flags.path || '/' },
        }),
        flags,
      );
    },
  },

  'files cat': {
    help: ['读文本文件（超过面板预览上限会报错，改用 files get）。', '  <容器id> --path /etc/hosts'],
    spec: { url: 'string', host: 'number', path: 'string' },
    async run(flags, positional) {
      const id = positional[0] || die('用法: files cat <容器id> --path /file');
      if (!flags.path) die('需要 --path');
      const cfg = resolveConfig(flags);
      const res = await request(cfg, 'GET', `/containers/${id}/files/content`, {
        params: { host_id: hostParam(flags), path: flags.path },
      });
      if (flags.json) print(res, flags);
      else process.stdout.write(res.is_text ? res.content : `[二进制文件，${res.size} 字节，mime=${res.mime}]，用 files get 下载\n`);
    },
  },

  'files get': {
    help: ['下载文件或目录（目录打成 tar.gz）。', '  <容器id> --path /var/log --out ./logs.tgz'],
    spec: { url: 'string', host: 'number', path: 'string', out: 'string' },
    async run(flags, positional) {
      const id = positional[0] || die('用法: files get <容器id> --path <路径> [--out 文件]');
      if (!flags.path) die('需要 --path');
      const cfg = resolveConfig(flags);
      const res = await request(cfg, 'GET', `/containers/${id}/files/download`, {
        params: { host_id: hostParam(flags), path: flags.path },
        raw: true,
      });
      const buf = Buffer.from(await res.arrayBuffer());
      const out = flags.out || path.basename(flags.path.replace(/\/+$/, '')) || 'download';
      fs.writeFileSync(out, buf);
      print({ ok: true, path: out, bytes: buf.length }, flags);
    },
  },

  'files put': {
    help: [
      '写入/覆盖文本文件。',
      '  <容器id> --path /etc/motd --file ./motd.txt',
      '  --content <文本>     也可直接给内容',
    ],
    spec: { url: 'string', host: 'number', path: 'string', file: 'string', content: 'string' },
    async run(flags, positional) {
      const id = positional[0] || die('用法: files put <容器id> --path /file --file 本地文件');
      if (!flags.path) die('需要 --path');
      let content = flags.content;
      if (content === undefined) {
        if (!flags.file) die('需要 --file 或 --content');
        content = fs.readFileSync(flags.file, 'utf8');
      }
      const cfg = resolveConfig(flags);
      print(
        await request(cfg, 'PUT', `/containers/${id}/files`, {
          body: { host_id: hostParam(flags), path: flags.path, content },
        }),
        flags,
      );
    },
  },

  'files mkdir': {
    help: ['新建目录。', '  <容器id> --path /opt/app/cache'],
    spec: { url: 'string', host: 'number', path: 'string' },
    async run(flags, positional) {
      const id = positional[0] || die('用法: files mkdir <容器id> --path /dir');
      if (!flags.path) die('需要 --path');
      const cfg = resolveConfig(flags);
      print(
        await request(cfg, 'POST', `/containers/${id}/files/mkdir`, {
          body: { host_id: hostParam(flags), path: flags.path },
        }),
        flags,
      );
    },
  },

  'files mv': {
    help: ['同目录改名。跨目录请用 files move。', '  <容器id> --from /a --to /b'],
    spec: { url: 'string', host: 'number', from: 'string', to: 'string' },
    async run(flags, positional) {
      const id = positional[0] || die('用法: files mv <容器id> --from /a --to /b');
      if (!flags.from || !flags.to) die('需要 --from 与 --to');
      const cfg = resolveConfig(flags);
      print(
        await request(cfg, 'POST', `/containers/${id}/files/rename`, {
          body: { host_id: hostParam(flags), from: flags.from, to: flags.to },
        }),
        flags,
      );
    },
  },

  'files cp': {
    help: ['跨目录复制（目标为已存在目录时放进去）。', '  <容器id> --from /a --to /b'],
    spec: { url: 'string', host: 'number', from: 'string', to: 'string' },
    async run(flags, positional) {
      const id = positional[0] || die('用法: files cp <容器id> --from /a --to /b');
      if (!flags.from || !flags.to) die('需要 --from 与 --to');
      const cfg = resolveConfig(flags);
      print(
        await request(cfg, 'POST', `/containers/${id}/files/copy-move`, {
          body: { host_id: hostParam(flags), from: flags.from, to: flags.to, copy: true },
        }),
        flags,
      );
    },
  },

  'files move': {
    help: ['跨目录移动。', '  <容器id> --from /a --to /b'],
    spec: { url: 'string', host: 'number', from: 'string', to: 'string' },
    async run(flags, positional) {
      const id = positional[0] || die('用法: files move <容器id> --from /a --to /b');
      if (!flags.from || !flags.to) die('需要 --from 与 --to');
      const cfg = resolveConfig(flags);
      print(
        await request(cfg, 'POST', `/containers/${id}/files/copy-move`, {
          body: { host_id: hostParam(flags), from: flags.from, to: flags.to, copy: false },
        }),
        flags,
      );
    },
  },

  'files rm': {
    help: ['删除文件或目录。', '  <容器id> --path /tmp/x', '  --recursive  目录递归删除（默认开）', '  --yes'],
    spec: { url: 'string', host: 'number', path: 'string', recursive: 'bool', yes: 'bool' },
    async run(flags, positional) {
      const id = positional[0] || die('用法: files rm <容器id> --path /tmp/x --yes');
      if (!flags.path) die('需要 --path');
      requireYes(flags, '删除容器内文件');
      const cfg = resolveConfig(flags);
      print(
        await request(cfg, 'POST', `/containers/${id}/files/delete`, {
          body: { host_id: hostParam(flags), path: flags.path, recursive: true },
        }),
        flags,
      );
    },
  },

  // ---- images
  'images list': {
    help: ['列出镜像。', '  --keyword <词>', '  --all'],
    spec: { url: 'string', host: 'number', keyword: 'string', all: 'bool' },
    async run(flags) {
      const cfg = resolveConfig(flags);
      print(
        await request(cfg, 'GET', '/images', {
          params: { host_id: hostParam(flags), keyword: flags.keyword, all: flags.all ? 'true' : undefined },
        }),
        flags,
      );
    },
  },

  'images inspect': {
    help: ['镜像详情：配置、层、反解析出的 Dockerfile。', '  <镜像id或tag>'],
    spec: { url: 'string', host: 'number' },
    async run(flags, positional) {
      const id = positional[0] || die('用法: images inspect <镜像id或tag>');
      const cfg = resolveConfig(flags);
      print(await request(cfg, 'GET', `/images/${encodeURIComponent(id)}`, { params: { host_id: hostParam(flags) } }), flags);
    },
  },

  'images pull': {
    help: ['后台拉取镜像，立即返回任务；用 images pulls 跟进度。', '  <镜像>', '  --wait <秒>  轮询直到完成'],
    spec: { url: 'string', host: 'number', wait: 'number' },
    async run(flags, positional) {
      const image = positional[0] || die('用法: images pull <镜像>，例如 nginx:1.27');
      const cfg = resolveConfig(flags);
      const task = await request(cfg, 'POST', '/images/pull', {
        params: { host_id: hostParam(flags) },
        body: { image },
      });
      if (flags.json) {
        print(task, flags);
      } else {
        process.stdout.write(`已开始拉取 ${task.image}\n`);
      }
      if (!flags.wait) return;
      const deadline = Date.now() + flags.wait * 1000;
      for (;;) {
        const res = await request(cfg, 'GET', '/images/pulls', {
          params: { host_id: hostParam(flags), image },
        });
        const t = res.task;
        if (!t) break;
        if (!flags.json) {
          const pct = t.percent === null || t.percent === undefined ? '' : ` ${t.percent.toFixed(1)}%`;
          process.stdout.write(`\r${(t.message || t.state) + pct}`.padEnd(70));
        }
        if (t.state !== 'pulling' && t.state !== 'pending') {
          if (!flags.json) process.stdout.write('\n');
          print(t, flags);
          if (t.state !== 'done') process.exitCode = 1;
          return;
        }
        if (Date.now() > deadline) {
          print({ ...t, note: '等待超时，拉取仍在后台继续（用 images pulls 查看）' }, flags);
          return;
        }
        await new Promise((r) => setTimeout(r, 1000));
      }
    },
  },

  'images pulls': {
    help: ['查看镜像拉取任务。', '  --image <镜像>  只看某个镜像'],
    spec: { url: 'string', host: 'number', image: 'string' },
    async run(flags) {
      const cfg = resolveConfig(flags);
      print(
        await request(cfg, 'GET', '/images/pulls', {
          params: { host_id: hostParam(flags), image: flags.image },
        }),
        flags,
      );
    },
  },

  'images dockerfile': {
    help: ['取面板构建该 tag 时用的 Dockerfile 原文。', '  <tag> 或 --tag <tag>'],
    spec: { url: 'string', host: 'number', tag: 'string' },
    async run(flags, positional) {
      const tag = positional[0] || flags.tag || die('用法: images dockerfile <tag>');
      const cfg = resolveConfig(flags);
      const res = await request(cfg, 'GET', '/images/dockerfile', {
        params: { host_id: hostParam(flags), tag },
      });
      if (flags.json || !res.found) print(res, flags);
      else process.stdout.write(res.content);
    },
  },

  'images rm': {
    help: ['删除镜像。', '  <镜像id或tag>', '  --force', '  --yes'],
    spec: { url: 'string', host: 'number', force: 'bool', yes: 'bool' },
    async run(flags, positional) {
      const id = positional[0] || die('用法: images rm <镜像> --yes');
      requireYes(flags, '删除镜像');
      const cfg = resolveConfig(flags);
      print(
        await request(cfg, 'DELETE', `/images/${encodeURIComponent(id)}`, {
          params: { host_id: hostParam(flags), force: flags.force ? 'true' : undefined },
        }),
        flags,
      );
    },
  },

  'images prune': {
    help: ['清理悬空镜像。', '  --yes'],
    spec: { url: 'string', host: 'number', yes: 'bool' },
    async run(flags) {
      requireYes(flags, '清理悬空镜像');
      const cfg = resolveConfig(flags);
      print(await request(cfg, 'POST', '/images/prune', { params: { host_id: hostParam(flags) } }), flags);
    },
  },

  // ---- networks
  'networks list': {
    help: ['列出网络（含容器数）。', '  --keyword <词>'],
    spec: { url: 'string', host: 'number', keyword: 'string' },
    async run(flags) {
      const cfg = resolveConfig(flags);
      print(
        await request(cfg, 'GET', '/networks', {
          params: { host_id: hostParam(flags), keyword: flags.keyword },
        }),
        flags,
      );
    },
  },

  'networks inspect': {
    help: ['网络详情：IPAM、接入容器端点。', '  <id或名字>'],
    spec: { url: 'string', host: 'number' },
    async run(flags, positional) {
      const id = positional[0] || die('用法: networks inspect <id或名字>');
      const cfg = resolveConfig(flags);
      print(await request(cfg, 'GET', `/networks/${encodeURIComponent(id)}`, { params: { host_id: hostParam(flags) } }), flags);
    },
  },

  'networks create': {
    help: [
      '新建网络。',
      '  --name <名>          必填',
      '  --driver <驱动>      bridge|overlay|macvlan ...',
      '  --subnet 172.28.0.0/16',
      '  --gateway 172.28.0.1',
      '  --internal --attachable --ipv6',
    ],
    spec: {
      url: 'string', host: 'number', name: 'string', driver: 'string', subnet: 'string',
      gateway: 'string', internal: 'bool', attachable: 'bool', ipv6: 'bool',
    },
    async run(flags) {
      if (!flags.name) die('需要 --name');
      const cfg = resolveConfig(flags);
      print(
        await request(cfg, 'POST', '/networks', {
          params: { host_id: hostParam(flags) },
          body: {
            name: flags.name,
            driver: flags.driver,
            subnet: flags.subnet,
            gateway: flags.gateway,
            internal: Boolean(flags.internal),
            attachable: Boolean(flags.attachable),
            enable_ipv6: Boolean(flags.ipv6),
          },
        }),
        flags,
      );
    },
  },

  'networks rm': {
    help: ['删除网络。', '  <id或名字>', '  --yes'],
    spec: { url: 'string', host: 'number', yes: 'bool' },
    async run(flags, positional) {
      const id = positional[0] || die('用法: networks rm <id> --yes');
      requireYes(flags, '删除网络');
      const cfg = resolveConfig(flags);
      print(await request(cfg, 'DELETE', `/networks/${encodeURIComponent(id)}`, { params: { host_id: hostParam(flags) } }), flags);
    },
  },

  'networks prune': {
    help: ['清理未使用的网络。', '  --yes'],
    spec: { url: 'string', host: 'number', yes: 'bool' },
    async run(flags) {
      requireYes(flags, '清理网络');
      const cfg = resolveConfig(flags);
      print(await request(cfg, 'POST', '/networks/prune', { params: { host_id: hostParam(flags) } }), flags);
    },
  },

  // ---- volumes
  'volumes list': {
    help: ['列出存储卷。', '  --keyword <词>'],
    spec: { url: 'string', host: 'number', keyword: 'string' },
    async run(flags) {
      const cfg = resolveConfig(flags);
      print(
        await request(cfg, 'GET', '/volumes', {
          params: { host_id: hostParam(flags), keyword: flags.keyword },
        }),
        flags,
      );
    },
  },

  'volumes inspect': {
    help: ['存储卷详情。', '  <名字>'],
    spec: { url: 'string', host: 'number' },
    async run(flags, positional) {
      const name = positional[0] || die('用法: volumes inspect <名字>');
      const cfg = resolveConfig(flags);
      print(await request(cfg, 'GET', `/volumes/${encodeURIComponent(name)}`, { params: { host_id: hostParam(flags) } }), flags);
    },
  },

  'volumes create': {
    help: [
      '新建存储卷。',
      '  --name <名>        必填',
      '  --driver <驱动>    local|nfs ...',
      '  --opt k=v          可重复（NFS: type=nfs, o=addr=..., device=:/export）',
      '  --label k=v        可重复',
    ],
    spec: { url: 'string', host: 'number', name: 'string', driver: 'string', opt: 'list', label: 'list' },
    async run(flags) {
      if (!flags.name) die('需要 --name');
      const cfg = resolveConfig(flags);
      print(
        await request(cfg, 'POST', '/volumes', {
          params: { host_id: hostParam(flags) },
          body: {
            name: flags.name,
            driver: flags.driver,
            driver_opts: keyValues(flags.opt),
            labels: keyValues(flags.label),
          },
        }),
        flags,
      );
    },
  },

  'volumes rm': {
    help: ['删除存储卷。', '  <名字>', '  --force', '  --yes'],
    spec: { url: 'string', host: 'number', force: 'bool', yes: 'bool' },
    async run(flags, positional) {
      const name = positional[0] || die('用法: volumes rm <名字> --yes');
      requireYes(flags, '删除存储卷');
      const cfg = resolveConfig(flags);
      print(
        await request(cfg, 'DELETE', `/volumes/${encodeURIComponent(name)}`, {
          params: { host_id: hostParam(flags), force: flags.force ? 'true' : undefined },
        }),
        flags,
      );
    },
  },

  'volumes prune': {
    help: ['清理未使用的存储卷。', '  --yes'],
    spec: { url: 'string', host: 'number', yes: 'bool' },
    async run(flags) {
      requireYes(flags, '清理存储卷');
      const cfg = resolveConfig(flags);
      print(await request(cfg, 'POST', '/volumes/prune', { params: { host_id: hostParam(flags) } }), flags);
    },
  },

  // ---- compose
  'compose projects': {
    help: ['列出 Compose 项目及其容器状态。'],
    spec: { url: 'string', host: 'number' },
    async run(flags) {
      const cfg = resolveConfig(flags);
      print(await request(cfg, 'GET', '/compose/projects', { params: { host_id: hostParam(flags) } }), flags);
    },
  },

  'compose file': {
    help: ['读取面板保存的某项目的 compose 原文。', '  <项目名>'],
    spec: { url: 'string', host: 'number' },
    async run(flags, positional) {
      const project = positional[0] || die('用法: compose file <项目名>');
      const cfg = resolveConfig(flags);
      const res = await request(cfg, 'GET', `/compose/projects/${encodeURIComponent(project)}/file`, {
        params: { host_id: hostParam(flags) },
      });
      if (flags.json) print(res, flags);
      else process.stdout.write(res.yaml ?? '');
    },
  },

  'compose validate': {
    help: ['只校验 compose YAML，不产生副作用。', '  --file compose.yml  或 --yaml "..."', '  --project <名>'],
    spec: { url: 'string', host: 'number', file: 'string', yaml: 'string', project: 'string' },
    async run(flags) {
      const yaml = yamlFrom(flags);
      const cfg = resolveConfig(flags);
      print(
        await request(cfg, 'POST', '/compose/validate', {
          body: { host_id: hostParam(flags), yaml, project: flags.project },
        }),
        flags,
      );
    },
  },

  'compose up': {
    help: ['部署（按依赖顺序创建并启动）。', '  --file compose.yml 或 --yaml', '  --project <名>'],
    spec: { url: 'string', host: 'number', file: 'string', yaml: 'string', project: 'string' },
    async run(flags) {
      const yaml = yamlFrom(flags);
      const cfg = resolveConfig(flags);
      print(
        await request(cfg, 'POST', '/compose/up', {
          body: { host_id: hostParam(flags), yaml, project: flags.project },
        }),
        flags,
      );
    },
  },

  'compose down': {
    help: ['下线项目。', '  <项目名>', '  --volumes  同时删卷', '  --yes'],
    spec: { url: 'string', host: 'number', volumes: 'bool', yes: 'bool' },
    async run(flags, positional) {
      const project = positional[0] || die('用法: compose down <项目名> --yes');
      requireYes(flags, `下线 compose 项目 ${project}`);
      const cfg = resolveConfig(flags);
      print(
        await request(cfg, 'POST', '/compose/down', {
          params: { host_id: hostParam(flags) },
          body: { project, volumes: Boolean(flags.volumes) },
        }),
        flags,
      );
    },
  },

  // ---- build
  'build context': {
    help: [
      '上传构建上下文（多文件或单个压缩包），返回 context_id。',
      '  <文件...>           上下文文件（字段名 = 上下文内路径）',
      '  --archive <包>      .zip/.tar/.tar.gz 单包上传（自动解包）',
    ],
    spec: { url: 'string', archive: 'string' },
    async run(flags, positional) {
      const cfg = resolveConfig(flags);
      const form = new FormData();
      if (flags.archive) {
        const buf = fs.readFileSync(flags.archive);
        form.append('file', new Blob([buf]), path.basename(flags.archive));
      } else {
        if (!positional.length) die('用法: build context <文件...> 或 --archive 包');
        for (const file of positional) {
          form.append(file, new Blob([fs.readFileSync(file)]), path.basename(file));
        }
      }
      const res = await fetch(apiUrl(cfg, '/build/context'), {
        method: 'POST',
        headers: authHeaders(cfg),
        body: form,
      });
      if (!res.ok) die(await errorMessage(res, cfg));
      print(await res.json(), flags);
    },
  },

  'build dockerfile': {
    help: [
      '只用 Dockerfile 内容创建上下文（无需源码目录）。',
      '  --file Dockerfile    从文件读',
      '  --content "..."      直接给内容',
      '  --filename <名字>    上下文内路径，默认 Dockerfile',
    ],
    spec: { url: 'string', file: 'string', content: 'string', filename: 'string' },
    async run(flags) {
      const content = flags.content
        ?? (flags.file ? fs.readFileSync(flags.file, 'utf8') : die('需要 --file 或 --content'));
      const cfg = resolveConfig(flags);
      print(
        await request(cfg, 'POST', '/build/dockerfile', {
          body: { content, filename: flags.filename },
        }),
        flags,
      );
    },
  },

  'build info': {
    help: ['查看暂存上下文里有哪些文件（确认传对了没）。', '  --context <context_id>'],
    spec: { url: 'string', context: 'string' },
    async run(flags) {
      if (!flags.context) die('需要 --context');
      const cfg = resolveConfig(flags);
      print(await request(cfg, 'GET', `/build/contexts/${flags.context}`), flags);
    },
  },

  'build run': {
    help: [
      '流式构建镜像（SSE），逐个集群输出进度。',
      '  --context <context_id>   由 build context / build dockerfile 得到',
      '  --tag <镜像标签>          必填',
      '  --dockerfile <路径>       上下文内 Dockerfile，默认 Dockerfile',
      '  --hosts <id,id>           多集群构建；省略用默认集群',
      '  --platform linux/amd64',
      '  --nocache                 不复用缓存',
      '  --no-pull                 不总是拉取基础镜像',
    ],
    spec: {
      url: 'string', context: 'string', tag: 'string', dockerfile: 'string', hosts: 'string',
      platform: 'string', nocache: 'bool', noPull: 'bool', token: 'string',
    },
    async run(flags) {
      if (!flags.context) die('需要 --context');
      if (!flags.tag) die('需要 --tag');
      const cfg = resolveConfig(flags);
      let failed = false;
      await streamSse(
        cfg,
        '/build/stream',
        {
          context_id: flags.context,
          tag: flags.tag,
          dockerfile: flags.dockerfile,
          hosts: flags.hosts,
          platform: flags.platform,
          nocache: flags.nocache ? 'true' : undefined,
          pull: flags.noPull ? 'false' : undefined,
        },
        (event, data) => {
          if (flags.json) {
            process.stdout.write(`${JSON.stringify({ event, data })}\n`);
            return;
          }
          let payload;
          try {
            payload = JSON.parse(data);
          } catch {
            process.stdout.write(`${data}\n`);
            return;
          }
          if (event === 'summary') {
            failed = payload.failed > 0;
            process.stdout.write(
              `\n构建完成：${payload.success}/${payload.total} 成功` +
                `${payload.failed ? `，${payload.failed} 失败` : ''}\n`,
            );
            for (const r of payload.results || []) {
              process.stdout.write(`  ${r.ok ? '✓' : '✗'} ${r.host}  ${r.message ?? ''}\n`);
            }
            return;
          }
          const prefix = payload.host ? `[${payload.host}] ` : '';
          if (event === 'host_done') {
            process.stdout.write(`${prefix}✓ 完成 ${payload.image_id ?? ''}\n`);
          } else if (event === 'host_error') {
            process.stdout.write(`${prefix}✗ ${payload.message ?? ''}\n`);
          } else if (payload.stream) {
            process.stdout.write(`${prefix}${payload.stream}`);
          } else if (payload.status) {
            const prog = payload.progress ? ` ${payload.progress}` : '';
            process.stdout.write(`${prefix}#${payload.id ?? ''} ${payload.status}${prog}\n`);
          } else if (payload.message || payload.error) {
            process.stdout.write(`${prefix}${payload.message ?? payload.error}\n`);
          }
        },
      );
      if (failed) process.exitCode = 1;
    },
  },

  'build history': {
    help: ['构建历史。', '  --limit <n>  默认 50'],
    spec: { url: 'string', host: 'number', limit: 'number' },
    async run(flags) {
      const cfg = resolveConfig(flags);
      print(
        await request(cfg, 'GET', '/build/history', {
          params: { host_id: hostParam(flags), limit: flags.limit },
        }),
        flags,
      );
    },
  },

  // ---- system
  'system info': {
    help: ['引擎信息（版本、CPU、内存、容器/镜像计数）。'],
    spec: { url: 'string', host: 'number' },
    async run(flags) {
      const cfg = resolveConfig(flags);
      print(await request(cfg, 'GET', '/system/info', { params: { host_id: hostParam(flags) } }), flags);
    },
  },

  'system df': {
    help: ['磁盘占用概览（镜像/容器/卷/构建缓存）。'],
    spec: { url: 'string', host: 'number' },
    async run(flags) {
      const cfg = resolveConfig(flags);
      print(await request(cfg, 'GET', '/system/df', { params: { host_id: hostParam(flags) } }), flags);
    },
  },

  'system version': {
    help: ['面板 + Docker API / 引擎 / 内核版本。'],
    spec: { url: 'string', host: 'number' },
    async run(flags) {
      const cfg = resolveConfig(flags);
      print(await request(cfg, 'GET', '/system/version', { params: { host_id: hostParam(flags) } }), flags);
    },
  },

  'system daemon': {
    help: ['读取当前 daemon 配置与面板草稿。'],
    spec: { url: 'string', host: 'number' },
    async run(flags) {
      const cfg = resolveConfig(flags);
      print(await request(cfg, 'GET', '/system/daemon', { params: { host_id: hostParam(flags) } }), flags);
    },
  },

  'system daemon-render': {
    help: [
      '渲染 daemon.json（可选保存为草稿）。面板不会直接改远端文件。',
      '  --http-proxy / --https-proxy / --no-proxy',
      '  --log-driver / --log-max-size / --log-max-file',
      '  --registry-mirror <url>   可重复',
      '  --data-root /var/lib/docker',
      '  --live-restore --ipv6',
      '  --extra k=<JSON>          可重复，高级项',
      '  --save                    存为该集群的草稿',
    ],
    spec: {
      url: 'string', host: 'number', httpProxy: 'string', httpsProxy: 'string', noProxy: 'string',
      logDriver: 'string', logMaxSize: 'string', logMaxFile: 'string', registryMirror: 'list',
      dataRoot: 'string', liveRestore: 'bool', ipv6: 'bool', extra: 'list', save: 'bool',
    },
    async run(flags) {
      const cfg = resolveConfig(flags);
      const body = {
        http_proxy: flags.httpProxy,
        https_proxy: flags.httpsProxy,
        no_proxy: flags.noProxy,
        log_driver: flags.logDriver,
        log_max_size: flags.logMaxSize,
        log_max_file: flags.logMaxFile,
        registry_mirrors: flags.registryMirror,
        data_root: flags.dataRoot,
        live_restore: flags.liveRestore ? true : undefined,
        ipv6: flags.ipv6 ? true : undefined,
        extra: (flags.extra || []).map((item) => {
          const i = item.indexOf('=');
          return { key: item.slice(0, i), value: item.slice(i + 1) };
        }),
        save: Boolean(flags.save),
      };
      print(
        await request(cfg, 'POST', '/system/daemon', {
          params: { host_id: hostParam(flags) },
          body,
        }),
        flags,
      );
    },
  },

  // ---- metrics
  'metrics history': {
    help: [
      '指标历史。',
      '  --scope host|container   默认 host',
      '  --target <容器id>',
      '  --hours <n>              默认 1',
      '  --limit <n>              默认 500',
    ],
    spec: { url: 'string', host: 'number', scope: 'string', target: 'string', hours: 'number', limit: 'number' },
    async run(flags) {
      const cfg = resolveConfig(flags);
      print(
        await request(cfg, 'GET', '/metrics', {
          params: {
            host_id: hostParam(flags),
            scope: flags.scope,
            target: flags.target,
            hours: flags.hours,
            limit: flags.limit,
          },
        }),
        flags,
      );
    },
  },

  'metrics snapshot': {
    help: ['立即采集一次指标。'],
    spec: { url: 'string', host: 'number' },
    async run(flags) {
      const cfg = resolveConfig(flags);
      print(await request(cfg, 'POST', '/metrics', { params: { host_id: hostParam(flags) } }), flags);
    },
  },

  // ---- alerts
  'alerts rules': {
    help: ['列出告警规则。'],
    spec: { url: 'string' },
    async run(flags) {
      print(await request(resolveConfig(flags), 'GET', '/alerts/rules'), flags);
    },
  },

  'alerts rule-create': {
    help: [
      '新建告警规则（管理员）。',
      '  --name <名>',
      '  --metric cpu|memory|status|restart',
      '  --operator gt|lt|eq|ne     默认 gt',
      '  --threshold <0-100>        必填',
      '  --duration <秒>            默认 60',
      '  --cooldown <秒>            默认 300',
      '  --channel <id>',
      '  --disabled',
    ],
    spec: {
      url: 'string', name: 'string', host: 'number', metric: 'string', operator: 'string',
      threshold: 'number', duration: 'number', cooldown: 'number', channel: 'number', disabled: 'bool',
    },
    async run(flags) {
      if (!flags.name || flags.threshold === undefined) die('需要 --name 与 --threshold');
      const cfg = resolveConfig(flags);
      print(
        await request(cfg, 'POST', '/alerts/rules', {
          body: {
            name: flags.name,
            host_id: hostParam(flags),
            metric: flags.metric || 'cpu',
            operator: flags.operator || 'gt',
            threshold: flags.threshold,
            duration_s: flags.duration ?? 60,
            cooldown_s: flags.cooldown ?? 300,
            channel_id: flags.channel,
            enabled: !flags.disabled,
          },
        }),
        flags,
      );
    },
  },

  'alerts rule-update': {
    help: [
      '修改告警规则（只改给出的字段，其余保留原值）。',
      '  <id>',
      '  --name / --metric / --operator / --threshold / --duration / --cooldown / --channel',
      '  --enable / --disable',
    ],
    spec: {
      url: 'string', name: 'string', host: 'number', metric: 'string', operator: 'string',
      threshold: 'number', duration: 'number', cooldown: 'number', channel: 'number',
      enabled: 'bool', enable: 'bool', disable: 'bool',
    },
    async run(flags, positional) {
      const id = positional[0] || die('用法: alerts rule-update <id> [...字段]');
      const cfg = resolveConfig(flags);

      // 服务端 PUT 是「整体替换」，所以先把当前值拉下来做底稿。
      // 直接让用户重填全字段很容易把 threshold 之类的值默默改回默认值。
      const rules = await request(cfg, 'GET', '/alerts/rules');
      const current = (rules || []).find((r) => String(r.id) === String(id));
      if (!current) die(`告警规则 ${id} 不存在`);

      const body = {
        name: flags.name ?? current.name,
        host_id: flags.host ?? current.host_id,
        metric: flags.metric ?? current.metric,
        operator: flags.operator ?? current.operator,
        threshold: flags.threshold ?? current.threshold,
        duration_s: flags.duration ?? current.duration_s,
        cooldown_s: flags.cooldown ?? current.cooldown_s,
        channel_id: flags.channel ?? current.channel_id,
        enabled: flags.enable ? true : flags.disable ? false : current.enabled === 1,
      };
      print(await request(cfg, 'PUT', `/alerts/rules/${id}`, { body }), flags);
    },
  },

  'alerts rule-rm': {
    help: ['删除告警规则。', '  <id>', '  --yes'],
    spec: { url: 'string', yes: 'bool' },
    async run(flags, positional) {
      const id = positional[0] || die('用法: alerts rule-rm <id> --yes');
      requireYes(flags, '删除告警规则');
      print(await request(resolveConfig(flags), 'DELETE', `/alerts/rules/${id}`), flags);
    },
  },

  'alerts events': {
    help: ['告警事件。', '  --limit <n>  默认 50', '  --level info|warning|critical'],
    spec: { url: 'string', limit: 'number', level: 'string' },
    async run(flags) {
      const cfg = resolveConfig(flags);
      print(
        await request(cfg, 'GET', '/alerts/events', { params: { limit: flags.limit, level: flags.level } }),
        flags,
      );
    },
  },

  'alerts channels': {
    help: ['列出通知渠道。'],
    spec: { url: 'string' },
    async run(flags) {
      print(await request(resolveConfig(flags), 'GET', '/alerts/channels'), flags);
    },
  },

  'alerts channel-create': {
    help: [
      '新建通知渠道（管理员）。',
      '  --name <名>',
      '  --kind webhook|dingtalk|wecom',
      '  --hook-url <http(s)://...>   渠道地址（不要用 --url，它已被面板地址占用）',
      '  --secret <签名密钥>',
    ],
    // 注意不能把业务字段叫 url：--url 是本 CLI 的全局选项（面板地址），
    // 同名会让 `--url https://hooks...` 把面板地址覆盖掉，报出「接口不存在」这种莫名其妙
    // 的错误。这里换成 --hook-url，其余命令的业务地址也用同样命名。
    spec: { url: 'string', name: 'string', kind: 'string', hookUrl: 'string', secret: 'string' },
    async run(flags) {
      if (!flags.name || !flags.kind || !flags.hookUrl) die('需要 --name --kind --hook-url');
      const cfg = resolveConfig(flags);
      print(
        await request(cfg, 'POST', '/alerts/channels', {
          body: { name: flags.name, kind: flags.kind, url: flags.hookUrl, secret: flags.secret },
        }),
        flags,
      );
    },
  },

  'alerts channel-rm': {
    help: ['删除通知渠道。', '  <id>', '  --yes'],
    spec: { url: 'string', yes: 'bool' },
    async run(flags, positional) {
      const id = positional[0] || die('用法: alerts channel-rm <id> --yes');
      requireYes(flags, '删除通知渠道');
      print(await request(resolveConfig(flags), 'DELETE', `/alerts/channels/${id}`), flags);
    },
  },

  // ---- audit
  'audit list': {
    help: [
      '审计日志（管理员）。',
      '  --page <n> --page-size <n>',
      '  --keyword <词> --action <动作，如 container.start>',
    ],
    spec: { url: 'string', page: 'number', pageSize: 'number', keyword: 'string', action: 'string' },
    async run(flags) {
      const cfg = resolveConfig(flags);
      print(
        await request(cfg, 'GET', '/audit', {
          params: {
            page: flags.page,
            page_size: flags.pageSize,
            keyword: flags.keyword,
            action: flags.action,
          },
        }),
        flags,
      );
    },
  },

  // ---- users
  'users list': {
    help: ['列出用户（管理员）。'],
    spec: { url: 'string' },
    async run(flags) {
      print(await request(resolveConfig(flags), 'GET', '/users'), flags);
    },
  },

  'users create': {
    help: [
      '新增用户（管理员）。',
      '  --username <名>',
      '  --password-stdin      从标准输入读初始密码（至少 8 位）',
      '  --role admin|operator|viewer',
      '  --display-name <显示名>',
    ],
    spec: { url: 'string', username: 'string', password: 'string', passwordStdin: 'bool', role: 'string', displayName: 'string' },
    async run(flags) {
      if (!flags.username) die('需要 --username');
      const password = readSecret(flags, 'password', 'DOCKER_PANEL_NEW_PASSWORD', '初始密码');
      const cfg = resolveConfig(flags);
      print(
        await request(cfg, 'POST', '/users', {
          body: {
            username: flags.username,
            password,
            display_name: flags.displayName,
            role: flags.role || 'viewer',
          },
        }),
        flags,
      );
    },
  },

  'users update': {
    help: [
      '修改用户（管理员；这里是管理员重置他人账号，不含「修改自己的密码」）。',
      '  <id>',
      '  --display-name <名>',
      '  --role admin|operator|viewer',
      '  --enable / --disable',
      '  --reset-password-stdin   从标准输入读新的初始密码',
    ],
    spec: {
      url: 'string', displayName: 'string', role: 'string', enable: 'bool', disable: 'bool',
      resetPasswordStdin: 'bool',
    },
    async run(flags, positional) {
      const id = positional[0] || die('用法: users update <id> [...字段]');
      const body = {};
      if (flags.displayName !== undefined) body.display_name = flags.displayName;
      if (flags.role !== undefined) body.role = flags.role;
      if (flags.enable) body.disabled = false;
      if (flags.disable) body.disabled = true;
      if (flags.resetPasswordStdin) {
        const password = readStdin().split('\n')[0];
        if (!password) die('标准输入里没有读到密码');
        body.password = password;
      }
      if (!Object.keys(body).length) die('没有要修改的字段');
      print(await request(resolveConfig(flags), 'PUT', `/users/${id}`, { body }), flags);
    },
  },

  'users rm': {
    help: ['删除用户（管理员，不能删自己 / 最后一个管理员）。', '  <id>', '  --yes'],
    spec: { url: 'string', yes: 'bool' },
    async run(flags, positional) {
      const id = positional[0] || die('用法: users rm <id> --yes');
      requireYes(flags, '删除用户');
      print(await request(resolveConfig(flags), 'DELETE', `/users/${id}`), flags);
    },
  },

  // ---- settings
  'settings get': {
    help: ['读取系统设置。'],
    spec: { url: 'string' },
    async run(flags) {
      print(await request(resolveConfig(flags), 'GET', '/settings'), flags);
    },
  },

  'settings set': {
    help: [
      '修改系统设置（管理员）。先把当前值读出来再合并，避免清空其它键。',
      '  --set key=value    可重复',
      '  可写键：site_name / metrics_enabled / metrics_interval_s / metrics_retention_h /',
      '          alert_enabled / login_notice / default_theme / docker_timeout_s',
    ],
    spec: { url: 'string', set: 'list' },
    async run(flags) {
      const patch = keyValues(flags.set);
      if (!Object.keys(patch).length) die('需要 --set key=value');
      const cfg = resolveConfig(flags);
      const current = await request(cfg, 'GET', '/settings');
      print(await request(cfg, 'PUT', '/settings', { body: { values: { ...current, ...patch } } }), flags);
    },
  },

  // ---- skills
  'skills access': {
    help: ['获取技能包直连地址（含只读令牌，管理员）。'],
    spec: { url: 'string' },
    async run(flags) {
      const cfg = resolveConfig(flags);
      print(await request(cfg, 'GET', '/skills/access'), flags);
    },
  },

  'skills refresh': {
    help: ['刷新技能包令牌（旧链接立即失效，管理员）。'],
    spec: { url: 'string' },
    async run(flags) {
      const cfg = resolveConfig(flags);
      print(await request(cfg, 'POST', '/skills/access/refresh'), flags);
    },
  },

  'skills download': {
    help: ['把整份技能包下载到本地目录（默认 ./docker-panel-skill）。', '  --out <目录>'],
    spec: { url: 'string', out: 'string' },
    async run(flags) {
      const cfg = resolveConfig(flags);
      const info = await request(cfg, 'GET', '/skills/access');
      const out = flags.out || 'docker-panel-skill';
      const target = info.files_url.replace(/\/$/, '');
      fs.mkdirSync(out, { recursive: true });
      const files = info.files || ['SKILL.md'];
      for (const name of files) {
        const res = await fetch(`${target}/${name}`);
        if (!res.ok) die(`下载 ${name} 失败（HTTP ${res.status}）`);
        const dest = path.join(out, name);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
      }
      print({ ok: true, out, files }, flags);
    },
  },
};

function yamlFrom(flags) {
  if (flags.yaml) return flags.yaml;
  if (flags.file) {
    if (flags.file === '-') return readStdin();
    return fs.readFileSync(flags.file, 'utf8');
  }
  die('需要 --file <compose.yml> 或 --yaml <内容>');
}

// ---------------------------------------------------------------- WebSocket exec

/** 用内置 WebSocket 连到 /containers/{id}/exec，支持一次性命令与交互式终端。 */
async function runExec(cfg, containerId, flags) {
  const params = new URLSearchParams();
  if (cfg.token) params.set('token', cfg.token);
  if (flags.host !== undefined) params.set('host_id', String(flags.host));
  if (flags.shell) params.set('shell_id', flags.shell);
  params.set('cols', String(flags.cols || 120));
  params.set('rows', String(flags.rows || 32));
  const wsUrl = `${cfg.origin.replace(/^http/i, 'ws')}${API_PREFIX}/containers/${containerId}/exec?${params}`;

  const command = flags.command;
  const interactive = !command && process.stdin.isTTY;

  await new Promise((resolve) => {
    const ws = new WebSocket(wsUrl);
    ws.binaryType = 'arraybuffer';
    let settled = false;
    const decoder = new TextDecoder();
    let timer = null;

    const finish = (code = 0) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try {
        ws.close();
      } catch {
        /* 已关闭 */
      }
      if (process.stdin.isTTY && process.stdin.isRaw) process.stdin.setRawMode(false);
      process.exitCode = code;
      resolve();
    };

    ws.addEventListener('open', () => {
      if (interactive) {
        process.stdin.setEncoding('utf8');
        process.stdin.setRawMode(true);
        process.stdout.write(`已连接 ${containerId} 终端，Ctrl+D 或输入 exit 退出\n`);
        process.stdin.on('data', (data) => {
          ws.send(JSON.stringify({ type: 'input', data: String(data) }));
        });
        process.stdin.resume();
      } else if (command) {
        ws.send(JSON.stringify({ type: 'resize', cols: flags.cols || 120, rows: flags.rows || 32 }));
        ws.send(JSON.stringify({ type: 'input', data: `${command}\n` }));
        // 命令之后追加 exit 让 shell 主动收尾；exit 会被 shell 吞掉，不会出现在输出里
        ws.send(JSON.stringify({ type: 'input', data: 'exit\n' }));
      }
      if (!interactive) {
        timer = setTimeout(() => finish(0), Math.max(1, flags.timeout || 30) * 1000);
      }
    });

    ws.addEventListener('message', (event) => {
      if (typeof event.data === 'string') {
        let msg;
        try {
          msg = JSON.parse(event.data);
        } catch {
          process.stdout.write(event.data);
          return;
        }
        if (msg.type === 'error') {
          process.stderr.write(`错误: ${msg.message}\n`);
          finish(1);
        } else if (msg.type === 'exit') {
          finish(0);
        } else if (msg.type === 'ready' && interactive) {
          process.stdout.write(`shell: ${msg.shell}\n`);
        }
        return;
      }
      const text = decoder.decode(new Uint8Array(event.data), { stream: true });
      process.stdout.write(text);
    });

    ws.addEventListener('error', () => {
      process.stderr.write(`无法连接到容器终端（${wsUrl}）\n`);
      finish(1);
    });

    ws.addEventListener('close', () => finish(0));

    process.on('SIGINT', () => {
      if (interactive) ws.send(JSON.stringify({ type: 'input', data: '\u0003' }));
      else finish(130);
    });
  });
}

// ---------------------------------------------------------------- 入口

async function main() {
  requireNode();
  const argv = process.argv.slice(2);
  if (!argv.length) {
    process.stdout.write(HELP);
    return;
  }

  // 命令 = 前两个非选项词（命令组 + 子命令），也支持单词命令组直接给帮助
  const words = [];
  for (const arg of argv) {
    if (arg.startsWith('-')) break;
    words.push(arg);
    if (words.length === 2) break;
  }
  if (words[0] === 'help' || argv[0] === '--help') {
    process.stdout.write(HELP);
    return;
  }
  if (!words.length) {
    process.stdout.write(HELP);
    return;
  }

  const twoWord = words.length === 2 ? `${words[0]} ${words[1]}` : null;
  const entry = (twoWord && commands[twoWord]) || commands[words[0]];
  if (!entry) {
    const group = words[0];
    const subs = Object.keys(commands).filter((k) => k.startsWith(`${group} `));
    if (subs.length) {
      groupHelp(group, [
        '子命令：',
        ...subs.map((s) => `  ${s.slice(group.length + 1)}`),
        '',
        `用 '${group} <子命令> --help' 查看参数。`,
      ]);
      return;
    }
    die(`未知命令: ${argv.join(' ')}\n用 --help 查看命令一览`);
  }

  const consumed = twoWord ? 2 : 1;
  const rest = argv.slice(consumed);
  if (rest[0] === '--help' || rest[0] === '-h') {
    groupHelp(words.join(' '), entry.help || []);
    return;
  }
  if (words[0] === 'version' || words[0] === '--version' || argv[0] === '-v') {
    process.stdout.write(`docker-panel-cli ${CLI_VERSION}\n`);
    return;
  }

  const { flags, positional } = parseArgs(rest, entry.spec || {});
  if (flags.help) {
    groupHelp(words.join(' '), entry.help || []);
    return;
  }
  await entry.run(flags, positional);
}

main().catch((e) => die(String(e?.stack || e)));
