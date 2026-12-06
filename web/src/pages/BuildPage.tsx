import { useCallback, useMemo, useRef, useState } from 'react';
import {
  Alert,
  App as AntApp,
  Button,
  Card,
  Col,
  Descriptions,
  Divider,
  Empty,
  Input,
  Row,
  Select,
  Space,
  Switch,
  Table,
  Tabs,
  Tag,
  Tooltip,
  Typography,
  Upload,
} from 'antd';
import type { UploadFile } from 'antd';
import {
  CloudUploadOutlined,
  CodeOutlined,
  HistoryOutlined,
  InboxOutlined,
  PlayCircleOutlined,
  ReloadOutlined,
} from '@ant-design/icons';
import { useQuery } from '@tanstack/react-query';
import { buildApi } from '../api/endpoints';
import { subscribeSSE } from '../api/client';
import { useHost } from '../contexts/HostContext';
import { useAuth } from '../contexts/AuthContext';
import { useBreakpoint } from '../hooks/useBreakpoint';
import { MobileField } from '../components/MobileCardList';
import { formatBytes, formatTime } from '../utils/format';
import type {
  BuildContextUpload,
  BuildHistoryItem,
  BuildHostResult,
  BuildSummary,
} from '../api/types';

const { Text, Paragraph } = Typography;

interface LogLine {
  host: string;
  text: string;
  kind: 'stream' | 'status' | 'error' | 'meta';
}

/**
 * 镜像构建页。
 *
 * 两种上下文来源都支持：
 * 1. 上传一个 .zip / .tar / .tar.gz 压缩包（服务端解包）
 * 2. 逐个上传文件，并可在线编辑 Dockerfile
 *
 * 构建会同时发往选中的多个集群，每个集群一份独立进度与结果。
 */
