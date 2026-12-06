import { useQuery } from '@tanstack/react-query';
import { useNavigate, useParams } from 'react-router-dom';
import {
  Alert,
  Button,
  Card,
  Col,
  Empty,
  Row,
  Space,
  Spin,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import { ArrowLeftOutlined, CopyOutlined, DatabaseOutlined, ReloadOutlined } from '@ant-design/icons';
import { volumeApi } from '../api/endpoints';
import { useHost } from '../contexts/HostContext';
import { useBreakpoint } from '../hooks/useBreakpoint';
import { KeyValue } from '../components/InfoBlocks';
import type { Volume } from '../api/types';

const { Text, Title, Paragraph } = Typography;

/** 把 driver_opts 的中文含义说清楚，避免只看到 type=nfs 一脸茫然 */
function describeOpts(driver: string, opts: Record<string, string>): string | null {
  if (!opts || Object.keys(opts).length === 0) return null;
  const type = opts.type ?? opts.o?.match(/type=([a-z0-9]+)/)?.[1] ?? '';
  if (driver === 'local' && type === 'nfs') {
    const addr = opts.o?.match(/addr=([^,]+)/)?.[1] ?? opts.addr;
    const device = opts.device;
    // NFS 的 device 本身就是 ":/export/path"，拼地址时不能再补冒号
    const target = device?.startsWith(':') ? device : `:${device ?? '?'}`;
    return `远端 NFS 卷，挂载 ${addr ?? '?'}${target}；容器内写入会直接落到远端存储。`;
  }
  if (driver === 'local' && (type === 'cifs' || type === 'smb')) {
    const addr = opts.o?.match(/addr=([^,]+)/)?.[1] ?? opts.addr;
    const device = opts.device;
    return `远端 SMB/CIFS 卷，共享 \\\\${addr ?? '?'}\\${device ?? '?'}。`;
  }
  if (driver === 'local' && opts.device) {
    return `本地绑定目录卷：${opts.device}（数据不随容器删除而丢失，但随宿主机目录变化）。`;
  }
  return null;
}

export default function VolumeDetailPage() {
  const { name = '' } = useParams();
  const navigate = useNavigate();
  const { hostId } = useHost();
  const { isMobile } = useBreakpoint();

  const query = useQuery<Volume>({
    queryKey: ['volume', name, hostId],
    queryFn: () => volumeApi.detail(name, hostId),
    enabled: !!name && hostId !== undefined,
  });

  const vol = query.data;
  const copy = (v: string) => void navigator.clipboard?.writeText(v);
  const hint = vol ? describeOpts(vol.driver, vol.driver_opts ?? {}) : null;

  return (
    <Space direction="vertical" size={isMobile ? 12 : 16} style={{ width: '100%' }}>
      <Space size={10} wrap>
        <Button icon={<ArrowLeftOutlined />} onClick={() => navigate('/volumes')}>
          返回
        </Button>
        <DatabaseOutlined style={{ color: '#722ed1', fontSize: 18 }} />
        <Title level={isMobile ? 5 : 4} style={{ margin: 0 }} className="dp-mono">
          {vol?.name ?? name}
        </Title>
        {vol?.driver && <Tag color="purple">{vol.driver}</Tag>}
        {vol?.in_use ? <Tag color="blue">使用中</Tag> : <Tag>未使用</Tag>}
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
              description={(query.error as Error)?.message ?? '存储卷不存在'}
            />
          </Card>
        ) : (
          <Space direction="vertical" size={isMobile ? 12 : 16} style={{ width: '100%' }}>
            {hint && <Alert type="info" showIcon message={hint} />}

            <Card size="small" title="基本信息">
              <Row gutter={[16, 4]}>
                <Col xs={24} md={12}>
                  <KeyValue label="卷名称" value={<span className="dp-mono">{vol?.name ?? '-'}</span>} />
                  <KeyValue label="驱动" value={<Tag color="purple">{vol?.driver ?? '-'}</Tag>} />
                  <KeyValue label="作用域" value={vol?.scope || '-'} />
                  <KeyValue label="创建时间" value={vol?.created ?? '-'} />
                </Col>
                <Col xs={24} md={12}>
                  <KeyValue
                    label="使用状态"
                    value={
                      vol?.in_use ? (
                        <Text type="success">被容器挂载中，删除会失败</Text>
                      ) : (
                        <Text type="secondary">当前没有容器挂载</Text>
                      )
                    }
                  />
                  <KeyValue
                    label="挂载点"
                    value={
                      <Space size={6} align="start">
                        <span
                          className="dp-mono dp-wrap"
                          style={{ fontSize: 12, wordBreak: 'break-all' }}
                        >
                          {vol?.mountpoint ?? '-'}
                        </span>
                        <Tooltip title="复制挂载点">
                          <Button
                            size="small"
                            type="text"
                            icon={<CopyOutlined />}
                            onClick={() => copy(vol?.mountpoint ?? '')}
                          />
                        </Tooltip>
                      </Space>
                    }
                  />
                  <KeyValue
                    label="驱动选项"
                    value={
                      Object.keys(vol?.driver_opts ?? {}).length
                        ? `${Object.keys(vol?.driver_opts ?? {}).length} 项（见下方）`
                        : '无'
                    }
                  />
                  <KeyValue
                    label="标签"
                    value={
                      Object.keys(vol?.labels ?? {}).length
                        ? `${Object.keys(vol?.labels ?? {}).length} 项（见下方）`
                        : '无'
                    }
                  />
                </Col>
              </Row>
              <Paragraph type="secondary" style={{ fontSize: 12, margin: '8px 0 0' }}>
                存储卷由 Docker 管理，删除后数据不可恢复；要把数据留在宿主机目录里，请创建时使用 local 驱动 +
                device 绑定目录，或用 NFS/CIFS 模板指向远端存储。
              </Paragraph>
            </Card>

            <Row gutter={[isMobile ? 0 : 16, isMobile ? 12 : 16]}>
              <Col xs={24} md={12}>
                <Card size="small" title="驱动选项（driver_opts）" style={{ height: '100%' }}>
                  {Object.keys(vol?.driver_opts ?? {}).length ? (
                    <Space direction="vertical" size={4} style={{ width: '100%' }}>
                      {Object.entries(vol?.driver_opts ?? {}).map(([k, v]) => (
                        <div key={k} style={{ display: 'flex', gap: 8, fontSize: 12 }}>
                          <Text
                            type="secondary"
                            className="dp-mono"
                            style={{ minWidth: 90, flexShrink: 0 }}
                          >
                            {k}
                          </Text>
                          <span className="dp-mono" style={{ wordBreak: 'break-all' }}>
                            {v}
                          </span>
                        </div>
                      ))}
                    </Space>
                  ) : (
                    <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="使用驱动默认选项" />
                  )}
                </Card>
              </Col>
              <Col xs={24} md={12}>
                <Card size="small" title="标签（labels）" style={{ height: '100%' }}>
                  {Object.keys(vol?.labels ?? {}).length ? (
                    <Space direction="vertical" size={4} style={{ width: '100%' }}>
                      {Object.entries(vol?.labels ?? {}).map(([k, v]) => (
                        <div key={k} style={{ display: 'flex', gap: 8, fontSize: 12 }}>
                          <Text
                            type="secondary"
                            className="dp-mono"
                            style={{ minWidth: 90, flexShrink: 0 }}
                          >
                            {k}
                          </Text>
                          <span className="dp-mono" style={{ wordBreak: 'break-all' }}>
                            {v}
                          </span>
                        </div>
                      ))}
                    </Space>
                  ) : (
                    <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有标签" />
                  )}
                </Card>
              </Col>
            </Row>
          </Space>
        )}
      </Spin>
    </Space>
  );
}
