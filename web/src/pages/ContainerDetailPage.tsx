import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  App as AntApp,
  Button,
  Card,
  Col,
  Row,
  Space,
  Spin,
  Switch,
  Select,
  Table,
  Tabs,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import {
  ArrowLeftOutlined,
  ClearOutlined,
  DownloadOutlined,
  EditOutlined,
  PauseCircleOutlined,
  PlayCircleOutlined,
  ReloadOutlined,
  StopOutlined,
} from '@ant-design/icons';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { containerApi } from '../api/endpoints';
import { subscribeSSE, wsUrl } from '../api/client';
import { useHost } from '../contexts/HostContext';
import { useAuth } from '../contexts/AuthContext';
import { useBreakpoint } from '../hooks/useBreakpoint';
import TerminalView, { type TerminalStatus } from '../components/TerminalView';
import ContainerFilesPanel from '../components/ContainerFilesPanel';
import ComposeFilePanel from '../components/ComposeFilePanel';
import MiniChart, { type Series } from '../components/MiniChart';
import { EditContainerModal } from './ContainersPage';
import { KeyValue } from '../components/InfoBlocks';
import { MobileField } from '../components/MobileCardList';
import { formatBytes, formatTime, stateColor, stateLabel } from '../utils/format';
import type { ContainerInspect, ContainerStats, ProcessInfo } from '../api/types';

const { Text, Title } = Typography;

