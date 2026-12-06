import { useState } from 'react';
import { Badge, Button, Card, Popover, Progress, Space, Tag, Typography } from 'antd';
import { CloudDownloadOutlined } from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';
import { formatBytes, formatTime } from '../utils/format';
import {
  pullLayerProgress,
  pullPercent,
  pullStateLabel,
  usePullTasks,
} from '../hooks/usePullTasks';
import type { PullTask } from '../api/types';

const { Text } = Typography;

/**
 * 顶栏的「拉取进度」入口。
 *
 * 背景：拉取改成服务端后台任务后，用户关掉镜像页的弹窗就再也看不到进度了 ——
 * 任务还在跑，界面却像什么都没发生。这里在顶栏常驻一个入口：
 * - 有任务在跑时显示进度徽标（百分比或「N」个），点击展开详情；
 * - 没有任务在跑时不显示，避免顶栏常驻一个无用按钮；
 * - 刚失败的任务也保留，否则用户永远不知道刚才那次拉取为什么没成。
 */
export function PullProgressButton({ compact = false }: { compact?: boolean }) {
  const { tasks, active } = usePullTasks();
  const [open, setOpen] = useState(false);
  const navigate = useNavigate();

  // 只关心「还在跑」和「最近失败」的任务；成功任务没必要在顶栏反复提示
  const visible = tasks.filter(
    (t) => t.state === 'pending' || t.state === 'pulling' || t.state === 'failed',
  );
  if (visible.length === 0) return null;

  const running = active.length;
  const failed = visible.filter((t) => t.state === 'failed').length;
  const first = active[0];
  const pct = first ? pullPercent(first) : 0;

  const content = (
    <div style={{ width: 'min(360px, 86vw)', maxHeight: '60vh', overflow: 'auto' }}>
      {visible.map((t) => (
        <PullRow key={`${t.host_id}-${t.image}`} task={t} />
      ))}
      <Button
        size="small"
        type="link"
        style={{ padding: 0 }}
        onClick={() => {
          setOpen(false);
          navigate('/images');
        }}
      >
        前往镜像页查看全部任务
      </Button>
    </div>
  );

  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      trigger="click"
      placement="bottomRight"
      title={
        <Space size={8}>
          <span>镜像拉取任务</span>
          {running > 0 && <Tag color="processing">{running} 个进行中</Tag>}
          {failed > 0 && <Tag color="error">{failed} 个失败</Tag>}
        </Space>
      }
      content={content}
    >
      <Badge
        count={running || failed}
        size="small"
        offset={[-2, 2]}
        color={running ? '#1677ff' : '#ff4d4f'}
      >
        <Button
          type="text"
          icon={<CloudDownloadOutlined />}
          // 不用 Tooltip 包：Popover 自己就是浮层，再套一层会互相遮挡
          aria-label="镜像拉取进度"
        >
          {compact
            ? running > 0
              ? `${pct}%`
              : undefined
            : running > 0
              ? `拉取中 ${pct}%`
              : '拉取失败'}
        </Button>
      </Badge>
    </Popover>
  );
}

/** 单条任务的紧凑展示（顶栏浮层用，空间只有镜像页的一半） */
export function PullRow({ task }: { task: PullTask }) {
  const active = task.state === 'pending' || task.state === 'pulling';
  const { done, total } = pullLayerProgress(task);
  const pct = pullPercent(task);
  const failed = task.state === 'failed';

  return (
    <div style={{ marginBottom: 12 }}>
      <Space size={8} style={{ width: '100%', justifyContent: 'space-between' }} align="start">
        <Text strong className="dp-mono dp-wrap" style={{ fontSize: 12 }}>
          {task.image}
        </Text>
        <Tag
          color={failed ? 'error' : task.state === 'done' ? 'success' : 'processing'}
          style={{ marginInlineEnd: 0 }}
        >
          {pullStateLabel(task)}
        </Tag>
      </Space>

      {failed ? (
        <Text type="danger" style={{ fontSize: 12 }} className="dp-wrap">
          {task.error ?? '未知错误'}
        </Text>
      ) : (
        <>
          <Space size={6} style={{ width: '100%' }}>
            <Text type="secondary" style={{ fontSize: 12, flex: 1 }} className="dp-wrap">
              {task.message || '等待引擎响应'}
              {total > 0 && ` · 层 ${done}/${total}`}
            </Text>
            {task.total > 0 && (
              <Text type="secondary" style={{ fontSize: 11 }}>
                {formatBytes(task.downloaded)} / {formatBytes(task.total)}
              </Text>
            )}
          </Space>
          <Progress
            percent={pct}
            size="small"
            status={active ? 'active' : task.state === 'done' ? 'success' : 'exception'}
            showInfo={task.percent !== null || task.state === 'done'}
          />
        </>
      )}
      {!active && task.finished_at && (
        <Text type="secondary" style={{ fontSize: 11 }}>
          结束于 {formatTime(task.finished_at, 'MM-DD HH:mm:ss')}
        </Text>
      )}
    </div>
  );
}

/** 镜像页顶部横幅：有任务在跑时给一条可见的进度带（关掉弹窗也能看到） */
export function PullBanner({ onOpenList }: { onOpenList: () => void }) {
  const { active, tasks } = usePullTasks();
  if (active.length === 0) return null;
  const shown = active.slice(0, 2);

  return (
    <Card size="small" styles={{ body: { padding: 12 } }} data-testid="pull-banner">
      <Space direction="vertical" size={8} style={{ width: '100%' }}>
        <Space size={8} style={{ width: '100%', justifyContent: 'space-between' }} wrap>
          <Space size={8}>
            <Tag color="processing" style={{ marginInlineEnd: 0 }}>
              后台拉取中
            </Tag>
            <Text style={{ fontSize: 12 }}>
              共 {active.length} 个任务在跑，关闭页面不会中断
            </Text>
          </Space>
          <Button size="small" type="link" onClick={onOpenList}>
            查看详情
          </Button>
        </Space>
        {shown.map((t) => {
          const { done, total } = pullLayerProgress(t);
          return (
            <div key={`${t.host_id}-${t.image}`}>
              <Space size={6} style={{ width: '100%' }}>
                <Text className="dp-mono" style={{ fontSize: 12, flex: 1 }} ellipsis>
                  {t.image}
                </Text>
                <Text type="secondary" style={{ fontSize: 11 }}>
                  {pullPercent(t)}%{total > 0 ? ` · 层 ${done}/${total}` : ''}
                </Text>
              </Space>
              <Progress percent={pullPercent(t)} size="small" status="active" showInfo={false} />
            </div>
          );
        })}
        {tasks.length > active.length && (
          <Text type="secondary" style={{ fontSize: 11 }}>
            另有 {tasks.length - active.length} 个已结束的任务
          </Text>
        )}
      </Space>
    </Card>
  );
}
