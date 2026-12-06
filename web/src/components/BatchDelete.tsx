import { Alert, App as AntApp, Button, Card, Checkbox, Space, Typography } from 'antd';
import { DeleteOutlined } from '@ant-design/icons';
import type { BatchDeleteResult } from '../hooks/useBatchDelete';

const { Text } = Typography;

/**
 * 批量删除的工具栏：全选 + 选中数 + 删除按钮。
 *
 * 四个列表页（容器/镜像/网络/存储卷）共用这一个组件，
 * 保证「选中多少、删了什么、哪些失败了」的措辞与位置完全一致，
 * 避免每个页面各写一套确认弹窗文案。
 */
export function BatchToolbar({
  selectedCount,
  totalCount,
  running,
  noun,
  warning,
  onToggleAll,
  onClear,
  onDelete,
  canOperate,
}: {
  selectedCount: number;
  totalCount: number;
  running: boolean;
  /** 资源量词，例如「容器」「镜像」 */
  noun: string;
  /** 删除前需要额外提醒的后果（可空） */
  warning?: string;
  onToggleAll: (checked: boolean) => void;
  onClear: () => void;
  onDelete: () => void;
  canOperate: boolean;
}) {
  if (!canOperate) return null;
  const allSelected = totalCount > 0 && selectedCount === totalCount;

  return (
    <Card size="small" styles={{ body: { padding: '8px 12px' } }}>
      <Space size={12} wrap style={{ width: '100%' }}>
        <Checkbox
          checked={allSelected}
          // 半选提示「选了一部分」，长列表里最容易迷失的就是这个状态
          indeterminate={selectedCount > 0 && !allSelected}
          disabled={totalCount === 0 || running}
          onChange={(e) => onToggleAll(e.target.checked)}
        >
          全选
        </Checkbox>
        <Text strong>
          {selectedCount > 0 ? `已选中 ${selectedCount} / ${totalCount} 个${noun}` : `共 ${totalCount} 个${noun}`}
        </Text>
        {selectedCount > 0 && (
          <Button size="small" type="link" onClick={onClear} style={{ padding: 0 }}>
            取消选择
          </Button>
        )}
        <Button
          size="small"
          danger
          type="primary"
          icon={<DeleteOutlined />}
          disabled={selectedCount === 0 || running}
          loading={running}
          onClick={onDelete}
          style={{ marginInlineStart: 'auto' }}
        >
          批量删除{selectedCount > 0 ? `（${selectedCount}）` : ''}
        </Button>
      </Space>
      {warning && selectedCount > 0 && (
        <Alert type="warning" showIcon banner style={{ marginTop: 8 }} message={warning} />
      )}
    </Card>
  );
}

/**
 * 批量删除的确认弹窗 + 结果反馈，统一收敛到一处。
 *
 * 部分失败必须逐条说明原因：批量删 10 个容器时有 3 个「容器正在运行」
 * 和 1 个「网络仍有端点」，笼统说「部分失败」等于让用户自己猜。
 */
export function useBatchDeleteFlow() {
  const { modal, message, notification } = AntApp.useApp();

  return {
    /** 返回 true 表示用户确认执行 */
    confirm: ({
      noun,
      count,
      warning,
    }: {
      noun: string;
      count: number;
      warning?: string;
    }) =>
      new Promise<boolean>((resolve) => {
        modal.confirm({
          title: `批量删除 ${count} 个${noun}`,
          content: (
            <Space direction="vertical" size={6} style={{ width: '100%' }}>
              <Text>
                将对选中的 {count} 个{noun}逐个执行删除，此操作不可恢复。
              </Text>
              {warning && <Text type="danger">{warning}</Text>}
            </Space>
          ),
          okText: '删除',
          okButtonProps: { danger: true },
          cancelText: '取消',
          onOk: () => resolve(true),
          onCancel: () => resolve(false),
        });
      }),

    /** 结果反馈：全成功走 message，有失败走 notification 列明细 */
    report: (noun: string, res: BatchDeleteResult) => {
      if (res.failed.length === 0) {
        message.success(`已删除 ${res.deleted} 个${noun}`);
        return;
      }
      const detail = (
        <Space direction="vertical" size={4} style={{ width: '100%' }}>
          {res.failed.slice(0, 8).map((f) => (
            <Text key={f.key} style={{ fontSize: 12 }} className="dp-wrap">
              <Text strong>{f.label}</Text>：{f.error}
            </Text>
          ))}
          {res.failed.length > 8 && (
            <Text type="secondary" style={{ fontSize: 12 }}>
              等 {res.failed.length} 条失败
            </Text>
          )}
        </Space>
      );
      if (res.deleted === 0) {
        notification.error({ message: `未能删除任何${noun}`, description: detail });
      } else {
        notification.warning({
          message: `已删除 ${res.deleted} 个${noun}，${res.failed.length} 个失败`,
          description: detail,
        });
      }
    },
  };
}