export default function ContainerDetailPage() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const location = useLocation();

  /**
   * 返回目标由「从哪进来」决定，而不是永远回容器列表：
   * 从网络详情点进来就该回网络详情，否则用户会丢掉上下文。
   * 网络/卷等页面跳转时通过 state.from 传入来源路径。
   */
  const backTo = (location.state as { from?: string } | null)?.from ?? '/containers';
  const backLabel = backTo.startsWith('/networks/')
    ? '返回网络'
    : backTo.startsWith('/volumes/')
      ? '返回存储卷'
      : backTo.startsWith('/compose')
        ? '返回 Compose'
        : '返回';
  const { hostId } = useHost();
  const { canOperate } = useAuth();
  const { isMobile, isCompact } = useBreakpoint();
  const { message } = AntApp.useApp();
  const [editOpen, setEditOpen] = useState(false);

  const inspectQuery = useQuery({
    queryKey: ['container', id, hostId],
    queryFn: () => containerApi.inspect(id, hostId),
    enabled: !!id && hostId !== undefined,
    refetchInterval: 15_000,
  });

  const info = inspectQuery.data;
  const state = info?.State;
  const name = (info?.Name ?? '').replace(/^\//, '') || id.slice(0, 12);
  // 容器可能接入多个网络；优先取第一个有 IPv4 的端点
  const primaryIp =
    Object.values(info?.NetworkSettings?.Networks ?? {})
      .map((n) => n?.IPAddress)
      .find((ip) => !!ip) ?? info?.NetworkSettings?.IPAddress ?? null;

  // compose 创建的容器带官方标签；有项目名就说明「这个容器的 compose 文件」有意义
  const composeProject = info?.Config?.Labels?.['com.docker.compose.project'] ?? null;
  const labelCount = Object.keys(info?.Config?.Labels ?? {}).length;
  const composeService = info?.Config?.Labels?.['com.docker.compose.service'] ?? null;

  const doAction = async (action: string) => {
    try {
      await containerApi.action(id, action, hostId);
      message.success('操作成功');
      void inspectQuery.refetch();
    } catch (e) {
      message.error((e as Error).message);
    }
  };

  return (
    <Space direction="vertical" size={isMobile ? 12 : 16} style={{ width: '100%' }}>
      <Space size={10} wrap>
        <Button icon={<ArrowLeftOutlined />} onClick={() => navigate(backTo)}>
          {backLabel}
        </Button>
        <Title level={isMobile ? 5 : 4} style={{ margin: 0 }}>
          {name}
        </Title>
        {state && <Tag color={stateColor(state.Status ?? '')}>{stateLabel(state.Status ?? '')}</Tag>}
      </Space>

      <Space size={8} wrap>
        {canOperate &&
          (state?.Running ? (
            <Button icon={<StopOutlined />} onClick={() => doAction('stop')}>
              停止
            </Button>
          ) : (
            <Button type="primary" icon={<PlayCircleOutlined />} onClick={() => doAction('start')}>
              启动
            </Button>
          ))}
        <Button icon={<ReloadOutlined />} disabled={!canOperate} onClick={() => doAction('restart')}>
          重启
        </Button>
        <Button
          icon={<PauseCircleOutlined />}
          disabled={!canOperate}
          onClick={() => doAction(state?.Paused ? 'unpause' : 'pause')}
        >
          {state?.Paused ? '恢复' : '暂停'}
        </Button>
        <Tooltip title="停掉旧容器，按新配置重建">
          <Button icon={<EditOutlined />} disabled={!canOperate} onClick={() => setEditOpen(true)}>
            编辑
          </Button>
        </Tooltip>
      </Space>

      {/* 编辑 = 停旧起新（Docker 不支持原地改配置） */}
      <EditContainerModal
        open={editOpen}
        hostId={hostId}
        containerId={id ?? null}
        onClose={() => setEditOpen(false)}
        onDone={(rebuilt) => {
          setEditOpen(false);
          if (!rebuilt) {
            // 用户取消或保存失败：容器没变，刷新当前页即可
            void inspectQuery.refetch();
            return;
          }
          // 重建产生的是**新容器**（新 id），旧 id 已不存在。
          // 必须把地址换到新 id，否则本页会一直用旧 id 去 inspect，
          // 表现为页面变成「找不到容器」，再点编辑也同样失败。
          // replace: true —— 旧地址已经没有意义，不该留在后退历史里。
          navigate(`/containers/${rebuilt.id}`, { replace: true });
        }}
      />

      <Spin spinning={inspectQuery.isLoading}>
        <Card size="small" title="基本信息">
          <Row gutter={[16, 4]}>
            <Col xs={24} md={12}>
              <KeyValue
                label="容器名称"
                value={<span className="dp-mono">{name || '-'}</span>}
              />
              <KeyValue label="容器 ID" value={<span className="dp-mono">{info?.Id ?? '-'}</span>} />
              <KeyValue label="镜像" value={<span className="dp-mono">{info?.Config?.Image ?? '-'}</span>} />
              <KeyValue label="启动命令" value={<span className="dp-mono">{info?.Config?.Cmd?.join(' ') || '-'}</span>} />
              <KeyValue label="工作目录" value={<span className="dp-mono">{info?.Config?.WorkingDir || '/'}</span>} />
            </Col>
            <Col xs={24} md={12}>
              <KeyValue
                label="状态"
                value={
                  <>
                    <Tag color={stateColor(state?.Status ?? '')}>{stateLabel(state?.Status ?? '')}</Tag>
                    {state?.StartedAt && (
                      <Text type="secondary" style={{ fontSize: 12 }}>
                        启动于 {formatTime(Date.parse(state.StartedAt) / 1000)}
                      </Text>
                    )}
                  </>
                }
              />
              <KeyValue
                label="IP 地址"
                value={<span className="dp-mono">{primaryIp || '-'}</span>}
              />
              <KeyValue label="PID" value={<span className="dp-mono">{state?.Pid || '-'}</span>} />
              <KeyValue label="重启策略" value={info?.HostConfig?.RestartPolicy?.Name ?? '-'} />
              <KeyValue label="网络模式" value={info?.HostConfig?.NetworkMode ?? '-'} />
            </Col>
          </Row>

          <ContainerNetworks networks={info?.NetworkSettings?.Networks} />
          <ContainerPorts ports={info?.NetworkSettings?.Ports} expose={info?.Config?.ExposedPorts} />
        </Card>
      </Spin>

      <Card size="small" styles={{ body: { paddingTop: 4 } }}>
        <Tabs
          defaultActiveKey="stats"
          items={[
            {
              key: 'stats',
              label: '实时监控',
              children: <StatsPanel id={id} hostId={hostId} />,
            },
            {
              key: 'logs',
              label: '日志',
              children: <LogsPanel id={id} hostId={hostId} />,
            },
            {
              key: 'terminal',
              label: '终端',
              children: (
                <TerminalPanel id={id} hostId={hostId} disabled={!canOperate || !state?.Running} />
              ),
            },
            {
              key: 'files',
              label: '文件系统',
              children: (
                <ContainerFilesPanel id={id} hostId={hostId} running={!!state?.Running} />
              ),
            },
            ...(composeProject
              ? [
                  {
                    key: 'compose',
                    label: (
                      <span>
                        compose
                        {composeService ? (
                          <Tag color="blue" style={{ marginLeft: 6 }}>
                            {composeService}
                          </Tag>
                        ) : null}
                      </span>
                    ),
                    children: (
                      <ComposeFilePanel
                        project={composeProject}
                        hostId={hostId}
                        service={composeService}
                      />
                    ),
                  },
                ]
              : []),
            {
              key: 'processes',
              label: '进程',
              children: <ProcessPanel id={id} hostId={hostId} enabled={!!state?.Running} />,
            },
            {
              key: 'env',
              label: '环境变量',
              children: (
                <div className="dp-mono" style={{ maxHeight: 320, overflow: 'auto' }}>
                  {(info?.Config?.Env ?? []).length === 0 && <Text type="secondary">无环境变量</Text>}
                  {(info?.Config?.Env ?? []).map((e) => (
                    <div key={e} className="dp-wrap">
                      {e}
                    </div>
                  ))}
                </div>
              ),
            },
            {
              key: 'mounts',
              label: '挂载',
              children: isCompact ? (
                (info?.Mounts ?? []).length === 0 ? (
                  <Text type="secondary">无挂载点</Text>
                ) : (
                  <Space direction="vertical" size={8} style={{ width: '100%' }}>
                    {(info?.Mounts ?? []).map((m) => (
                      <Card key={`${m.Source}-${m.Destination}`} size="small" styles={{ body: { padding: 10 } }}>
                        <Space direction="vertical" size={4} style={{ width: '100%' }}>
                          <Space size={6}>
                            <Tag style={{ marginInlineEnd: 0 }}>{m.Type}</Tag>
                            <Tag color={m.RW ? 'green' : 'orange'} style={{ marginInlineEnd: 0 }}>
                              {m.RW ? '读写' : '只读'}
                            </Tag>
                          </Space>
                          <MobileField label="宿主路径" mono>
                            {m.Source}
                          </MobileField>
                          <MobileField label="容器路径" mono>
                            {m.Destination}
                          </MobileField>
                        </Space>
                      </Card>
                    ))}
                  </Space>
                )
              ) : (
                <Table
                  size="small"
                  rowKey={(r) => `${r.Source}-${r.Destination}`}
                  pagination={false}
                  dataSource={info?.Mounts ?? []}
                  locale={{ emptyText: '无挂载点' }}
                  scroll={{ x: 'max-content' }}
                  columns={[
                    { title: '类型', dataIndex: 'Type', width: 80 },
                    { title: '宿主路径', dataIndex: 'Source', render: (v: string) => <span className="dp-mono">{v}</span> },
                    {
                      title: '容器路径',
                      dataIndex: 'Destination',
                      render: (v: string) => <span className="dp-mono">{v}</span>,
                    },
                    {
                      title: '读写',
                      dataIndex: 'RW',
                      width: 80,
                      render: (rw: boolean) => <Tag color={rw ? 'green' : 'orange'}>{rw ? '读写' : '只读'}</Tag>,
                    },
                  ]}
                />
              ),
            },
            {
              key: 'labels',
              label: (
                <span>
                  标签
                  {labelCount > 0 && (
                    <Tag style={{ marginLeft: 6 }} color="blue">
                      {labelCount}
                    </Tag>
                  )}
                </span>
              ),
              children: <LabelsPanel labels={info?.Config?.Labels} />,
            },
            {
              key: 'system',
              label: '系统与资源',
              children: <SystemPanel info={info} />,
            },
            {
              key: 'advanced',
              label: '高级',
              children: <AdvancedPanel info={info} />,
            },
          ]}
        />
      </Card>
    </Space>
  );
}