export default function BuildPage() {
  const { message } = AntApp.useApp();
  const { hosts, hostId } = useHost();
  const { canOperate } = useAuth();
  const { isMobile, isCompact } = useBreakpoint();

  const [mode, setMode] = useState<'files' | 'archive' | 'dockerfile'>('dockerfile');
  const [fileList, setFileList] = useState<UploadFile[]>([]);
  const [dockerfile, setDockerfile] = useState('FROM alpine:3.20\n');
  const [dockerfileName, setDockerfileName] = useState('Dockerfile');
  const [tag, setTag] = useState('');
  const [targetHosts, setTargetHosts] = useState<number[]>(hostId !== undefined ? [hostId] : []);
  const [nocache, setNocache] = useState(false);
  const [pull, setPull] = useState(true);

  const [uploading, setUploading] = useState(false);
  const [context, setContext] = useState<BuildContextUpload | null>(null);
  const [building, setBuilding] = useState(false);
  const [logs, setLogs] = useState<LogLine[]>([]);
  const [summary, setSummary] = useState<BuildSummary | null>(null);
  const cancelRef = useRef<(() => void) | null>(null);

  const historyQuery = useQuery({
    queryKey: ['build-history', hostId],
    queryFn: () => buildApi.history(hostId, 50),
  });

  const hostOptions = useMemo(
    () => hosts.map((h) => ({ value: h.id, label: h.name })),
    [hosts],
  );

  /** 上传上下文：压缩包走单字段，多文件按路径逐个字段 */
  const doUpload = useCallback(async () => {
    if (mode === 'archive') {
      const f = fileList[0];
      const raw = f?.originFileObj as File | undefined;
      if (!raw) {
        message.warning('请先选择一个 .zip / .tar / .tar.gz 压缩包');
        return;
      }
      setUploading(true);
      try {
        const res = await buildApi.uploadContext([{ path: 'archive', content: raw }], raw.name);
        setContext(res);
        message.success(`已上传，上下文含 ${res.files.length} 个文件`);
      } catch (e) {
        message.error((e as Error).message);
      } finally {
        setUploading(false);
      }
      return;
    }

    // 多文件：Dockerfile 用编辑器内容，其余用上传的原始字节
    const entries: { path: string; content: Blob }[] = [
      { path: dockerfileName, content: new Blob([dockerfile], { type: 'text/plain' }) },
    ];
    for (const f of fileList) {
      const raw = f.originFileObj as File | undefined;
      if (!raw) continue;
      // webkitRelativePath 保留目录层级（选文件夹上传时）
      const rel = (raw as File & { webkitRelativePath?: string }).webkitRelativePath;
      const path = rel && rel.length > 0 ? rel : raw.name;
      if (path === dockerfileName) continue;
      entries.push({ path, content: raw });
    }
    setUploading(true);
    try {
      const res = await buildApi.uploadContext(entries);
      setContext(res);
      message.success(`已上传，上下文含 ${res.files.length} 个文件`);
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setUploading(false);
    }
  }, [mode, fileList, dockerfile, dockerfileName, message]);

  const startBuild = useCallback(async () => {
    if (!tag.trim()) {
      message.warning('请填写镜像标签，例如 myapp:1.0');
      return;
    }
    if (targetHosts.length === 0) {
      message.warning('请至少选择一个目标集群');
      return;
    }
    if (!dockerfile.trim()) {
      message.warning('Dockerfile 内容不能为空');
      return;
    }

    // 只有 Dockerfile 内容时不需要「先上传上下文」这一步：
    // 服务端把它包成单文件上下文，与上传链路完全等价。
    let ctx = context;
    if (mode === 'dockerfile' || !ctx) {
      if (mode !== 'dockerfile' && !ctx) {
        message.warning('请先上传构建上下文，或改用「仅 Dockerfile 内容」');
        return;
      }
      setUploading(true);
      try {
        ctx = await buildApi.contextFromDockerfile(dockerfile, dockerfileName.trim() || 'Dockerfile');
        setContext(ctx);
      } catch (e) {
        message.error((e as Error).message);
        return;
      } finally {
        setUploading(false);
      }
    }

    setLogs([]);
    setSummary(null);
    setBuilding(true);

    cancelRef.current = subscribeSSE(
      '/build/stream',
      {
        context_id: ctx.context_id,
        tag: tag.trim(),
        dockerfile: dockerfileName,
        hosts: targetHosts.join(','),
        nocache: nocache ? 'true' : undefined,
        pull: pull ? 'true' : undefined,
      },
      {
        onMessage: (event, data) => {
          const d = data as Record<string, unknown>;
          if (event === 'summary') {
            setSummary(data as BuildSummary);
            setBuilding(false);
            void historyQuery.refetch();
            return;
          }
          if (event === 'host_done') {
            setLogs((l) => [
              ...l,
              {
                host: String(d.host ?? ''),
                text: `✅ 构建完成${d.image_id ? ` · ${d.image_id}` : ''}`,
                kind: 'meta',
              },
            ]);
            return;
          }
          if (event === 'host_error') {
            setLogs((l) => [
              ...l,
              { host: String(d.host ?? `#${d.host_id}`), text: `❌ ${d.message}`, kind: 'error' },
            ]);
            return;
          }
          const host = String(d.host ?? '');
          if (typeof d.stream === 'string') {
            for (const line of d.stream.split('\n')) {
              if (line.trim()) setLogs((l) => [...l, { host, text: line, kind: 'stream' }]);
            }
          } else if (typeof d.status === 'string') {
            setLogs((l) => [...l, { host, text: d.status as string, kind: 'status' }]);
          } else if (typeof d.error === 'string') {
            setLogs((l) => [...l, { host, text: d.error as string, kind: 'error' }]);
          }
        },
        onError: (e) => {
          message.error(e.message);
          setLogs((l) => [...l, { host: '', text: e.message, kind: 'error' }]);
          setBuilding(false);
        },
        onDone: () => setBuilding(false),
      },
    );
  }, [context, mode, dockerfile, tag, dockerfileName, targetHosts, nocache, pull, message, historyQuery]);

  const stopBuild = () => {
    cancelRef.current?.();
    cancelRef.current = null;
    setBuilding(false);
    message.info('已断开构建日志流（构建可能仍在目标集群上继续）');
  };

  const historyColumns = [
    {
      title: '时间',
      dataIndex: 'created_at',
      width: 170,
      render: (v: number) => formatTime(v),
    },
    { title: '集群', dataIndex: 'host_name', width: 130 },
    {
      title: '镜像标签',
      dataIndex: 'tag',
      render: (v: string) => <span className="dp-mono">{v}</span>,
    },
    {
      title: '状态',
      dataIndex: 'status',
      width: 90,
      render: (v: string) =>
        v === 'success' ? <Tag color="green">成功</Tag> : <Tag color="red">失败</Tag>,
    },
    {
      title: '镜像 ID',
      dataIndex: 'image_id',
      render: (v: string | null) =>
        v ? <span className="dp-mono">{v.replace('sha256:', '').slice(0, 12)}</span> : '-',
    },
    { title: '操作人', dataIndex: 'username', width: 110 },
    {
      title: '耗时',
      dataIndex: 'duration_ms',
      width: 90,
      render: (v: number) => (v > 0 ? `${(v / 1000).toFixed(1)}s` : '-'),
    },
  ];

  const histRows = historyQuery.data?.items ?? [];

  return (
    <Space direction="vertical" size={isMobile ? 12 : 16} style={{ width: '100%' }}>
      <Card size="small" title="构建镜像">
        <Tabs
          activeKey={mode}
          onChange={(k) => {
            setMode(k as 'files' | 'archive' | 'dockerfile');
            setFileList([]);
            setContext(null);
          }}
          items={[
            {
              key: 'dockerfile',
              label: '仅 Dockerfile 内容',
              children: (
                <Alert
                  type="info"
                  showIcon
                  message="不需要上传任何文件"
                  description="只填下面的 Dockerfile 内容即可构建。适合「在现有镜像上微调一行」的场景；端到端流程与上传上下文完全一致。"
                />
              ),
            },
            {
              key: 'files',
              label: '逐个上传文件',
              children: (
                <Space direction="vertical" size={12} style={{ width: '100%' }}>
                  <Upload.Dragger
                    multiple
                    beforeUpload={() => false}
                    fileList={fileList}
                    onChange={({ fileList: fl }) => setFileList(fl)}
                    disabled={building}
                  >
                    <p className="ant-upload-drag-icon">
                      <InboxOutlined />
                    </p>
                    <p className="ant-upload-text">点击或拖拽文件到这里</p>
                    <p className="ant-upload-hint">
                      可以把整个源码目录拖进来。Dockerfile 用下面的编辑器内容，不需要在这里重复上传。
                    </p>
                  </Upload.Dragger>
                  {fileList.length > 0 && (
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      已选 {fileList.length} 个文件：
                      {fileList
                        .map((f) => f.name)
                        .slice(0, 8)
                        .join('、')}
                      {fileList.length > 8 ? ' …' : ''}
                    </Text>
                  )}
                </Space>
              ),
            },
            {
              key: 'archive',
              label: '上传压缩包',
              children: (
                <Space direction="vertical" size={12} style={{ width: '100%' }}>
                  <Upload.Dragger
                    maxCount={1}
                    beforeUpload={() => false}
                    fileList={fileList}
                    onChange={({ fileList: fl }) => setFileList(fl.slice(-1))}
                    accept=".zip,.tar,.tar.gz,.tgz"
                    disabled={building}
                  >
                    <p className="ant-upload-drag-icon">
                      <InboxOutlined />
                    </p>
                    <p className="ant-upload-text">选择 .zip / .tar / .tar.gz</p>
                    <p className="ant-upload-hint">
                      压缩包内必须包含 Dockerfile。上限 64MB，服务端会解包成构建上下文。
                    </p>
                  </Upload.Dragger>
                </Space>
              ),
            },
          ]}
        />

        <Divider style={{ margin: '14px 0' }} />

        <Row gutter={[16, 12]}>
          <Col xs={24} md={12}>
            <Text type="secondary" style={{ fontSize: 12 }}>
              Dockerfile 文件路径（上下文内）
            </Text>
            <Input
              value={dockerfileName}
              onChange={(e) => setDockerfileName(e.target.value)}
              placeholder="Dockerfile"
              className="dp-mono"
              disabled={building}
            />
          </Col>
          <Col xs={24} md={12}>
            <Text type="secondary" style={{ fontSize: 12 }}>
              镜像标签
            </Text>
            <Input
              value={tag}
              onChange={(e) => setTag(e.target.value)}
              placeholder="myapp:1.0"
              className="dp-mono"
              disabled={building}
            />
          </Col>

          {mode !== 'archive' && (
            <Col span={24}>
              <Text type="secondary" style={{ fontSize: 12 }}>
                Dockerfile 内容（可直接编辑）
              </Text>
              <Input.TextArea
                value={dockerfile}
                onChange={(e) => setDockerfile(e.target.value)}
                autoSize={{ minRows: 8, maxRows: 20 }}
                className="dp-mono"
                disabled={building}
                spellCheck={false}
              />
            </Col>
          )}

          <Col xs={24} md={12}>
            <Text type="secondary" style={{ fontSize: 12 }}>
              目标集群（可多选，各自独立构建）
            </Text>
            <Select
              mode="multiple"
              style={{ width: '100%' }}
              value={targetHosts}
              onChange={setTargetHosts}
              options={hostOptions}
              placeholder="选择集群"
              disabled={building}
            />
          </Col>
          <Col xs={24} md={12}>
            <Space size={16} wrap style={{ marginTop: 20 }}>
              <span>
                <Switch checked={nocache} onChange={setNocache} disabled={building} size="small" />{' '}
                <Text style={{ fontSize: 12 }}>不使用缓存</Text>
              </span>
              <span>
                <Switch checked={pull} onChange={setPull} disabled={building} size="small" />{' '}
                <Text style={{ fontSize: 12 }}>总是拉取基础镜像</Text>
              </span>
            </Space>
          </Col>
        </Row>

        <Divider style={{ margin: '14px 0' }} />

        <Space size={8} wrap>
          <Button
            icon={<CloudUploadOutlined />}
            onClick={() => void doUpload()}
            loading={uploading}
            disabled={building || (mode === 'archive' ? fileList.length === 0 : false)}
            style={{ display: mode === 'dockerfile' ? 'none' : undefined }}
          >
            上传上下文
          </Button>
          <Button
            type="primary"
            icon={<PlayCircleOutlined />}
            onClick={startBuild}
            loading={building || uploading}
            disabled={!canOperate || (!context && mode !== 'dockerfile')}
          >
            开始构建
          </Button>
          {building && <Button onClick={stopBuild}>停止查看</Button>}
          {context && (
            <Tooltip title={`上下文有效期 ${Math.round(context.ttl_seconds / 60)} 分钟`}>
              <Tag color="blue" closable onClose={() => setContext(null)}>
                上下文就绪：{context.files.length} 个文件 · {formatBytes(context.bytes)}
              </Tag>
            </Tooltip>
          )}
        </Space>

        {context && (
          <Paragraph type="secondary" style={{ fontSize: 12, marginTop: 10, marginBottom: 0 }}>
            上下文文件：
            <span className="dp-mono dp-wrap">{context.files.join('、')}</span>
          </Paragraph>
        )}

        {!canOperate && (
          <Alert
            type="info"
            showIcon
            style={{ marginTop: 12 }}
            message="当前账号没有构建权限（需要运维或管理员）"
          />
        )}
      </Card>

      {(logs.length > 0 || summary) && (
        <Card
          size="small"
          title={
            <Space size={8}>
              <CodeOutlined />
              构建输出
              {summary && (
                <Tag color={summary.failed > 0 ? 'orange' : 'green'}>
                  {summary.success}/{summary.total} 成功
                </Tag>
              )}
            </Space>
          }
        >
          {summary && isMobile && (
            <Space direction="vertical" size={8} style={{ width: '100%', marginBottom: 12 }}>
              {summary.results.map((r) => (
                <Card key={String(r.host_id ?? r.host)} size="small" styles={{ body: { padding: 10 } }}>
                  <Space direction="vertical" size={4} style={{ width: '100%' }}>
                    <Space size={6} wrap style={{ width: '100%', justifyContent: 'space-between' }}>
                      <Text strong>{r.host}</Text>
                      {r.ok ? <Tag color="green">成功</Tag> : <Tag color="red">失败</Tag>}
                    </Space>
                    {r.image_id && (
                      <MobileField label="镜像" mono>
                        {r.image_id}
                      </MobileField>
                    )}
                    {r.message && (
                      <MobileField label="信息">
                        <Text type="danger" style={{ fontSize: 12 }}>
                          {r.message}
                        </Text>
                      </MobileField>
                    )}
                  </Space>
                </Card>
              ))}
            </Space>
          )}
          {summary && !isMobile && (
            <Table<BuildHostResult>
              size="small"
              rowKey={(r) => String(r.host_id ?? r.host)}
              pagination={false}
              style={{ marginBottom: 12 }}
              dataSource={summary.results}
              columns={[
                { title: '集群', dataIndex: 'host' },
                {
                  title: '结果',
                  dataIndex: 'ok',
                  width: 90,
                  render: (ok: boolean) =>
                    ok ? <Tag color="green">成功</Tag> : <Tag color="red">失败</Tag>,
                },
                {
                  title: '镜像',
                  dataIndex: 'image_id',
                  render: (v: string | null) =>
                    v ? <span className="dp-mono">{v}</span> : <Text type="danger">-</Text>,
                },
                {
                  title: '信息',
                  dataIndex: 'message',
                  render: (v: string | null) =>
                    v ? <Text type="danger" style={{ fontSize: 12 }}>{v}</Text> : '-',
                },
              ]}
            />
          )}
          <pre
            className="dp-mono"
            style={{
              margin: 0,
              padding: 10,
              maxHeight: 380,
              overflow: 'auto',
              borderRadius: 6,
              background: 'rgba(127,127,127,0.08)',
              fontSize: 12,
              lineHeight: 1.55,
            }}
          >
            {logs.map((l, i) => (
              <div
                key={i}
                style={{
                  color:
                    l.kind === 'error'
                      ? '#ff4d4f'
                      : l.kind === 'meta'
                        ? '#52c41a'
                        : undefined,
                }}
              >
                {l.host ? <span style={{ opacity: 0.6 }}>[{l.host}] </span> : null}
                {l.text}
              </div>
            ))}
          </pre>
        </Card>
      )}

      <Card
        size="small"
        title={
          <Space size={8}>
            <HistoryOutlined />
            构建历史
          </Space>
        }
        extra={
          <Button
            size="small"
            type="text"
            icon={<ReloadOutlined />}
            onClick={() => void historyQuery.refetch()}
          >
            刷新
          </Button>
        }
      >
        {isCompact ? (
          <Space direction="vertical" size={8} style={{ width: '100%' }}>
            {histRows.length === 0 && <Empty description="还没有构建记录" />}
            {histRows.map((h: BuildHistoryItem) => (
              <Card key={h.id} size="small" styles={{ body: { padding: 10 } }}>
                <Space size={6} wrap>
                  <span className="dp-mono">{h.tag}</span>
                  {h.status === 'success' ? (
                    <Tag color="green">成功</Tag>
                  ) : (
                    <Tag color="red">失败</Tag>
                  )}
                  <Tag>{h.host_name}</Tag>
                </Space>
                <div>
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    {formatTime(h.created_at)} · {h.username}
                    {h.image_id ? ` · ${h.image_id.slice(7, 19)}` : ''}
                  </Text>
                </div>
                {h.message && (
                  <Text type="danger" style={{ fontSize: 12 }}>
                    {h.message}
                  </Text>
                )}
              </Card>
            ))}
          </Space>
        ) : (
          <Table<BuildHistoryItem>
            size="small"
            rowKey="id"
            loading={historyQuery.isLoading}
            dataSource={histRows}
            pagination={{ pageSize: 10, size: 'small' }}
            scroll={{ x: 'max-content' }}
            expandable={{
              expandedRowRender: (r) => (
                <Descriptions size="small" column={1} bordered>
                  <Descriptions.Item label="Dockerfile">
                    <span className="dp-mono">{r.dockerfile}</span>
                  </Descriptions.Item>
                  <Descriptions.Item label="上下文文件">
                    <span className="dp-mono dp-wrap">{r.context_files.join('、')}</span>
                  </Descriptions.Item>
                  {r.message && (
                    <Descriptions.Item label="错误">
                      <Text type="danger">{r.message}</Text>
                    </Descriptions.Item>
                  )}
                  {r.detail && (
                    <Descriptions.Item label="日志">
                      <pre
                        className="dp-mono"
                        style={{ maxHeight: 240, overflow: 'auto', margin: 0, fontSize: 11 }}
                      >
                        {r.detail}
                      </pre>
                    </Descriptions.Item>
                  )}
                </Descriptions>
              ),
            }}
            columns={historyColumns}
          />
        )}
      </Card>
    </Space>
  );
}
