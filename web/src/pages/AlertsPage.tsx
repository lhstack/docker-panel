import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  App as AntApp,
  Button,
  Card,
  Col,
  Empty,
  Form,
  Input,
  InputNumber,
  Modal,
  Row,
  Select,
  Space,
  Switch,
  Table,
  Tabs,
  Tag,
  Pagination,
  Typography,
} from 'antd';
import { BellOutlined, DeleteOutlined, PlusOutlined, ReloadOutlined, SendOutlined } from '@ant-design/icons';
import { alertApi, hostApi } from '../api/endpoints';
import { useAuth } from '../contexts/AuthContext';
import { useBreakpoint } from '../hooks/useBreakpoint';
import { MobileCardList } from '../components/MobileCardList';
import { formatTime, metricLabel, operatorLabel } from '../utils/format';
import type { AlertEvent, AlertRule, NotifyChannel } from '../api/types';

const { Text } = Typography;

export default function AlertsPage() {
  const { canAdmin } = useAuth();
  const { isMobile } = useBreakpoint();

  return (
    <Space direction="vertical" size={isMobile ? 12 : 16} style={{ width: '100%' }}>
      <Tabs
        defaultActiveKey="rules"
        items={[
          { key: 'rules', label: '告警规则', children: <RulesTab canAdmin={canAdmin} isMobile={isMobile} /> },
          { key: 'events', label: '告警事件', children: <EventsTab /> },
          ...(canAdmin
            ? [{ key: 'channels', label: '通知渠道', children: <ChannelsTab /> }]
            : []),
        ]}
      />
    </Space>
  );
}

