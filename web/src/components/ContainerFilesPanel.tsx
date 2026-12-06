import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  App as AntApp,
  Breadcrumb,
  Button,
  Card,
  Dropdown,
  Empty,
  Input,
  Modal,
  Space,
  Table,
  Tag,
  Tooltip,
  Tree,
  Typography,
} from 'antd';
import type { DataNode } from 'antd/es/tree';
import type { MenuProps } from 'antd';
import {
  ArrowLeftOutlined,
  ArrowUpOutlined,
  CopyOutlined,
  DownloadOutlined,
  FileAddOutlined,
  FileTextOutlined,
  FolderAddOutlined,
  FolderOpenOutlined,
  ReloadOutlined,
  ScissorOutlined,
  SnippetsOutlined,
} from '@ant-design/icons';
import { fileApi } from '../api/endpoints';
import { useAuth } from '../contexts/AuthContext';
import { useBreakpoint } from '../hooks/useBreakpoint';
import { formatBytes, formatTime } from '../utils/format';
import type { ContainerFileEntry } from '../api/types';

const { Text } = Typography;

/** 剪贴板：记录待粘贴的路径与操作类型（复制 / 剪切） */
interface Clip {
  path: string;
  name: string;
  cut: boolean;
}

/** 用浏览器原生方式把 Blob 存成文件 */
function saveBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // 立即撤销会让部分浏览器拿不到数据，稍等一拍
  window.setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function joinPath(dir: string, name: string) {
  return dir === '/' ? `/${name}` : `${dir.replace(/\/$/, '')}/${name}`;
}

function parentOf(path: string) {
  const trimmed = path.replace(/\/$/, '');
  const i = trimmed.lastIndexOf('/');
  return i <= 0 ? '/' : trimmed.slice(0, i);
}

function baseName(path: string) {
  return path.replace(/\/$/, '').split('/').pop() || path;
}

/** 可预览的文本/Markdown/代码类扩展名 */
const TEXT_EXT = new Set([
  'txt', 'log', 'md', 'markdown', 'json', 'yaml', 'yml', 'toml', 'ini', 'conf', 'cfg',
  'sh', 'bash', 'zsh', 'py', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'go', 'rs', 'java',
  'c', 'h', 'cpp', 'hpp', 'sql', 'xml', 'html', 'htm', 'css', 'scss', 'env', 'properties',
  'dockerfile', 'makefile', 'gitignore', 'csv',
]);

const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'ico', 'avif']);
const VIDEO_EXT = new Set(['mp4', 'webm', 'ogv', 'mov', 'm4v']);
const AUDIO_EXT = new Set(['mp3', 'wav', 'ogg', 'm4a', 'flac', 'aac']);

function extOf(name: string): string {
  const lower = name.toLowerCase();
  if (lower === 'dockerfile' || lower === 'makefile' || lower.startsWith('.')) return lower.replace(/^\./, '');
  const dot = lower.lastIndexOf('.');
  return dot < 0 ? '' : lower.slice(dot + 1);
}

function kindOf(name: string): 'image' | 'video' | 'audio' | 'text' | 'other' {
  const ext = extOf(name);
  if (IMAGE_EXT.has(ext)) return 'image';
  if (VIDEO_EXT.has(ext)) return 'video';
  if (AUDIO_EXT.has(ext)) return 'audio';
  if (TEXT_EXT.has(ext)) return 'text';
  return 'other';
}

/**
 * 容器文件系统面板。
 *
 * 交互约定（与桌面文件管理器保持一致）：
 * - 左键/双击：能预览就预览，不能预览就下载
 * - 右键：目录 与 文件 给不同菜单
 * - Ctrl+C / Ctrl+X / Ctrl+V：仅在**本面板拥有焦点**时生效，绝不抢终端的键
 */
