import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useParams } from 'react-router-dom';
import {
  Alert,
  App as AntApp,
  Button,
  Card,
  Col,
  Empty,
  Modal,
  Row,
  Segmented,
  Space,
  Spin,
  Table,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import {
  ArrowLeftOutlined,
  CopyOutlined,
  DownOutlined,
  FileTextOutlined,
  HistoryOutlined,
  RightOutlined,
} from '@ant-design/icons';
import { imageApi } from '../api/endpoints';
import { useHost } from '../contexts/HostContext';
import { useBreakpoint } from '../hooks/useBreakpoint';
import { KeyValue } from '../components/InfoBlocks';
import { formatBytes, formatTime, fromNow, shortId } from '../utils/format';
import type { ImageDetail, ImageLayer } from '../api/types';

const { Text, Title } = Typography;

/**
 * 把 Docker 保存的 `CreatedBy` 原文转成可读的构建指令。
 *
 * Docker 不会保存 Dockerfile 原文，只保存实际执行的 shell 片段：
 * - `/bin/sh -c #(nop)  CMD [...]`       → 空操作指令（CMD/ENV/EXPOSE…）
 * - `/bin/sh -c apt-get update && ...`   → RUN 的真实 shell 命令
 * - `|1 FOO=bar`                          → ENV 注入的伪层
 * 这里只做去前缀与分类，不猜测丢失语义。
 */
function describeLayer(createdBy: string): {
  kind: 'instruction' | 'run' | 'env' | 'base';
  text: string;
} {
  const raw = createdBy.trim();
  if (raw === '' || raw === '<missing>') return { kind: 'base', text: '基础层 / scratch' };

  if (raw.startsWith('|')) {
    // `|1 VAR=value`、`|2 ...` 这类是 Docker 记录的环境变量注入
    return { kind: 'env', text: raw.replace(/^\|\d+\s*/, '') };
  }
  const nop = '/bin/sh -c #(nop) ';
  if (raw.startsWith(nop)) {
    return { kind: 'instruction', text: raw.slice(nop.length).trim() };
  }
  const sh = '/bin/sh -c ';
  if (raw.startsWith(sh)) {
    return { kind: 'run', text: raw.slice(sh.length) };
  }
  return { kind: 'run', text: raw };
}

/** 从指令里挑出关键字（CMD/RUN/ENV…），用于表格的标签列。 */
function instructionKeyword(text: string): string | null {
  const m = /^([A-Z][A-Z0-9_]*)\b/.exec(text.trim());
  return m ? m[1] : null;
}

function LayerCommand({ layer }: { layer: ImageLayer }) {
  const [open, setOpen] = useState(false);
  const { kind, text } = describeLayer(layer.created_by);
  const keyword = kind === 'instruction' ? instructionKeyword(text) : null;

  // 短命令直接单行显示；超过 88 字符才折叠，避免表格里全是滚动条
  const isLong = text.length > 88 || text.includes('\n');

  if (kind === 'env') {
    return (
      <Space size={6} align="start">
        <Tag color="gold">ENV</Tag>
        <Text className="dp-mono" style={{ fontSize: 12 }}>
          {text}
        </Text>
      </Space>
    );
  }
  if (kind === 'base') {
    return <Text type="secondary" style={{ fontSize: 12 }}>{text}</Text>;
  }

  return (
    <Space direction="vertical" size={2} style={{ width: '100%' }}>
      <Space size={6} align="start" style={{ width: '100%' }}>
        {keyword && <Tag color={keyword === 'RUN' ? 'blue' : 'default'}>{keyword}</Tag>}
        <Text
          className="dp-mono"
          style={{
            fontSize: 12,
            whiteSpace: isLong && !open ? 'nowrap' : 'pre-wrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            maxWidth: '100%',
            display: 'block',
            wordBreak: 'break-all',
          }}
        >
          {isLong && !open ? `${text.slice(0, 88)}…` : text}
        </Text>
      </Space>
      {isLong && (
        <Button
          size="small"
          type="link"
          style={{ padding: 0, height: 20, fontSize: 12 }}
          icon={open ? <DownOutlined /> : <RightOutlined />}
          onClick={() => setOpen((v) => !v)}
        >
          {open ? '收起' : `展开完整命令（${text.length} 字符）`}
        </Button>
      )}
    </Space>
  );
}

export default function ImageDetailPage() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const { hostId } = useHost();
  const { isMobile } = useBreakpoint();

  const query = useQuery<ImageDetail>({
    queryKey: ['image', id, hostId],
    queryFn: () => imageApi.detail(id, hostId),
    enabled: !!id && hostId !== undefined,
  });

  const detail = query.data;
  const title = detail?.tags[0] ?? (detail ? shortId(detail.id) : id.slice(0, 12));

  const { message } = AntApp.useApp();
  const [dockerfileOpen, setDockerfileOpen] = useState(false);

  /**
   * Dockerfile 原文。
   *
   * Docker 的 inspect / image history 都**没有** Dockerfile 原文，
   * 所以来源只能是面板构建时写下的 build_history（`/images/dockerfile`）。
   * 因此这个按钮只对「经本面板构建过」的镜像有意义：未构建过的镜像
   * 按钮置灰并说明原因，而不是点了之后弹一个看不懂的错误。
   */
  const primaryTag = detail?.tags[0] ?? '';
  const dockerfileQuery = useQuery({
    queryKey: ['image-dockerfile', primaryTag, hostId],
    queryFn: () => imageApi.dockerfile(primaryTag, hostId),
    enabled: !!primaryTag,
    retry: false,
  });

  /**
   * Dockerfile 有两个来源，优先级从高到低：
   * 1. 面板构建时存下的原文（build_history.dockerfile_content）—— 只有经本面板
   *    构建的镜像才有，注释、空行、指令写法和原始文件完全一致；
   * 2. 由分层历史反解析出的等价 Dockerfile（detail.reconstructed）—— 任何镜像
   *    都可用，包括 docker pull 下来的外部镜像，但语义等价、注释会丢失。
   */
  const historyContent = dockerfileQuery.data?.found ? dockerfileQuery.data.content : undefined;
  const derived = detail?.reconstructed;
  const [dfSource, setDfSource] = useState<'history' | 'derived'>('history');
  // 没有构建记录时自动落到反解析结果，用户不用先切一次
  const activeSource: 'history' | 'derived' =
    dfSource === 'history' && !historyContent ? 'derived' : dfSource;
  const activeContent =
    activeSource === 'history' ? historyContent ?? '' : derived?.dockerfile ?? '';
  const dockerfileReady = activeContent.trim().length > 0;

  const copy = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      message.success('已复制');
    } catch {
      message.error('复制失败，请手动选中文本复制');
    }
  };

  const copyDockerfile = async () => {
    if (!activeContent.trim()) {
      message.warning('没有可复制的 Dockerfile');
      return;
    }
    await copy(activeContent);
  };

  const layers = detail?.layers ?? [];

  /** 层大小里含「共享层」，直接求和会和镜像总大小对不上，这里单独算差异。 */
  const sharedDelta = useMemo(() => {
    if (!detail) return 0;
    return detail.size - detail.history_size;
  }, [detail]);

  const columns = [
    {
      title: '#',
      key: 'index',
      width: 56,
      render: (_: unknown, __: ImageLayer, i: number) => (
        <Text type="secondary" className="dp-mono" style={{ fontSize: 12 }}>
          {layers.length - i}
        </Text>
      ),
    },
    {
      title: '执行的命令',
      key: 'command',
      render: (_: unknown, row: ImageLayer) => <LayerCommand layer={row} />,
    },
    {
      title: '时间',
      dataIndex: 'created',
      key: 'created',
      width: 170,
      className: 'dp-hide-mobile',
      render: (ts: number) => (
        <Space direction="vertical" size={0}>
          <Text style={{ fontSize: 12 }}>{formatTime(ts, 'YYYY-MM-DD HH:mm:ss')}</Text>
          <Text type="secondary" style={{ fontSize: 11 }}>
            {fromNow(ts)}
          </Text>
        </Space>
      ),
    },
    {
      title: '层大小',
      dataIndex: 'size',
      key: 'size',
      width: 100,
      align: 'right' as const,
      render: (v: number) =>
        v > 0 ? (
          <Text className="dp-mono" style={{ fontSize: 12 }}>
            {formatBytes(v)}
          </Text>
        ) : (
          <Text type="secondary" style={{ fontSize: 12 }}>
            0 B
          </Text>
        ),
    },
    {
      title: '层 ID',
      dataIndex: 'short_id',
      key: 'short_id',
      width: 120,
      className: 'dp-hide-mobile',
      render: (v: string, row: ImageLayer) =>
        row.id === '<missing>' ? (
          <Text type="secondary" style={{ fontSize: 11 }}>
            基础层
          </Text>
        ) : (
          <Tooltip title={row.id}>
            <Text type="secondary" className="dp-mono" style={{ fontSize: 11 }}>
              {v}
            </Text>
          </Tooltip>
        ),
    },
  ];

  return (
    <Space direction="vertical" size={isMobile ? 12 : 16} style={{ width: '100%' }}>
      <Space size={10} wrap>
        <Button icon={<ArrowLeftOutlined />} onClick={() => navigate('/images')}>
          返回
        </Button>
        <Title level={isMobile ? 5 : 4} style={{ margin: 0 }} className="dp-mono">
          {title}
        </Title>
        {detail?.tags.slice(1).map((t) => (
          <Tag key={t} className="dp-mono">
            {t}
          </Tag>
        ))}
        <Tooltip
          title={
            historyContent
              ? '查看构建该镜像时保存的 Dockerfile 原文'
              : '该镜像没有构建记录，将按分层历史反解析出等价 Dockerfile'
          }
        >
          <Button
            icon={<FileTextOutlined />}
            disabled={!dockerfileReady}
            loading={dockerfileQuery.isLoading}
            onClick={() => setDockerfileOpen(true)}
          >
            预览 Dockerfile
          </Button>
        </Tooltip>
        <Tooltip title={dockerfileReady ? '一键复制 Dockerfile 内容' : '暂时没有可复制的 Dockerfile'}>
          <Button
            icon={<CopyOutlined />}
            disabled={!dockerfileReady}
            loading={dockerfileQuery.isLoading}
            onClick={() => void copyDockerfile()}
          >
            复制 Dockerfile
          </Button>
        </Tooltip>
      </Space>

      <Spin spinning={query.isLoading}>
        {query.isError ? (
          <Card>
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={(query.error as Error)?.message ?? '镜像不存在'}
            />
          </Card>
        ) : (
          <Space direction="vertical" size={isMobile ? 12 : 16} style={{ width: '100%' }}>
            <Card size="small" title="概要">
              <Row gutter={[16, 4]}>
                <Col xs={24} md={12}>
                  <KeyValue label="镜像 ID" value={<span className="dp-mono">{detail?.id ?? '-'}</span>} />
                  <KeyValue
                    label="短 ID"
                    value={
                      <Space size={6}>
                        <span className="dp-mono">{detail?.short_id || shortId(detail?.id ?? '')}</span>
                        <Tooltip title="复制完整 ID">
                          <Button
                            size="small"
                            type="text"
                            icon={<CopyOutlined />}
                            onClick={() => copy(detail?.id ?? '')}
                          />
                        </Tooltip>
                      </Space>
                    }
                  />
                  <KeyValue
                    label="Digest"
                    value={
                      detail?.digests_digest ? (
                        <span className="dp-mono dp-wrap" style={{ fontSize: 11 }}>
                          {detail.digests_digest}
                        </span>
                      ) : (
                        '-'
                      )
                    }
                  />
                  <KeyValue
                    label="架构"
                    value={
                      <Space size={6}>
                        <Tag>{detail?.os ?? '-'}</Tag>
                        <Tag>{detail?.architecture ?? '-'}</Tag>
                      </Space>
                    }
                  />
                  <KeyValue
                    label="创建时间"
                    value={detail?.created ? `${formatTime(detail.created)}（${fromNow(detail.created)}）` : '-'}
                  />
                  <KeyValue label="作者" value={detail?.author || '-'} />
                </Col>
                <Col xs={24} md={12}>
                  <KeyValue label="大小" value={formatBytes(detail?.size ?? 0)} />
                  <KeyValue
                    label="层合计"
                    value={
                      <Space size={6} wrap>
                        <Text>{formatBytes(detail?.history_size ?? 0)}</Text>
                        {sharedDelta !== 0 && (
                          <Text type="secondary" style={{ fontSize: 12 }}>
                            （与总大小相差 {formatBytes(Math.abs(sharedDelta))}，属共享/元数据差异）
                          </Text>
                        )}
                      </Space>
                    }
                  />
                  <KeyValue label="Docker 版本" value={detail?.docker_version || '-'} />
                  <KeyValue
                    label="Entrypoint"
                    value={<span className="dp-mono">{detail?.entrypoint?.join(' ') || '-'}</span>}
                  />
                  <KeyValue label="Cmd" value={<span className="dp-mono">{detail?.cmd?.join(' ') || '-'}</span>} />
                  <KeyValue label="工作目录" value={<span className="dp-mono">{detail?.working_dir || '/'}</span>} />
                  <KeyValue
                    label="暴露端口"
                    value={
                      detail?.exposed_ports?.length ? (
                        <Space size={4} wrap>
                          {detail.exposed_ports.map((p) => (
                            <Tag key={p} className="dp-mono">
                              {p}
                            </Tag>
                          ))}
                        </Space>
                      ) : (
                        '-'
                      )
                    }
                  />
                </Col>
              </Row>
            </Card>

            <Card
              size="small"
              title={`构建历史 · ${layers.length} 层`}
              extra={
                <Text type="secondary" style={{ fontSize: 12 }}>
                  按 Docker 记录顺序，由上到下为新的层
                </Text>
              }
              styles={{ body: { padding: layers.length ? 0 : 16 } }}
            >
              {layers.length === 0 ? (
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="该镜像没有可读的构建历史" />
              ) : (
                <Table
                  size="small"
                  rowKey={(row, i) => `${row.id}-${i ?? 0}`}
                  dataSource={layers}
                  pagination={false}
                  columns={columns}
                  scroll={{ x: isMobile ? 520 : 900 }}
                />
              )}
            </Card>

            {(detail?.env?.length || Object.keys(detail?.labels ?? {}).length > 0) && (
              <Row gutter={[isMobile ? 0 : 16, isMobile ? 12 : 16]}>
                {detail?.env?.length ? (
                  <Col xs={24} md={12}>
                    <Card size="small" title={`环境变量 · ${detail.env.length}`}>
                      <Space direction="vertical" size={2} style={{ width: '100%' }}>
                        {detail.env.map((e) => {
                          const [k, ...rest] = e.split('=');
                          return (
                            <div key={e} style={{ display: 'flex', gap: 8, fontSize: 12 }}>
                              {/* 键名可能是 org.opencontainers.image.* 这种长串，
                                  固定宽度会把值挤出容器（窄屏横向溢出），所以让两栏都能换行收缩 */}
                              <Text
                                type="secondary"
                                className="dp-mono dp-wrap"
                                style={{ flex: '0 1 42%', minWidth: 0, wordBreak: 'break-all' }}
                              >
                                {k}
                              </Text>
                              <span
                                className="dp-mono dp-wrap"
                                style={{ flex: '1 1 0', minWidth: 0, wordBreak: 'break-all' }}
                              >
                                {rest.join('=')}
                              </span>
                            </div>
                          );
                        })}
                      </Space>
                    </Card>
                  </Col>
                ) : null}
                {Object.keys(detail?.labels ?? {}).length > 0 ? (
                  <Col xs={24} md={12}>
                    <Card size="small" title={`标签 · ${Object.keys(detail?.labels ?? {}).length}`}>
                      <Space direction="vertical" size={2} style={{ width: '100%' }}>
                        {Object.entries(detail?.labels ?? {}).map(([k, v]) => (
                          <div key={k} style={{ display: 'flex', gap: 8, fontSize: 12 }}>
                            {/* 同上：标签键可达 33 字符，固定 120px 会让窄屏溢出 */}
                            <Text
                              type="secondary"
                              className="dp-mono dp-wrap"
                              style={{ flex: '0 1 42%', minWidth: 0, wordBreak: 'break-all' }}
                            >
                              {k}
                            </Text>
                            <span
                              className="dp-mono dp-wrap"
                              style={{ flex: '1 1 0', minWidth: 0, wordBreak: 'break-all' }}
                            >
                              {v}
                            </span>
                          </div>
                        ))}
                      </Space>
                    </Card>
                  </Col>
                ) : null}
              </Row>
            )}
          </Space>
        )}
      </Spin>

      <Modal
        open={dockerfileOpen}
        title={
          <Space size={8}>
            <FileTextOutlined />
            Dockerfile
            <Text type="secondary" className="dp-mono" style={{ fontSize: 12 }}>
              {primaryTag}
            </Text>
          </Space>
        }
        onCancel={() => setDockerfileOpen(false)}
        width="min(900px, 94vw)"
        footer={
          <Space>
            <Button onClick={() => setDockerfileOpen(false)}>关闭</Button>
            <Button
              type="primary"
              icon={<CopyOutlined />}
              onClick={() => void copyDockerfile()}
            >
              复制内容
            </Button>
          </Space>
        }
      >
        <Space direction="vertical" size={10} style={{ width: '100%' }}>
          {historyContent && derived && (
            <Segmented
              value={activeSource}
              onChange={(v) => setDfSource(v as 'history' | 'derived')}
              options={[
                {
                  value: 'history',
                  label: (
                    <Space size={4}>
                      <FileTextOutlined />
                      构建原文
                    </Space>
                  ),
                },
                {
                  value: 'derived',
                  label: (
                    <Space size={4}>
                      <HistoryOutlined />
                      反解析（{detail?.layers.length ?? 0} 层）
                    </Space>
                  ),
                },
              ]}
            />
          )}

          {activeSource === 'history' ? (
            <Text type="secondary" style={{ fontSize: 12 }}>
              {dockerfileQuery.data?.created_at
                ? `来自 ${dockerfileQuery.data.host_name ?? '未知集群'} 于 ${formatTime(
                    dockerfileQuery.data.created_at,
                    'YYYY-MM-DD HH:mm:ss',
                  )} 的构建记录`
                : '面板构建该镜像时保存的 Dockerfile 原文'}
              {dockerfileQuery.data?.message ? `（那次构建失败：${dockerfileQuery.data.message}）` : ''}
            </Text>
          ) : (
            <Alert
              type={derived?.lossy ? 'warning' : 'info'}
              showIcon
              message="由分层历史反解析，语义等价、非原文"
              description={
                <ul style={{ margin: '4px 0 0', paddingLeft: 18, fontSize: 12 }}>
                  {(derived?.notes ?? []).map((n) => (
                    <li key={n}>{n}</li>
                  ))}
                </ul>
              }
            />
          )}

          <pre
            className="dp-mono"
            style={{
              margin: 0,
              padding: 12,
              borderRadius: 6,
              background: 'rgba(127,127,127,0.08)',
              fontSize: 12,
              lineHeight: 1.6,
              maxHeight: '60vh',
              overflow: 'auto',
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-all',
            }}
          >
            {activeContent}
          </pre>
        </Space>
      </Modal>
    </Space>
  );
}
