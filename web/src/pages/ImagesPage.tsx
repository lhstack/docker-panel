import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  App as AntApp,
  Button,
  Card,
  Checkbox,
  Empty,
  Input,
  Modal,
  Progress,
  Space,
  Table,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import {
  CloudDownloadOutlined,
  DeleteOutlined,
  ReloadOutlined,
  SearchOutlined,
  ClearOutlined,
} from '@ant-design/icons';
import { imageApi } from '../api/endpoints';
import { BatchToolbar, useBatchDeleteFlow } from '../components/BatchDelete';
import { useBatchDelete } from '../hooks/useBatchDelete';
import { useHost } from '../contexts/HostContext';
import { usePullTasks } from '../hooks/usePullTasks';
import { PullBanner } from '../components/PullProgress';
import { useAuth } from '../contexts/AuthContext';
import { useBreakpoint } from '../hooks/useBreakpoint';
import { formatBytes, formatTime, shortId } from '../utils/format';
import type { Image, PullTask } from '../api/types';

const { Text } = Typography;

export default function ImagesPage() {
  const { hostId } = useHost();
  const navigate = useNavigate();
  const { canOperate } = useAuth();
  const { isMobile, isCompact } = useBreakpoint();
  const { message, modal } = AntApp.useApp();
  const qc = useQueryClient();

  const [keyword, setKeyword] = useState('');
  const [pullOpen, setPullOpen] = useState(false);
  const [pullImage, setPullImage] = useState('');

  const query = useQuery({
    queryKey: ['images', hostId],
    queryFn: () => imageApi.list(hostId),
    enabled: hostId !== undefined,
    refetchInterval: 30_000,
  });

  /**
   * 拉取任务轮询。
   *
   * 关键改变：拉取不再是“一个 SSE 请求到底”，而是服务端后台任务，
   * 所以这里可以按固定间隔查询，**关掉弹窗/切页都不影响拉取本身**。
   * 轮询逻辑与顶栏进度入口共用 `usePullTasks`（同一个 queryKey，
   * React Query 会合并成一次请求，不会因为两处订阅就double轮询）。
   */
  const { query: pullsQuery, tasks: pulls, active: activePulls } = usePullTasks();
  /** 按镜像名索引，给列表行标「拉取中」用 */
  const pullByImage = useMemo(() => {
    const m = new Map<string, PullTask>();
    pulls.forEach((t) => m.set(t.image, t));
    return m;
  }, [pulls]);

  // 拉取结束的那一瞬间刷新镜像列表（新镜像要出现在列表里）
  const prevActive = useRef(activePulls.length);
  useEffect(() => {
    if (prevActive.current > activePulls.length) {
      void qc.invalidateQueries({ queryKey: ['images'] });
    }
    prevActive.current = activePulls.length;
  }, [activePulls.length, qc]);

  const removeMutation = useMutation({
    mutationFn: (img: Image) => imageApi.remove(img.id, hostId, true),
    onSuccess: () => {
      message.success('镜像已删除');
      void qc.invalidateQueries({ queryKey: ['images'] });
    },
    onError: (e: Error) => message.error(e.message),
  });

  const pruneMutation = useMutation({
    mutationFn: () => imageApi.prune(hostId),
    onSuccess: (res) => {
      message.success(`已清理 ${res.deleted.length} 个镜像，释放 ${formatBytes(res.space_reclaimed)}`);
      void qc.invalidateQueries({ queryKey: ['images'] });
    },
    onError: (e: Error) => message.error(e.message),
  });

  const data = useMemo(() => {
    const list = query.data ?? [];
    const kw = keyword.trim().toLowerCase();
    if (!kw) return list;
    return list.filter(
      (i) => i.tags.some((t) => t.toLowerCase().includes(kw)) || i.id.includes(kw),
    );
  }, [query.data, keyword]);

  /**
   * 批量删除镜像：逐条调 DELETE /images/{id}。
   *
   * force=true 与单条删除保持一致：无标签的悬空镜像必须 force 才能删，
   * 否则用户勾了一堆悬空镜像只会看到“image is referenced in multiple repositories”。
   * 仍被容器使用的镜像由 Docker 报错，会进入失败列表逐条展示。
   */
  const batch = useBatchDelete<Image>({
    items: data,
    rowKey: (i) => i.id,
    rowLabel: (i) => i.tags[0] ?? shortId(i.id),
    remove: (i) => imageApi.remove(i.id, hostId, true),
    onFinished: () => void qc.invalidateQueries({ queryKey: ['images'] }),
  });
  const batchFlow = useBatchDeleteFlow();

  const runBatchDelete = async () => {
    const ok = await batchFlow.confirm({
      noun: '镜像',
      count: batch.selectedCount,
      warning: '仍被容器使用的镜像会被 Docker 拒绝删除，将计入失败列表。',
    });
    if (!ok) return;
    const res = await batch.run();
    batchFlow.report('镜像', res);
  };

  /**
   * 发起拉取：调接口后立即返回，进度靠上面的 pullsQuery 轮询。
   * 弹窗可以随时关，服务端任务不受影响。
   */
  const startPull = async () => {
    const image = pullImage.trim();
    if (!image) {
      message.warning('请输入镜像名称');
      return;
    }
    try {
      await imageApi.pull(image, hostId);
      message.success(`已开始拉取 ${image}，可关闭窗口`);
      setPullImage('');
      setPullOpen(false);
      void pullsQuery.refetch();
    } catch (e) {
      message.error((e as Error).message);
    }
  };

  const columns = [
    {
      title: '仓库 / 标签',
      dataIndex: 'tags',
      key: 'tags',
      render: (tags: string[], row: Image) => {
        // 该镜像正在后台拉取时在行内标出来，用户不用翻弹窗也能看到进展
        const pulling = [...pullByImage.values()].find(
          (t) =>
            (t.state === 'pending' || t.state === 'pulling') &&
            (t.image === tags[0] || t.image.startsWith(`${tags[0]?.split(':')[0]}:`)),
        );
        return tags.length ? (
          <Space direction="vertical" size={2}>
            {tags.map((t) => (
              <Text
                key={t}
                strong
                style={{ fontSize: 13 }}
                onClick={(e) => {
                  e.stopPropagation();
                  navigate(`/images/${encodeURIComponent(row.id)}`);
                }}
              >
                {t}
              </Text>
            ))}
            <Text type="secondary" className="dp-mono" style={{ fontSize: 11 }}>
              {shortId(row.id)}
            </Text>
            {pulling && <PullingBadge task={pulling} />}
          </Space>
        ) : (
          <Space direction="vertical" size={2}>
            <Tag color="default">悬空镜像</Tag>
            <Text type="secondary" className="dp-mono" style={{ fontSize: 11 }}>
              {shortId(row.id)}
            </Text>
          </Space>
        );
      },
    },
    {
      title: '大小',
      dataIndex: 'size',
      key: 'size',
      width: 110,
      sorter: (a: Image, b: Image) => a.size - b.size,
      render: (v: number) => <span className="dp-mono">{formatBytes(v)}</span>,
    },
    {
      title: '创建时间',
      dataIndex: 'created',
      key: 'created',
      width: 160,
      className: 'dp-hide-mobile',
      render: (ts: number) => <Text type="secondary" style={{ fontSize: 12 }}>{formatTime(ts, 'YYYY-MM-DD HH:mm')}</Text>,
    },
    {
      title: '使用中',
      dataIndex: 'containers',
      key: 'containers',
      width: 90,
      className: 'dp-hide-mobile',
      render: (n: number) => (n > 0 ? <Tag color="blue">{n} 个容器</Tag> : <Text type="secondary">-</Text>),
    },
    {
      title: '操作',
      key: 'actions',
      width: 90,
      fixed: 'right' as const,
      render: (_: unknown, row: Image) => (
        <Tooltip title={row.containers > 0 ? '该镜像有容器在使用' : '删除镜像'}>
          <Button
            size="small"
            danger
            type="text"
            icon={<DeleteOutlined />}
            disabled={!canOperate}
            onClick={(e) => {
              // 行本身点击会跳详情页，操作按钮必须阻断冒泡
              e.stopPropagation();
              modal.confirm({
                title: '删除镜像',
                content: `确定删除镜像 ${row.tags[0] ?? shortId(row.id)} 吗？`,
                okButtonProps: { danger: true },
                onOk: () => removeMutation.mutateAsync(row),
              });
            }}
          />
        </Tooltip>
      ),
    },
  ];

  return (
    <Space direction="vertical" size={isMobile ? 12 : 16} style={{ width: '100%' }}>
      <Card size="small" styles={{ body: { padding: 12 } }}>
        <Space direction={isMobile ? 'vertical' : 'horizontal'} size={10} style={{ width: '100%' }} wrap>
          <Input
            allowClear
            prefix={<SearchOutlined />}
            placeholder="搜索镜像名或 ID"
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            style={{ width: isMobile ? '100%' : 280 }}
          />
          <Space size={8} style={{ marginInlineStart: isMobile ? 0 : 'auto' }}>
            <Tooltip title="刷新">
              <Button icon={<ReloadOutlined spin={query.isFetching} />} onClick={() => query.refetch()} />
            </Tooltip>
            {canOperate && (
              <>
                <Button
                  icon={<ClearOutlined />}
                  loading={pruneMutation.isPending}
                  onClick={() =>
                    modal.confirm({
                      title: '清理悬空镜像',
                      content: '将删除所有未被引用的悬空镜像，是否继续？',
                      onOk: () => pruneMutation.mutateAsync(),
                    })
                  }
                >
                  清理
                </Button>
                <Button
                  type="primary"
                  icon={<CloudDownloadOutlined />}
                  onClick={() => {
                    setPullOpen(true);
                    void pullsQuery.refetch();
                  }}
                >
                  拉取镜像
                </Button>
              </>
            )}
          </Space>
        </Space>
      </Card>

      {/* 后台拉取进度：不打开弹窗也能看到，避免「任务在跑但界面毫无反应」 */}
      <PullBanner onOpenList={() => { setPullOpen(true); void pullsQuery.refetch(); }} />

      {canOperate && (
        <BatchToolbar
          selectedCount={batch.selectedCount}
          totalCount={data.length}
          running={batch.running}
          noun="镜像"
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
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无镜像" />
            </Card>
          )}
          {data.map((img) => (
            <Card
              key={img.id}
              size="small"
              styles={{ body: { padding: 12 } }}
              onClick={() => navigate(`/images/${encodeURIComponent(img.id)}`)}
              style={{ cursor: 'pointer' }}
            >
              <Space direction="vertical" size={6} style={{ width: '100%' }}>
                <Space style={{ width: '100%', justifyContent: 'space-between' }}>
                  <Space size={6}>
                    {canOperate && (
                      <Checkbox
                        checked={batch.selectedSet.has(img.id)}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => batch.toggle(img.id, e.target.checked)}
                      />
                    )}
                    <Text strong style={{ fontSize: 13 }} className="dp-wrap">
                      {img.tags[0] ?? <Tag>悬空</Tag>}
                    </Text>
                  </Space>
                  <Button
                    size="small"
                    danger
                    type="text"
                    icon={<DeleteOutlined />}
                    disabled={!canOperate}
                    onClick={(e) => {
                      e.stopPropagation();
                      removeMutation.mutate(img);
                    }}
                  />
                </Space>
                <Space size={10} wrap>
                  <Text type="secondary" className="dp-mono" style={{ fontSize: 11 }}>
                    {shortId(img.id)}
                  </Text>
                  <Tag>{formatBytes(img.size)}</Tag>
                  {img.containers > 0 && <Tag color="blue">{img.containers} 容器</Tag>}
                </Space>
                <Text type="secondary" style={{ fontSize: 11 }}>
                  {formatTime(img.created, 'YYYY-MM-DD HH:mm')}
                </Text>
              </Space>
            </Card>
          ))}
        </Space>
      ) : (
        <Card styles={{ body: { padding: 0 } }}>
          <Table<Image>
            rowKey="id"
            size="middle"
            loading={query.isLoading}
            dataSource={data}
            onRow={(row) => ({
              onClick: (e) => {
                // 勾选列在行内，点复选框不应跳详情页
                if ((e.target as HTMLElement).closest('.ant-table-selection-column')) return;
                navigate(`/images/${encodeURIComponent(row.id)}`);
              },
              style: { cursor: 'pointer' },
            })}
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
            pagination={{ pageSize: 20, showTotal: (t) => `共 ${t} 个镜像` }}
            scroll={{ x: 720 }}
          />
        </Card>
      )}

      <Modal
        open={pullOpen}
        title="拉取镜像"
        onCancel={() => setPullOpen(false)}
        footer={
          <Space>
            <Button onClick={() => setPullOpen(false)}>关闭</Button>
            <Button type="primary" onClick={startPull}>
              开始拉取
            </Button>
          </Space>
        }
        width={600}
      >
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Input
            placeholder="例如 nginx:1.25-alpine 或 docker.1ms.run/redis:alpine"
            value={pullImage}
            onChange={(e) => setPullImage(e.target.value)}
            onPressEnter={startPull}
          />
          <Text type="secondary" style={{ fontSize: 12 }}>
            拉取在服务端后台进行，关闭此窗口或切换页面都不会中断。
          </Text>

          <div style={{ maxHeight: 320, overflow: 'auto' }}>
            {pulls.length === 0 && (
              <Text type="secondary" style={{ fontSize: 12 }}>
                暂无拉取任务
              </Text>
            )}
            {pulls.map((t) => (
              <PullTaskRow key={t.image} task={t} />
            ))}
          </div>
        </Space>
      </Modal>
    </Space>
  );
}

