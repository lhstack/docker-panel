import { useQuery } from '@tanstack/react-query';
import { useHost } from '../contexts/HostContext';
import { imageApi } from '../api/endpoints';
import type { PullTask } from '../api/types';

/**
 * 后台镜像拉取任务的轮询。
 *
 * 拉取是服务端后台任务（关掉弹窗 / 切页都不中断），所以「进度在哪看」
 * 必须由**全局入口**回答，而不是只在镜像页的弹窗里。这里把轮询抽出来，
 * 顶栏的进度按钮与镜像页的横幅共用同一份数据（同一个 queryKey，
 * React Query 会合并成一次请求）。
 */
export function usePullTasks() {
  const { hostId } = useHost();
  const query = useQuery({
    queryKey: ['image-pulls', hostId],
    queryFn: () => imageApi.pulls(hostId),
    enabled: hostId !== undefined,
    // 有任务在跑时 1s 一刷，空闲降到 5s：既跟得上进度，也不至于空转
    refetchInterval: (q) => {
      const tasks = q.state.data?.tasks ?? [];
      return tasks.some((t) => t.state === 'pending' || t.state === 'pulling') ? 1000 : 5000;
    },
  });

  const tasks: PullTask[] = query.data?.tasks ?? [];
  const active = tasks.filter((t) => t.state === 'pending' || t.state === 'pulling');
  return { query, tasks, active };
}

/** 已完成层数 / 总层数（Docker 的层状态是文案，只能按关键字判断） */
export function pullLayerProgress(task: PullTask) {
  const done = task.layers.filter((l) => /complete|exists/i.test(l.status)).length;
  return { done, total: task.layers.length };
}

/** 进度条用的百分比：无总大小时用「已完成层数 / 层数」兜底，实在没有就 0 */
export function pullPercent(task: PullTask): number {
  if (task.percent !== null && Number.isFinite(task.percent)) {
    return Math.max(0, Math.min(100, Math.round(task.percent)));
  }
  const { done, total } = pullLayerProgress(task);
  if (total > 0) return Math.round((done / total) * 100);
  return task.state === 'done' ? 100 : 0;
}

export function pullStateLabel(task: PullTask): string {
  return {
    pending: '排队中',
    pulling: '拉取中',
    done: '完成',
    failed: '失败',
  }[task.state];
}
