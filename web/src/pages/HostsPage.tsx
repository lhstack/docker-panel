import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  App as AntApp,
  Badge,
  Button,
  Card,
  Col,
  Dropdown,
  Empty,
  Form,
  Input,
  Modal,
  Progress,
  Row,
  Select,
  Space,
  Switch,
  Table,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import {
  ApiOutlined,
  CheckCircleOutlined,
  CloseCircleOutlined,
  EditOutlined,
  MoreOutlined,
  PlusOutlined,
  ReloadOutlined,
} from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';
import { hostApi } from '../api/endpoints';
import { useHost } from '../contexts/HostContext';
import { useBreakpoint } from '../hooks/useBreakpoint';
import { formatBytes, formatPercent, formatTime, fromNow } from '../utils/format';
import type { Host } from '../api/types';

const { Text, Title } = Typography;

interface HostForm {
  name: string;
  kind: 'unix' | 'tcp';
  address: string;
  tls: boolean;
  cert_dir?: string;
  enabled: boolean;
  is_default: boolean;
  remark?: string;
  tags?: string;
}

/**
 * 百分比格式化。
 *
 * 不能直接用 toFixed(0)：一台近乎空闲的主机 CPU 是 0.07%，
 * 四舍五入成 "0%" 会让用户以为没采到数据（这正是「集群列表 CPU/内存不显示」的现象）。
 * 小于 10% 时保留一位小数，0 也显示为 "0.0%" 而不是 "0%"。
 */
function fmtPct(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '-';
  // 0 也写成 "0.0%" 而不是 "0%"：后者看起来像「没拿到数据」，
  // 而空闲主机的 CPU 确实就是 0，要让它读起来像「一个真实的值」。
  if (v === 0) return '0.0%';
  if (v < 10) return `${v.toFixed(1)}%`;
  return `${Math.round(v)}%`;
}

/**
 * 内存的「百分比 + 绝对值」组合文本。
 *
 * 空闲主机的内存占用往往只有 0.1%，进度条几乎是空的、数字也像 0，
 * 让人以为没采到数据。这里补上 `已用 / 总量` 的字节数，
 * 一眼就能确认采样是活的。
 */
function fmtMem(row: Host): string {
  const pct = fmtPct(row.mem);
  if (row.mem_limit && row.mem_limit > 0) {
    const used = row.mem_used ?? ((row.mem ?? 0) / 100) * row.mem_limit;
    return `${pct} · ${formatBytes(used)} / ${formatBytes(row.mem_limit)}`;
  }
  return pct;
}

/** 把逗号分隔的标签串转成数组，供表格渲染 */
function tagList(tags: string | undefined | null): string[] {
  return (tags ?? '')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
}

