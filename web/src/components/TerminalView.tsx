import { useCallback, useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';

/** 连接状态机：disconnected → connecting → connected（切换时为 switching）。 */
export type TerminalStatus = 'disconnected' | 'connecting' | 'connected' | 'switching';

interface Props {
  /** WebSocket 地址（含 token 与 shell_id） */
  url: string;
  onClose?: () => void;
  onError?: (msg: string) => void;
  /** 连接状态变化回调（供父组件渲染工具栏状态） */
  onStatusChange?: (status: TerminalStatus, detail?: string) => void;
  /** 收到 ready 帧后回调（含实际启动的 shell） */
  onReady?: (info: { shell?: string; shellPath?: string }) => void;
  height?: number | string;
}

/**
 * 容器内终端：xterm.js + WebSocket。
 *
 * 协议见后端 ws.rs：
 * - 发送 `{type:'input'|'resize'|'ping'}`，接收二进制原始输出与文本控制帧
 * - **WS 握手成功不代表 Shell 已启动**，只有收到 `ready` 才切换到「已连接」
 * - `url` 变化即代表换 Shell：旧连接必须彻底作废，其迟到消息不得污染新会话
 *
 * 会话代次（generation）是这里的关键：每次 effect 重跑都会递增代次，
 * 所有异步回调先比对代次，不匹配就丢弃 —— 这是文档里「旧连接晚到的输出、
 * 失败或关闭通知不影响新会话」的直接实现。
 */
export default function TerminalView({
  url,
  onClose,
  onError,
  onStatusChange,
  onReady,
  height = 420,
}: Props) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  // 稳定的回调引用：避免父组件每次渲染都重建 WS
  const cbRef = useRef({ onClose, onError, onStatusChange, onReady });
  cbRef.current = { onClose, onError, onStatusChange, onReady };

  const [status, setStatus] = useState<TerminalStatus>('connecting');

  const updateStatus = useCallback((s: TerminalStatus, detail?: string) => {
    setStatus(s);
    cbRef.current.onStatusChange?.(s, detail);
  }, []);

  useEffect(() => {
    if (!containerRef.current) return;

    // 每次建立新会话都用一个全新终端实例：旧会话的 scrollback 不应带到新 Shell 里
    const term = new Terminal({
      cursorBlink: true,
      fontSize: 13,
      fontFamily: "'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace",
      theme: {
        background: '#1e1e1e',
        foreground: '#d4d4d4',
        cursor: '#aeafad',
        selectionBackground: '#264f78',
      },
      convertEol: true,
      scrollback: 5000,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(containerRef.current);
    try {
      fit.fit();
    } catch {
      /* 容器隐藏时 fit 可能抛错 */
    }
    term.focus();
    termRef.current = term;

    let disposed = false;
    let ready = false;
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';

    // ready 之后再补发一次最新尺寸，避免启动期间的窗口调整丢失
    const sendSize = () => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
      }
    };

    ws.onopen = () => {
      // 握手成功只是 TCP/HTTP 层面就绪，Shell 还没起来
      updateStatus('connecting');
      sendSize();
    };

    ws.onmessage = (ev) => {
      if (disposed) return;
      if (typeof ev.data === 'string') {
        try {
          const msg = JSON.parse(ev.data) as {
            type?: string;
            message?: string;
            shell?: string;
            shell_path?: string;
          };
          if (msg.type === 'ready') {
            ready = true;
            updateStatus('connected', msg.shell);
            // ready 后补发尺寸：启动期间的 resize 可能被丢弃
            sendSize();
            cbRef.current.onReady?.({ shell: msg.shell, shellPath: msg.shell_path });
          } else if (msg.type === 'error' && msg.message) {
            term.writeln(`\r\n\x1b[31m${msg.message}\x1b[0m`);
            cbRef.current.onError?.(msg.message);
            updateStatus('disconnected', msg.message);
          } else if (msg.type === 'exit') {
            if (ready) term.writeln('\r\n\x1b[90m[会话已结束]\x1b[0m');
          }
        } catch {
          term.write(ev.data);
        }
        return;
      }
      // 二进制帧：不解码，直接交给 xterm（多字节字符可能跨帧）
      term.write(new Uint8Array(ev.data as ArrayBuffer));
    };

    ws.onerror = () => {
      if (disposed) return;
      cbRef.current.onError?.('连接出错，请检查权限或容器状态');
      updateStatus('disconnected', '连接出错');
    };

    ws.onclose = () => {
      if (disposed) return;
      updateStatus('disconnected');
      cbRef.current.onClose?.();
    };

    const dataSub = term.onData((data) => {
      // Ctrl+L 是终端的「清屏」约定键。真实容器里的 sh/bash 会自己处理，
      // 但为了在任何情况下都有反馈（包括基础镜像里没有 clear 命令时），
      // 这里先本地清屏，再把按键透传给远端，保证行为与原生终端一致。
      if (data === '\x0c') {
        term.clear();
        term.write('\x1b[H\x1b[2J');
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'input', data: '\x0c' }));
        }
        return;
      }
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'input', data }));
      }
    });

    const resizeObserver = new ResizeObserver(() => {
      try {
        fit.fit();
        sendSize();
      } catch {
        /* 容器隐藏时 fit 可能抛错 */
      }
    });
    if (containerRef.current) resizeObserver.observe(containerRef.current);

    const heartbeat = window.setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'ping' }));
    }, 25_000);

    // 页面隐藏/卸载时主动断开，避免后台残留会话占着 PTY 与配额
    const onPageHide = () => {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    };
    window.addEventListener('pagehide', onPageHide);

    return () => {
      disposed = true;
      window.clearInterval(heartbeat);
      window.removeEventListener('pagehide', onPageHide);
      resizeObserver.disconnect();
      dataSub.dispose();
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      term.dispose();
      termRef.current = null;
    };
  }, [url, updateStatus]);

  return (
    <div className="dp-terminal" style={{ height }} data-status={status}>
      <div ref={containerRef} style={{ height: '100%', width: '100%' }} />
    </div>
  );
}