/** 网卡信息：容器接入的每个网络的 IP / 网关 / MAC / 别名 */
function ContainerNetworks({
  networks,
}: {
  networks?: Record<
    string,
    { IPAddress?: string; Gateway?: string; MacAddress?: string; IPPrefixLen?: number; Aliases?: string[] | null }
  >;
}) {
  const { isCompact } = useBreakpoint();
  const entries = Object.entries(networks ?? {}).filter(([, v]) => !!v);
  if (entries.length === 0) {
    return (
      <div style={{ marginTop: 10 }}>
        <KeyValue label="网卡信息" value={<Text type="secondary">未接入任何网络</Text>} />
      </div>
    );
  }
  return (
    <div style={{ marginTop: 10 }}>
      <Text type="secondary" style={{ fontSize: 12 }}>
        网卡信息
      </Text>
      {isCompact ? (
        <Space direction="vertical" size={8} style={{ width: '100%', marginTop: 6 }}>
          {entries.map(([name, v]) => (
            <Card key={name} size="small" styles={{ body: { padding: 10 } }}>
              <Space direction="vertical" size={4} style={{ width: '100%' }}>
                <Tag color="blue" style={{ marginInlineEnd: 0 }}>
                  {name}
                </Tag>
                <MobileField label="IP 地址" mono>
                  {v.IPAddress ? `${v.IPAddress}${v.IPPrefixLen ? `/${v.IPPrefixLen}` : ''}` : '-'}
                </MobileField>
                <MobileField label="网关" mono>
                  {v.Gateway || '-'}
                </MobileField>
                <MobileField label="MAC" mono>
                  {v.MacAddress || '-'}
                </MobileField>
                {v.Aliases && v.Aliases.length > 0 && (
                  <MobileField label="别名">
                    <Space size={4} wrap>
                      {v.Aliases.map((a) => (
                        <Tag key={a} style={{ marginInlineEnd: 0 }}>
                          {a}
                        </Tag>
                      ))}
                    </Space>
                  </MobileField>
                )}
              </Space>
            </Card>
          ))}
        </Space>
      ) : (
      <Table
        style={{ marginTop: 6 }}
        size="small"
        rowKey={(r) => r.name}
        pagination={false}
        dataSource={entries.map(([name, v]) => ({ name, ...v }))}
        scroll={{ x: 'max-content' }}
        columns={[
          {
            title: '网络',
            dataIndex: 'name',
            render: (v: string) => <Tag color="blue">{v}</Tag>,
          },
          {
            title: 'IP 地址',
            dataIndex: 'IPAddress',
            render: (v: string | undefined, r) =>
              v ? (
                <span className="dp-mono">
                  {v}
                  {r.IPPrefixLen ? `/${r.IPPrefixLen}` : ''}
                </span>
              ) : (
                <Text type="secondary">-</Text>
              ),
          },
          {
            title: '网关',
            dataIndex: 'Gateway',
            render: (v: string | undefined) => <span className="dp-mono">{v || '-'}</span>,
          },
          {
            title: 'MAC',
            dataIndex: 'MacAddress',
            render: (v: string | undefined) => <span className="dp-mono">{v || '-'}</span>,
          },
          {
            title: '别名',
            dataIndex: 'Aliases',
            render: (v: string[] | null | undefined) =>
              v && v.length ? (
                <Space size={4} wrap>
                  {v.map((a) => (
                    <Tag key={a}>{a}</Tag>
                  ))}
                </Space>
              ) : (
                <Text type="secondary">-</Text>
              ),
          },
        ]}
      />
      )}
    </div>
  );
}

/** 端口映射：容器端口 → 宿主端口，未发布时标注「未发布」 */
function ContainerPorts({
  ports,
  expose,
}: {
  ports?: Record<string, Array<{ HostIp?: string; HostPort?: string }> | null> | null;
  expose?: Record<string, unknown>;
}) {
  const { isCompact } = useBreakpoint();
  const rows: Array<{
    container: string;
    host: string;
    ip: string;
    published: boolean;
  }> = [];

  for (const [key, bindings] of Object.entries(ports ?? {})) {
    if (!bindings || bindings.length === 0) {
      rows.push({ container: key, host: '-', ip: '-', published: false });
      continue;
    }
    for (const b of bindings) {
      rows.push({
        container: key,
        host: b.HostPort || '-',
        ip: b.HostIp || '0.0.0.0',
        published: !!b.HostPort,
      });
    }
  }

  // 只声明了 EXPOSE（未做映射）的端口也列出来，方便排查
  for (const key of Object.keys(expose ?? {})) {
    if (!rows.some((r) => r.container === key)) {
      rows.push({ container: key, host: '-', ip: '-', published: false });
    }
  }

  return (
    <div style={{ marginTop: 16 }}>
      <Text type="secondary" style={{ fontSize: 12 }}>
        端口映射
      </Text>
      {isCompact ? (
        rows.length === 0 ? (
          <Text type="secondary" style={{ fontSize: 12, display: 'block', marginTop: 6 }}>
            未声明或未发布任何端口
          </Text>
        ) : (
          <Space direction="vertical" size={8} style={{ width: '100%', marginTop: 6 }}>
            {rows.map((r) => (
              <Card key={`${r.container}-${r.ip}-${r.host}`} size="small" styles={{ body: { padding: 10 } }}>
                <Space direction="vertical" size={4} style={{ width: '100%' }}>
                  <MobileField label="容器端口" mono>
                    {r.container}
                  </MobileField>
                  <MobileField label="宿主端口" mono>
                    {r.published ? r.host : <Text type="secondary">未发布</Text>}
                  </MobileField>
                  <MobileField label="宿主 IP" mono>
                    {r.ip}
                  </MobileField>
                </Space>
              </Card>
            ))}
          </Space>
        )
      ) : (
      <Table
        style={{ marginTop: 6 }}
        size="small"
        rowKey={(r) => `${r.container}-${r.ip}-${r.host}`}
        pagination={false}
        dataSource={rows}
        locale={{ emptyText: '未声明或未发布任何端口' }}
        scroll={{ x: 'max-content' }}
        columns={[
          {
            title: '容器端口',
            dataIndex: 'container',
            render: (v: string) => <span className="dp-mono">{v}</span>,
          },
          {
            title: '宿主端口',
            dataIndex: 'host',
            render: (v: string, r) =>
              r.published ? (
                <span className="dp-mono">{v}</span>
              ) : (
                <Text type="secondary">未发布</Text>
              ),
          },
          {
            title: '宿主 IP',
            dataIndex: 'ip',
            render: (v: string) => <span className="dp-mono">{v}</span>,
          },
        ]}
      />
      )}
    </div>
  );
}