function RulesTab({ canAdmin, isMobile }: { canAdmin: boolean; isMobile: boolean }) {
  const qc = useQueryClient();
  const { message, modal } = AntApp.useApp();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<AlertRule | null>(null);
  const [form] = Form.useForm<Record<string, any>>();

  const rulesQuery = useQuery({ queryKey: ['alert-rules'], queryFn: alertApi.rules });
  const hostsQuery = useQuery({ queryKey: ['hosts'], queryFn: hostApi.list });

  const saveMutation = useMutation({
    mutationFn: (v: Record<string, unknown>) =>
      editing ? alertApi.updateRule(editing.id, v) : alertApi.createRule(v),
    onSuccess: () => {
      message.success(editing ? '规则已更新' : '规则已创建');
      setOpen(false);
      setEditing(null);
      form.resetFields();
      void qc.invalidateQueries({ queryKey: ['alert-rules'] });
    },
    onError: (e: Error) => message.error(e.message),
  });

  const removeMutation = useMutation({
    mutationFn: (id: number) => alertApi.removeRule(id),
    onSuccess: () => {
      message.success('规则已删除');
      void qc.invalidateQueries({ queryKey: ['alert-rules'] });
    },
    onError: (e: Error) => message.error(e.message),
  });

  const openCreate = () => {
    setEditing(null);
    form.setFieldsValue({
      metric: 'cpu',
      operator: 'gt',
      threshold: 80,
      duration_s: 60,
      cooldown_s: 300,
      enabled: true,
    });
    setOpen(true);
  };

  const openEdit = (rule: AlertRule) => {
    setEditing(rule);
    form.setFieldsValue({ ...rule, enabled: rule.enabled === 1 } as Record<string, any>);
    setOpen(true);
  };

  const rows = rulesQuery.data ?? [];

  return (
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      <Card size="small" styles={{ body: { padding: 12 } }}>
        <Space style={{ width: '100%', justifyContent: 'space-between' }}>
          <Text strong>规则列表</Text>
          <Space size={8}>
            <Button icon={<ReloadOutlined spin={rulesQuery.isFetching} />} onClick={() => rulesQuery.refetch()} />
            {canAdmin && (
              <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
                新建规则
              </Button>
            )}
          </Space>
        </Space>
      </Card>

      {rows.length === 0 && !rulesQuery.isLoading ? (
        <Card>
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有告警规则">
            {canAdmin && (
              <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
                创建第一条规则
              </Button>
            )}
          </Empty>
        </Card>
      ) : isMobile ? (
        <Space direction="vertical" size={10} style={{ width: '100%' }}>
          {rows.map((r) => (
            <Card key={r.id} size="small" styles={{ body: { padding: 12 } }} onClick={() => canAdmin && openEdit(r)}>
              <Space direction="vertical" size={6} style={{ width: '100%' }}>
                <Space style={{ width: '100%', justifyContent: 'space-between' }}>
                  <Space size={6}>
                    <BellOutlined style={{ color: '#fa8c16' }} />
                    <Text strong>{r.name}</Text>
                  </Space>
                  <Tag color={r.enabled ? 'success' : 'default'}>{r.enabled ? '启用' : '停用'}</Tag>
                </Space>
                <Text type="secondary" style={{ fontSize: 12 }}>
                  {metricLabel(r.metric)} {operatorLabel(r.operator)} {r.threshold}
                  {r.metric === 'cpu' || r.metric === 'memory' ? '%' : ''}
                </Text>
              </Space>
            </Card>
          ))}
        </Space>
      ) : (
        <Card styles={{ body: { padding: 0 } }}>
          <Table<AlertRule>
            rowKey="id"
            size="middle"
            loading={rulesQuery.isLoading}
            dataSource={rows}
            pagination={false}
            scroll={{ x: 760 }}
            columns={[
              { title: '名称', dataIndex: 'name', render: (v: string) => <Text strong>{v}</Text> },
              {
                title: '条件',
                key: 'cond',
                render: (_: unknown, r: AlertRule) => (
                  <Space size={4}>
                    <Tag>{metricLabel(r.metric)}</Tag>
                    <Text type="secondary">{operatorLabel(r.operator)}</Text>
                    <Text strong>
                      {r.threshold}
                      {r.metric === 'cpu' || r.metric === 'memory' ? '%' : ''}
                    </Text>
                  </Space>
                ),
              },
              {
                title: '范围',
                key: 'scope',
                render: (_: unknown, r: AlertRule) => {
                  const host = hostsQuery.data?.find((h) => h.id === r.host_id);
                  return r.host_id ? <Tag color="blue">{host?.name ?? `#${r.host_id}`}</Tag> : <Tag>全部主机</Tag>;
                },
              },
              {
                title: '冷却',
                dataIndex: 'cooldown_s',
                width: 100,
                render: (v: number) => <span className="dp-mono">{v}s</span>,
              },
              {
                title: '状态',
                dataIndex: 'enabled',
                width: 80,
                render: (v: number) => <Tag color={v ? 'success' : 'default'}>{v ? '启用' : '停用'}</Tag>,
              },
              {
                title: '操作',
                key: 'actions',
                width: 120,
                render: (_: unknown, r: AlertRule) =>
                  canAdmin ? (
                    <Space size={4}>
                      <Button size="small" type="link" onClick={() => openEdit(r)}>
                        编辑
                      </Button>
                      <Button
                        size="small"
                        type="text"
                        danger
                        icon={<DeleteOutlined />}
                        onClick={() =>
                          modal.confirm({
                            title: '删除规则',
                            content: `确定删除规则「${r.name}」吗？`,
                            okButtonProps: { danger: true },
                            onOk: () => removeMutation.mutateAsync(r.id),
                          })
                        }
                      />
                    </Space>
                  ) : (
                    <Text type="secondary">-</Text>
                  ),
              },
            ]}
          />
        </Card>
      )}

      <Modal
        open={open}
        title={editing ? '编辑告警规则' : '新建告警规则'}
        onCancel={() => {
          setOpen(false);
          setEditing(null);
        }}
        onOk={() => form.submit()}
        confirmLoading={saveMutation.isPending}
        okText="保存"
        cancelText="取消"
      >
        <Form
          form={form}
          layout="vertical"
          onFinish={(v) => saveMutation.mutate({ ...v, enabled: v.enabled ? 1 : 0 } as Record<string, unknown>)}
          style={{ marginTop: 12 }}
        >
          <Form.Item name="name" label="规则名称" rules={[{ required: true, message: '请输入名称' }]}>
            <Input placeholder="CPU 高负载" />
          </Form.Item>
          <Row gutter={12}>
            <Col span={12}>
              <Form.Item name="metric" label="监控指标" rules={[{ required: true }]}>
                <Select
                  options={[
                    { value: 'cpu', label: 'CPU 使用率' },
                    { value: 'memory', label: '内存使用率' },
                    { value: 'status', label: '容器状态' },
                  ]}
                />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item name="operator" label="比较符" rules={[{ required: true }]}>
                <Select
                  options={[
                    { value: 'gt', label: '大于' },
                    { value: 'lt', label: '小于' },
                    { value: 'eq', label: '等于' },
                    { value: 'ne', label: '不等于' },
                  ]}
                />
              </Form.Item>
            </Col>
          </Row>
          <Row gutter={12}>
            <Col span={12}>
              <Form.Item name="threshold" label="阈值" rules={[{ required: true, message: '请输入阈值' }]}>
                <InputNumber min={0} max={100} style={{ width: '100%' }} />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item name="host_id" label="主机范围">
                <Select
                  allowClear
                  placeholder="全部主机"
                  options={(hostsQuery.data ?? []).map((h) => ({ value: h.id, label: h.name }))}
                />
              </Form.Item>
            </Col>
          </Row>
          <Row gutter={12}>
            <Col span={12}>
              <Form.Item name="cooldown_s" label="冷却时间（秒）">
                <InputNumber min={0} max={86400} style={{ width: '100%' }} />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item name="enabled" label="启用" valuePropName="checked">
                <Switch />
              </Form.Item>
            </Col>
          </Row>
        </Form>
      </Modal>
    </Space>
  );
}

