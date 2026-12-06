import { useCallback, useMemo, useState } from 'react';

/**
 * 批量删除的通用状态机。
 *
 * 后端四类资源都只有「单条 DELETE + operator 权限校验」这一个删除入口，
 * 所以批量删除在前端聚合：逐条调用同一接口，并汇总部分失败。
 * 这样不必为容器/镜像/网络/存储卷各加一套批量端点，
 * 也不会绕过既有的 RBAC（每个请求仍然单独过 `require_operate`）。
 *
 * 并发上限存在的意义：一次删 50 个容器如果全并发打过去，
 * Docker daemon 侧容易 EAGAIN，前端也会因为几十个请求同时失败而分不清原因。
 * 控制在 4 路上限后失败信息仍然逐条可读。
 */

export interface BatchDeleteFailure {
  key: string;
  label: string;
  error: string;
}

export interface BatchDeleteResult {
  deleted: number;
  failed: BatchDeleteFailure[];
}

const CONCURRENCY = 4;

export function useBatchDelete<T>({
  items,
  rowKey,
  rowLabel,
  remove,
  onFinished,
}: {
  items: T[];
  rowKey: (item: T) => string;
  /** 失败提示里用来指代某一条（容器名、镜像 tag、卷名…） */
  rowLabel: (item: T) => string;
  remove: (item: T) => Promise<unknown>;
  /** 全部结束（无论成败）后回调，用于刷新列表 */
  onFinished?: () => void;
}) {
  const [selectedKeys, setSelectedKeys] = useState<string[]>([]);
  const [running, setRunning] = useState(false);

  const byKey = useMemo(() => {
    const m = new Map<string, T>();
    items.forEach((it) => m.set(rowKey(it), it));
    return m;
    // rowKey 是调用方传入的稳定函数，这里只在 items 变化时重建
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items]);

  /** 只在当前列表里仍然存在的选中项（列表刷新后避免删到陈旧对象） */
  const selectedItems = useMemo(
    () => selectedKeys.map((k) => byKey.get(k)).filter((x): x is T => x !== undefined),
    [selectedKeys, byKey],
  );

  const selectedSet = useMemo(() => new Set(selectedKeys), [selectedKeys]);

  const toggle = useCallback((key: string, checked: boolean) => {
    setSelectedKeys((prev) => {
      if (checked) return prev.includes(key) ? prev : [...prev, key];
      return prev.filter((k) => k !== key);
    });
  }, []);

  const clear = useCallback(() => setSelectedKeys([]), []);

  /** 全选/取消全选：只作用于当前可见列表 */
  const toggleAll = useCallback(
    (checked: boolean) => {
      setSelectedKeys(checked ? items.map((it) => rowKey(it)) : []);
    },
    [items, rowKey],
  );

  const run = useCallback(async (): Promise<BatchDeleteResult> => {
    const targets = selectedItems;
    if (targets.length === 0) return { deleted: 0, failed: [] };

    setRunning(true);
    const failed: BatchDeleteFailure[] = [];
    let deleted = 0;
    let cursor = 0;

    // 固定 4 个 worker 从同一个游标取任务，等价于「并发上限 4 的队列」
    const worker = async () => {
      for (;;) {
        const i = cursor;
        cursor += 1;
        if (i >= targets.length) return;
        const item = targets[i];
        try {
          await remove(item);
          deleted += 1;
        } catch (e) {
          failed.push({
            key: rowKey(item),
            label: rowLabel(item),
            error: (e as Error).message,
          });
        }
      }
    };

    try {
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, targets.length) }, worker));
    } finally {
      // 成功的那些已不存在，失败的保留选中，方便用户重试
      setSelectedKeys(failed.map((f) => f.key));
      setRunning(false);
      onFinished?.();
    }

    return { deleted, failed };
  }, [selectedItems, remove, rowKey, rowLabel, onFinished]);

  return {
    selectedKeys,
    selectedSet,
    selectedItems,
    selectedCount: selectedItems.length,
    running,
    toggle,
    toggleAll,
    clear,
    setSelectedKeys,
    run,
  };
}