/** 实时资源：每 2 秒采样一次，保留最近 30 个点 */
function StatsPanel({ id, hostId }: { id: string; hostId?: number }) {
  const [history, setHistory] = useState<ContainerStats[]>([]);
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<number | null>(null);

  useEffect(() => {
    let cancelled = false;

    const tick = async () => {
      try {
        const s = await containerApi.stats(id, hostId);
        if (cancelled) return;
        setError(null);
        setHistory((prev) => [...prev.slice(-29), s]);
      } catch (e) {
        if (!cancelled) setError((e as Error).message);
      }
    };

    void tick();
    timer.current = window.setInterval(tick, 2000);

    return () => {
      cancelled = true;
      if (timer.current) window.clearInterval(timer.current);
    };
  }, [id, hostId]);

  const latest = history[history.length - 1];

  const cpuSeries: Series[] = [
    { name: 'CPU', color: '#1677ff', points: history.map((h) => h.cpu_percent), area: true },
  ];
  const memSeries: Series[] = [
    { name: '内存', color: '#52c41a', points: history.map((h) => h.mem_percent), area: true },
  ];
  const netSeries: Series[] = useMemo(
    () => [
      { name: '入站', color: '#1677ff', points: history.map((h) => h.net_rx / 1024) },
      { name: '出站', color: '#fa8c16', points: history.map((h) => h.net_tx / 1024) },
    ],
    [history],
  );

  return (
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      {error && <Text type="danger">{error}</Text>}
      <Row gutter={[12, 8]}>
        <Col xs={12} sm={6}>
          <Card size="small">
            <Text type="secondary" style={{ fontSize: 12 }}>CPU</Text>
            <div style={{ fontSize: 20, fontWeight: 600 }}>{latest ? `${latest.cpu_percent.toFixed(1)}%` : '-'}</div>
          </Card>
        </Col>
        <Col xs={12} sm={6}>
          <Card size="small">
            <Text type="secondary" style={{ fontSize: 12 }}>内存</Text>
            <div style={{ fontSize: 20, fontWeight: 600 }}>{latest ? `${latest.mem_percent.toFixed(1)}%` : '-'}</div>
            <Text type="secondary" style={{ fontSize: 11 }}>
              {latest ? `${formatBytes(latest.mem_usage)} / ${formatBytes(latest.mem_limit)}` : '-'}
            </Text>
          </Card>
        </Col>
        <Col xs={12} sm={6}>
          <Card size="small">
            <Text type="secondary" style={{ fontSize: 12 }}>网络累计</Text>
            <div style={{ fontSize: 15, fontWeight: 600 }}>
              ↓ {formatBytes(latest?.net_rx)} / ↑ {formatBytes(latest?.net_tx)}
            </div>
          </Card>
        </Col>
        <Col xs={12} sm={6}>
          <Card size="small">
            <Text type="secondary" style={{ fontSize: 12 }}>磁盘 IO / 进程</Text>
            <div style={{ fontSize: 15, fontWeight: 600 }}>
              {formatBytes(latest?.blk_read)} / {latest?.pids ?? 0}
            </div>
          </Card>
        </Col>
      </Row>

      <Row gutter={[12, 12]}>
        <Col xs={24} lg={8}>
          <Card size="small" title="CPU">
            <MiniChart series={cpuSeries} percent max={100} height={120} />
          </Card>
        </Col>
        <Col xs={24} lg={8}>
          <Card size="small" title="内存">
            <MiniChart series={memSeries} percent max={100} height={120} />
          </Card>
        </Col>
        <Col xs={24} lg={8}>
          <Card size="small" title="网络 (KB)">
            <MiniChart series={netSeries} height={120} />
          </Card>
        </Col>
      </Row>
    </Space>
  );
}

