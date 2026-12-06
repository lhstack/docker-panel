import { useQuery } from '@tanstack/react-query';
import { Alert, Button, Empty, Space, Spin, Tag, Tooltip, Typography } from 'antd';
import { CopyOutlined, DownloadOutlined } from '@ant-design/icons';
import { App as AntApp } from 'antd';
import { composeApi } from '../api/endpoints';
import { formatTime } from '../utils/format';
import { ApiError } from '../api/client';

const { Text } = Typography;

/**
 * 展示 compose 项目的原始 YAML。
 *
 * 面板自己翻译 YAML 调 Docker API（不依赖 compose CLI），所以这份原文只有面板知道，
 * 是它在 `POST /compose/up` 时落库保存的。容器存在但项目文件没存过时（例如容器是
 * 用 `docker compose` 命令行起的），明确告知「没有原始文件」，而不是显示空白。
 */
export default function ComposeFilePanel({
  project,
  hostId,
  service,
}: {
  project: string;
  hostId?: number;
  service: string | null;
}) {
  const { message } = AntApp.useApp();
  const query = useQuery({
    queryKey: ['compose-file', project, hostId],
    queryFn: () => composeApi.projectFile(project, hostId),
    retry: false,
  });

  const notFound = query.error instanceof ApiError && query.error.status === 404;

  const download = () => {
    const yaml = query.data?.yaml;
    if (!yaml) return;
    const blob = new Blob([yaml], { type: 'text/yaml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `docker-compose.${project}.yml`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 4000);
  };

  const copy = async () => {
    const yaml = query.data?.yaml;
    if (!yaml) return;
    try {
      await navigator.clipboard.writeText(yaml);
      message.success('已复制到剪贴板');
    } catch {
      message.error('浏览器不允许写入剪贴板');
    }
  };

  if (query.isLoading) {
    return (
      <div style={{ display: 'grid', placeItems: 'center', padding: 32 }}>
        <Spin />
      </div>
    );
  }

  if (notFound) {
    return (
      <Empty
        image={Empty.PRESENTED_IMAGE_SIMPLE}
        description={
          <Space direction="vertical" size={4}>
            <Text>没有保存过「{project}」的 compose 文件</Text>
            <Text type="secondary" style={{ fontSize: 12 }}>
              这个容器可能由 docker compose 命令或其他工具创建，面板拿不到它的原始 YAML。
              通过面板「Compose」页面上线的项目会自动保存原文。
            </Text>
          </Space>
        }
        style={{ padding: 24 }}
      />
    );
  }

  if (query.isError) {
    return <Alert type="error" showIcon message={(query.error as Error).message} />;
  }

  const file = query.data!;
  const lineCount = file.yaml.split('\n').length;

  return (
    <Space direction="vertical" size={10} style={{ width: '100%' }}>
      <Space size={8} wrap>
        <Tag color="geekblue">{project}</Tag>
        {service && <Tag color="blue">服务 {service}</Tag>}
        <Text type="secondary" style={{ fontSize: 12 }}>
          {lineCount} 行 · 上次更新 {formatTime(file.updated_at)}
        </Text>
        <Space size={4}>
          <Tooltip title="复制全文">
            <Button size="small" icon={<CopyOutlined />} onClick={() => void copy()} />
          </Tooltip>
          <Tooltip title="下载 .yml">
            <Button size="small" icon={<DownloadOutlined />} onClick={download} />
          </Tooltip>
        </Space>
      </Space>

      <pre
        className="dp-mono"
        style={{
          margin: 0,
          padding: 12,
          maxHeight: '52vh',
          overflow: 'auto',
          borderRadius: 6,
          background: 'rgba(127,127,127,0.08)',
          fontSize: 12,
          lineHeight: 1.6,
        }}
      >
        {file.yaml}
      </pre>

      <Text type="secondary" style={{ fontSize: 12 }}>
        这是面板在 <code>compose up</code> 时保存的原文，可用于对照排查，改动请到 Compose 页面重新提交。
      </Text>
    </Space>
  );
}
