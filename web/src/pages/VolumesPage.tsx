import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  App as AntApp,
  Alert,
  Button,
  Card,
  Checkbox,
  Col,
  Divider,
  Empty,
  Form,
  Input,
  Modal,
  Row,
  Select,
  Space,
  Table,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import {
  DatabaseOutlined,
  DeleteOutlined,
  MinusCircleOutlined,
  PlusOutlined,
  ReloadOutlined,
  RightOutlined,
} from '@ant-design/icons';
import { volumeApi } from '../api/endpoints';
import { BatchToolbar, useBatchDeleteFlow } from '../components/BatchDelete';
import { useBatchDelete } from '../hooks/useBatchDelete';
import { useHost } from '../contexts/HostContext';
import { useAuth } from '../contexts/AuthContext';
import { useBreakpoint } from '../hooks/useBreakpoint';
import type { Volume, VolumeCreatePayload } from '../api/types';

const { Text } = Typography;

/** 卷类型：local 默认卷 / NFS / CIFS / 绑定宿主机目录 / 自定义驱动 */
type VolumeKind = 'local' | 'nfs' | 'cifs' | 'bind' | 'custom';

interface VolumeFormValues {
  name: string;
  kind: VolumeKind;
  driver?: string;
  nfsAddr?: string;
  nfsDevice?: string;
  nfsVersion?: string;
  nfsMode?: 'rw' | 'ro';
  cifsAddr?: string;
  cifsShare?: string;
  cifsUsername?: string;
  cifsPassword?: string;
  cifsVersion?: string;
  bindDevice?: string;
  extraOpts?: { key: string; value: string }[];
  labels?: { key: string; value: string }[];
}

const KIND_OPTIONS = [
  { value: 'local', label: '本地卷（Docker 管理的目录）' },
  { value: 'nfs', label: 'NFS 远端存储' },
  { value: 'cifs', label: 'SMB / CIFS 共享（Windows 或 NAS）' },
  { value: 'bind', label: '绑定宿主机目录' },
  { value: 'custom', label: '自定义驱动' },
];

/** 依据表单生成 Docker 需要的 driver + driver_opts */
export function buildVolumePayload(v: VolumeFormValues): VolumeCreatePayload {
  const opts: Record<string, string> = {};
  switch (v.kind) {
    case 'nfs': {
      const rw = v.nfsMode === 'ro' ? 'ro' : 'rw';
      const ver = v.nfsVersion?.trim();
      opts.type = 'nfs';
      opts.o = [`addr=${v.nfsAddr?.trim() ?? ''}`, rw, ver ? `nfsvers=${ver}` : '']
        .filter(Boolean)
        .join(',');
      opts.device = `:${v.nfsDevice?.trim() ?? ''}`;
      break;
    }
    case 'cifs': {
      const parts = [`addr=${v.cifsAddr?.trim() ?? ''}`];
      if (v.cifsUsername?.trim()) parts.push(`username=${v.cifsUsername.trim()}`);
      if (v.cifsPassword) parts.push(`password=${v.cifsPassword}`);
      if (v.cifsVersion?.trim()) parts.push(`vers=${v.cifsVersion.trim()}`);
      opts.type = 'cifs';
      opts.o = parts.join(',');
      opts.device = `//${v.cifsAddr?.trim() ?? ''}/${(v.cifsShare ?? '').trim()}`;
      break;
    }
    case 'bind':
      opts.type = 'none';
      opts.o = 'bind';
      opts.device = v.bindDevice?.trim() ?? '';
      break;
    default:
      break;
  }
  // 自定义补充项覆盖模板值，方便处理 vers=、sec= 这类特殊需求
  (v.extraOpts ?? [])
    .filter((o) => o?.key?.trim())
    .forEach((o) => {
      opts[o.key.trim()] = o.value ?? '';
    });
  const labels: Record<string, string> = {};
  (v.labels ?? [])
    .filter((l) => l?.key?.trim())
    .forEach((l) => {
      labels[l.key.trim()] = l.value ?? '';
    });
  return {
    name: v.name.trim(),
    driver: v.kind === 'custom' ? v.driver?.trim() || 'local' : 'local',
    driver_opts: opts,
    labels,
  };
}