export default function HostsPage() {
  const qc = useQueryClient();
  const { message, modal } = AntApp.useApp();
  const { setHostId, hostId } = useHost();
  const navigate = useNavigate();
  const { isMobile, isCompact } = useBreakpoint();

  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<Host | null>(null);
  const [form] = Form.useForm<HostForm>();
  const [testingId, setTestingId] = useState<number | null>(null);
  const [keyword, setKeyword] = useState('');
  const [tagFilter, setTagFilter] = useState<string | undefined>();

  const query = useQuery({
    queryKey: ['hosts'],
    queryFn: hostApi.list,
    refetchInterval: 30_000,
  });

  const saveMutation = useMutation({
    mutationFn: (v: HostForm) => {
      // 表单用 boolean，接口用 0/1，这里统一转换
      const payload = {
        name: v.name,
        kind: v.kind,
        address: v.address,
        tls: v.tls,
        cert_dir: v.cert_dir,
        enabled: v.enabled,
        is_default: v.is_default,
        remark: v.remark,
        tags: v.tags,
      };
      return editing ? hostApi.update(editing.id, payload) : hostApi.create(payload);
    },
    onSuccess: () => {
      message.success(editing ? '集群已更新' : '集群已添加');
      setOpen(false);
      setEditing(null);
      form.resetFields();
      void qc.invalidateQueries({ queryKey: ['hosts'] });
    },
    onError: (e: Error) => message.error(e.message),
  });

  const removeMutation = useMutation({
    mutationFn: (id: number) => hostApi.remove(id),
    onSuccess: () => {
      message.success('集群已删除');
      void qc.invalidateQueries({ queryKey: ['hosts'] });
    },
    onError: (e: Error) => message.error(e.message),
  });

  const setDefaultMutation = useMutation({
    mutationFn: (id: number) => hostApi.update(id, { is_default: true }),
    onSuccess: () => {
      message.success('已设为默认集群');
      void qc.invalidateQueries({ queryKey: ['hosts'] });
    },
    onError: (e: Error) => message.error(e.message),
  });

  const toggleEnabledMutation = useMutation({
    mutationFn: ({ id, enabled }: { id: number; enabled: boolean }) =>
      hostApi.update(id, { enabled }),
    onSuccess: (_d, v) => {
      message.success(v.enabled ? '集群已启用' : '集群已禁用');
      void qc.invalidateQueries({ queryKey: ['hosts'] });
    },
    onError: (e: Error) => message.error(e.message),
  });

  const testHost = async (h: Host) => {
    setTestingId(h.id);
    try {
      const res = await hostApi.test(h.id);
      if (res.ok) {
        message.success(`连接成功 · Docker ${res.version ?? ''} · ${res.latency_ms}ms`);
      } else {
        message.error(`连接失败：${res.message}`);
      }
      void qc.invalidateQueries({ queryKey: ['hosts'] });
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setTestingId(null);
    }
  };

  const openCreate = () => {
    setEditing(null);
    form.setFieldsValue({
      kind: 'unix',
      address: '/var/run/docker.sock',
      tls: false,
      enabled: true,
      is_default: false,
      tags: '',
    });
    setOpen(true);
  };

  const openEdit = (h: Host) => {
    setEditing(h);
    form.setFieldsValue({
      name: h.name,
      kind: h.kind,
      address: h.address,
      tls: h.tls === 1,
      cert_dir: h.cert_dir ?? undefined,
      enabled: h.enabled === 1,
      is_default: h.is_default === 1,
      remark: h.remark ?? undefined,
      tags: h.tags ?? '',
    });
    setOpen(true);
  };

  const rows = query.data ?? [];

  /** 全部标签去重，用于筛选下拉 */
  const allTags = useMemo(() => {
    const set = new Set<string>();
    rows.forEach((h) => tagList(h.tags).forEach((t) => set.add(t)));
    return [...set].sort();
  }, [rows]);

  const visibleRows = useMemo(() => {
    const kw = keyword.trim().toLowerCase();
    return rows.filter((h) => {
      if (tagFilter && !tagList(h.tags).includes(tagFilter)) return false;
      if (!kw) return true;
      return (
        h.name.toLowerCase().includes(kw) ||
        h.address.toLowerCase().includes(kw) ||
        (h.remark ?? '').toLowerCase().includes(kw)
      );
    });
  }, [rows, keyword, tagFilter]);

  const summary = useMemo(() => {
    const online = rows.filter((h) => h.online).length;
    const containers = rows.reduce((sum, h) => sum + (h.containers ?? 0), 0);
    const running = rows.reduce((sum, h) => sum + (h.containers_running ?? 0), 0);
    const cpuSamples = rows.map((h) => h.cpu).filter((v): v is number => v !== null);
    const avgCpu = cpuSamples.length
      ? cpuSamples.reduce((a, b) => a + b, 0) / cpuSamples.length
      : null;
    return { total: rows.length, online, containers, running, avgCpu };
  }, [rows]);

  return (
    <Space direction="vertical" size={isMobile ? 12 : 16} style={{ width: '100%' }}>
      <Card size="small" styles={{ body: { padding: 12 } }}>
        <Space style={{ width: '100%', justifyContent: 'space-between' }} wrap>
          <Space size={8} direction={isMobile ? 'vertical' : 'horizontal'} align={isMobile ? 'start' : 'center'}>
            <Title level={5} style={{ margin: 0 }}>
              集群管理
            </Title>
            <Text type="secondary" style={{ fontSize: 12 }}>
              集群连接信息持久化在数据库中，可随时增删改查
            </Text>
          </Space>
          <Space size={8} wrap>
            <Input.Search
              allowClear
              placeholder="搜索名称 / 地址 / 备注"
              style={{ width: isMobile ? 160 : 220 }}
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
            />
            <Select
              allowClear
              placeholder="按标签筛选"
              style={{ width: 140 }}
              value={tagFilter}
              onChange={(v) => setTagFilter(v)}
              options={allTags.map((t) => ({ value: t, label: t }))}
            />
            <Tooltip title="刷新">
              <Button
                icon={<ReloadOutlined spin={query.isFetching} />}
                onClick={() => query.refetch()}
              />
            </Tooltip>
            <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
              添加集群
            </Button>
          </Space>
        </Space>
      </Card>

      {rows.length > 0 && (
        <Row gutter={[12, 12]}>
          <Col xs={12} sm={12} md={6}>
            <Card size="small" styles={{ body: { padding: 12 } }}>
              <Text type="secondary" style={{ fontSize: 12 }}>
                集群
              </Text>
              <div className="dp-stat-value">
                {summary.online}
                <Text type="secondary" style={{ fontSize: 13, marginInlineStart: 4 }}>
                  / {summary.total} 在线
                </Text>
              </div>
            </Card>
          </Col>
          <Col xs={12} sm={12} md={6}>
            <Card size="small" styles={{ body: { padding: 12 } }}>
              <Text type="secondary" style={{ fontSize: 12 }}>
                容器
              </Text>
              <div className="dp-stat-value">
                {summary.running}
                <Text type="secondary" style={{ fontSize: 13, marginInlineStart: 4 }}>
                  / {summary.containers} 运行
                </Text>
              </div>
            </Card>
          </Col>
          <Col xs={12} sm={12} md={6}>
            <Card size="small" styles={{ body: { padding: 12 } }}>
              <Text type="secondary" style={{ fontSize: 12 }}>
                平均 CPU
              </Text>
              <div className="dp-stat-value">{formatPercent(summary.avgCpu)}</div>
            </Card>
          </Col>
          <Col xs={12} sm={12} md={6}>
            <Card size="small" styles={{ body: { padding: 12 } }}>
              <Text type="secondary" style={{ fontSize: 12 }}>
                当前集群
              </Text>
              <div style={{ fontSize: 15, marginTop: 6 }}>
                {rows.find((h) => h.id === hostId)?.name ?? '未选择'}
              </div>
            </Card>
          </Col>
        </Row>
      )}

      {isCompact ? (
        <Space direction="vertical" size={10} style={{ width: '100%' }}>
          {visibleRows.length === 0 && (
            <Card size="small">
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description={rows.length === 0 ? '还没有任何集群' : '没有匹配的集群'}
              >
                {rows.length === 0 && (
                  <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
                    添加集群
                  </Button>
                )}
              </Empty>
            </Card>
          )}
          {visibleRows.map((row) => (
            <Card key={row.id} size="small" styles={{ body: { padding: 12 } }}>
              <Space direction="vertical" size={8} style={{ width: '100%' }}>
                <Space size={6} wrap style={{ width: '100%' }}>
                  <Badge
                    status={row.online ? 'success' : 'error'}
                    text={<Text strong>{row.name}</Text>}
                  />
                  {row.is_default === 1 && <Tag color="blue">默认</Tag>}
                  {row.enabled === 0 && <Tag>已禁用</Tag>}
                  {tagList(row.tags).map((t) => (
                    <Tag key={t} color="geekblue">
                      {t}
                    </Tag>
                  ))}
                </Space>
                <Space size={6} wrap>
                  <Tag>{row.kind}</Tag>
                  <span className="dp-mono dp-wrap" style={{ fontSize: 12 }}>
                    {row.address}
                  </span>
                  {row.tls === 1 && <Tag color="green">TLS</Tag>}
                </Space>
                <Space size={10} wrap>
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    {row.online ? '在线' : row.enabled === 0 ? '已禁用' : '离线'}
                  </Text>
                  {row.containers !== null && (
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      容器 {row.containers_running ?? 0}/{row.containers}
                    </Text>
                  )}
                  {row.cpu !== null && (
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      CPU {fmtPct(row.cpu)} · 内存 {fmtMem(row)}
                    </Text>
                  )}
                  {row.server_version && (
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      Docker {row.server_version}
                    </Text>
                  )}
                </Space>
                {!row.online && row.last_error && (
                  <Text type="danger" style={{ fontSize: 11 }} ellipsis={{ tooltip: row.last_error }}>
                    {row.last_error}
                  </Text>
                )}
                <Space size={6} wrap>
                  <Button
                    size="small"
                    type={row.id === hostId ? 'primary' : 'default'}
                    icon={<ApiOutlined />}
                    onClick={() => {
                      setHostId(row.id);
                      message.success(`已切换到 ${row.name}`);
                    }}
                  >
                    切换
                  </Button>
                  <Button
                    size="small"
                    loading={testingId === row.id}
                    onClick={() => testHost(row)}
                  >
                    测试
                  </Button>
                  <Button size="small" onClick={() => openEdit(row)}>
                    编辑
                  </Button>
                  <Dropdown
                    trigger={['click']}
                    menu={{
                      items: [
                        { key: 'metrics', label: '查看监控指标' },
                        {
                          key: 'default',
                          label: '设为默认集群',
                          disabled: row.is_default === 1 || row.enabled === 0,
                        },
                        { key: 'toggle', label: row.enabled === 1 ? '禁用集群' : '启用集群' },
                        { type: 'divider' as const },
                        { key: 'delete', label: '删除集群', danger: true },
                      ],
                      onClick: ({ key }) => {
                        if (key === 'metrics') navigate('/system');
                        if (key === 'default') setDefaultMutation.mutate(row.id);
                        if (key === 'toggle')
                          toggleEnabledMutation.mutate({ id: row.id, enabled: row.enabled === 0 });
                        if (key === 'delete')
                          modal.confirm({
                            title: '删除集群',
                            content: `确定删除集群 ${row.name} 吗？该集群的监控数据会一并清理。`,
                            okButtonProps: { danger: true },
                            onOk: () => removeMutation.mutateAsync(row.id),
                          });
                      },
                    }}
                  >
                    <Button size="small" icon={<MoreOutlined />}>
                      更多
                    </Button>
                  </Dropdown>
                </Space>
              </Space>
            </Card>
          ))}
        </Space>
      ) : (
        <Card styles={{ body: { padding: 0 } }}>
          <div className="dp-table-wrap">
            <Table<Host>
              rowKey="id"
              size="middle"
              loading={query.isLoading}
              dataSource={visibleRows}
              pagination={false}
              scroll={{ x: 900 }}
              locale={{
                emptyText: (
                  <Empty
                    image={Empty.PRESENTED_IMAGE_SIMPLE}
                    description={
                      rows.length === 0 ? '还没有任何集群，先添加一台开始管理' : '没有匹配的集群'
                    }
                  >
                    {rows.length === 0 && (
                      <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
                        添加集群
                      </Button>
                    )}
                  </Empty>
                ),
              }}
              columns={[
                {
                  title: '集群',
                  dataIndex: 'name',
                  width: 220,
                  render: (name: string, row: Host) => (
                    <Space direction="vertical" size={2}>
                      <Space size={6} wrap>
                        <Badge status={row.online ? 'success' : 'error'} />
                        <Text strong>{name}</Text>
                        {row.is_default === 1 && <Tag color="blue">默认</Tag>}
                        {row.enabled === 0 && <Tag>已禁用</Tag>}
                        {tagList(row.tags).map((t) => (
                          <Tag key={t} color="geekblue">
                            {t}
                          </Tag>
                        ))}
                      </Space>
                      <Text type="secondary" style={{ fontSize: 11 }} ellipsis={{ tooltip: row.remark }}>
                        {row.remark ?? ''}
                      </Text>
                    </Space>
                  ),
                },
                {
                  title: '地址',
                  dataIndex: 'address',
                  width: 300,
                  render: (v: string, row: Host) => (
                    <Space direction="vertical" size={2}>
                      <Space size={6}>
                        <Tag>{row.kind}</Tag>
                        <span className="dp-mono" style={{ fontSize: 12 }}>
                          {v}
                        </span>
                        {row.tls === 1 && <Tag color="green">TLS</Tag>}
                      </Space>
                      {row.server_version && (
                        <Text type="secondary" style={{ fontSize: 11 }}>
                          Docker {row.server_version}
                        </Text>
                      )}
                    </Space>
                  ),
                },
                {
                  title: '状态',
                  key: 'online',
                  width: 100,
                  render: (_: unknown, row: Host) => (
                    <Tooltip
                      title={
                        row.online
                          ? `延迟 ${row.last_latency_ms ?? '-'} ms · ${fromNow(row.last_seen_at)}`
                          : row.last_error ?? '未知错误'
                      }
                    >
                      <Space size={4}>
                        {row.online ? (
                          <CheckCircleOutlined style={{ color: '#52c41a' }} />
                        ) : (
                          <CloseCircleOutlined style={{ color: '#ff4d4f' }} />
                        )}
                        <Text style={{ fontSize: 12 }}>
                          {row.online ? '在线' : row.enabled === 0 ? '已禁用' : '离线'}
                        </Text>
                      </Space>
                    </Tooltip>
                  ),
                },
                {
                  title: '容器 / 镜像',
                  key: 'containers',
                  width: 120,
                  render: (_: unknown, row: Host) =>
                    row.containers === null ? (
                      <Text type="secondary">-</Text>
                    ) : (
                      <Space size={4}>
                        <Tag color="blue">
                          {row.containers_running ?? 0}/{row.containers}
                        </Tag>
                        <Tag>{row.images ?? 0}</Tag>
                      </Space>
                    ),
                },
                {
                  title: 'CPU / 内存',
                  key: 'metrics',
                  width: 230,
                  render: (_: unknown, row: Host) =>
                    row.cpu === null ? (
                      <Text type="secondary" style={{ fontSize: 12 }}>
                        暂无采样
                      </Text>
                    ) : (
                      <Space direction="vertical" size={2} style={{ width: '100%' }}>
                        <Tooltip title={`CPU ${fmtPct(row.cpu)}`}>
                          <Progress
                            percent={Math.min(100, Math.max(row.cpu ?? 0, 0.4))}
                            size="small"
                            strokeColor="#1677ff"
                            format={() => `CPU ${fmtPct(row.cpu)}`}
                          />
                        </Tooltip>
                        <Tooltip title={`内存 ${fmtMem(row)}`}>
                          <Progress
                            percent={Math.min(100, Math.max(row.mem ?? 0, 0.4))}
                            size="small"
                            strokeColor="#52c41a"
                            format={() => fmtMem(row)}
                          />
                        </Tooltip>
                        <Text type="secondary" style={{ fontSize: 11 }}>
                          {formatTime(row.last_sample_at, 'HH:mm:ss')}
                        </Text>
                      </Space>
                    ),
                },
                {
                  title: '操作',
                  key: 'actions',
                  width: 150,
                  fixed: 'right' as const,
                  render: (_: unknown, row: Host) => (
                    <Space size={2}>
                      <Tooltip title="切换到此集群">
                        <Button
                          size="small"
                          type={row.id === hostId ? 'primary' : 'text'}
                          icon={<ApiOutlined />}
                          onClick={() => {
                            setHostId(row.id);
                            message.success(`已切换到 ${row.name}`);
                          }}
                        />
                      </Tooltip>
                      <Tooltip title="测试连接">
                        <Button
                          size="small"
                          type="text"
                          loading={testingId === row.id}
                          icon={<CheckCircleOutlined />}
                          onClick={() => testHost(row)}
                        />
                      </Tooltip>
                      <Tooltip title="编辑">
                        <Button
                          size="small"
                          type="text"
                          icon={<EditOutlined />}
                          onClick={() => openEdit(row)}
                        />
                      </Tooltip>
                      <Dropdown
                        trigger={['click']}
                        menu={{
                          items: [
                            { key: 'metrics', label: '查看监控指标' },
                            {
                              key: 'default',
                              label: '设为默认集群',
                              disabled: row.is_default === 1 || row.enabled === 0,
                            },
                            {
                              key: 'toggle',
                              label: row.enabled === 1 ? '禁用集群' : '启用集群',
                            },
                            { type: 'divider' as const },
                            { key: 'delete', label: '删除集群', danger: true },
                          ],
                          onClick: ({ key, domEvent }) => {
                            domEvent.stopPropagation();
                            if (key === 'metrics') navigate('/system');
                            if (key === 'default') setDefaultMutation.mutate(row.id);
                            if (key === 'toggle')
                              toggleEnabledMutation.mutate({
                                id: row.id,
                                enabled: row.enabled === 0,
                              });
                            if (key === 'delete')
                              modal.confirm({
                                title: '删除集群',
                                content: `确定删除集群 ${row.name} 吗？该集群的监控数据会一并清理。`,
                                okButtonProps: { danger: true },
                                onOk: () => removeMutation.mutateAsync(row.id),
                              });
                          },
                        }}
                      >
                        <Button size="small" type="text" icon={<MoreOutlined />} />
                      </Dropdown>
                    </Space>
                  ),
                },
              ]}
            />
          </div>
        </Card>
      )}

      <Modal
        open={open}
        title={editing ? '编辑集群' : '添加集群'}
        onCancel={() => {
          setOpen(false);
          setEditing(null);
        }}
        onOk={() => form.submit()}
        confirmLoading={saveMutation.isPending}
        okText="保存"
        cancelText="取消"
        width={560}
      >
        <Form
          form={form}
          layout="vertical"
          onFinish={(v) => saveMutation.mutate(v)}
          style={{ marginTop: 12 }}
          onValuesChange={(changed) => {
            // 切换类型时给出合理的默认地址
            if (changed.kind === 'tcp' && !form.getFieldValue('address')) {
              form.setFieldValue('address', '127.0.0.1:2375');
            }
            if (changed.kind === 'unix') {
              form.setFieldValue('address', '/var/run/docker.sock');
            }
          }}
        >
          <Form.Item name="name" label="名称" rules={[{ required: true, message: '请输入名称' }]}>
            <Input placeholder="生产环境" />
          </Form.Item>
          <Space size={12} style={{ display: 'flex' }}>
            <Form.Item name="kind" label="连接方式" style={{ flex: 1 }}>
              <Select
                options={[
                  { value: 'unix', label: 'Unix Socket' },
                  { value: 'tcp', label: 'TCP' },
                ]}
              />
            </Form.Item>
          </Space>
          <Form.Item
            name="address"
            label="地址"
            rules={[{ required: true, message: '请输入地址' }]}
            extra="Unix: /var/run/docker.sock；TCP: 127.0.0.1:2375"
          >
            <Input placeholder="/var/run/docker.sock" />
          </Form.Item>

          <Form.Item
            noStyle
            shouldUpdate={(prev, cur) => prev.kind !== cur.kind || prev.tls !== cur.tls}
          >
            {({ getFieldValue }) => (
              <>
                {getFieldValue('kind') === 'tcp' && (
                  <Form.Item name="tls" label="启用 TLS" valuePropName="checked">
                    <Switch />
                  </Form.Item>
                )}
                {getFieldValue('kind') === 'tcp' && getFieldValue('tls') && (
                  <Form.Item
                    name="cert_dir"
                    label="证书目录"
                    extra="目录下需包含 ca.pem / cert.pem / key.pem"
                  >
                    <Input placeholder="/data/certs" />
                  </Form.Item>
                )}
              </>
            )}
          </Form.Item>

          <Form.Item name="tags" label="标签" extra="逗号分隔，例如 prod,北京；用于分组筛选">
            <Input placeholder="prod,北京" />
          </Form.Item>

          <Form.Item name="remark" label="备注">
            <Input.TextArea rows={2} placeholder="可选说明" />
          </Form.Item>

          <Space size={24}>
            <Form.Item
              name="enabled"
              label="启用"
              valuePropName="checked"
              style={{ marginBottom: 0 }}
            >
              <Switch />
            </Form.Item>
            <Form.Item
              name="is_default"
              label="设为默认"
              valuePropName="checked"
              style={{ marginBottom: 0 }}
            >
              <Switch />
            </Form.Item>
          </Space>
        </Form>
      </Modal>
    </Space>
  );
}