/** 日志：SSE 流式读取，支持跟随、清空、下载 */
function LogsPanel({ id, hostId }: { id: string; hostId?: number }) {
  const [lines, setLines] = useState<Array<{ stream: string; text: string }>>([]);
  const [follow, setFollow] = useState(false);
  const [loading, setLoading] = useState(false);
  const boxRef = useRef<HTMLPreElement | null>(null);
  const stopRef = useRef<(() => void) | null>(null);

  const load = useCallback(
    (streamMode: boolean) => {
      stopRef.current?.();
      setLoading(true);
      if (!streamMode) setLines([]);

      stopRef.current = subscribeSSE(
        `/containers/${id}/logs`,
        { host_id: hostId, tail: streamMode ? 100 : 500, follow: streamMode, timestamps: true },
        {
          onMessage: (event, payload) => {
            if (event === 'error') return;
            const p = payload as { stream?: string; text?: string; error?: string };
            if (p.error) return;
            if (typeof p.text === 'string') {
              setLines((prev) => {
                const next = [...prev, { stream: p.stream ?? 'stdout', text: p.text ?? '' }];
                return next.length > 3000 ? next.slice(-3000) : next;
              });
            }
          },
          onError: () => setLoading(false),
          onDone: () => setLoading(false),
        },
      );
      setLoading(false);
    },
    [id, hostId],
  );

  useEffect(() => {
    load(false);
    return () => stopRef.current?.();
  }, [load]);

  // 跟随模式下自动滚到底部
  useEffect(() => {
    if (follow && boxRef.current) {
      boxRef.current.scrollTop = boxRef.current.scrollHeight;
    }
  }, [lines, follow]);

  const download = () => {
    const text = lines.map((l) => l.text).join('');
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `container-${id.slice(0, 12)}.log`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <Space direction="vertical" size={10} style={{ width: '100%' }}>
      <Space wrap>
        <Button size="small" icon={<ReloadOutlined />} onClick={() => load(follow)}>
          重新加载
        </Button>
        <Button size="small" icon={<ClearOutlined />} onClick={() => setLines([])}>
          清空
        </Button>
        <Button size="small" icon={<DownloadOutlined />} onClick={download} disabled={!lines.length}>
          下载
        </Button>
        <Space size={6}>
          <Switch
            size="small"
            checked={follow}
            onChange={(v) => {
              setFollow(v);
              load(v);
            }}
          />
          <Text style={{ fontSize: 12 }}>实时跟随</Text>
        </Space>
        {loading && <Spin size="small" />}
        <Text type="secondary" style={{ fontSize: 12 }}>
          {lines.length} 行
        </Text>
      </Space>

      <pre className="dp-log-view" ref={boxRef} style={{ height: 420 }}>
        {lines.length === 0 ? (
          <span style={{ color: '#6b7280' }}>暂无日志输出</span>
        ) : (
          lines.map((l, i) => (
            <span key={i} className={l.stream === 'stderr' ? 'dp-log-line--stderr' : undefined}>
              {l.text}
            </span>
          ))
        )}
      </pre>
    </Space>
  );
}

function TerminalPanel({ id, hostId, disabled }: { id: string; hostId?: number; disabled: boolean }) {
  const { isMobile } = useBreakpoint();
  // 手机可视高更小（顶栏 56 + 底栏 56 + Tabs），固定 380px 会让终端底部落到
  // 视口之外、被底栏压住。按视口高度收一点，保证整块终端可见。
  const termHeight = isMobile ? 'min(380px, calc(100vh - 320px))' : 380;
  const { modal } = AntApp.useApp();
  // Shell 列表由后端在**容器内**探测得出：不同镜像的可用 Shell 不同
  // （alpine 只有 ash/sh，debian 系才有 bash），不能写死。
  const shellsQuery = useQuery({
    queryKey: ['container-shells', id, hostId],
    queryFn: () => containerApi.shells(id, hostId),
    enabled: !disabled && !!id && hostId !== undefined,
    staleTime: 60_000,
  });

  const shells = shellsQuery.data?.shells ?? [];
  // 用户显式选择优先；否则用服务端给的默认项；再退到第一项
  const [selected, setSelected] = useState<string | null>(null);
  const activeShellId =
    selected && shells.some((s) => s.id === selected)
      ? selected
      : (shellsQuery.data?.default_shell_id ?? shells[0]?.id ?? null);

  const [status, setStatus] = useState<TerminalStatus>('connecting');
  const [statusDetail, setStatusDetail] = useState<string | undefined>();

  // 只有确定 shellId 后才建连，避免用空 id 发请求
  const url = useMemo(
    () =>
      activeShellId
        ? wsUrl(`/containers/${id}/exec`, { host_id: hostId, shell_id: activeShellId })
        : '',
    [id, hostId, activeShellId],
  );

  if (disabled) {
    return <Text type="secondary">容器未运行或当前账号无操作权限，无法打开终端。</Text>;
  }

  if (shellsQuery.isLoading) {
    return (
      <Space size={8}>
        <Spin size="small" />
        <Text type="secondary">正在探测容器内可用的 Shell…</Text>
      </Space>
    );
  }

  if (shellsQuery.isError) {
    return (
      <Space direction="vertical" size={8}>
        <Text type="danger">
          探测 Shell 失败：{(shellsQuery.error as Error)?.message ?? '未知错误'}
        </Text>
        <Button size="small" onClick={() => shellsQuery.refetch()}>
          重试
        </Button>
      </Space>
    );
  }

  if (shells.length === 0) {
    return (
      <Space direction="vertical" size={8}>
        <Text type="secondary">
          未找到可用 Shell（该镜像可能是 scratch/distroless，容器内没有 sh）。
        </Text>
        <Button size="small" icon={<ReloadOutlined />} onClick={() => shellsQuery.refetch()}>
          刷新
        </Button>
      </Space>
    );
  }

  /** 切换 Shell = 新会话。旧会话里的 cd、变量、前台任务都不会被带过去。 */
  const switchShell = (nextId: string) => {
    if (nextId === activeShellId) return;
    if (status === 'connected' || status === 'connecting') {
      modal.confirm({
        title: '切换 Shell',
        content: '切换会关闭当前终端，正在运行的任务可能中断。是否继续？',
        okText: '切换',
        cancelText: '取消',
        onOk: () => {
          setSelected(nextId);
          setStatus('switching');
        },
      });
      return;
    }
    setSelected(nextId);
  };

  const statusTag = {
    connecting: <Tag color="processing">连接中</Tag>,
    connected: <Tag color="success">已连接</Tag>,
    switching: <Tag color="warning">切换中</Tag>,
    disconnected: <Tag>未连接</Tag>,
  }[status];

  return (
    <Space direction="vertical" size={8} style={{ width: '100%' }}>
      <Space size={8} wrap>
        <Text style={{ fontSize: 12 }}>Shell</Text>
        <Select
          size="small"
          style={{ minWidth: 170 }}
          value={activeShellId ?? undefined}
          onChange={switchShell}
          popupMatchSelectWidth={false}
          options={shells.map((s) => ({
            value: s.id,
            label: s.label,
            title: s.path,
          }))}
        />
        {statusTag}
        {status === 'disconnected' && statusDetail && (
          <Text type="danger" style={{ fontSize: 12 }}>
            {statusDetail}
          </Text>
        )}
        <Tooltip title="重新探测容器内的 Shell 列表（不重启当前终端）">
          <Button
            size="small"
            type="text"
            icon={<ReloadOutlined spin={shellsQuery.isFetching} />}
            onClick={() => shellsQuery.refetch()}
          />
        </Tooltip>
      </Space>
      <TerminalView
        // key 绑定 shellId：切换时销毁旧终端实例，杜绝旧会话输出污染
        key={activeShellId ?? 'none'}
        url={url}
        height={termHeight}
        onStatusChange={(s, d) => {
          setStatus(s);
          setStatusDetail(d);
        }}
      />
    </Space>
  );
}

