import type { ReactNode } from 'react';
import { Card, Empty, Space, Typography } from 'antd';

const { Text } = Typography;

/**
 * 移动端「表格 → 卡片」的通用外壳。
 *
 * 各页面原来在窄屏下靠 `scroll={{ x: N }}` 横向滚动看表格，
 * 但手机上横向滚动既不可发现、也容易和页面纵向滚动打架，
 * 右侧列实际等于被裁掉（审计日志的「目标」「结果」、容器详情的 MAC 就是这样丢的）。
 * 所以窄屏统一改成卡片，每个字段一行，靠 `label` 区分含义。
 */
export function MobileCardList<T>({
  items,
  rowKey,
  render,
  empty = '暂无数据',
  loading = false,
}: {
  items: T[];
  rowKey: (item: T, index: number) => string;
  render: (item: T, index: number) => ReactNode;
  empty?: ReactNode;
  loading?: boolean;
}) {
  if (!loading && items.length === 0) {
    return (
      <Card size="small">
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={empty} />
      </Card>
    );
  }
  return (
    <Space direction="vertical" size={10} style={{ width: '100%' }}>
      {items.map((item, i) => (
        <Card key={rowKey(item, i)} size="small" styles={{ body: { padding: 12 } }}>
          {render(item, i)}
        </Card>
      ))}
    </Space>
  );
}

/** 卡片里的一行「标签 + 值」。值默认允许换行，长 ID / 路径不会撑破卡片。 */
export function MobileField({
  label,
  children,
  mono = false,
}: {
  label: ReactNode;
  children: ReactNode;
  mono?: boolean;
}) {
  return (
    <div style={{ display: 'flex', gap: 10, alignItems: 'flex-start', lineHeight: 1.6 }}>
      <Text type="secondary" style={{ fontSize: 12, flex: '0 0 auto', minWidth: 56 }}>
        {label}
      </Text>
      <div className={mono ? 'dp-mono dp-wrap' : 'dp-wrap'} style={{ flex: 1, minWidth: 0, fontSize: mono ? 12 : 13 }}>
        {children}
      </div>
    </div>
  );
}
