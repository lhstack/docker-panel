import { Card, Col, Empty, Row, Statistic, Tag, Tooltip, Typography } from 'antd';
import {
  ContainerOutlined,
  DatabaseOutlined,
  GlobalOutlined,
  HddOutlined,
} from '@ant-design/icons';
import { formatBytes, formatTime } from '../utils/format';
import type { DiskUsage, SystemInfo } from '../api/types';

const { Text } = Typography;

/** 系统信息卡片：Docker 引擎基本信息。 */
export function SystemInfoCard({ info }: { info: SystemInfo }) {
  return (
    <Card title="引擎信息" size="small" className="dp-stat-card">
      <Row gutter={[12, 12]}>
        <Col span={12}>
          <Text type="secondary" style={{ fontSize: 12 }}>版本</Text>
          <div className="dp-mono">{info.server_version ?? '-'}</div>
        </Col>
        <Col span={12}>
          <Text type="secondary" style={{ fontSize: 12 }}>存储驱动</Text>
          <div className="dp-mono">{info.driver ?? '-'}</div>
        </Col>
        <Col span={12}>
          <Text type="secondary" style={{ fontSize: 12 }}>操作系统</Text>
          <div className="dp-mono dp-wrap">{info.operating_system ?? '-'}</div>
        </Col>
        <Col span={12}>
          <Text type="secondary" style={{ fontSize: 12 }}>架构 / Cgroup</Text>
          <div className="dp-mono">
            {info.architecture ?? '-'} / {info.cgroup_version ?? '-'}
          </div>
        </Col>
        <Col span={12}>
          <Text type="secondary" style={{ fontSize: 12 }}>CPU</Text>
          <div className="dp-mono">{info.cpus ?? '-'} 核</div>
        </Col>
        <Col span={12}>
          <Text type="secondary" style={{ fontSize: 12 }}>内存</Text>
          <div className="dp-mono">{formatBytes(info.mem_total)}</div>
        </Col>
      </Row>
    </Card>
  );
}

/** 磁盘占用卡片：用于「清理」入口。 */
export function DiskUsageCard({ df }: { df: DiskUsage }) {
  const items = [
    { label: '镜像', value: df.images_size, count: df.images_count, icon: <ContainerOutlined /> },
    { label: '容器可写层', value: df.containers_size, icon: <DatabaseOutlined /> },
    { label: '存储卷', value: df.volumes_size, icon: <HddOutlined /> },
    { label: '构建缓存', value: df.build_cache_size, icon: <GlobalOutlined /> },
  ];

  return (
    <Card title="磁盘占用" size="small" className="dp-stat-card">
      <Row gutter={[16, 16]}>
        {items.map((it) => (
          <Col xs={12} sm={12} md={6} key={it.label}>
            <Tooltip title={`${it.label}占用`}>
              <Statistic
                title={
                  <span style={{ fontSize: 12 }}>
                    {it.icon} {it.label}
                    {it.count !== undefined && ` (${it.count})`}
                  </span>
                }
                value={formatBytes(it.value)}
                valueStyle={{ fontSize: 16 }}
              />
            </Tooltip>
          </Col>
        ))}
      </Row>
    </Card>
  );
}

/** 空状态占位 */
export function EmptyState({
  description,
  children,
}: {
  description: string;
  children?: React.ReactNode;
}) {
  return (
    <Card>
      <Empty description={description} image={Empty.PRESENTED_IMAGE_SIMPLE}>
        {children}
      </Empty>
    </Card>
  );
}

/** 键值对展示 */
export function KeyValue({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div style={{ display: 'flex', gap: 12, padding: '5px 0', alignItems: 'flex-start' }}>
      <Text type="secondary" style={{ fontSize: 12, minWidth: 84, flexShrink: 0 }}>
        {label}
      </Text>
      <div style={{ flex: 1, minWidth: 0, fontSize: 13 }} className="dp-wrap">
        {value}
      </div>
    </div>
  );
}

export function StatusTag({ online }: { online: boolean }) {
  return <Tag color={online ? 'success' : 'error'}>{online ? '在线' : '离线'}</Tag>;
}

export function TimeText({ ts }: { ts: number }) {
  return (
    <Tooltip title={formatTime(ts)}>
      <span style={{ fontSize: 12 }}>{formatTime(ts, 'MM-DD HH:mm:ss')}</span>
    </Tooltip>
  );
}
