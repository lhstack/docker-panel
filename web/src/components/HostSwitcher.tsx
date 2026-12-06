import { Button, Dropdown, Select, Space, Tag, Tooltip, Typography } from 'antd';
import { CloudServerOutlined, DownOutlined } from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';
import { useHost } from '../contexts/HostContext';

/** 顶部集群切换器：桌面用 Select，H5 用紧凑下拉按钮。 */
export function HostSwitcher({ compact = false }: { compact?: boolean }) {
  const { hosts, hostId, setHostId, host } = useHost();
  const navigate = useNavigate();

  // 集群被删空时不要只显示一个错误标签：直接引导到集群管理页添加
  if (!hosts.length) {
    return (
      <Tooltip title="集群信息存在数据库里，先去添加一台">
        <Button size="small" type="link" icon={<CloudServerOutlined />} onClick={() => navigate('/hosts')}>
          添加集群
        </Button>
      </Tooltip>
    );
  }

  // H5：Select 的富文本 label 在窄屏会被截断，改用 Dropdown
  if (compact) {
    const current = hosts.find((h) => h.id === hostId);
    return (
      <Dropdown
        trigger={['click']}
        placement="bottomRight"
        menu={{
          selectedKeys: hostId !== undefined ? [String(hostId)] : [],
          items: hosts.map((h) => ({
            key: String(h.id),
            label: (
              <Space size={6}>
                <span
                  style={{
                    display: 'inline-block',
                    width: 7,
                    height: 7,
                    borderRadius: '50%',
                    background: h.online ? '#52c41a' : '#ff4d4f',
                  }}
                />
                <span>{h.name}</span>
                {h.is_default === 1 && <Tag color="blue">默认</Tag>}
              </Space>
            ),
          })),
          onClick: ({ key }) => setHostId(Number(key)),
        }}
      >
        <span
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            maxWidth: 168,
            padding: '3px 8px',
            borderRadius: 8,
            cursor: 'pointer',
            background: 'rgba(22,119,255,0.06)',
            fontSize: 13,
          }}
        >
          <span
            style={{
              width: 7,
              height: 7,
              borderRadius: '50%',
              flexShrink: 0,
              background: current?.online ? '#52c41a' : '#ff4d4f',
            }}
          />
          <Typography.Text style={{ fontSize: 13 }} ellipsis>
            {current?.name ?? '选择主机'}
          </Typography.Text>
          <DownOutlined style={{ fontSize: 9, opacity: 0.5, flexShrink: 0 }} />
        </span>
      </Dropdown>
    );
  }

  return (
    <Space size={8}>
      <Select
        value={hostId}
        onChange={setHostId}
        style={{ width: 208 }}
        size="middle"
        variant="borderless"
        popupMatchSelectWidth={false}
        suffixIcon={<CloudServerOutlined />}
        options={hosts.map((h) => ({
          value: h.id,
          label: (
            <Space size={6}>
              <span
                style={{
                  display: 'inline-block',
                  width: 7,
                  height: 7,
                  borderRadius: '50%',
                  background: h.online ? '#52c41a' : '#ff4d4f',
                }}
              />
              <span>{h.name}</span>
              {h.is_default === 1 && <Tag color="blue">默认</Tag>}
            </Space>
          ),
        }))}
      />
      {host && (
        <Tooltip title={host.address}>
          <Tag color={host.online ? 'success' : 'error'} style={{ marginInlineEnd: 0 }}>
            {host.online ? '在线' : '离线'}
          </Tag>
        </Tooltip>
      )}
    </Space>
  );
}
