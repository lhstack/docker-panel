/**
 * 轻量 API 客户端：统一鉴权、错误处理、SSE 与 WebSocket 辅助。
 */

const TOKEN_KEY = 'dp_token';
const USER_KEY = 'dp_user';

export interface ApiErrorShape {
  code: string;
  message: string;
}

export class ApiError extends Error {
  code: string;
  status: number;

  constructor(status: number, payload?: { error?: ApiErrorShape }) {
    const message = payload?.error?.message ?? `请求失败 (${status})`;
    super(message);
    this.status = status;
    this.code = payload?.error?.code ?? 'unknown';
  }
}

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export function setToken(token: string | null) {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

export function getStoredUser<T>(): T | null {
  const raw = localStorage.getItem(USER_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function setStoredUser(user: unknown | null) {
  if (user) localStorage.setItem(USER_KEY, JSON.stringify(user));
  else localStorage.removeItem(USER_KEY);
}

/** 401 时通知外层跳转登录 */
let unauthorizedHandler: (() => void) | null = null;
export function onUnauthorized(fn: () => void) {
  unauthorizedHandler = fn;
}

function buildQuery(params?: Record<string, unknown>): string {
  if (!params) return '';
  const search = new URLSearchParams();
  Object.entries(params).forEach(([k, v]) => {
    if (v === undefined || v === null || v === '') return;
    search.append(k, String(v));
  });
  const qs = search.toString();
  return qs ? `?${qs}` : '';
}

export async function request<T>(
  path: string,
  options: RequestInit & { params?: Record<string, unknown> } = {},
): Promise<T> {
  const { params, headers, ...rest } = options;
  const token = getToken();

  const res = await fetch(`/api${path}${buildQuery(params)}`, {
    ...rest,
    headers: {
      ...(rest.body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
  });

  if (res.status === 401) {
    setToken(null);
    setStoredUser(null);
    unauthorizedHandler?.();
    throw new ApiError(401, { error: { code: 'unauthorized', message: '登录已过期，请重新登录' } });
  }

  const text = await res.text();
  const data = text ? safeJson(text) : null;

  if (!res.ok) {
    throw new ApiError(res.status, data ?? undefined);
  }
  return data as T;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return { error: { code: 'invalid_json', message: text.slice(0, 200) } };
  }
}

export const api = {
  get: <T>(path: string, params?: Record<string, unknown>) => request<T>(path, { params }),
  post: <T>(path: string, body?: unknown, params?: Record<string, unknown>) =>
    request<T>(path, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body), params }),
  put: <T>(path: string, body?: unknown, params?: Record<string, unknown>) =>
    request<T>(path, { method: 'PUT', body: body === undefined ? undefined : JSON.stringify(body), params }),
  del: <T>(path: string, params?: Record<string, unknown>) => request<T>(path, { method: 'DELETE', params }),
};

/**
 * 订阅 SSE 流（日志、镜像拉取进度）。
 * 使用 fetch + ReadableStream 而非 EventSource，因此支持 POST 与自定义请求头。
 * 返回取消函数。
 */
export function subscribeSSE(
  path: string,
  params: Record<string, unknown>,
  handlers: {
    onMessage: (event: string, data: unknown) => void;
    onError?: (err: Error) => void;
    onDone?: () => void;
  },
  options: { method?: 'GET' | 'POST'; body?: unknown } = {},
): () => void {
  const token = getToken();
  const controller = new AbortController();
  const method = options.method ?? 'GET';

  (async () => {
    try {
      const res = await fetch(`/api${path}${buildQuery(params)}`, {
        method,
        headers: {
          ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        throw new Error(`流式请求失败 (${res.status})`);
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        // SSE 以空行分隔事件
        const parts = buffer.split('\n\n');
        buffer = parts.pop() ?? '';
        for (const chunk of parts) {
          let event = 'message';
          const dataLines: string[] = [];
          for (const line of chunk.split('\n')) {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (!dataLines.length) continue;
          const raw = dataLines.join('\n');
          let parsed: unknown = raw;
          try {
            parsed = JSON.parse(raw);
          } catch {
            /* 保留原始文本 */
          }
          handlers.onMessage(event, parsed);
        }
      }
      handlers.onDone?.();
    } catch (e) {
      if ((e as Error).name === 'AbortError') return;
      handlers.onError?.(e as Error);
    }
  })();

  return () => controller.abort();
}

/** 构造 WebSocket 地址（自动带上 token 与 host_id） */
export function wsUrl(path: string, params: Record<string, unknown>): string {
  const token = getToken();
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const qs = buildQuery({ ...params, token: token ?? '' });
  return `${proto}://${location.host}/api${path}${qs}`;
}