function EventsTab() {
  const eventsQuery = useQuery({
    queryKey: ['alert-events'],
    queryFn: () => alertApi.events(100),
    refetchInterval: 20_000,
  });

  const rows = eventsQuery.data ?? [];

  return (
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      <Card size="small" styles={{ body: { padding: 12 } }}>
        <Space style={{ width: '100%', justifyContent: 'space-between' }}>
          <Text strong>最近告警</Text>
          <Button icon={<ReloadOutlined spin={eventsQuery.isFetching} />} onClick={() => eventsQuery.refetch()} />
        </Space>
      </Card>
      <EventsTable rows={rows} loading={eventsQuery.isLoading} />
    </Space>
  );
}

/** 最近告警：窄屏改卡片，避免「内容」列被右侧裁掉 */
function EventsTable({ rows, loading }: { rows: AlertEvent[]; loading: boolean }) {
  const { isMobile } = useBreakpoint();
  const [page, setPage] = useState(1);
  const pageSize = 15;
  const paged = isMobile ? rows.slice((page - 1) * pageSize, page * pageSize) : rows;

  const levelTag = (v: string) => (
    <Tag color={v === 'critical' ? 'red' : 'orange'}>{v === 'critical' ? '严重' : '警告'}</Tag>
  );

  if (isMobile) {
    return (
      <>
        <MobileCardList<AlertEvent>
          items={paged}
          rowKey={(r) => String(r.id)}
          loading={loading}
          empty="暂无告警记录"
          render={(r) => (
            <Space direction="vertical" size={6} style={{ width: '100%' }}>
              <Space style={{ width: '100%', justifyContent: 'space-between' }} align="start">
                <Text strong style={{ fontSize: 13 }}>
                  {r.rule_name}
                </Text>
                {levelTag(r.level)}
              </Space>
              <Text style={{ fontSize: 13 }}>{r.message}</Text>
              <Text type="secondary" style={{ fontSize: 11 }}>
                {formatTime(r.created_at)}
              </Text>
            </Space>
          )}
        />
        <Pagination
          size="small"
          align="center"
          current={page}
          pageSize={pageSize}
          total={rows.length}
          showSizeChanger={false}
          onChange={setPage}
        />
      </>
    );
  }

  return (
    <Card styles={{ body: { padding: 0 } }}>
      <Table<AlertEvent>
        rowKey="id"
        size="middle"
        loading={loading}
        dataSource={rows}
        pagination={{ pageSize }}
        scroll={{ x: 720 }}
        locale={{ emptyText: <Empty description="暂无告警记录" image={Empty.PRESENTED_IMAGE_SIMPLE} /> }}
        columns={[
          { title: '级别', dataIndex: 'level', width: 90, render: levelTag },
          { title: '规则', dataIndex: 'rule_name', width: 140 },
          { title: '内容', dataIndex: 'message' },
          {
            title: '时间',
            dataIndex: 'created_at',
            width: 160,
            render: (ts: number) => (
              <Text type="secondary" style={{ fontSize: 12 }}>
                {formatTime(ts)}
              </Text>
            ),
          },
        ]}
      />
    </Card>
  );
}