function ProcessPanel({ id, hostId, enabled }: { id: string; hostId?: number; enabled: boolean }) {
  const { isMobile } = useBreakpoint();
  const query = useQuery<ProcessInfo>({
    queryKey: ['processes', id, hostId],
    queryFn: () => containerApi.processes(id, hostId),
    enabled: enabled && hostId !== undefined,
    refetchInterval: 5000,
  });

  if (!enabled) return <Text type="secondary">容器未运行，无进程信息。</Text>;

  const titles = query.data?.titles ?? [];
  const rows = (query.data?.processes ?? []).map((p) => {
    const row: Record<string, string> = { _key: p.join('|') };
    titles.forEach((t, i) => {
      row[t] = p[i] ?? '';
    });
    return row;
  });

  if (isMobile) {
    const paged = rows.slice(0, 30);
    return (
      <Space direction="vertical" size={8} style={{ width: '100%' }}>
        {paged.length === 0 && !query.isLoading && <Text type="secondary">没有进程</Text>}
        {paged.map((row, i) => (
          <Card key={row._key || String(i)} size="small" styles={{ body: { padding: 10 } }}>
            <Space direction="vertical" size={3} style={{ width: '100%' }}>
              {titles.map((t) => (
                <MobileField key={t} label={t} mono>
                  {row[t] || '-'}
                </MobileField>
              ))}
            </Space>
          </Card>
        ))}
        {rows.length > paged.length && (
          <Text type="secondary" style={{ fontSize: 12 }}>
            已显示前 {paged.length} 个进程，完整列表请用桌面端查看
          </Text>
        )}
      </Space>
    );
  }

  return (
    <Table
      size="small"
      rowKey="_key"
      loading={query.isLoading}
      dataSource={rows}
      pagination={{ pageSize: 15 }}
      scroll={{ x: 'max-content' }}
      columns={titles.map((t) => ({ title: t, dataIndex: t, key: t }))}
    />
  );
}

/* ---------------- 标签 / 系统与资源 / 高级 ---------------- */

/**
 * 标签面板：Docker labels 是排障时最常用的信息之一
 * （compose 项目名、构建来源、运维约定），以前只能在网络详情里侧面看到。
 *
 * 按「标准前缀 / 自定义」分组：`com.docker.*`、`org.opencontainers.*`
 * 这类是引擎或工具写入的，和运维自己打的标签混在一起会很难扫。
 */
function LabelsPanel({ labels }: { labels?: Record<string, string> }) {
  const { isCompact } = useBreakpoint();
  const entries = Object.entries(labels ?? {}).sort(([a], [b]) => a.localeCompare(b));
  const isStandard = (k: string) =>
    /^(com\.docker|org\.opencontainers|io\.buildkit|org\.label-schema)\./.test(k);

  if (entries.length === 0) {
    return <Text type="secondary">无标签</Text>;
  }

  const groups: Array<[string, Array<[string, string]>]> = [
    ['引擎 / 工具写入', entries.filter(([k]) => isStandard(k))],
    ['自定义标签', entries.filter(([k]) => !isStandard(k))],
  ];

  return (
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      {groups.map(([title, rows]) =>
        rows.length === 0 ? null : (
          <div key={title}>
            <Text type="secondary" style={{ fontSize: 12 }}>
              {title}（{rows.length}）
            </Text>
            {isCompact ? (
              <Space direction="vertical" size={6} style={{ width: '100%', marginTop: 6 }}>
                {rows.map(([k, v]) => (
                  <Card key={k} size="small" styles={{ body: { padding: 10 } }}>
                    <MobileField label="键" mono>
                      {k}
                    </MobileField>
                    <MobileField label="值" mono>
                      {v || '-'}
                    </MobileField>
                  </Card>
                ))}
              </Space>
            ) : (
              <Table
                style={{ marginTop: 6 }}
                size="small"
                rowKey={(r) => r[0]}
                pagination={false}
                dataSource={rows}
                scroll={{ x: 'max-content' }}
                columns={[
                  {
                    title: '键',
                    dataIndex: 0,
                    render: (v: string) => <span className="dp-mono dp-wrap">{v}</span>,
                  },
                  {
                    title: '值',
                    dataIndex: 1,
                    render: (v: string) => <span className="dp-mono dp-wrap">{v || '-'}</span>,
                  },
                ]}
              />
            )}
          </div>
        ),
      )}
      <Text type="secondary" style={{ fontSize: 12 }}>
        带 <span className="dp-mono">com.docker.compose.*</span> 的是编排创建时写入的，删掉这些标签会让容器「脱离」编排管理。
      </Text>
    </Space>
  );
}

