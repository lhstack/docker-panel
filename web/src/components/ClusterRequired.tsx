/**
 * 未配置集群时的占位：集群是数据库里的一等公民，删空后所有依赖集群的页面
 * 都应引导用户去「集群管理」添加，而不是抛出 400 错误。
 */
import { Button, Empty, Space, Typography } from 'antd';
import { CloudServerOutlined, PlusOutlined } from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';

const { Text } = Typography;

export default function ClusterRequired() {
  const navigate = useNavigate();
  const { canAdmin } = useAuth();

  return (
    <Empty
      image={Empty.PRESENTED_IMAGE_SIMPLE}
      description={
        <Space direction="vertical" size={4}>
          <Text strong>还没有可用的 Docker 集群</Text>
          <Text type="secondary" style={{ fontSize: 12 }}>
            集群连接信息保存在数据库里，添加后即可在这里管理容器、镜像与监控指标
          </Text>
        </Space>
      }
    >
      {canAdmin ? (
        <Button type="primary" icon={<PlusOutlined />} onClick={() => navigate('/hosts')}>
          去添加集群
        </Button>
      ) : (
        <Text type="secondary">请联系管理员在「集群管理」中添加</Text>
      )}
      <Button icon={<CloudServerOutlined />} onClick={() => navigate('/hosts')} style={{ marginInlineStart: 8 }}>
        集群管理
      </Button>
    </Empty>
  );
}