const optRows = (data?: Record<string, string>) => {
  const entries = Object.entries(data ?? {});
  if (!entries.length) return null;
  return (
    <Space direction="vertical" size={1} style={{ width: '100%' }}>
      {entries.slice(0, 3).map(([k, v]) => (
        <Text key={k} type="secondary" className="dp-mono" style={{ fontSize: 11 }}>
          {k}={v}
        </Text>
      ))}
      {entries.length > 3 && (
        <Text type="secondary" style={{ fontSize: 11 }}>
          等 {entries.length} 项
        </Text>
      )}
    </Space>
  );
};

export default function VolumesPage() {
  const { hostId } = useHost();
  const { canOperate } = useAuth();
  const { isMobile, isCompact } = useBreakpoint();
  const { message, modal } = AntApp.useApp();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [form] = Form.useForm<VolumeFormValues>();
  const kind = Form.useWatch('kind', form) ?? 'local';
  // 监听整个表单：preview 必须跟任意字段变化同步，否则用户填完服务器/路径还是看到空预览
  const watched = Form.useWatch([], form) as Partial<VolumeFormValues> | undefined;
  const openDetail = (name: string) => navigate(`/volumes/${encodeURIComponent(name)}`);

  const query = useQuery({
    queryKey: ['volumes', hostId],
    queryFn: () => volumeApi.list(hostId),
    enabled: hostId !== undefined,
    refetchInterval: 30_000,
  });

  const createMutation = useMutation({
    mutationFn: (body: VolumeCreatePayload) => volumeApi.create(body, hostId),
    onSuccess: () => {
      message.success('存储卷已创建');
      setOpen(false);
      form.resetFields();
      void qc.invalidateQueries({ queryKey: ['volumes'] });
    },
    onError: (e: Error) => message.error(e.message),
  });

  const removeMutation = useMutation({
    mutationFn: (name: string) => volumeApi.remove(name, hostId, false),
    onSuccess: () => {
      message.success('存储卷已删除');
      void qc.invalidateQueries({ queryKey: ['volumes'] });
    },
    onError: (e: Error) => message.error(e.message),
  });

  const data = useMemo(() => query.data ?? [], [query.data]);

  /**
   * 批量删除存储卷。
   *
   * 不传 force：被容器使用的卷必须报错而不是被强行删掉后留下悬空挂载点。
   * 失败的卷会在结果里逐条列名，用户可先去处理容器再重试。
   */
  const batch = useBatchDelete<Volume>({
    items: data,
    rowKey: (v) => v.name,
    rowLabel: (v) => v.name,
    remove: (v) => volumeApi.remove(v.name, hostId, false),
    onFinished: () => void qc.invalidateQueries({ queryKey: ['volumes'] }),
  });
  const batchFlow = useBatchDeleteFlow();

  const runBatchDelete = async () => {
    const ok = await batchFlow.confirm({
      noun: '存储卷',
      count: batch.selectedCount,
      warning: '卷中的持久化数据会永久丢失；仍被容器使用的卷会被跳过并列入失败。',
    });
    if (!ok) return;
    const res = await batch.run();
    batchFlow.report('存储卷', res);
  };

  /** 表单实时预览：让用户提交前就知道会传哪些 driver_opts */
  const preview = useMemo(() => {
    if (!watched) return null;
    try {
      return buildVolumePayload({ ...watched, name: 'preview' } as VolumeFormValues);
    } catch {
      return null;
    }
  }, [watched]);

  const columns = [
    {
      title: '名称',
      dataIndex: 'name',
      key: 'name',
      render: (name: string, row: Volume) => (
        <Space direction="vertical" size={2}>
          <Space size={6}>
            <DatabaseOutlined style={{ color: '#722ed1' }} />
            <Text strong style={{ color: '#722ed1' }}>
              {name}
            </Text>
            {row.in_use && <Tag color="blue">使用中</Tag>}
          </Space>
          <Text type="secondary" className="dp-mono dp-wrap" style={{ fontSize: 11 }}>
            {row.mountpoint}
          </Text>
        </Space>
      ),
    },
    { title: '驱动', dataIndex: 'driver', key: 'driver', width: 90, render: (v: string) => <Tag>{v}</Tag> },
    {
      title: '选项',
      key: 'opts',
      className: 'dp-hide-mobile',
      width: 200,
      render: (_: unknown, row: Volume) => optRows(row.driver_opts) ?? <Text type="secondary">-</Text>,
    },
    {
      title: '作用域',
      dataIndex: 'scope',
      key: 'scope',
      width: 90,
      className: 'dp-hide-mobile',
      render: (v: string) => v || '-',
    },
    {
      title: '操作',
      key: 'actions',
      width: 96,
      fixed: 'right' as const,
      render: (_: unknown, row: Volume) => (
        <Space size={0} onClick={(e) => e.stopPropagation()}>
          <Tooltip title="查看详情">
            <Button size="small" type="text" icon={<RightOutlined />} onClick={() => openDetail(row.name)} />
          </Tooltip>
          <Tooltip title={row.in_use ? '仍被容器使用' : '删除存储卷'}>
            <Button
              size="small"
              danger
              type="text"
              icon={<DeleteOutlined />}
              disabled={!canOperate}
              onClick={() =>
                modal.confirm({
                  title: '删除存储卷',
                  content: `确定删除存储卷 ${row.name} 吗？其中的数据将永久丢失。`,
                  okButtonProps: { danger: true },
                  onOk: () => removeMutation.mutateAsync(row.name),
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
          <Text strong>存储卷</Text>
          <Space size={8}>
            <Tooltip title="刷新">
              <Button icon={<ReloadOutlined spin={query.isFetching} />} onClick={() => query.refetch()} />
            </Tooltip>
            {canOperate && (
              <Button
                type="primary"
                icon={<PlusOutlined />}
                onClick={() => {
                  form.setFieldsValue({ kind: 'local' });
                  setOpen(true);
                }}
              >
                新建存储卷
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
          noun="存储卷"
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
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无存储卷" />
            </Card>
          )}
          {data.map((v) => (
            <Card
              key={v.name}
              size="small"
              styles={{ body: { padding: 12 } }}
              hoverable
              onClick={() => openDetail(v.name)}
              style={{ cursor: 'pointer' }}
            >
              <Space direction="vertical" size={6} style={{ width: '100%' }}>
                <Space style={{ width: '100%', justifyContent: 'space-between' }}>
                  <Space size={6}>
                    {canOperate && (
                      <Checkbox
                        checked={batch.selectedSet.has(v.name)}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => batch.toggle(v.name, e.target.checked)}
                      />
                    )}
                    <DatabaseOutlined style={{ color: '#722ed1' }} />
                    <Text strong style={{ color: '#722ed1' }}>
                      {v.name}
                    </Text>
                  </Space>
                  {v.in_use && <Tag color="blue">使用中</Tag>}
                </Space>
                <Text type="secondary" className="dp-mono dp-wrap" style={{ fontSize: 11 }}>
                  {v.mountpoint}
                </Text>
                <Space size={8}>
                  <Tag>{v.driver}</Tag>
                  <Text type="secondary" style={{ fontSize: 11 }}>
                    查看详情
                  </Text>
                  {canOperate && !v.in_use && (
                    <Button
                      size="small"
                      danger
                      type="text"
                      icon={<DeleteOutlined />}
                      onClick={(e) => {
                        e.stopPropagation();
                        removeMutation.mutate(v.name);
                      }}
                    >
                      删除
                    </Button>
                  )}
                </Space>
              </Space>
            </Card>
          ))}
        </Space>
      ) : (
        <Card styles={{ body: { padding: 0 } }}>
          <Table<Volume>
            rowKey="name"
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
            scroll={{ x: 760 }}
            onRow={(row) => ({
              onClick: (e) => {
                // 勾选列在行内，点复选框不应跳详情页
                if ((e.target as HTMLElement).closest('.ant-table-selection-column')) return;
                openDetail(row.name);
              },
              style: { cursor: 'pointer' },
            })}
          />
        </Card>
      )}

      <Modal
        open={open}
        title="新建存储卷"
        width={isMobile ? undefined : 640}
        onCancel={() => setOpen(false)}
        onOk={() => form.submit()}
        confirmLoading={createMutation.isPending}
        okText="创建"
        cancelText="取消"
        destroyOnClose
      >
        <Form
          form={form}
          layout="vertical"
          initialValues={{ kind: 'local' }}
          onFinish={(v) => createMutation.mutate(buildVolumePayload(v))}
          style={{ marginTop: 12 }}
        >
          <Row gutter={12}>
            <Col xs={24} md={12}>
              <Form.Item
                name="name"
                label="卷名称"
                rules={[
                  { required: true, message: '请输入卷名称' },
                  { pattern: /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/, message: '仅允许字母数字与 _ . -' },
                ]}
              >
                <Input placeholder="pgdata" />
              </Form.Item>
            </Col>
            <Col xs={24} md={12}>
              <Form.Item name="kind" label="类型" extra="决定下面要填哪些参数">
                <Select options={KIND_OPTIONS} />
              </Form.Item>
            </Col>
          </Row>

          {kind === 'nfs' && (
            <>
              <Row gutter={12}>
                <Col xs={24} md={12}>
                  <Form.Item
                    name="nfsAddr"
                    label="NFS 服务器"
                    rules={[{ required: true, message: '请输入 NFS 服务器地址' }]}
                  >
                    <Input placeholder="10.0.0.5" />
                  </Form.Item>
                </Col>
                <Col xs={24} md={12}>
                  <Form.Item
                    name="nfsDevice"
                    label="导出路径"
                    rules={[{ required: true, message: '请输入导出路径' }]}
                    extra="例如 /export/pgdata"
                  >
                    <Input placeholder="/export/pgdata" />
                  </Form.Item>
                </Col>
              </Row>
              <Row gutter={12}>
                <Col xs={24} md={12}>
                  <Form.Item name="nfsVersion" label="NFS 版本" extra="留空由系统协商（常用 4）">
                    <Select
                      allowClear
                      placeholder="默认"
                      options={[
                        { value: '3', label: '3' },
                        { value: '4', label: '4' },
                        { value: '4.1', label: '4.1' },
                      ]}
                    />
                  </Form.Item>
                </Col>
                <Col xs={24} md={12}>
                  <Form.Item name="nfsMode" label="挂载方式" initialValue="rw">
                    <Select
                      options={[
                        { value: 'rw', label: '读写（rw）' },
                        { value: 'ro', label: '只读（ro）' },
                      ]}
                    />
                  </Form.Item>
                </Col>
              </Row>
            </>
          )}

          {kind === 'cifs' && (
            <>
              <Row gutter={12}>
                <Col xs={24} md={12}>
                  <Form.Item
                    name="cifsAddr"
                    label="SMB 服务器"
                    rules={[{ required: true, message: '请输入 SMB 服务器地址' }]}
                  >
                    <Input placeholder="192.168.1.20" />
                  </Form.Item>
                </Col>
                <Col xs={24} md={12}>
                  <Form.Item
                    name="cifsShare"
                    label="共享名"
                    rules={[{ required: true, message: '请输入共享名' }]}
                  >
                    <Input placeholder="backup" />
                  </Form.Item>
                </Col>
              </Row>
              <Row gutter={12}>
                <Col xs={24} md={8}>
                  <Form.Item name="cifsUsername" label="用户名">
                    <Input placeholder="guest" autoComplete="off" />
                  </Form.Item>
                </Col>
                <Col xs={24} md={8}>
                  <Form.Item name="cifsPassword" label="密码">
                    <Input.Password placeholder="留空表示匿名" autoComplete="new-password" />
                  </Form.Item>
                </Col>
                <Col xs={24} md={8}>
                  <Form.Item name="cifsVersion" label="SMB 版本">
                    <Select
                      allowClear
                      placeholder="默认"
                      options={[
                        { value: '2.1', label: '2.1' },
                        { value: '3.0', label: '3.0' },
                        { value: '3.1.1', label: '3.1.1' },
                      ]}
                    />
                  </Form.Item>
                </Col>
              </Row>
              <Alert
                type="warning"
                showIcon
                style={{ marginBottom: 12 }}
                message="SMB 密码会以明文写入 Docker 卷的 driver_opts，任何能执行 docker volume inspect 的人都能看到。"
              />
            </>
          )}

          {kind === 'bind' && (
            <Form.Item
              name="bindDevice"
              label="宿主机目录"
              rules={[{ required: true, message: '请输入宿主机目录的绝对路径' }]}
              extra="目录需已存在；数据留在宿主机上，便于备份"
            >
              <Input placeholder="/data/volumes/pgdata" />
            </Form.Item>
          )}

          {kind === 'custom' && (
            <Form.Item
              name="driver"
              label="驱动名称"
              rules={[{ required: true, message: '请输入驱动名' }]}
              extra="需在目标宿主机上已安装（例如 rexray/ebs、local-persist）"
            >
              <Input placeholder="local-persist" />
            </Form.Item>
          )}

          <Divider orientation="left" plain style={{ margin: '4px 0 12px' }}>
            额外驱动选项
          </Divider>
          <Form.List name="extraOpts">
            {(fields, { add, remove }) => (
              <Space direction="vertical" size={6} style={{ width: '100%' }}>
                {fields.map((field) => (
                  <Space key={field.key} align="baseline" style={{ width: '100%' }}>
                    <Form.Item name={[field.name, 'key']} noStyle>
                      <Input placeholder="选项名，如 o" style={{ width: isMobile ? 100 : 140 }} />
                    </Form.Item>
                    <Form.Item name={[field.name, 'value']} noStyle>
                      <Input placeholder="选项值，如 nfsvers=4" style={{ width: isMobile ? 150 : 300 }} />
                    </Form.Item>
                    <Button type="text" icon={<MinusCircleOutlined />} onClick={() => remove(field.name)} />
                  </Space>
                ))}
                <Button type="dashed" block icon={<PlusOutlined />} onClick={() => add({ key: '', value: '' })}>
                  添加驱动选项
                </Button>
              </Space>
            )}
          </Form.List>

          <Divider orientation="left" plain style={{ margin: '12px 0' }}>
            标签
          </Divider>
          <Form.List name="labels">
            {(fields, { add, remove }) => (
              <Space direction="vertical" size={6} style={{ width: '100%' }}>
                {fields.map((field) => (
                  <Space key={field.key} align="baseline" style={{ width: '100%' }}>
                    <Form.Item name={[field.name, 'key']} noStyle>
                      <Input placeholder="标签名，如 app" style={{ width: isMobile ? 100 : 140 }} />
                    </Form.Item>
                    <Form.Item name={[field.name, 'value']} noStyle>
                      <Input placeholder="标签值，如 postgres" style={{ width: isMobile ? 150 : 300 }} />
                    </Form.Item>
                    <Button type="text" icon={<MinusCircleOutlined />} onClick={() => remove(field.name)} />
                  </Space>
                ))}
                <Button type="dashed" block icon={<PlusOutlined />} onClick={() => add({ key: '', value: '' })}>
                  添加标签
                </Button>
              </Space>
            )}
          </Form.List>

          {preview && Object.keys(preview.driver_opts ?? {}).length > 0 && (
            <Card
              size="small"
              title="将发送给 Docker 的 driver_opts"
              style={{ marginTop: 16, background: 'var(--dp-subtle-bg)' }}
            >
              <Space direction="vertical" size={2}>
                <Text className="dp-mono" style={{ fontSize: 12 }}>
                  driver = {preview.driver}
                </Text>
                {Object.entries(preview.driver_opts ?? {}).map(([k, v]) => (
                  <Text key={k} className="dp-mono" style={{ fontSize: 12, wordBreak: 'break-all' }}>
                    {k} = {v}
                  </Text>
                ))}
              </Space>
            </Card>
          )}
        </Form>
      </Modal>
    </Space>
  );
}