/** 字节 → 人类可读；0 / undefined 显示 `-`（Docker 用 0 表示「不限制」） */
function limitBytes(v?: number | null): React.ReactNode {
  if (!v || v <= 0) return <Text type="secondary">不限制</Text>;
  return <span className="dp-mono">{formatBytes(v)}</span>;
}

function limitNum(v?: number | null, unit = ''): React.ReactNode {
  if (v === undefined || v === null || v === 0) return <Text type="secondary">不限制</Text>;
  return (
    <span className="dp-mono">
      {v}
      {unit}
    </span>
  );
}

/**
 * 系统与资源：把 HostConfig 里「实际生效」的资源限制与命名空间设置摊开。
 *
 * 这些值只看创建表单是看不出来的：镜像 / compose / 手工 docker run
 * 都可能写入限制，而「为什么这个容器 OOM 了 / 为什么没跑到指定 CPU 上」
 * 只能从这里回答。
 */
function SystemPanel({ info }: { info?: ContainerInspect }) {
  const { isCompact } = useBreakpoint();
  const host = info?.HostConfig;
  const cfg = info?.Config;
  const hc = cfg?.Healthcheck;

  const nanoCpus = host?.NanoCpus ?? 0;
  const cpuLimit =
    nanoCpus > 0 ? `${(nanoCpus / 1_000_000_000).toFixed(2)} 核` : undefined;

  const items: Array<{ label: string; value: React.ReactNode }> = [
    { label: '内存上限', value: limitBytes(host?.Memory) },
    { label: '内存软限制', value: limitBytes(host?.MemoryReservation) },
    { label: '内存 + Swap', value: limitBytes(host?.MemorySwap) },
    {
      label: 'CPU 上限',
      value: cpuLimit ? <span className="dp-mono">{cpuLimit}</span> : <Text type="secondary">不限制</Text>,
    },
    { label: 'CPU 权重', value: limitNum(host?.CpuShares) },
    {
      label: '绑定 CPU 核',
      value: host?.CpusetCpus ? (
        <span className="dp-mono">{host.CpusetCpus}</span>
      ) : (
        <Text type="secondary">不限核</Text>
      ),
    },
    { label: 'CPU 配额 / 周期', value: limitNum(host?.CpuQuota) },
    { label: 'PID 上限', value: limitNum(host?.PidsLimit) },
    { label: '共享内存 /dev/shm', value: limitBytes(host?.ShmSize) },
    {
      label: 'OOM 优先级',
      value: limitNum(host?.OomScoreAdj),
    },
    {
      label: '特权模式',
      value: host?.Privileged ? <Tag color="red">已开启</Tag> : <Text type="secondary">关闭</Text>,
    },
    {
      label: '根文件系统',
      value: host?.ReadonlyRootfs ? <Tag color="orange">只读</Tag> : <Text type="secondary">可写</Text>,
    },
    {
      label: '退出后自动删除',
      value: host?.AutoRemove ? <Tag color="orange">是</Tag> : <Text type="secondary">否</Text>,
    },
    {
      label: 'Init 进程',
      value: host?.Init ? <Tag color="green">启用（tini）</Tag> : <Text type="secondary">未启用</Text>,
    },
  ];

  const namespaces: Array<{ label: string; value: string }> = [
    { label: '网络模式', value: host?.NetworkMode ?? '-' },
    { label: 'IPC 模式', value: host?.IpcMode ?? '-' },
    { label: 'PID 模式', value: host?.PidMode ?? '-' },
    { label: 'UTS 模式', value: host?.UTSMode ?? '-' },
    { label: '用户命名空间', value: host?.UsernsMode ?? '-' },
    { label: 'Cgroup 父级', value: host?.CgroupParent ?? '-' },
    { label: 'Cgroup 命名空间', value: host?.CgroupnsMode ?? '-' },
    { label: '运行时', value: host?.Runtime ?? '-' },
    { label: '隔离级别', value: host?.Isolation ?? '-' },
  ];

  const term: Array<{ label: string; value: React.ReactNode }> = [
    {
      label: '停机信号',
      value: <span className="dp-mono">{cfg?.StopSignal ?? 'SIGTERM（默认）'}</span>,
    },
    {
      label: '停机超时',
      value: cfg?.StopTimeout
        ? <span className="dp-mono">{cfg.StopTimeout} 秒</span>
        : <Text type="secondary">10 秒（默认）</Text>,
    },
    {
      label: '健康检查',
      value: hc?.Test?.length ? (
        <span className="dp-mono dp-wrap">{hc.Test.filter((t: string) => t !== 'CMD-SHELL' && t !== 'CMD').join(' ')}</span>
      ) : (
        <Text type="secondary">未配置</Text>
      ),
    },
    {
      label: '检查周期 / 超时',
      value: hc
        ? (
            <span className="dp-mono">
              {hc.Interval ? `${Math.round(hc.Interval / 1e9)}s` : '-'} /{' '}
              {hc.Timeout ? `${Math.round(hc.Timeout / 1e9)}s` : '-'} · 重试 {hc.Retries ?? '-'}
            </span>
          )
        : <Text type="secondary">-</Text>,
    },
  ];

  const block = (title: string, rows: Array<{ label: string; value: React.ReactNode }>) => (
    <div>
      <Text type="secondary" style={{ fontSize: 12 }}>
        {title}
      </Text>
      <div style={{ marginTop: 4 }}>
        {rows.map((r) => (
          <KeyValue key={r.label} label={r.label} value={r.value} />
        ))}
      </div>
    </div>
  );

  if (isCompact) {
    return (
      <Space direction="vertical" size={10} style={{ width: '100%' }}>
        <Card size="small" styles={{ body: { padding: 10 } }}>
          {block('资源限制', items)}
        </Card>
        <Card size="small" styles={{ body: { padding: 10 } }}>
          {block(
            '命名空间',
            namespaces.map((n) => ({ label: n.label, value: <span className="dp-mono">{n.value}</span> })),
          )}
        </Card>
        <Card size="small" styles={{ body: { padding: 10 } }}>
          {block('启动与健康检查', term)}
        </Card>
      </Space>
    );
  }

  return (
    <Row gutter={[20, 8]}>
      <Col xs={24} lg={8}>
        {block('资源限制', items)}
      </Col>
      <Col xs={24} lg={8}>
        {block(
          '命名空间',
          namespaces.map((n) => ({ label: n.label, value: <span className="dp-mono">{n.value}</span> })),
        )}
      </Col>
      <Col xs={24} lg={8}>
        {block('启动与健康检查', term)}
      </Col>
    </Row>
  );
}