export default function ContainerFilesPanel({
  id,
  hostId,
  running,
}: {
  id: string;
  hostId?: number;
  running: boolean;
}) {
  const { message, modal } = AntApp.useApp();
  const { canOperate } = useAuth();
  const { isMobile } = useBreakpoint();

  const [cwd, setCwd] = useState('/');
  const [history, setHistory] = useState<string[]>([]);
  const [entries, setEntries] = useState<ContainerFileEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [clip, setClip] = useState<Clip | null>(null);
  const [focused, setFocused] = useState(false);

  // 预览状态
  const [preview, setPreview] = useState<
    | null
    | { kind: 'text'; path: string; content: string; mime: string; size: number }
    | { kind: 'image'; path: string; url: string; size: number }
    | { kind: 'video'; path: string; url: string }
    | { kind: 'audio'; path: string; url: string }
    | { kind: 'other'; path: string; size: number; mime: string }
  >(null);

  // 新建/改名/移动对话框
  const [nameDialog, setNameDialog] = useState<null | { mode: 'file' | 'dir' | 'rename'; value: string }>(
    null,
  );
  const [moveDialog, setMoveDialog] = useState<null | { from: string; copy: boolean; target: string }>(null);
  const [treeChildren, setTreeChildren] = useState<Record<string, ContainerFileEntry[]>>({});
  const panelRef = useRef<HTMLDivElement | null>(null);

  const load = useCallback(
    async (path: string) => {
      if (!running) {
        setEntries([]);
        return;
      }
      setLoading(true);
      try {
        const res = await fileApi.list(id, path, hostId);
        // 目录在前，再按名称排序（与文件管理器一致）
        const sorted = [...res.entries].sort((a, b) => {
          if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;
          return a.name.localeCompare(b.name, 'zh-CN');
        });
        setEntries(sorted);
        setCwd(res.path);
      } catch (e) {
        setEntries([]);
        message.error((e as Error).message);
      } finally {
        setLoading(false);
      }
    },
    [id, hostId, running, message],
  );

  useEffect(() => {
    setHistory([]);
    setSelected(null);
    setClip(null);
    void load('/');
  }, [id, hostId, load]);

  const enter = useCallback(
    (path: string) => {
      setHistory((h) => [...h, cwd]);
      setSelected(null);
      void load(path);
    },
    [cwd, load],
  );

  const goBack = useCallback(() => {
    setHistory((h) => {
      if (h.length === 0) return h;
      const prev = h[h.length - 1];
      setSelected(null);
      void load(prev);
      return h.slice(0, -1);
    });
  }, [load]);

  const goUp = useCallback(() => {
    if (cwd === '/') return;
    const up = parentOf(cwd);
    setHistory((h) => [...h, cwd]);
    setSelected(null);
    void load(up);
  }, [cwd, load]);

  const refresh = useCallback(() => void load(cwd), [cwd, load]);

  // ---------- 动作 ----------

  const download = useCallback(
    async (path: string) => {
      const hide = message.loading(`正在打包 ${baseName(path)}…`, 0);
      try {
        const { blob, filename } = await fileApi.download(id, path, hostId);
        saveBlob(blob, filename);
        message.success(`已开始下载 ${filename}`);
      } catch (e) {
        message.error((e as Error).message);
      } finally {
        hide();
      }
    },
    [id, hostId, message],
  );

  const openEntry = useCallback(
    async (entry: ContainerFileEntry) => {
      if (entry.is_dir) {
        enter(entry.path);
        return;
      }
      const kind = kindOf(entry.name);
      if (kind === 'other') {
        // 无法预览的类型直接下载，别让用户看见一个空窗口
        void download(entry.path);
        return;
      }
      try {
        if (kind === 'text') {
          const c = await fileApi.content(id, entry.path, hostId);
          if (!c.is_text) {
            void download(entry.path);
            return;
          }
          setPreview({ kind: 'text', path: c.path, content: c.content, mime: c.mime, size: c.size });
          return;
        }
        // 图片/音视频：拿原始字节转 object URL 交给浏览器渲染
        const { blob } = await fileApi.download(id, entry.path, hostId);
        const url = URL.createObjectURL(blob);
        if (kind === 'image') {
          setPreview({ kind: 'image', path: entry.path, url, size: entry.size });
        } else if (kind === 'video') {
          setPreview({ kind: 'video', path: entry.path, url });
        } else {
          setPreview({ kind: 'audio', path: entry.path, url });
        }
      } catch (e) {
        const msg = (e as Error).message;
        // 文件太大时预览必然失败，直接转成下载比抛一段错误更有用
        if (msg.includes('超过') && msg.includes('MB')) {
          message.info(`${msg}，已改为下载`);
          void download(entry.path);
          return;
        }
        message.error(msg);
      }
    },
    [enter, download, id, hostId, message],
  );

  const closePreview = useCallback(() => {
    setPreview((p) => {
      if (p && 'url' in p) URL.revokeObjectURL(p.url);
      return null;
    });
  }, []);

  const createEntry = useCallback(
    async (mode: 'file' | 'dir', name: string) => {
      const target = joinPath(cwd, name);
      try {
        if (mode === 'dir') {
          await fileApi.mkdir(id, target, hostId);
        } else {
          await fileApi.write(id, target, '', hostId);
        }
        message.success(mode === 'dir' ? '目录已创建' : '文件已创建');
        setNameDialog(null);
        void load(cwd);
      } catch (e) {
        message.error((e as Error).message);
      }
    },
    [cwd, id, hostId, message, load],
  );

  const doRename = useCallback(
    async (from: string, newName: string) => {
      const to = joinPath(parentOf(from), newName);
      try {
        await fileApi.rename(id, from, to, hostId);
        message.success('已重命名');
        setNameDialog(null);
        void load(cwd);
      } catch (e) {
        message.error((e as Error).message);
      }
    },
    [id, hostId, message, load, cwd],
  );

  const doDelete = useCallback(
    (entry: ContainerFileEntry) => {
      modal.confirm({
        title: `删除${entry.is_dir ? '目录' : '文件'}`,
        content: (
          <>
            <div className="dp-mono dp-wrap">{entry.path}</div>
            {entry.is_dir && (
              <Text type="danger" style={{ fontSize: 12 }}>
                目录及其全部内容都会被删除，无法恢复。
              </Text>
            )}
          </>
        ),
        okText: '删除',
        okButtonProps: { danger: true },
        cancelText: '取消',
        onOk: async () => {
          await fileApi.remove(id, entry.path, hostId, true);
          message.success('已删除');
          void load(cwd);
        },
      });
    },
    [id, hostId, modal, message, load, cwd],
  );

  const paste = useCallback(
    async (clipData: Clip) => {
      const to = joinPath(cwd, clipData.name);
      if (to === clipData.path) {
        message.warning('目标位置与源相同');
        return;
      }
      try {
        await fileApi.copyMove(id, clipData.path, to, !clipData.cut, hostId);
        message.success(clipData.cut ? '已移动' : '已复制');
        if (clipData.cut) setClip(null);
        void load(cwd);
      } catch (e) {
        message.error((e as Error).message);
      }
    },
    [cwd, id, hostId, message, load],
  );

  // ---------- 快捷键：只在面板拥有焦点时生效 ----------

  useEffect(() => {
    if (!focused) return;
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      // 输入框里按键交给输入框，别拦截
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      const mod = e.ctrlKey || e.metaKey;
      if (!mod) return;

      if (e.key === 'c' && selected) {
        const entry = entries.find((x) => x.path === selected);
        if (!entry) return;
        e.preventDefault();
        setClip({ path: entry.path, name: entry.name, cut: false });
        message.info(`已复制 ${entry.name}`);
      } else if (e.key === 'x' && selected) {
        const entry = entries.find((x) => x.path === selected);
        if (!entry) return;
        e.preventDefault();
        setClip({ path: entry.path, name: entry.name, cut: true });
        message.info(`已剪切 ${entry.name}`);
      } else if (e.key === 'v' && clip) {
        e.preventDefault();
        void paste(clip);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [focused, selected, entries, clip, paste, message]);

  // ---------- 目录树（移动/复制目标选择器） ----------

  const loadTree = useCallback(
    async (path: string) => {
      try {
        const res = await fileApi.list(id, path, hostId);
        setTreeChildren((prev) => ({
          ...prev,
          [path]: res.entries.filter((e) => e.is_dir),
        }));
      } catch {
        setTreeChildren((prev) => ({ ...prev, [path]: [] }));
      }
    },
    [id, hostId],
  );

  const treeData = useMemo<DataNode[]>(() => {
    const build = (path: string): DataNode[] => {
      const children = treeChildren[path];
      if (!children) return [];
      return children.map((c) => {
        const node: DataNode = {
          key: c.path,
          title: c.name,
          icon: <FolderOpenOutlined />,
          isLeaf: false,
        };
        const sub = build(c.path);
        if (sub.length) node.children = sub;
        return node;
      });
    };
    const root: DataNode = { key: '/', title: '/', icon: <FolderOpenOutlined /> };
    const sub = build('/');
    if (sub.length) root.children = sub;
    return [root];
  }, [treeChildren]);

  const doMove = useCallback(async () => {
    if (!moveDialog) return;
    try {
      const target = joinPath(moveDialog.target, baseName(moveDialog.from));
      await fileApi.copyMove(id, moveDialog.from, target, moveDialog.copy, hostId);
      message.success(moveDialog.copy ? '已复制' : '已移动');
      setMoveDialog(null);
      void load(cwd);
    } catch (e) {
      message.error((e as Error).message);
    }
  }, [moveDialog, id, hostId, message, load, cwd]);

  // ---------- 菜单 ----------

  const menuFor = (entry: ContainerFileEntry): MenuProps['items'] => {
    const openLabel = entry.is_dir ? '打开' : kindOf(entry.name) === 'other' ? '下载' : '预览';
    const items: NonNullable<MenuProps['items']> = [
      {
        key: 'open',
        icon: entry.is_dir ? <FolderOpenOutlined /> : <FileTextOutlined />,
        label: openLabel,
      },
      { key: 'download', icon: <DownloadOutlined />, label: entry.is_dir ? '下载（压缩包）' : '下载' },
    ];

    // 目录多两项「在里面新建」——只在目录上出现
    if (entry.is_dir) {
      items.push(
        { type: 'divider' },
        { key: 'mkdir', icon: <FolderAddOutlined />, label: '在此新建目录' },
        { key: 'newfile', icon: <FileAddOutlined />, label: '在此新建文件' },
      );
    }

    items.push(
      { type: 'divider' },
      { key: 'rename', label: '重命名' },
      { key: 'copy', icon: <CopyOutlined />, label: '复制' },
      { key: 'cut', icon: <ScissorOutlined />, label: '剪切' },
      { key: 'move', label: '移动到…' },
      { key: 'paste', icon: <SnippetsOutlined />, label: '粘贴', disabled: !clip },
      { type: 'divider' },
      { key: 'delete', danger: true, label: '删除' },
    );
    return items;
  };

  const onMenuClick = (entry: ContainerFileEntry, key: string) => {
    switch (key) {
      case 'open':
        void openEntry(entry);
        break;
      case 'download':
        void download(entry.path);
        break;
      case 'rename':
        setNameDialog({ mode: 'rename', value: entry.name });
        setSelected(entry.path);
        break;
      case 'copy':
        setClip({ path: entry.path, name: entry.name, cut: false });
        message.info(`已复制 ${entry.name}`);
        break;
      case 'cut':
        setClip({ path: entry.path, name: entry.name, cut: true });
        message.info(`已剪切 ${entry.name}`);
        break;
      case 'move':
        setMoveDialog({ from: entry.path, copy: false, target: cwd });
        void loadTree('/');
        break;
      case 'paste':
        if (clip) void paste(clip);
        break;
      case 'mkdir': {
        const name = window.prompt('新目录名称');
        if (name?.trim()) void createEntry('dir', name.trim());
        break;
      }
      case 'newfile': {
        const name = window.prompt('新文件名称');
        if (name?.trim()) void createEntry('file', name.trim());
        break;
      }
      case 'delete':
        doDelete(entry);
        break;
      default:
        break;
    }
  };

  const breadcrumbItems = useMemo(() => {
    const segs = cwd.split('/').filter(Boolean);
    // 用「根」而不是「/」当第一项：antd 的分隔符本身就是 '/'，
    // 用 '/' 会渲染成「// app」这种看着像 bug 的路径。
    const items = [
      {
        title:
          cwd === '/' ? <Text strong>根目录</Text> : <a onClick={() => enter('/')}>根目录</a>,
      },
    ];
    let acc = '';
    segs.forEach((s) => {
      acc += `/${s}`;
      const path = acc;
      items.push({
        title:
          path === cwd ? (
            <Text strong>{s}</Text>
          ) : (
            <a onClick={() => enter(path)}>{s}</a>
          ),
      });
    });
    return items;
  }, [cwd, enter]);

  if (!running) {
    return (
      <Empty
        description="容器未运行，文件系统不可访问（Docker 只能读取运行中容器的文件）"
        style={{ padding: 32 }}
      />
    );
  }

  const columns = [
    {
      title: '名称',
      dataIndex: 'name',
      render: (v: string, r: ContainerFileEntry) => {
        const kind = r.is_dir ? '' : kindOf(r.name);
        const icon = r.is_dir ? (
          <FolderOpenOutlined style={{ color: '#faad14' }} />
        ) : kind === 'image' ? (
          <FileTextOutlined style={{ color: '#13c2c2' }} />
        ) : (
          <FileTextOutlined />
        );
        return (
          <Dropdown
            menu={{ items: menuFor(r), onClick: ({ key, domEvent }) => {
              domEvent.stopPropagation();
              onMenuClick(r, key);
            } }}
            trigger={['contextMenu']}
          >
            <Space size={6}>
              {icon}
              <a onClick={() => void openEntry(r)} className="dp-mono">
                {v}
              </a>
              {r.is_symlink && (
                <Tooltip title={`符号链接 → ${r.link_target ?? '?'}`}>
                  <Tag color="blue">链接</Tag>
                </Tooltip>
              )}
            </Space>
          </Dropdown>
        );
      },
    },
    {
      title: '大小',
      dataIndex: 'size',
      width: 110,
      align: 'right' as const,
      render: (v: number, r: ContainerFileEntry) =>
        r.is_dir ? <Text type="secondary">-</Text> : formatBytes(v),
    },
    {
      title: '权限',
      dataIndex: 'mode',
      width: 110,
      render: (v: string | null) => <span className="dp-mono">{v ?? '-'}</span>,
    },
    {
      title: '修改时间',
      dataIndex: 'modified',
      width: 170,
      render: (v: number | null) => (v ? formatTime(v) : '-'),
    },
    {
      title: '操作',
      width: 84,
      render: (_: unknown, r: ContainerFileEntry) => (
        <Space size={2}>
          <Tooltip title={r.is_dir ? '打包下载' : '下载'}>
            <Button size="small" type="text" icon={<DownloadOutlined />} onClick={() => void download(r.path)} />
          </Tooltip>
        </Space>
      ),
    },
  ];

  return (
    <div
      ref={panelRef}
      tabIndex={0}
      onFocus={() => setFocused(true)}
      onBlur={(e) => {
        // 焦点移到面板内部元素时仍算「面板内」
        if (!panelRef.current?.contains(e.relatedTarget as Node)) setFocused(false);
      }}
      style={{ outline: focused ? '1px solid #1677ff55' : 'none', borderRadius: 6, padding: 2 }}
    >
      <Space direction="vertical" size={10} style={{ width: '100%' }}>
        <Space size={8} wrap>
          <Button icon={<ArrowLeftOutlined />} onClick={goBack} disabled={history.length === 0}>
            后退
          </Button>
          <Button icon={<ArrowUpOutlined />} onClick={goUp} disabled={cwd === '/'}>
            上级
          </Button>
          <Button icon={<ReloadOutlined />} onClick={refresh} loading={loading}>
            刷新
          </Button>
          {canOperate && (
            <>
              <Button icon={<FolderAddOutlined />} onClick={() => setNameDialog({ mode: 'dir', value: '' })}>
                新建目录
              </Button>
              <Button icon={<FileAddOutlined />} onClick={() => setNameDialog({ mode: 'file', value: '' })}>
                新建文件
              </Button>
            </>
          )}
          <Tooltip
            title={
              clip
                ? `剪贴板：${clip.name}（${clip.cut ? '剪切' : '复制'}）`
                : '先右键复制/剪切一个文件，再来这里粘贴'
            }
          >
            <Button
              icon={<SnippetsOutlined />}
              disabled={!clip || !canOperate}
              onClick={() => clip && void paste(clip)}
            >
              粘贴
            </Button>
          </Tooltip>
          {clip && (
            <Tag color={clip.cut ? 'orange' : 'blue'} closable onClose={() => setClip(null)}>
              {clip.cut ? '剪切' : '复制'}：{clip.name}
            </Tag>
          )}
        </Space>

        <Breadcrumb items={breadcrumbItems} />

        {isMobile ? (
          <Space direction="vertical" size={6} style={{ width: '100%' }}>
            {entries.length === 0 && !loading && <Empty description="空目录" />}
            {entries.map((r) => (
              <Dropdown
                key={r.path}
                menu={{ items: menuFor(r), onClick: ({ key }) => onMenuClick(r, key) }}
                trigger={['contextMenu']}
              >
              <Card size="small" styles={{ body: { padding: 10 } }}>
                <Space size={6} wrap>
                  {r.is_dir ? (
                    <FolderOpenOutlined style={{ color: '#faad14' }} />
                  ) : (
                    <FileTextOutlined />
                  )}
                  <a className="dp-mono dp-wrap" onClick={() => void openEntry(r)}>
                    {r.name}
                  </a>
                  {r.is_symlink && <Tag color="blue">链接</Tag>}
                </Space>
                <div style={{ marginTop: 4 }}>
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    {r.is_dir ? '目录' : formatBytes(r.size)} · {r.mode ?? '-'}
                    {r.modified ? ` · ${formatTime(r.modified)}` : ''}
                  </Text>
                </div>
                <Space size={4} style={{ marginTop: 6 }} wrap>
                  <Button size="small" onClick={() => void openEntry(r)}>
                    {r.is_dir ? '打开' : kindOf(r.name) === 'other' ? '下载' : '预览'}
                  </Button>
                  <Button size="small" icon={<DownloadOutlined />} onClick={() => void download(r.path)} />
                  {canOperate && (
                    <>
                      <Button
                        size="small"
                        onClick={() => {
                          setSelected(r.path);
                          setNameDialog({ mode: 'rename', value: r.name });
                        }}
                      >
                        改名
                      </Button>
                      <Button size="small" onClick={() => setClip({ path: r.path, name: r.name, cut: false })}>
                        复制
                      </Button>
                      <Button size="small" danger onClick={() => doDelete(r)}>
                        删除
                      </Button>
                    </>
                  )}
                </Space>
              </Card>
              </Dropdown>
            ))}
          </Space>
        ) : (
          <Table<ContainerFileEntry>
            size="small"
            rowKey="path"
            loading={loading}
            dataSource={entries}
            pagination={false}
            scroll={{ x: 'max-content' }}
            locale={{ emptyText: <Empty description="空目录" image={Empty.PRESENTED_IMAGE_SIMPLE} /> }}
            rowClassName={(r) => (r.path === selected ? 'dp-row-selected' : '')}
            onRow={(r) => ({
              onClick: () => setSelected(r.path),
              onDoubleClick: () => void openEntry(r),
            })}
            columns={columns}
          />
        )}

        <Text type="secondary" style={{ fontSize: 12 }}>
          双击/单击打开：能预览就预览，否则直接下载。右键有完整菜单。
          {focused ? ' 面板已聚焦，可用 Ctrl+C / Ctrl+X / Ctrl+V。' : ' 点击本面板后可用 Ctrl+C / Ctrl+X / Ctrl+V。'}
        </Text>
      </Space>

      {/* 预览窗口 */}
      <Modal
        open={!!preview}
        onCancel={closePreview}
        footer={null}
        width={preview?.kind === 'image' ? 760 : 860}
        title={
          <span className="dp-mono" style={{ fontSize: 13 }}>
            {preview?.path}
          </span>
        }
        destroyOnClose
      >
        {preview?.kind === 'text' && (
          <div>
            <Space size={8} style={{ marginBottom: 8 }} wrap>
              <Tag>{preview.mime}</Tag>
              <Text type="secondary" style={{ fontSize: 12 }}>
                {formatBytes(preview.size)}
              </Text>
            </Space>
            <pre
              className="dp-mono"
              style={{
                maxHeight: '60vh',
                overflow: 'auto',
                margin: 0,
                padding: 12,
                background: 'rgba(127,127,127,0.08)',
                borderRadius: 6,
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-all',
              }}
            >
              {preview.content}
            </pre>
          </div>
        )}
        {preview?.kind === 'image' && (
          <div style={{ textAlign: 'center' }}>
            <img src={preview.url} alt={preview.path} style={{ maxWidth: '100%', maxHeight: '60vh' }} />
            <div>
              <Text type="secondary" style={{ fontSize: 12 }}>
                {formatBytes(preview.size)}
              </Text>
            </div>
          </div>
        )}
        {preview?.kind === 'video' && (
          <video src={preview.url} controls style={{ width: '100%', maxHeight: '60vh' }} />
        )}
        {preview?.kind === 'audio' && (
          <audio src={preview.url} controls style={{ width: '100%' }} />
        )}
        {preview?.kind === 'other' && (
          <Space direction="vertical" size={8}>
            <Text type="secondary">这类文件不支持预览，请下载后查看。</Text>
            <Space size={8}>
              <Tag>{preview.mime}</Tag>
              <Text type="secondary">{formatBytes(preview.size)}</Text>
            </Space>
            <Button type="primary" icon={<DownloadOutlined />} onClick={() => download(preview.path)}>
              下载
            </Button>
          </Space>
        )}
      </Modal>

      {/* 新建 / 改名 */}
      <Modal
        open={!!nameDialog}
        title={
          nameDialog?.mode === 'rename' ? '重命名' : nameDialog?.mode === 'dir' ? '新建目录' : '新建文件'
        }
        okText="确定"
        cancelText="取消"
        onCancel={() => setNameDialog(null)}
        onOk={() => {
          const v = nameDialog?.value.trim();
          if (!v) {
            message.warning('名称不能为空');
            return;
          }
          if (nameDialog?.mode === 'rename' && selected) {
            void doRename(selected, v);
          } else if (nameDialog) {
            void createEntry(nameDialog.mode === 'dir' ? 'dir' : 'file', v);
          }
        }}
        destroyOnClose
      >
        <Input
          autoFocus
          value={nameDialog?.value ?? ''}
          onChange={(e) => setNameDialog((d) => (d ? { ...d, value: e.target.value } : d))}
          onPressEnter={() => {
            const v = nameDialog?.value.trim();
            if (!v) return;
            if (nameDialog?.mode === 'rename' && selected) void doRename(selected, v);
            else if (nameDialog) void createEntry(nameDialog.mode === 'dir' ? 'dir' : 'file', v);
          }}
          placeholder="名称"
        />
        <Text type="secondary" style={{ fontSize: 12 }}>
          将在 {cwd} 下创建
        </Text>
      </Modal>

      {/* 移动/复制到… */}
      <Modal
        open={!!moveDialog}
        title={`${moveDialog?.copy ? '复制' : '移动'}到…`}
        okText="确定"
        cancelText="取消"
        onCancel={() => setMoveDialog(null)}
        onOk={() => void doMove()}
        destroyOnClose
      >
        <Text type="secondary" style={{ fontSize: 12 }}>
          源：<span className="dp-mono">{moveDialog?.from}</span>
        </Text>
        <div style={{ maxHeight: 320, overflow: 'auto', border: '1px solid rgba(127,127,127,0.2)', borderRadius: 6, padding: 8, marginTop: 8 }}>
          <Tree
            treeData={treeData}
            loadData={(node) =>
              node.key === '/' || !treeChildren[String(node.key)]
                ? loadTree(String(node.key))
                : Promise.resolve()
            }
            onSelect={(keys) => {
              const k = keys[0];
              if (k !== undefined) setMoveDialog((d) => (d ? { ...d, target: String(k) } : d));
            }}
            selectedKeys={moveDialog ? [moveDialog.target] : []}
            defaultExpandedKeys={['/']}
          />
        </div>
        <Text type="secondary" style={{ fontSize: 12 }}>
          目标目录：<span className="dp-mono">{moveDialog?.target}</span>
        </Text>
      </Modal>
    </div>
  );
}