/**
 * 单个拉取任务的进度行。
 *
 * 有总大小时显示整体百分比与字节数；没有（比如只有最后一层带 progressDetail）
 * 就退化成「状态文案 + 已完成层数」，避免显示一个永远 0% 的进度条。
 */
function PullTaskRow({ task }: { task: PullTask }) {
  const active = task.state === 'pending' || task.state === 'pulling';
  const doneLayers = task.layers.filter((l) =>
    /complete|exists/i.test(l.status),
  ).length;

  const statusColor =
    task.state === 'failed' ? 'danger' : task.state === 'done' ? 'success' : 'secondary';

  return (
    <div style={{ marginBottom: 12 }}>
      <Space size={8} style={{ width: '100%', justifyContent: 'space-between' }}>
        <Text strong style={{ fontSize: 12 }} className="dp-mono dp-wrap">
          {task.image}
        </Text>
        <Tag
          color={
            task.state === 'failed'
              ? 'red'
              : task.state === 'done'
                ? 'green'
                : task.state === 'pulling'
                  ? 'blue'
                  : 'default'
          }
        >
          {task.state === 'pending'
            ? '排队中'
            : task.state === 'pulling'
              ? '拉取中'
              : task.state === 'done'
                ? '完成'
                : '失败'}
        </Tag>
      </Space>

      {task.state === 'failed' ? (
        <Text type="danger" style={{ fontSize: 12 }} className="dp-wrap">
          {task.error ?? '未知错误'}
        </Text>
      ) : (
        <>
          <Space size={6} style={{ width: '100%' }}>
            <Text type={statusColor} style={{ fontSize: 12, flex: 1 }} className="dp-wrap">
              {task.message}
              {task.layers.length > 0 && ` · 层 ${doneLayers}/${task.layers.length}`}
            </Text>
            {task.total > 0 && (
              <Text type="secondary" style={{ fontSize: 11 }}>
                {formatBytes(task.downloaded)} / {formatBytes(task.total)}
              </Text>
            )}
          </Space>
          <Progress
            percent={
              task.percent !== null
                ? Math.min(100, Math.round(task.percent))
                : task.state === 'done'
                  ? 100
                  : 0
            }
            status={active ? 'active' : task.state === 'done' ? 'success' : 'exception'}
            size="small"
            showInfo={task.percent !== null || task.state === 'done'}
          />
        </>
      )}
    </div>
  );
}

/** 列表行内的「拉取中」小标记，带百分比与层数，让用户不打开弹窗也能看到进展。 */
function PullingBadge({ task }: { task: PullTask }) {
  const pct = task.percent !== null ? Math.round(task.percent) : null;
  const doneLayers = task.layers.filter((l) => /complete|exists/i.test(l.status)).length;
  return (
    <Space size={6} style={{ marginTop: 2 }}>
      <Tag color="processing" style={{ marginInlineEnd: 0 }}>
        拉取中{pct !== null ? ` ${pct}%` : ''}
      </Tag>
      {task.layers.length > 0 && (
        <Text type="secondary" style={{ fontSize: 11 }}>
          层 {doneLayers}/{task.layers.length}
        </Text>
      )}
      {task.total > 0 && (
        <Text type="secondary" style={{ fontSize: 11 }}>
          {formatBytes(task.downloaded)} / {formatBytes(task.total)}
        </Text>
      )}
    </Space>
  );
}
