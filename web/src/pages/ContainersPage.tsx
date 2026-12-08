import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  App as AntApp,
  Badge,
  Button,
  Card,
  Checkbox,
  Descriptions,
  Drawer,
  Dropdown,
  Empty,
  Form,
  Input,
  Modal,
  Segmented,
  Space,
  Spin,
  Table,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import {
  CaretRightOutlined,
  DeleteOutlined,
  EllipsisOutlined,
  PauseCircleOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  ReloadOutlined,
  SearchOutlined,
  StopOutlined,
} from '@ant-design/icons';
import { Link, useNavigate } from 'react-router-dom';
import { containerApi } from '../api/endpoints';
import {
  CONTAINER_FORM_DEFAULTS,
  ContainerFormFields,
  fromInspect,
  toCreatePayload,
  validateForm,
  type ContainerFormValues,
} from '../components/ContainerForm';
import { BatchToolbar, useBatchDeleteFlow } from '../components/BatchDelete';
import { useBatchDelete } from '../hooks/useBatchDelete';
import { useHost } from '../contexts/HostContext';
import { useAuth } from '../contexts/AuthContext';
import { useBreakpoint } from '../hooks/useBreakpoint';
import { formatTime, stateColor, stateLabel } from '../utils/format';
import type { Container } from '../api/types';

const { Text } = Typography;

type StateFilter = 'all' | 'running' | 'exited' | 'paused';