function ChannelsTab() {
  const qc = useQueryClient();
  const { message } = AntApp.useApp();
  const [open, setOpen] = useState(false);
  const [form] = Form.useForm<{ name: string; kind: string; url: string; secret?: string }>();

  const query = useQuery({ queryKey: ['alert-channels'], queryFn: alertApi.channels });

  const createMutation = useMutation({
    mutationFn: (v: { name: string; kind: string; url: string; secret?: string }) => alertApi.createChannel(v),
    onSuccess: () => {
      message.success('通知渠道已创建');
      setOpen(false);
      form.resetFields();
      void qc.invalidateQueries({ queryKey: ['alert-channels'] });
    },
    onError: (e: Error) => message.error(e.message),
  });

  const removeMutation = useMutation({
    mutationFn: (id: number) => alertApi.removeChannel(id),
    onSuccess: () => {
      message.success('已删除');
      void qc.invalidateQueries({ queryKey: ['alert-channels'] });
    },
  });

  const rows = query.data ?? [];

  return (
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      <Card size="small" styles={{ body: { padding: 12 } }}>
        <Space style={{ width: '100%', justifyContent: 'space-between' }}>
          <Text strong>通知渠道</Text>
          <Button type="primary" icon={<PlusOutlined />} onClick={() => setOpen(true)}>
            新建渠道
          </Button>
        </Space>
      </Card>

      <Card styles={{ body: { padding: 0 } }}>
        <Table<NotifyChannel>
          rowKey="id"
          size="middle"
          loading={query.isLoading}
          dataSource={rows}
          pagination={false}
          locale={{ emptyText: <Empty description="尚未配置通知渠道" image={Empty.PRESENTED_IMAGE_SIMPLE} /> }}
          columns={[
            { title: '名称', dataIndex: 'name', render: (v: string) => <Text strong>{v}</Text> },
            {
              title: '类型',
              dataIndex: 'kind',
              width: 110,
              render: (v: string) => <Tag color="blue">{v}</Tag>,
            },
            {
              title: '地址',
              dataIndex: 'url',
              render: (v: string) => <span className="dp-mono dp-wrap">{v}</span>,
            },
            {
              title: '操作',
              key: 'actions',
              width: 80,
              render: (_: unknown, r: NotifyChannel) => (
                <Button size="small" danger type="text" icon={<DeleteOutlined />} onClick={() => removeMutation.mutate(r.id)} />
              ),
            },
          ]}
        />
      </Card>

      <Modal
        open={open}
        title="新建通知渠道"
        onCancel={() => setOpen(false)}
        onOk={() => form.submit()}
        confirmLoading={createMutation.isPending}
        okText="创建"
        cancelText="取消"
      >
        <Form
          form={form}
          layout="vertical"
          initialValues={{ kind: 'webhook' }}
          onFinish={(v) => createMutation.mutate(v)}
          style={{ marginTop: 12 }}
        >
          <Form.Item name="name" label="名称" rules={[{ required: true, message: '请输入名称' }]}>
            <Input placeholder="运维群机器人" />
          </Form.Item>
          <Form.Item name="kind" label="类型">
            <Select
              options={[
                { value: 'webhook', label: '通用 Webhook' },
                { value: 'dingtalk', label: '钉钉机器人' },
                { value: 'wecom', label: '企业微信机器人' },
              ]}
            />
          </Form.Item>
          <Form.Item
            name="url"
            label="Webhook 地址"
            rules={[
              { required: true, message: '请输入地址' },
              { pattern: /^https?:\/\/.+/, message: '需以 http(s):// 开头' },
            ]}
          >
            <Input prefix={<SendOutlined />} placeholder="https://oapi.dingtalk.com/robot/send?access_token=..." />
          </Form.Item>
        </Form>
      </Modal>
    </Space>
  );
}
