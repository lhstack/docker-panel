import { useQuery } from '@tanstack/react-query';
import { Alert, Card, Col, Row, Space, Table, Tag, Typography } from 'antd';
import { useHost } from '../contexts/HostContext';
import { systemApi } from '../api/endpoints';
import { useBreakpoint } from '../hooks/useBreakpoint';
import { DiskUsageCard, SystemInfoCard } from '../components/InfoBlocks';
import { DaemonConfigCard } from '../components/DaemonConfigCard';
import MiniChart, { type Series } from '../components/MiniChart';
import { overviewApi } from '../api/endpoints';
import { formatBytes, formatTime } from '../utils/format';

const { Text, Title } = Typography;

export default function SystemPage() {
  const { hostId, host } = useHost();
  const { isMobile } = useBreakpoint();

  const infoQuery = useQuery({
    queryKey: ['system-info', hostId],
    queryFn: () => systemApi.info(hostId),
    enabled: hostId !== undefined,
    refetchInterval: 30_000,
  });

  const dfQuery = useQuery({
    queryKey: ['system-df', hostId],
    queryFn: () => systemApi.df(hostId),
    enabled: hostId !== undefined,
    refetchInterval: 60_000,
  });

  const trendQuery = useQuery({
    queryKey: ['trend', hostId, 6],
    queryFn: () => overviewApi.trend(hostId, 6),
    enabled: hostId !== undefined,
    refetchInterval: 120_000,
  });

  const trend = trendQuery.data ?? [];
  const labels = trend.map((p) => formatTime(p.ts, 'HH:mm'));

  const cpuSeries: Series[] = [{ name: 'CPU', color: '#1677ff', points: trend.map((p) => p.cpu), area: true }];
  const memSeries: Series[] = [{ name: '内存', color: '#52c41a', points: trend.map((p) => p.mem), area: true }];

  return (
    <Space direction="vertical" size={isMobile ? 12 : 16} style={{ width: '100%' }}>
      <div>
        <Title level={isMobile ? 5 : 4} style={{ margin: 0 }}>
          系统 · {host?.name ?? '-'}
        </Title>
        <Text type="secondary" style={{ fontSize: 12 }}>
          {host?.address ?? '-'}
        </Text>
      </div>

      {infoQuery.isError && (
        <Alert type="error" showIcon message="无法连接 Docker 引擎" description={(infoQuery.error as Error).message} />
      )}

      <Row gutter={[12, 12]}>
        <Col xs={24} lg={12}>
          {infoQuery.data ? (
            <SystemInfoCard info={infoQuery.data} />
          ) : (
            <Card loading size="small" style={{ height: 200 }} />
          )}
        </Col>
        <Col xs={24} lg={12}>
          {dfQuery.data ? <DiskUsageCard df={dfQuery.data} /> : <Card loading size="small" style={{ height: 200 }} />}
        </Col>
      </Row>

      <Row gutter={[12, 12]}>
        <Col xs={24} lg={12}>
          <Card size="small" title="CPU 趋势（近 6 小时）">
            <MiniChart series={cpuSeries} percent max={100} height={140} labels={labels} />
          </Card>
        </Col>
        <Col xs={24} lg={12}>
          <Card size="small" title="内存趋势（近 6 小时）">
            <MiniChart series={memSeries} percent max={100} height={140} labels={labels} />
          </Card>
        </Col>
      </Row>

      {infoQuery.data && (
        <Card size="small" title="容器与镜像概况">
          <Row gutter={[16, 12]}>
            {[
              { label: '容器总数', value: infoQuery.data.containers },
              { label: '运行中', value: infoQuery.data.containers_running, color: '#52c41a' },
              { label: '已暂停', value: infoQuery.data.containers_paused, color: '#faad14' },
              { label: '已停止', value: infoQuery.data.containers_stopped, color: '#ff4d4f' },
              { label: '镜像数量', value: infoQuery.data.images },
            ].map((it) => (
              <Col xs={12} sm={8} md={4} key={it.label}>
                <Text type="secondary" style={{ fontSize: 12 }}>
                  {it.label}
                </Text>
                <div style={{ fontSize: 20, fontWeight: 600, color: it.color }}>{it.value}</div>
              </Col>
            ))}
          </Row>
        </Card>
      )}

      {dfQuery.data && (
        <Card size="small" title="存储明细" styles={{ body: { padding: 0 } }}>
          <Table
            size="small"
            pagination={false}
            rowKey="name"
            dataSource={[
              { name: '镜像层', size: dfQuery.data.layers_size, note: `${dfQuery.data.images_count} 个镜像` },
              { name: '镜像总大小', size: dfQuery.data.images_size, note: '' },
              { name: '容器可写层', size: dfQuery.data.containers_size, note: '' },
              { name: '存储卷', size: dfQuery.data.volumes_size, note: '' },
              { name: '构建缓存', size: dfQuery.data.build_cache_size, note: '' },
            ]}
            columns={[
              { title: '类别', dataIndex: 'name' },
              {
                title: '占用',
                dataIndex: 'size',
                render: (v: number) => <span className="dp-mono">{formatBytes(v)}</span>,
              },
              {
                title: '备注',
                dataIndex: 'note',
                className: 'dp-hide-mobile',
                render: (v: string) => (v ? <Tag>{v}</Tag> : '-'),
              },
            ]}
          />
        </Card>
      )}

      {/* 守护进程参数：代理 / 日志 / 数据目录 / 镜像加速（生成 daemon.json） */}
      <DaemonConfigCard />
    </Space>
  );
}