/**
 * 高级：能力、安全选项、设备、内核参数等「改错了会出事」的设置。
 *
 * 全部只读展示 —— 这些参数创建后不可变，想看怎么改就去「编辑」重建，
 * 在这里放输入框只会让人以为能原地生效。
 */
function AdvancedPanel({ info }: { info?: ContainerInspect }) {
  const host = info?.HostConfig;
  const cfg = info?.Config;

  const list = (v?: string[] | null): React.ReactNode =>
    v && v.length ? (
      <Space size={4} wrap>
        {v.map((s) => (
          <Tag key={s} className="dp-mono" style={{ marginInlineEnd: 0 }}>
            {s}
          </Tag>
        ))}
      </Space>
    ) : (
      <Text type="secondary">-</Text>
    );

  const kv = (obj?: Record<string, string> | null): React.ReactNode => {
    const rows = Object.entries(obj ?? {});
    if (!rows.length) return <Text type="secondary">-</Text>;
    return (
      <Space direction="vertical" size={2} style={{ width: '100%' }}>
        {rows.map(([k, v]) => (
          <div key={k} className="dp-mono dp-wrap" style={{ fontSize: 12 }}>
            {k} = {v}
          </div>
        ))}
      </Space>
    );
  };

  const devices = (host?.Devices ?? []).map(
    (d) => `${d.PathOnHost} → ${d.PathInContainer}${d.CgroupPermissions ? ` (${d.CgroupPermissions})` : ''}`,
  );
  const ulimits = (host?.Ulimits ?? []).map((u) => `${u.Name}=${u.Soft}:${u.Hard}`);

  return (
    <Row gutter={[20, 8]}>
      <Col xs={24} lg={12}>
        <Text type="secondary" style={{ fontSize: 12 }}>
          能力与安全
        </Text>
        <div style={{ marginTop: 4 }}>
          <KeyValue label="增加 capabilities" value={list(host?.CapAdd)} />
          <KeyValue label="移除 capabilities" value={list(host?.CapDrop)} />
          <KeyValue label="安全选项" value={list(host?.SecurityOpt)} />
          <KeyValue label="补充用户组" value={list(host?.GroupAdd)} />
          <KeyValue
            label="屏蔽路径"
            value={
              host?.MaskedPaths?.length ? (
                <Text type="secondary" style={{ fontSize: 12 }}>
                  {host.MaskedPaths.length} 个（默认 /proc 敏感项）
                </Text>
              ) : (
                <Text type="secondary">-</Text>
              )
            }
          />
        </div>
        <Text type="secondary" style={{ fontSize: 12 }}>
          设备与 ulimit
        </Text>
        <div style={{ marginTop: 4 }}>
          <KeyValue label="透传设备" value={list(devices)} />
          <KeyValue label="ulimit" value={list(ulimits)} />
        </div>
      </Col>
      <Col xs={24} lg={12}>
        <Text type="secondary" style={{ fontSize: 12 }}>
          内核与网络细节
        </Text>
        <div style={{ marginTop: 4 }}>
          <KeyValue label="sysctl" value={kv(host?.Sysctls)} />
          <KeyValue label="tmpfs" value={kv(host?.Tmpfs)} />
          <KeyValue label="hosts 记录" value={list(host?.ExtraHosts)} />
          <KeyValue label="DNS 服务器" value={list(host?.Dns)} />
          <KeyValue label="DNS 搜索域" value={list(host?.DnsSearch)} />
          <KeyValue label="DNS 选项" value={list(host?.DnsOptions)} />
        </div>
        <Text type="secondary" style={{ fontSize: 12 }}>
          日志
        </Text>
        <div style={{ marginTop: 4 }}>
          <KeyValue
            label="日志驱动"
            value={<span className="dp-mono">{host?.LogConfig?.Type ?? '继承守护进程默认'}</span>}
          />
          <KeyValue
            label="日志选项"
            value={
              Object.keys(host?.LogConfig?.Config ?? {}).length ? (
                <Space size={4} wrap>
                  {Object.entries(host?.LogConfig?.Config ?? {}).map(([k, v]) => (
                    <Tag key={k} className="dp-mono" style={{ marginInlineEnd: 0 }}>
                      {k}={v}
                    </Tag>
                  ))}
                </Space>
              ) : (
                <Text type="secondary">
                  未设置（日志会持续增长，建议在「编辑 → 高级」里加 max-size / max-file）
                </Text>
              )
            }
          />
          <KeyValue label="容器主机名" value={<span className="dp-mono">{cfg?.Hostname || '-'}</span>} />
          <KeyValue label="绑定 MAC" value={<span className="dp-mono">{cfg?.MacAddress || '-'}</span>} />
        </div>
      </Col>
    </Row>
  );
}
