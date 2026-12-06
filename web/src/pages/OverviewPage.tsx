import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  Alert,
  Card,
  Col,
  Empty,
  Progress,
  Row,
  Skeleton,
  Space,
  Table,
  Tag,
  Typography,
} from 'antd';
import type { ColumnsType } from 'antd/es/table';
import {
  CheckCircleOutlined,
  CloseCircleOutlined,
  ContainerOutlined,
  PauseCircleOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import { Link } from 'react-router-dom';
import { useHost } from '../contexts/HostContext';
import { overviewApi } from '../api/endpoints';
import { useBreakpoint } from '../hooks/useBreakpoint';
import MiniChart, { type Series } from '../components/MiniChart';
import { formatBytes, formatPercent, formatTime, stateColor, stateLabel } from '../utils/format';
import type { Overview } from '../api/types';

const { Text, Title } = Typography;

function StatCard({
  title,
  value,
  icon,
  color,
  suffix,
  loading,
}: {
  title: string;
  value: React.ReactNode;
  icon: React.ReactNode;
  color: string;
  suffix?: React.ReactNode;
  loading?: boolean;
}) {
  return (
    <Card size="small" className="dp-stat-card" styles={{ body: { padding: 16 } }}>
      <Skeleton loading={!!loading} active paragraph={{ rows: 1 }}>
        <Space direction="vertical" size={4} style={{ width: '100%' }}>
          <Space size={6} style={{ color }}>
            {icon}
            <Text type="secondary" style={{ fontSize: 12 }}>
              {title}
            </Text>
          </Space>
          <div className="dp-stat-value" style={{ color }}>
            {value}
          </div>
          {suffix && <div style={{ fontSize: 12, color: 'var(--dp-text-secondary)' }}>{suffix}</div>}
        </Space>
      </Skeleton>
    </Card>
  );
}

export default function OverviewPage() {
  const { hostId, host } = useHost();
  const { isMobile, isCompact } = useBreakpoint();

  const overviewQuery = useQuery({
    queryKey: ['overview', hostId],
    queryFn: () => overviewApi.get(hostId),
    enabled: hostId !== undefined,
    refetchInterval: 15_000,
  });

  const trendQuery = useQuery({
    queryKey: ['trend', hostId, 1],
    queryFn: () => overviewApi.trend(hostId, 1),
    enabled: hostId !== undefined,
    refetchInterval: 60_000,
  });

  const data: Overview | undefined = overviewQuery.data;

  const cpuSeries: Series[] = useMemo(() => {
    const pts = trendQuery.data ?? [];
    return [
      {
        name: 'CPU',
        color: '#1677ff',
        points: pts.map((p) => p.cpu),
        area: true,
      },
    ];
  }, [trendQuery.data]);

  const memSeries: Series[] = useMemo(() => {
    const pts = trendQuery.data ?? [];
    return [
      {
        name: '内存',
        color: '#52c41a',
        points: pts.map((p) => p.mem),
        area: true,
      },
    ];
  }, [trendQuery.data]);

  const netSeries: Series[] = useMemo(() => {
    const pts = trendQuery.data ?? [];
    return [
      { name: '入站', color: '#1677ff', points: pts.map((p) => p.rx / 1024), area: true },
      { name: '出站', color: '#fa8c16', points: pts.map((p) => p.tx / 1024) },
    ];
  }, [trendQuery.data]);

  /** 排行表列定义（显式声明列类型，避免 record 被推断为窄化后的对象） */
  const topColumns: ColumnsType<Overview['top'][number]> = [
    {
      title: '容器',
      dataIndex: 'name',
      render: (_: unknown, row) => (
        <Space size={6}>
          <Tag color={stateColor(row.state)} style={{ marginInlineEnd: 0 }}>
            {stateLabel(row.state)}
          </Tag>
          <Link to={`/containers/${row.id}`}>
            {(row.name ?? '').replace(/^\//, '') || row.id.slice(0, 12)}
          </Link>
        </Space>
      ),
    },
    {
      title: 'CPU',
      dataIndex: 'cpu',
      width: 150,
      render: (v: number) => <Progress percent={Number(v.toFixed(1))} size="small" strokeColor="#1677ff" />,
    },
    {
      title: '内存',
      dataIndex: 'mem',
      width: 150,
      render: (v: number, row) => (
        <Space direction="vertical" size={0} style={{ width: '100%' }}>
          <Progress percent={Number(v.toFixed(1))} size="small" strokeColor="#52c41a" />
          <Text type="secondary" style={{ fontSize: 11 }}>
            {formatBytes(row.mem_usage)} / {formatBytes(row.mem_limit)}
          </Text>
        </Space>
      ),
    },
  ];

  const trendLabels = useMemo(
    () => (trendQuery.data ?? []).map((p) => formatTime(p.ts, 'HH:mm')),
    [trendQuery.data],
  );

  if (overviewQuery.isError) {
    return (
      <Alert
        type="error"
        showIcon
        message="无法获取概览数据"
        description={(overviewQuery.error as Error)?.message}
        action={
          <a onClick={() => overviewQuery.refetch()} role="button">
            重试
          </a>
        }
      />
    );
  }

  const loading = overviewQuery.isLoading;

  return (
    <Space direction="vertical" size={isMobile ? 12 : 16} style={{ width: '100%' }}>
      <div>
        <Title level={isMobile ? 5 : 4} style={{ margin: 0 }}>
          {data?.host.name ?? host?.name ?? '概览'}
          {data && (
            <Tag
              color={data.host.online ? 'success' : 'error'}
              style={{ marginInlineStart: 10, verticalAlign: 'middle' }}
            >
              {data.host.online ? '在线' : '离线'}
            </Tag>
          )}
        </Title>
        <Text type="secondary" style={{ fontSize: 12 }}>
          {data
            ? `${data.host.operating_system ?? '-'} · ${data.host.architecture ?? '-'} · Docker ${
                data.host.server_version ?? '-'
              } · 更新于 ${formatTime(data.generated_at, 'HH:mm:ss')}`
            : '—'}
        </Text>
      </div>

      <Row gutter={[12, 12]}>
        <Col xs={12} sm={12} md={6}>
          <StatCard
            title="CPU 使用率"
            value={formatPercent(data?.resources.cpu_percent)}
            icon={<ThunderboltOutlined />}
            color="#1677ff"
            suffix={`${data?.host.cpus ?? '-'} 核`}
            loading={loading}
          />
        </Col>
        <Col xs={12} sm={12} md={6}>
          <StatCard
            title="内存占用"
            value={formatPercent(data?.resources.mem_percent)}
            icon={<ContainerOutlined />}
            color="#52c41a"
            suffix={`${formatBytes(data?.resources.mem_usage)} / ${formatBytes(data?.host.mem_total)}`}
            loading={loading}
          />
        </Col>
        <Col xs={12} sm={12} md={6}>
          <StatCard
            title="运行中容器"
            value={data?.containers.running ?? '-'}
            icon={<CheckCircleOutlined />}
            color="#52c41a"
            suffix={`共 ${data?.containers.total ?? '-'} 个`}
            loading={loading}
          />
        </Col>
        <Col xs={12} sm={12} md={6}>
          <StatCard
            title="已停止容器"
            value={data?.containers.stopped ?? '-'}
            icon={<CloseCircleOutlined />}
            color="#ff4d4f"
            suffix={`暂停 ${data?.containers.paused ?? 0} · 镜像 ${data?.images ?? 0}`}
            loading={loading}
          />
        </Col>
      </Row>

      <Row gutter={[12, 12]}>
        <Col xs={24} lg={8}>
          <Card title="CPU 趋势" size="small" extra={<Text type="secondary" style={{ fontSize: 12 }}>近 1 小时</Text>}>
            <MiniChart series={cpuSeries} percent max={100} height={isMobile ? 130 : 150} labels={trendLabels} />
          </Card>
        </Col>
        <Col xs={24} lg={8}>
          <Card title="内存趋势" size="small" extra={<Text type="secondary" style={{ fontSize: 12 }}>近 1 小时</Text>}>
            <MiniChart series={memSeries} percent max={100} height={isMobile ? 130 : 150} labels={trendLabels} />
          </Card>
        </Col>
        <Col xs={24} lg={8}>
          <Card title="网络流量" size="small" extra={<Text type="secondary" style={{ fontSize: 12 }}>KB</Text>}>
            <MiniChart series={netSeries} height={isMobile ? 130 : 150} labels={trendLabels} />
          </Card>
        </Col>
      </Row>

      <Row gutter={[12, 12]}>
        <Col xs={24} lg={16}>
          <Card
            title="资源占用排行"
            size="small"
            extra={
              <Link to="/containers" style={{ fontSize: 12 }}>
                查看全部
              </Link>
            }
          >
            {data && data.top.length > 0 ? (
              isCompact ? (
                <Space direction="vertical" size={10} style={{ width: '100%' }}>
                  {data.top.map((row) => (
                    <div key={row.id}>
                      <Space size={6} style={{ width: '100%', justifyContent: 'space-between' }} wrap>
                        <Space size={6}>
                          <Tag color={stateColor(row.state)} style={{ marginInlineEnd: 0 }}>
                            {stateLabel(row.state)}
                          </Tag>
                          <Link to={`/containers/${row.id}`}>
                            {(row.name ?? '').replace(/^\//, '') || row.id.slice(0, 12)}
                          </Link>
                        </Space>
                        <Text type="secondary" style={{ fontSize: 11 }}>
                          {formatBytes(row.mem_usage)} / {formatBytes(row.mem_limit)}
                        </Text>
                      </Space>
                      <Space direction="vertical" size={2} style={{ width: '100%', marginTop: 6 }}>
                        <Space size={6} style={{ width: '100%' }}>
                          <Text type="secondary" style={{ fontSize: 11, width: 28 }}>
                            CPU
                          </Text>
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <Progress percent={Number(row.cpu.toFixed(1))} size="small" strokeColor="#1677ff" />
                          </div>
                        </Space>
                        <Space size={6} style={{ width: '100%' }}>
                          <Text type="secondary" style={{ fontSize: 11, width: 28 }}>
                            内存
                          </Text>
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <Progress percent={Number(row.mem.toFixed(1))} size="small" strokeColor="#52c41a" />
                          </div>
                        </Space>
                      </Space>
                    </div>
                  ))}
                </Space>
              ) : (
              <Table
                size="small"
                rowKey="id"
                pagination={false}
                dataSource={data.top}
                scroll={{ x: 'max-content' }}
                columns={topColumns}
              />
              )
            ) : (
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description={loading ? '加载中…' : '暂无运行中的容器'}
              />
            )}
          </Card>
        </Col>

        <Col xs={24} lg={8}>
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            <Card title="主机概况" size="small">
              <Space direction="vertical" size={10} style={{ width: '100%' }}>
                <div>
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    引擎版本
                  </Text>
                  <div className="dp-mono">{data?.host.server_version ?? '-'}</div>
                </div>
                <div>
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    存储驱动
                  </Text>
                  <div className="dp-mono">{data?.host.driver ?? '-'}</div>
                </div>
                <div>
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    镜像数量
                  </Text>
                  <div className="dp-mono">{data?.images ?? '-'}</div>
                </div>
                <div>
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    暂停容器
                  </Text>
                  <div className="dp-mono">
                    <PauseCircleOutlined /> {data?.containers.paused ?? 0}
                  </div>
                </div>
              </Space>
            </Card>

            <Card title="网络吞吐" size="small">
              <Row gutter={8}>
                <Col span={12}>
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    累计入站
                  </Text>
                  <div style={{ fontSize: 15, fontWeight: 600 }}>
                    {formatBytes(data?.resources.net_rx)}
                  </div>
                </Col>
                <Col span={12}>
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    累计出站
                  </Text>
                  <div style={{ fontSize: 15, fontWeight: 600 }}>
                    {formatBytes(data?.resources.net_tx)}
                  </div>
                </Col>
              </Row>
            </Card>
          </Space>
        </Col>
      </Row>
    </Space>
  );
}
