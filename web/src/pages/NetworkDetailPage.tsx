import { useQuery } from '@tanstack/react-query';
import { useNavigate, useParams } from 'react-router-dom';
import {
  Button,
  Card,
  Col,
  Descriptions,
  Empty,
  Row,
  Space,
  Spin,
  Table,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import { ArrowLeftOutlined, CopyOutlined, ReloadOutlined } from '@ant-design/icons';
import { networkApi } from '../api/endpoints';
import { useHost } from '../contexts/HostContext';
import { useBreakpoint } from '../hooks/useBreakpoint';
import { KeyValue } from '../components/InfoBlocks';
import type { Network, NetworkMember } from '../api/types';

const { Text, Title } = Typography;

export default function NetworkDetailPage() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const { hostId } = useHost();
  const { isMobile, isCompact } = useBreakpoint();

  const query = useQuery<Network>({
    queryKey: ['network', id, hostId],
    queryFn: () => networkApi.detail(id, hostId),
    enabled: !!id && hostId !== undefined,
  });

  const net = query.data;
  const copy = (v: string) => void navigator.clipboard?.writeText(v);

  const memberColumns = [
    {
      title: '容器名',
      dataIndex: 'name',
      key: 'name',
      width: 220,
      render: (v: string, row: NetworkMember) => (
        <Space direction="vertical" size={0}>
          <Text strong style={{ fontSize: 13 }} className="dp-mono">
            {v || row.container_id.slice(0, 12)}
          </Text>
          <Text type="secondary" className="dp-mono" style={{ fontSize: 11 }}>
            {row.container_id.slice(0, 12)}
          </Text>
        </Space>
      ),
    },
    {
      title: 'IPv4',
      dataIndex: 'ipv4',
      key: 'ipv4',
      width: 170,
      render: (v: string | null) =>
        v ? (
          <Text className="dp-mono" style={{ fontSize: 12 }}>
            {v}
          </Text>
        ) : (
          <Text type="secondary">-</Text>
        ),
    },
    {
      title: 'IPv6',
      dataIndex: 'ipv6',
      key: 'ipv6',
      width: 190,
      className: 'dp-hide-mobile',
      render: (v: string | null) =>
        v ? (
          <Text className="dp-mono" style={{ fontSize: 12 }}>
            {v}
          </Text>
        ) : (
          <Text type="secondary">-</Text>
        ),
    },
    {
      title: 'MAC',
      dataIndex: 'mac',
      key: 'mac',
      width: 150,
      className: 'dp-hide-mobile',
      render: (v: string | null) =>
        v ? (
          <Text className="dp-mono" style={{ fontSize: 12 }}>
            {v}
          </Text>
        ) : (
          <Text type="secondary">-</Text>
        ),
    },
  ];

  const kvRows = (data?: Record<string, string>) =>
    data && Object.keys(data).length > 0 ? (
      <Space direction="vertical" size={2} style={{ width: '100%' }}>
        {Object.entries(data).map(([k, v]) => (
          <div key={k} style={{ display: 'flex', gap: 8, fontSize: 12 }}>
            <Text type="secondary" className="dp-mono" style={{ minWidth: 200, flexShrink: 0 }}>
              {k}
            </Text>
            <span className="dp-mono dp-wrap" style={{ wordBreak: 'break-all' }}>
              {v}
            </span>
          </div>
        ))}
      </Space>
    ) : (
      <Text type="secondary">-</Text>
    );

  return (
    <Space direction="vertical" size={isMobile ? 12 : 16} style={{ width: '100%' }}>
      <Space size={10} wrap>
        <Button icon={<ArrowLeftOutlined />} onClick={() => navigate('/networks')}>
          返回
        </Button>
        <Title level={isMobile ? 5 : 4} style={{ margin: 0 }} className="dp-mono">
          {net?.name ?? id}
        </Title>
        {net?.driver && <Tag color="blue">{net.driver}</Tag>}
        {net?.internal && <Tag color="orange">内部网络</Tag>}
        {net?.attachable && <Tag color="green">可附加</Tag>}
        {net?.enable_ipv6 && <Tag color="purple">IPv6</Tag>}
        <Tooltip title="刷新">
          <Button
            size="small"
            type="text"
            icon={<ReloadOutlined spin={query.isFetching} />}
            onClick={() => query.refetch()}
          />
        </Tooltip>
      </Space>

      <Spin spinning={query.isLoading}>
        {query.isError ? (
          <Card>
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={(query.error as Error)?.message ?? '网络不存在'}
            />
          </Card>
        ) : (
          <Space direction="vertical" size={isMobile ? 12 : 16} style={{ width: '100%' }}>
            <Card size="small" title="基本信息">
              <Row gutter={[16, 4]}>
                <Col xs={24} md={12}>
                  <KeyValue
                    label="网络名称"
                    value={<span className="dp-mono">{net?.name ?? '-'}</span>}
                  />
                  <KeyValue
                    label="网络 ID"
                    value={
                      <Space size={6}>
                        <span className="dp-mono dp-wrap" style={{ fontSize: 12, wordBreak: 'break-all' }}>
                          {net?.id ?? '-'}
                        </span>
                        <Tooltip title="复制完整 ID">
                          <Button
                            size="small"
                            type="text"
                            icon={<CopyOutlined />}
                            onClick={() => copy(net?.id ?? '')}
                          />
                        </Tooltip>
                      </Space>
                    }
                  />
                  <KeyValue label="驱动" value={<Tag>{net?.driver ?? '-'}</Tag>} />
                  <KeyValue label="作用域" value={net?.scope || '-'} />
                  <KeyValue label="创建时间" value={net?.created ?? '-'} />
                </Col>
                <Col xs={24} md={12}>
                  <KeyValue
                    label="接入容器"
                    value={net?.containers ? `${net.containers} 个` : '无'}
                  />
                  <KeyValue
                    label="子网"
                    value={
                      net?.subnets?.length ? (
                        <Space direction="vertical" size={2}>
                          {net.subnets.map((s, i) => (
                            <Text key={`${s.subnet}-${i}`} className="dp-mono" style={{ fontSize: 12 }}>
                              {s.subnet ?? '-'}
                              {s.ip_range ? `（可用范围 ${s.ip_range}）` : ''}
                            </Text>
                          ))}
                        </Space>
                      ) : (
                        <Text type="secondary">{net?.subnet ?? '自动分配'}</Text>
                      )
                    }
                  />
                  <KeyValue
                    label="网关"
                    value={
                      net?.subnets?.length ? (
                        <Space direction="vertical" size={2}>
                          {net.subnets.map((s, i) => (
                            <Text key={`${s.gateway}-${i}`} className="dp-mono" style={{ fontSize: 12 }}>
                              {s.gateway ?? '-'}
                            </Text>
                          ))}
                        </Space>
                      ) : (
                        <Text type="secondary">{net?.gateway ?? '-'}</Text>
                      )
                    }
                  />
                  <KeyValue
                    label="属性"
                    value={
                      <Space size={4} wrap>
                        {net?.internal ? <Tag color="orange">内部</Tag> : <Tag>可出网</Tag>}
                        {net?.attachable && <Tag color="green">可附加</Tag>}
                        {net?.enable_ipv6 && <Tag color="purple">IPv6</Tag>}
                        {net?.ingress && <Tag color="geekblue">ingress</Tag>}
                      </Space>
                    }
                  />
                </Col>
              </Row>
            </Card>

            <Card
              size="small"
              title={`接入的容器 · ${net?.endpoints?.length ?? 0}`}
              styles={{ body: { padding: net?.endpoints?.length ? 0 : 16 } }}
            >
              {net?.endpoints?.length ? (
                isCompact ? (
                  <Space direction="vertical" size={0} style={{ width: '100%' }}>
                    {net.endpoints.map((m) => (
                      <div
                        key={m.container_id}
                        onClick={() =>
                          navigate(`/containers/${m.container_id}`, {
                            state: { from: `/networks/${encodeURIComponent(id)}` },
                          })
                        }
                        style={{
                          padding: '10px 12px',
                          borderBottom: '1px solid var(--dp-border)',
                          cursor: 'pointer',
                        }}
                      >
                        <Space
                          style={{ width: '100%', justifyContent: 'space-between' }}
                          align="start"
                        >
                          <Space direction="vertical" size={1}>
                            <Text strong style={{ fontSize: 13 }} className="dp-mono">
                              {m.name || m.container_id.slice(0, 12)}
                            </Text>
                            <Text type="secondary" className="dp-mono" style={{ fontSize: 11 }}>
                              {m.container_id.slice(0, 12)}
                            </Text>
                          </Space>
                          <Text
                            className="dp-mono"
                            style={{ fontSize: 12, textAlign: 'right', wordBreak: 'break-all' }}
                          >
                            {m.ipv4 ?? '-'}
                          </Text>
                        </Space>
                      </div>
                    ))}
                  </Space>
                ) : (
                  <Table<NetworkMember>
                    size="small"
                    rowKey="container_id"
                    dataSource={net.endpoints}
                    pagination={false}
                    columns={memberColumns}
                    scroll={{ x: 860 }}
                    onRow={(row) => ({
                      onClick: () =>
                        navigate(`/containers/${row.container_id}`, {
                          state: { from: `/networks/${encodeURIComponent(id)}` },
                        }),
                      style: { cursor: 'pointer' },
                    })}
                  />
                )
              ) : (
                <Empty
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                  description="还没有容器接入这个网络"
                />
              )}
            </Card>

            {(Object.keys(net?.options ?? {}).length > 0 ||
              Object.keys(net?.labels ?? {}).length > 0) && (
              <Row gutter={[isMobile ? 0 : 16, isMobile ? 12 : 16]}>
                <Col xs={24} md={12}>
                  <Card size="small" title="网络选项">
                    {kvRows(net?.options)}
                  </Card>
                </Col>
                <Col xs={24} md={12}>
                  <Card size="small" title="标签">
                    {kvRows(net?.labels)}
                  </Card>
                </Col>
              </Row>
            )}

            {/* Descriptions 在窄屏下会挤成两列，移动端只在有数据时渲染上方卡片即可 */}
            {!isMobile && net && (
              <Card size="small" title="原始 IPAM 配置">
                <Descriptions size="small" column={1} bordered>
                  {(net.subnets ?? []).map((s, i) => (
                    <Descriptions.Item key={i} label={`第 ${i + 1} 段`}>
                      <Space direction="vertical" size={2}>
                        <Text className="dp-mono" style={{ fontSize: 12 }}>
                          subnet: {s.subnet ?? '-'}
                        </Text>
                        <Text className="dp-mono" style={{ fontSize: 12 }}>
                          gateway: {s.gateway ?? '-'}
                        </Text>
                        {s.ip_range && (
                          <Text className="dp-mono" style={{ fontSize: 12 }}>
                            ip_range: {s.ip_range}
                          </Text>
                        )}
                        {Object.entries(s.auxiliary ?? {}).map(([k, v]) => (
                          <Text key={k} className="dp-mono" style={{ fontSize: 12 }}>
                            aux[{k}]: {v}
                          </Text>
                        ))}
                      </Space>
                    </Descriptions.Item>
                  ))}
                  {(net.subnets ?? []).length === 0 && (
                    <Descriptions.Item label="配置">由 Docker 自动分配</Descriptions.Item>
                  )}
                </Descriptions>
              </Card>
            )}
          </Space>
        )}
      </Spin>
    </Space>
  );
}
