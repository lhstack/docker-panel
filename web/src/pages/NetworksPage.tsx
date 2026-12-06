import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  App as AntApp,
  Button,
  Card,
  Checkbox,
  Empty,
  Form,
  Input,
  Modal,
  Select,
  Space,
  Switch,
  Table,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import { DeleteOutlined, GlobalOutlined, PlusOutlined, ReloadOutlined, RightOutlined } from '@ant-design/icons';
import { networkApi } from '../api/endpoints';
import { BatchToolbar, useBatchDeleteFlow } from '../components/BatchDelete';
import { useBatchDelete } from '../hooks/useBatchDelete';
import { useHost } from '../contexts/HostContext';
import { useAuth } from '../contexts/AuthContext';
import { useBreakpoint } from '../hooks/useBreakpoint';
import type { Network, NetworkCreatePayload } from '../api/types';

const { Text } = Typography;

export default function NetworksPage() {
  const { hostId } = useHost();
  const { canOperate } = useAuth();
  const { isMobile, isCompact } = useBreakpoint();
  const { message, modal } = AntApp.useApp();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const openDetail = (id: string) => navigate(`/networks/${encodeURIComponent(id)}`);
  const [open, setOpen] = useState(false);
  const [form] = Form.useForm<{
    name: string;
    driver: string;
    subnet?: string;
    gateway?: string;
    internal?: boolean;
    attachable?: boolean;
    enable_ipv6?: boolean;
  }>();

  const query = useQuery({
    queryKey: ['networks', hostId],
    queryFn: () => networkApi.list(hostId),
    enabled: hostId !== undefined,
    refetchInterval: 30_000,
  });

  const createMutation = useMutation({
    mutationFn: (v: NetworkCreatePayload) => networkApi.create(v, hostId),
    onSuccess: () => {
      message.success('网络已创建');
      setOpen(false);
      form.resetFields();
      void qc.invalidateQueries({ queryKey: ['networks'] });
    },
    onError: (e: Error) => message.error(e.message),
  });

  const removeMutation = useMutation({
    mutationFn: (id: string) => networkApi.remove(id, hostId),
    onSuccess: () => {
      message.success('网络已删除');
      void qc.invalidateQueries({ queryKey: ['networks'] });
    },
    onError: (e: Error) => message.error(e.message),
  });

  const data = useMemo(() => query.data ?? [], [query.data]);

  /**
   * 批量删除网络。
   *
   * 仍有容器连接的网络 Docker 会拒绝（networks have active endpoints），
   * 这类失败逐条回显，而不是笼统提示“部分失败”。
   */
  const batch = useBatchDelete<Network>({
    items: data,
    rowKey: (n) => n.id,
    rowLabel: (n) => n.name,
    remove: (n) => networkApi.remove(n.id, hostId),
    onFinished: () => void qc.invalidateQueries({ queryKey: ['networks'] }),
  });
  const batchFlow = useBatchDeleteFlow();

  const runBatchDelete = async () => {
    const ok = await batchFlow.confirm({
      noun: '网络',
      count: batch.selectedCount,
      warning: '仍有容器连接的网络会被 Docker 拒绝删除。',
    });
    if (!ok) return;
    const res = await batch.run();
    batchFlow.report('网络', res);
  };

  const columns = [
    {
      title: '名称',
      dataIndex: 'name',
      key: 'name',
      render: (name: string, row: Network) => (
        <Space direction="vertical" size={2}>
          <Space size={6}>
            <GlobalOutlined style={{ color: '#1677ff' }} />
            <Text strong style={{ color: '#1677ff' }}>
              {name}
            </Text>
            {row.internal && <Tag color="orange">内部</Tag>}
            {row.attachable && <Tag color="blue">可附加</Tag>}
          </Space>
          <Text type="secondary" className="dp-mono" style={{ fontSize: 11 }}>
            {row.id.slice(0, 16)}
          </Text>
        </Space>
      ),
    },
    { title: '驱动', dataIndex: 'driver', key: 'driver', width: 100, render: (v: string) => <Tag>{v}</Tag> },
    {
      title: '子网',
      dataIndex: 'subnet',
      key: 'subnet',
      className: 'dp-hide-mobile',
      render: (v: string | null, row: Network) => (
        <Space direction="vertical" size={0}>
          <span className="dp-mono" style={{ fontSize: 12 }}>
            {v ?? '-'}
          </span>
          {row.gateway && (
            <Text type="secondary" style={{ fontSize: 11 }}>
              网关 {row.gateway}
            </Text>
          )}
          {row.subnets?.length > 1 && (
            <Text type="secondary" style={{ fontSize: 11 }}>
              共 {row.subnets.length} 段
            </Text>
          )}
        </Space>
      ),
    },
    {
      title: '容器数',
      dataIndex: 'containers',
      key: 'containers',
      width: 90,
      render: (n: number) => (n > 0 ? <Tag color="blue">{n}</Tag> : <Text type="secondary">0</Text>),
    },
    {
      title: '操作',
      key: 'actions',
      width: 96,
      fixed: 'right' as const,
      render: (_: unknown, row: Network) => (
        <Space size={0} onClick={(e) => e.stopPropagation()}>
          <Tooltip title="查看详情">
            <Button size="small" type="text" icon={<RightOutlined />} onClick={() => openDetail(row.id)} />
          </Tooltip>
          <Tooltip title={row.containers > 0 ? '仍有容器连接' : '删除网络'}>
            <Button
              size="small"
              danger
              type="text"
              icon={<DeleteOutlined />}
              disabled={!canOperate}
              onClick={() =>
                modal.confirm({
                  title: '删除网络',
                  content: `确定删除网络 ${row.name} 吗？`,
                  okButtonProps: { danger: true },
                  onOk: () => removeMutation.mutateAsync(row.id),
                })
              }
            />
          </Tooltip>
        </Space>
      ),
    },
  ];

  return (
    <Space direction="vertical" size={isMobile ? 12 : 16} style={{ width: '100%' }}>
      <Card size="small" styles={{ body: { padding: 12 } }}>
        <Space style={{ width: '100%', justifyContent: 'space-between' }}>
          <Text strong>网络列表</Text>
          <Space size={8}>
            <Tooltip title="刷新">
              <Button icon={<ReloadOutlined spin={query.isFetching} />} onClick={() => query.refetch()} />
            </Tooltip>
            {canOperate && (
              <Button type="primary" icon={<PlusOutlined />} onClick={() => setOpen(true)}>
                新建网络
              </Button>
            )}
          </Space>
        </Space>
      </Card>

      {canOperate && (
        <BatchToolbar
          selectedCount={batch.selectedCount}
          totalCount={data.length}
          running={batch.running}
          noun="网络"
          onToggleAll={batch.toggleAll}
          onClear={batch.clear}
          onDelete={runBatchDelete}
          canOperate={canOperate}
        />
      )}

      {isCompact ? (
        <Space direction="vertical" size={10} style={{ width: '100%' }}>
          {data.length === 0 && !query.isLoading && (
            <Card>
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无网络" />
            </Card>
          )}
          {data.map((n) => (
            <Card
              key={n.id}
              size="small"
              styles={{ body: { padding: 12 } }}
              hoverable
              onClick={() => openDetail(n.id)}
              style={{ cursor: 'pointer' }}
            >
              <Space direction="vertical" size={6} style={{ width: '100%' }}>
                <Space style={{ width: '100%', justifyContent: 'space-between' }}>
                  <Space size={6}>
                    {canOperate && (
                      <Checkbox
                        checked={batch.selectedSet.has(n.id)}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => batch.toggle(n.id, e.target.checked)}
                      />
                    )}
                    <GlobalOutlined style={{ color: '#1677ff' }} />
                    <Text strong style={{ color: '#1677ff' }}>
                      {n.name}
                    </Text>
                  </Space>
                  <Tag>{n.driver}</Tag>
                </Space>
                <Text type="secondary" className="dp-mono" style={{ fontSize: 11 }}>
                  {n.subnet ?? '无子网'}
                  {n.subnets?.length > 1 ? ` 等 ${n.subnets.length} 段` : ''}
                </Text>
                <Space size={8}>
                  <Tag color={n.containers ? 'blue' : 'default'}>{n.containers} 容器</Tag>
                  <Text type="secondary" style={{ fontSize: 11 }}>
                    查看详情
                  </Text>
                  {!canOperate ? null : (
                    <Button
                      size="small"
                      danger
                      type="text"
                      icon={<DeleteOutlined />}
                      onClick={(e) => {
                        e.stopPropagation();
                        removeMutation.mutate(n.id);
                      }}
                    />
                  )}
                </Space>
              </Space>
            </Card>
          ))}
        </Space>
      ) : (
        <Card styles={{ body: { padding: 0 } }}>
          <Table<Network>
            rowKey="id"
            size="middle"
            loading={query.isLoading}
            dataSource={data}
            columns={columns}
            rowSelection={
              canOperate
                ? {
                    selectedRowKeys: [...batch.selectedSet],
                    onChange: (keys) => batch.setSelectedKeys(keys as string[]),
                    getCheckboxProps: () => ({ disabled: batch.running }),
                  }
                : undefined
            }
            pagination={false}
            scroll={{ x: 720 }}
            onRow={(row) => ({
              onClick: (e) => {
                // 勾选列在行内，点复选框不应跳详情页
                if ((e.target as HTMLElement).closest('.ant-table-selection-column')) return;
                openDetail(row.id);
              },
              style: { cursor: 'pointer' },
            })}
          />
        </Card>
      )}

      <Modal
        open={open}
        title="新建网络"
        onCancel={() => setOpen(false)}
        onOk={() => form.submit()}
        confirmLoading={createMutation.isPending}
        okText="创建"
        cancelText="取消"
      >
        <Form
          form={form}
          layout="vertical"
          initialValues={{ driver: 'bridge' }}
          onFinish={(v) => createMutation.mutate(v)}
          style={{ marginTop: 12 }}
        >
          <Form.Item
            name="name"
            label="网络名称"
            rules={[
              { required: true, message: '请输入网络名称' },
              { pattern: /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/, message: '仅允许字母数字与 _ . -' },
            ]}
          >
            <Input placeholder="my-network" />
          </Form.Item>
          <Form.Item
            name="driver"
            label="驱动"
            initialValue="bridge"
            extra="bridge 最常用；host 与已有容器共享宿主网络栈；overlay 需要 Swarm"
          >
            <Select
              options={[
                { value: 'bridge', label: 'bridge（桥接，默认）' },
                { value: 'host', label: 'host（宿主网络）' },
                { value: 'overlay', label: 'overlay（跨主机）' },
                { value: 'macvlan', label: 'macvlan（独立 MAC）' },
                { value: 'none', label: 'none（无网络）' },
              ]}
            />
          </Form.Item>
          <Space size={12} style={{ display: 'flex' }} align="start">
            <Form.Item
              name="subnet"
              label="子网（网段）"
              style={{ flex: 1 }}
              extra="留空由 Docker 自动分配"
              dependencies={['gateway']}
              rules={[
                {
                  pattern: /^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/,
                  message: '格式如 172.28.0.0/16',
                },
              ]}
            >
              <Input placeholder="172.28.0.0/16" />
            </Form.Item>
            <Form.Item
              name="gateway"
              label="网关"
              style={{ flex: 1 }}
              extra="必须落在子网内"
              dependencies={['subnet']}
              rules={[
                {
                  validator: async (_, value) => {
                    if (!value) return;
                    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(value)) {
                      throw new Error('请输入合法 IPv4，例如 172.28.0.1');
                    }
                    if (!form.getFieldValue('subnet')) {
                      throw new Error('指定网关时必须同时填写子网');
                    }
                  },
                },
              ]}
            >
              <Input placeholder="172.28.0.1" />
            </Form.Item>
          </Space>
          <Space direction="vertical" size={6}>
            <Space size={12}>
              <Form.Item name="internal" valuePropName="checked" noStyle>
                <Switch size="small" checkedChildren="内部" unCheckedChildren="内部" />
              </Form.Item>
              <Text type="secondary" style={{ fontSize: 12 }}>
                内部网络：不接外部网关，容器只能互相访问
              </Text>
            </Space>
            <Space size={12}>
              <Form.Item name="attachable" valuePropName="checked" noStyle>
                <Switch size="small" checkedChildren="可附加" unCheckedChildren="可附加" />
              </Form.Item>
              <Text type="secondary" style={{ fontSize: 12 }}>
                可附加：允许普通容器手动接入
              </Text>
            </Space>
            <Space size={12}>
              <Form.Item name="enable_ipv6" valuePropName="checked" noStyle>
                <Switch size="small" checkedChildren="IPv6" unCheckedChildren="IPv6" />
              </Form.Item>
              <Text type="secondary" style={{ fontSize: 12 }}>
                开启 IPv6 地址分配
              </Text>
            </Space>
          </Space>
        </Form>
      </Modal>
    </Space>
  );
}