export default function ContainersPage() {
  const { hostId } = useHost();
  const { canOperate } = useAuth();
  const { isMobile, isCompact } = useBreakpoint();
  const { message, modal } = AntApp.useApp();
  const qc = useQueryClient();
  const navigate = useNavigate();

  const [keyword, setKeyword] = useState('');
  const [stateFilter, setStateFilter] = useState<StateFilter>('all');
  const [selected, setSelected] = useState<Container | null>(null);
  const [createOpen, setCreateOpen] = useState(false);

  const query = useQuery({
    queryKey: ['containers', hostId, stateFilter],
    queryFn: () => containerApi.list(hostId, true, undefined, stateFilter === 'all' ? undefined : stateFilter),
    enabled: hostId !== undefined,
    refetchInterval: 10_000,
  });

  const actionMutation = useMutation({
    mutationFn: ({ id, action, force }: { id: string; action: string; force?: boolean }) =>
      containerApi.action(id, action, hostId, force),
    onSuccess: (_, vars) => {
      message.success(`操作成功：${actionLabel(vars.action)}`);
      void qc.invalidateQueries({ queryKey: ['containers'] });
      void qc.invalidateQueries({ queryKey: ['overview'] });
    },
    onError: (e: Error) => message.error(e.message),
  });

  const data = useMemo(() => {
    const list = query.data ?? [];
    const kw = keyword.trim().toLowerCase();
    if (!kw) return list;
    return list.filter(
      (c) =>
        c.name.toLowerCase().includes(kw) ||
        c.image.toLowerCase().includes(kw) ||
        c.id.startsWith(kw) ||
        c.short_id.includes(kw),
    );
  }, [query.data, keyword]);

  /** 批量删除：逐条调用同一个 DELETE /containers/{id}（force 一并删运行中的） */
  const batch = useBatchDelete<Container>({
    items: data,
    rowKey: (c) => c.id,
    rowLabel: (c) => (c.name ?? '').replace(/^\//, ''),
    remove: (c) => containerApi.remove(c.id, hostId, true),
    onFinished: () => {
      void qc.invalidateQueries({ queryKey: ['containers'] });
      void qc.invalidateQueries({ queryKey: ['overview'] });
    },
  });
  const batchFlow = useBatchDeleteFlow();

  const runBatchDelete = async () => {
    const ok = await batchFlow.confirm({
      noun: '容器',
      count: batch.selectedCount,
      warning: '容器可写层中的未持久化数据会一并丢失。',
    });
    if (!ok) return;
    const res = await batch.run();
    batchFlow.report('容器', res);
  };

  const confirmAction = (c: Container, action: string) => {
    const dangerous = action === 'remove' || action === 'kill';
    if (dangerous) {
      modal.confirm({
        title: action === 'remove' ? '删除容器' : '强制终止容器',
        content:
          action === 'remove'
            ? `确定删除容器「${c.name}」吗？该操作不可恢复，容器可写层数据将丢失。`
            : `确定强制终止容器「${c.name}」吗？`,
        okText: '确定',
        okButtonProps: { danger: true },
        cancelText: '取消',
        onOk: () => actionMutation.mutateAsync({ id: c.id, action, force: true }),
      });
    } else {
      actionMutation.mutate({ id: c.id, action });
    }
  };

  const actionMenu = (c: Container) => ({
    items: [
      c.state === 'running'
        ? { key: 'stop', label: '停止', icon: <StopOutlined /> }
        : { key: 'start', label: '启动', icon: <PlayCircleOutlined /> },
      { key: 'restart', label: '重启', icon: <ReloadOutlined /> },
      c.state === 'paused'
        ? { key: 'unpause', label: '恢复', icon: <CaretRightOutlined /> }
        : { key: 'pause', label: '暂停', icon: <PauseCircleOutlined /> },
      { type: 'divider' as const },
      { key: 'remove', label: '删除', icon: <DeleteOutlined />, danger: true },
    ],
    onClick: ({ key }: { key: string }) => confirmAction(c, key),
  });

  const columns = [
    {
      title: '名称',
      dataIndex: 'name',
      key: 'name',
      render: (name: string, row: Container) => (
        <Space direction="vertical" size={2}>
          <Space size={6} wrap>
            <Badge status={stateColor(row.state) as 'success' | 'warning' | 'error' | 'processing' | 'default'} />
            <Link to={`/containers/${row.id}`} style={{ fontWeight: 500 }}>
              {(name ?? '').replace(/^\//, '')}
            </Link>
          </Space>
          <Space size={8} wrap={false}>
            <Text type="secondary" className="dp-mono" style={{ fontSize: 11 }}>
              {row.short_id}
            </Text>
            <Text type="secondary" style={{ fontSize: 11 }}>
              {formatTime(row.created, 'MM-DD HH:mm')}
            </Text>
          </Space>
        </Space>
      ),
    },
    {
      title: '镜像',
      dataIndex: 'image',
      key: 'image',
      render: (image: string) => <span className="dp-mono dp-wrap">{image}</span>,
    },
    {
      title: '状态',
      dataIndex: 'state',
      key: 'state',
      width: 110,
      render: (state: string, row: Container) => (
        <Tooltip title={row.status}>
          <Tag color={stateColor(state)}>{stateLabel(state)}</Tag>
        </Tooltip>
      ),
    },
    {
      title: 'IP',
      dataIndex: 'ip',
      key: 'ip',
      width: 130,
      className: 'dp-hide-mobile',
      render: (ip: string | null, row: Container) =>
        ip ? (
          <Tooltip
            title={row.networks
              .map((n) => `${n.name}: ${n.ip_address ?? '-'}`)
              .join('\n')}
          >
            <span className="dp-mono" style={{ fontSize: 12 }}>
              {ip}
              {row.networks.length > 1 && (
                <Text type="secondary" style={{ fontSize: 11 }}>
                  {' '}
                  +{row.networks.length - 1}
                </Text>
              )}
            </span>
          </Tooltip>
        ) : (
          <Text type="secondary">-</Text>
        ),
    },
    {
      title: '端口',
      dataIndex: 'ports',
      key: 'ports',
      width: 190,
      className: 'dp-hide-mobile',
      render: (ports: Container['ports']) =>
        ports.length ? (
          <Space direction="vertical" size={0}>
            {ports.map((p, i) => (
              <span key={i} className="dp-mono" style={{ fontSize: 11, whiteSpace: 'nowrap' }}>
                {p.host_port ? `${p.host_port} → ${p.container_port}` : p.container_port}/{p.protocol}
              </span>
            ))}
          </Space>
        ) : (
          <Text type="secondary">-</Text>
        ),
    },
    {
      title: '操作',
      key: 'actions',
      width: 148,
      fixed: 'right' as const,
      render: (_: unknown, row: Container) => (
        <Space size={4}>
          {canOperate &&
            (row.state === 'running' ? (
              <Tooltip title="停止">
                <Button
                  size="small"
                  type="text"
                  icon={<StopOutlined />}
                  onClick={() => confirmAction(row, 'stop')}
                />
              </Tooltip>
            ) : (
              <Tooltip title="启动">
                <Button
                  size="small"
                  type="text"
                  icon={<PlayCircleOutlined />}
                  onClick={() => confirmAction(row, 'start')}
                />
              </Tooltip>
            ))}
          <Tooltip title="重启">
            <Button
              size="small"
              type="text"
              disabled={!canOperate}
              icon={<ReloadOutlined />}
              onClick={() => confirmAction(row, 'restart')}
            />
          </Tooltip>
          <Dropdown menu={actionMenu(row)} trigger={['click']} disabled={!canOperate}>
            <Button size="small" type="text" icon={<EllipsisOutlined />} />
          </Dropdown>
        </Space>
      ),
    },
  ];

  return (
    <Space direction="vertical" size={isMobile ? 12 : 16} style={{ width: '100%' }}>
      <Card size="small" styles={{ body: { padding: 12 } }}>
        <Space direction={isMobile ? 'vertical' : 'horizontal'} size={10} style={{ width: '100%' }} wrap>
          <Segmented<StateFilter>
            value={stateFilter}
            onChange={(v) => setStateFilter(v)}
            options={[
              { label: '全部', value: 'all' },
              { label: '运行中', value: 'running' },
              { label: '已停止', value: 'exited' },
              { label: '已暂停', value: 'paused' },
            ]}
            block={isMobile}
          />
          <Input
            allowClear
            prefix={<SearchOutlined />}
            placeholder="搜索名称 / 镜像 / ID"
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            style={{ width: isMobile ? '100%' : 260 }}
          />
          <Space
            size={8}
            style={{
              marginInlineStart: isMobile ? 0 : 'auto',
              width: isMobile ? '100%' : undefined,
              justifyContent: isMobile ? 'space-between' : undefined,
            }}
          >
            <Tooltip title="刷新">
              <Button icon={<ReloadOutlined spin={query.isFetching} />} onClick={() => query.refetch()} />
            </Tooltip>
            {canOperate && (
              <Button type="primary" icon={<PlusOutlined />} onClick={() => setCreateOpen(true)}>
                新建容器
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
          noun="容器"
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
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有匹配的容器" />
            </Card>
          )}
          {data.map((c) => (
            <Card
              key={c.id}
              size="small"
              styles={{ body: { padding: 12 } }}
              onClick={() => setSelected(c)}
            >
              <Space direction="vertical" size={8} style={{ width: '100%' }}>
                <Space style={{ width: '100%', justifyContent: 'space-between' }} align="start">
                  <Space size={6} wrap>
                    {canOperate && (
                      <Checkbox
                        checked={batch.selectedSet.has(c.id)}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => batch.toggle(c.id, e.target.checked)}
                      />
                    )}
                    <Badge status={stateColor(c.state) as 'success' | 'warning' | 'error' | 'processing' | 'default'} />
                    <Text strong style={{ fontSize: 14 }}>
                      {(c.name ?? '').replace(/^\//, '')}
                    </Text>
                  </Space>
                  <Tag color={stateColor(c.state)}>{stateLabel(c.state)}</Tag>
                </Space>
                <Text type="secondary" className="dp-mono dp-wrap" style={{ fontSize: 11 }}>
                  {c.image}
                </Text>
                <Space size={10} wrap>
                  {c.ip && (
                    <Tag style={{ marginInlineEnd: 0, fontFamily: 'monospace', fontSize: 11 }}>
                      {c.ip}
                    </Tag>
                  )}
                  {c.ports.slice(0, 2).map((p, i) => (
                    <Tag key={i} style={{ marginInlineEnd: 0, fontFamily: 'monospace', fontSize: 11 }}>
                      {p.host_port ? `${p.host_port}→${p.container_port}` : `${p.container_port}`}/{p.protocol}
                    </Tag>
                  ))}
                  <Text type="secondary" style={{ fontSize: 11 }}>
                    {c.ports.length > 2 ? `+${c.ports.length - 2} 端口` : ''}
                  </Text>
                  <Text type="secondary" style={{ fontSize: 11, marginInlineStart: 'auto' }}>
                    {formatTime(c.created, 'MM-DD HH:mm')}
                  </Text>
                </Space>
              </Space>
            </Card>
          ))}
        </Space>
      ) : (
        <Card styles={{ body: { padding: 0 } }}>
          <Table<Container>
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
            pagination={{ pageSize: 20, showSizeChanger: true, showTotal: (t) => `共 ${t} 个容器` }}
            scroll={{ x: 1080 }}
          />
        </Card>
      )}

      {/* H5 详情抽屉 */}
      <Drawer
        open={!!selected}
        onClose={() => setSelected(null)}
        placement="bottom"
        height="68%"
        title={selected ? (selected.name ?? '').replace(/^\//, '') : ''}
        extra={
          selected && (
            <Dropdown menu={actionMenu(selected)} trigger={['click']} disabled={!canOperate}>
              <Button size="small" icon={<EllipsisOutlined />} />
            </Dropdown>
          )
        }
      >
        {selected && (
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            <Descriptions column={1} size="small" bordered>
              <Descriptions.Item label="状态">
                <Tag color={stateColor(selected.state)}>{stateLabel(selected.state)}</Tag>
                <Text type="secondary" style={{ fontSize: 12 }}>{selected.status}</Text>
              </Descriptions.Item>
              <Descriptions.Item label="镜像">{selected.image}</Descriptions.Item>
              <Descriptions.Item label="IP">
                {selected.networks.length ? (
                  <Space direction="vertical" size={2}>
                    {selected.networks.map((n) => (
                      <span key={n.name}>
                        <Tag style={{ marginInlineEnd: 6 }}>{n.name}</Tag>
                        <span className="dp-mono">{n.ip_address ?? '-'}</span>
                        {n.gateway && (
                          <Text type="secondary" style={{ fontSize: 11 }}>
                            {' '}
                            网关 {n.gateway}
                          </Text>
                        )}
                      </span>
                    ))}
                  </Space>
                ) : (
                  '-'
                )}
              </Descriptions.Item>
              <Descriptions.Item label="ID">
                <span className="dp-mono dp-wrap">{selected.id}</span>
              </Descriptions.Item>
              <Descriptions.Item label="端口">
                {selected.ports.length
                  ? selected.ports.map((p, i) => (
                      <Tag key={i} style={{ fontFamily: 'monospace', fontSize: 11 }}>
                        {p.host_port ? `${p.host_port}→${p.container_port}` : p.container_port}/{p.protocol}
                      </Tag>
                    ))
                  : '-'}
              </Descriptions.Item>
            </Descriptions>
            <Space.Compact block>
              {selected.state === 'running' ? (
                <Button block onClick={() => confirmAction(selected, 'stop')} disabled={!canOperate}>
                  停止
                </Button>
              ) : (
                <Button block type="primary" onClick={() => confirmAction(selected, 'start')} disabled={!canOperate}>
                  启动
                </Button>
              )}
              <Button block onClick={() => confirmAction(selected, 'restart')} disabled={!canOperate}>
                重启
              </Button>
              <Button block onClick={() => { setSelected(null); navigate(`/containers/${selected.id}`); }}>
                详情
              </Button>
            </Space.Compact>
          </Space>
        )}
      </Drawer>

      <CreateContainerModal
        open={createOpen}
        hostId={hostId}
        onClose={() => setCreateOpen(false)}
        onCreated={() => {
          setCreateOpen(false);
          void qc.invalidateQueries({ queryKey: ['containers'] });
          void qc.invalidateQueries({ queryKey: ['overview'] });
        }}
      />
    </Space>
  );
}

function actionLabel(action: string): string {
  return (
    {
      start: '启动',
      stop: '停止',
      restart: '重启',
      pause: '暂停',
      unpause: '恢复',
      kill: '终止',
      remove: '删除',
    }[action] ?? action
  );
}

function CreateContainerModal({
  open,
  hostId,
  onClose,
  onCreated,
}: {
  open: boolean;
  hostId?: number;
  onClose: () => void;
  onCreated: () => void;
}) {
  const [form] = Form.useForm<ContainerFormValues>();
  const { message } = AntApp.useApp();
  const [submitting, setSubmitting] = useState(false);

  const submit = async () => {
    try {
      const values = await form.validateFields();

      // 行编辑器里的跨字段约束（端口重复、挂载缺项）只能在提交时统一判
      const bad = validateForm(values);
      if (bad) {
        message.error(bad);
        return;
      }

      setSubmitting(true);
      await containerApi.create(toCreatePayload(values), hostId);
      message.success('容器创建成功');
      form.resetFields();
      onCreated();
    } catch (e) {
      if ((e as { errorFields?: unknown }).errorFields) return;
      message.error((e as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      open={open}
      onCancel={onClose}
      onOk={submit}
      confirmLoading={submitting}
      title="新建容器"
      okText="创建"
      width="min(960px, 94vw)"
      centered
      style={{ top: 24, maxWidth: '94vw' }}
      className="container-form-modal"
      // 这是一个长表单：误按 Esc（例如在标签输入框里想收起下拉）会连带关闭弹窗，
      // 已经填的内容全部丢失。因此只允许通过「取消 / ✕」退出。
      keyboard={false}
      destroyOnClose
    >
      <Form<ContainerFormValues>
        form={form}
        layout="vertical"
        initialValues={CONTAINER_FORM_DEFAULTS}
        style={{ marginTop: 8 }}
      >
        <ContainerFormFields hostId={hostId} />
      </Form>
    </Modal>
  );
}

/**
 * 编辑容器 = 停旧起新。
 *
 * Docker 的容器配置（镜像、端口、挂载、资源限制）创建后不可变，
 * 所以「编辑」在实现上是同名重建：后端负责腾名字→建新→启动→删旧，任一步失败自动回滚。
 * 这里负责：从既有容器 inspect 回填表单，并在提交前明确告知用户会发生重建。
 */
export function EditContainerModal({
  open,
  hostId,
  containerId,
  onClose,
  onDone,
}: {
  open: boolean;
  hostId?: number;
  containerId: string | null;
  onClose: () => void;
  /**
   * 重建完成后的回调。
   *
   * 必须把新容器 id 传出去：重建 = 同名新建，Docker 会分配一个全新的 id，
   * 旧 id 随即失效。调用方（尤其容器详情页）若继续用旧 id 刷新，拿到的就是 404
   * —— 表现就是「编辑重建后再次点编辑，提示找不到容器」。
   * 参数为 null 表示这次没有发生重建（用户取消 / 失败），调用方按原样刷新即可。
   */
  onDone: (rebuilt: { id: string; name: string } | null) => void;
}) {
  const [form] = Form.useForm<ContainerFormValues>();
  const { message, modal } = AntApp.useApp();
  const qc = useQueryClient();
  const [submitting, setSubmitting] = useState(false);

  const inspectQuery = useQuery({
    queryKey: ['container-inspect', hostId, containerId],
    queryFn: () => containerApi.inspect(containerId as string, hostId),
    enabled: open && !!containerId,
    // 每次打开都重新拉：用户可能在别处改过容器，陈旧数据回填会让人误改回去
    staleTime: 0,
    gcTime: 0,
  });

  // 用 initialValues + key 重新挂载表单，而不是 setFieldsValue：
  // destroyOnClose 下字段会在关闭后销毁，setFieldsValue 可能落在未挂载的表单上，
  // 结果就是「弹窗打开但全是空的」。数据到位后再渲染表单最稳。
  const initialValues = useMemo(
    () =>
      ({
        ...CONTAINER_FORM_DEFAULTS,
        ...fromInspect(inspectQuery.data),
      }) as ContainerFormValues,
    [inspectQuery.data],
  );

  const submit = async () => {
    if (!containerId) return;
    try {
      const values = await form.validateFields();
      const bad = validateForm(values);
      if (bad) {
        message.error(bad);
        return;
      }

      const payload = toCreatePayload(values);
      const confirmed = await new Promise<boolean>((resolve) => {
        modal.confirm({
          title: '应用修改将重建容器',
          content: (
            <Space direction="vertical" size={6} style={{ width: '100%' }}>
              <Text>
                Docker 不支持原地修改容器配置，因此会按新配置重新创建同名容器：
                旧容器被删除，新容器被启动。
              </Text>
              <Text type="warning">容器可写层中的未持久化数据会丢失；挂载的卷不受影响。</Text>
            </Space>
          ),
          okText: '重建',
          okButtonProps: { danger: true },
          cancelText: '取消',
          onOk: () => resolve(true),
          onCancel: () => resolve(false),
        });
      });
      if (!confirmed) return;

      setSubmitting(true);
      const res = await containerApi.rebuild(containerId, payload, hostId);
      if (res.warning) {
        // 容器被重建了，但启动后立刻退出 / 进入重启循环：
        // 把后端拿到的真实日志直接摆出来，不要让用户对着「重启中」猜。
        modal.error({
          title: '容器已重建，但没能稳定运行',
          width: 'min(720px, 94vw)',
          content: (
            <Space direction="vertical" size={8} style={{ width: '100%' }}>
              <Text>{res.warning}</Text>
              {res.log_tail ? (
                <pre
                  className="dp-mono"
                  style={{
                    maxHeight: 260,
                    overflow: 'auto',
                    margin: 0,
                    padding: 10,
                    borderRadius: 6,
                    background: 'rgba(127,127,127,0.08)',
                    fontSize: 12,
                    lineHeight: 1.6,
                    whiteSpace: 'pre-wrap',
                  }}
                >
                  {res.log_tail}
                </pre>
              ) : null}
              <Text type="secondary" style={{ fontSize: 12 }}>
                常见原因：启动命令被空格拼成了多个参数（如 daemon off; 里的分号）、镜像缺少运行所需的文件、
                端口已被占用。修正后可再次保存并重建。
              </Text>
            </Space>
          ),
          okText: '知道了',
        });
      } else {
        message.success(`容器已按新配置重建（${res.name}）`);
      }
      // 列表/概览缓存的都是旧容器的数据（旧 id、旧状态），
      // 不失效的话回到列表页会看到一个已经不存在的容器。
      void qc.invalidateQueries({ queryKey: ['containers'] });
      void qc.invalidateQueries({ queryKey: ['overview'] });
      // 把新容器的 id / name 交给调用方：重建后旧 id 已失效，
      // 详情页必须跟着跳到新 id，否则下一次操作（包括再次编辑）都会 404。
      onDone({ id: res.id, name: res.name });
    } catch (e) {
      if ((e as { errorFields?: unknown }).errorFields) return;
      message.error((e as Error).message);
      // 失败时明确告知调用方没有重建成功
      onDone(null);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      open={open}
      onCancel={onClose}
      onOk={submit}
      confirmLoading={submitting}
      title="编辑容器"
      okText="保存并重建"
      width="min(960px, 94vw)"
      centered
      style={{ top: 24, maxWidth: '94vw' }}
      className="container-form-modal"
      keyboard={false}
      destroyOnClose
    >
      <Spin spinning={inspectQuery.isLoading}>
        {/* 数据未到位时不渲染表单，避免空表单被误当成“没有配置” */}
        {inspectQuery.data ? (
          <Form<ContainerFormValues>
            // key 随容器变化重新挂载，保证 initialValues 生效
            key={containerId ?? 'none'}
            form={form}
            layout="vertical"
            initialValues={initialValues}
            style={{ marginTop: 8 }}
          >
            <ContainerFormFields imagePlaceholder="nginx:1.25-alpine" hostId={hostId} />
          </Form>
        ) : (
          <div style={{ minHeight: 120 }} />
        )}
      </Spin>
    </Modal>
  );
}
