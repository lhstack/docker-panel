import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  App as AntApp,
  Alert,
  Button,
  Card,
  Descriptions,
  Input,
  List,
  Space,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import {
  CodeOutlined,
  CopyOutlined,
  ExportOutlined,
  ReloadOutlined,
  SyncOutlined,
} from '@ant-design/icons';
import { skillsApi } from '../api/endpoints';
import type { SkillsAccess } from '../api/types';
import { copyText } from '../utils/format';
import { isDesktopShell } from '../utils/desktop';
import { useBreakpoint } from '../hooks/useBreakpoint';

const { Text, Paragraph } = Typography;

/**
 * 打开技能包页面 / 单文件。
 *
 * 两个路径：
 * - Web / H5：同源目录，直接本窗口导航；
 * - 桌面壳：直接导航到 `/skills/...` 也会被 WebView 当成普通页面加载，把 SPA 顶掉，
 *   但桌面壳的 Rust 端注册了导航拦截（desktop/src-tauri/src/lib.rs 里的
 *   `on_navigation`），把这类导航转交系统浏览器。这里只需要发起普通导航。
 */
function openSkillPage(url: string) {
  window.location.assign(url);
}

/**
 * 下载：桌面壳里 WKWebView 忽略 `<a download>`，所以换成普通导航，
 * 由 Rust 侧的导航拦截交给系统浏览器下载；浏览器端才用 anchor。
 */
function downloadFile(url: string) {
  if (isDesktopShell()) {
    window.location.assign(url);
    return;
  }
  const a = document.createElement('a');
  a.href = url;
  a.download = '';
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function formatTime(ts: number): string {
  if (!ts) return '-';
  return new Date(ts * 1000).toLocaleString();
}

export default function SkillsCard() {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const { isMobile } = useBreakpoint();
  const [revealed, setRevealed] = useState(false);

  const query = useQuery({
    queryKey: ['skills-access'],
    queryFn: skillsApi.access,
    retry: 1,
  });

  const refresh = useMutation({
    mutationFn: () => skillsApi.refresh(),
    onSuccess: (data) => {
      qc.setQueryData(['skills-access'], data);
      message.success('已刷新直连令牌，旧链接立即失效');
    },
    onError: (e: Error) => message.error(e.message),
  });

  const info: SkillsAccess | undefined = query.data;
  const desktop = Boolean(info?.desktop);
  const token = info?.token ?? '';
  const masked = useMemo(() => (token ? `${token.slice(0, 8)}${'•'.repeat(16)}${token.slice(-4)}` : ''), [token]);

  const copy = async (text: string, label: string) => {
    try {
      await copyText(text);
      message.success(`已复制${label}`);
    } catch {
      message.error('复制失败，请手动选中后复制');
    }
  };

  if (query.isError) {
    return (
      <Card size="small" title="Skills 直连">
        <Alert
          type="error"
          showIcon
          message="读取技能包信息失败"
          description={(query.error as Error).message}
        />
      </Card>
    );
  }

  return (
    <Card
      size="small"
      title={
        <Space size={8}>
          <CodeOutlined />
          <span>Skills 直连</span>
          <Tag color="blue">CLI + 文档</Tag>
        </Space>
      }
      loading={query.isLoading}
      extra={
        <Space size={8}>
          <Button
            size="small"
            icon={<ExportOutlined />}
            disabled={!info}
            onClick={() => info && openSkillPage(info.base_url)}
          >
            打开技能包
          </Button>
          <Button
            size="small"
            icon={<SyncOutlined spin={refresh.isPending} />}
            loading={refresh.isPending}
            disabled={!info}
            onClick={() => refresh.mutate()}
          >
            刷新令牌
          </Button>
        </Space>
      }
    >
      <Space direction="vertical" size={isMobile ? 10 : 14} style={{ width: '100%' }}>
        <Paragraph type="secondary" style={{ margin: 0, fontSize: 13 }}>
          面板内置一份技能包：<Text code>SKILL.md</Text>（简介与命令索引）、
          <Text code>references/</Text>（各子命令详解）与 <Text code>cli/docker-panel.mjs</Text>
          （零依赖 Node CLI，覆盖除「修改密码」外的全部能力）。
          下面的地址带只读令牌，可直接用 <Text code>curl</Text> 拉取，也可以交给别的 Agent 使用。
          链接本身即凭据，不要贴到公开地方。
        </Paragraph>

        <Descriptions
          size="small"
          column={1}
          labelStyle={{ width: isMobile ? 92 : 120 }}
          items={[
            {
              key: 'url',
              label: '直连地址',
              children: info ? (
                <Space.Compact style={{ width: '100%' }}>
                  <Input value={info.base_url} readOnly onFocus={(e) => e.currentTarget.select()} />
                  <Tooltip title="复制链接">
                    <Button icon={<CopyOutlined />} onClick={() => copy(info.base_url, '直连地址')} />
                  </Tooltip>
                </Space.Compact>
              ) : (
                '-'
              ),
            },
            {
              key: 'token',
              label: '访问令牌',
              children: info ? (
                <Space.Compact style={{ width: '100%' }}>
                  <Input
                    value={revealed ? token : masked}
                    readOnly
                    onFocus={(e) => e.currentTarget.select()}
                    addonAfter={
                      <a onClick={() => setRevealed((v) => !v)} style={{ fontSize: 12 }}>
                        {revealed ? '隐藏' : '显示'}
                      </a>
                    }
                  />
                  <Tooltip title="复制令牌">
                    <Button icon={<CopyOutlined />} onClick={() => copy(token, '令牌')} />
                  </Tooltip>
                </Space.Compact>
              ) : (
                '-'
              ),
            },
            {
              key: 'expire',
              label: '有效期至',
              children: info ? (
                <Text>
                  {formatTime(info.expires_at)}
                  <Text type="secondary" style={{ marginInlineStart: 8, fontSize: 12 }}>
                    （{Math.round(info.ttl_hours / 24)} 天，过期自动换新）
                  </Text>
                </Text>
              ) : (
                '-'
              ),
            },
            {
              key: 'zip',
              label: '打包下载',
              children: info ? (
                <Space size={8} wrap>
                  <Button
                    size="small"
                    icon={<ExportOutlined />}
                    onClick={() => downloadFile(info.zip_url)}
                  >
                    docker-panel-skill.zip
                  </Button>
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    {info.files.length} 个文件
                  </Text>
                </Space>
              ) : (
                '-'
              ),
            },
          ]}
        />

        {info && (
          <div>
            <Text strong style={{ fontSize: 13 }}>
              快速开始
            </Text>
            <Paragraph
              copyable={{ text: `curl -fsSL ${info.files_url}cli/docker-panel.mjs -o docker-panel.mjs` }}
              style={{ margin: '6px 0', fontSize: 12.5 }}
              code
            >
              {`curl -fsSL ${info.files_url}cli/docker-panel.mjs -o docker-panel.mjs`}
            </Paragraph>
            <Paragraph
              copyable={{
                text: `node docker-panel.mjs auth login --url http://${window.location.host} --username <用户> --password-stdin`,
              }}
              style={{ margin: 0, fontSize: 12.5 }}
              code
            >
              {`node docker-panel.mjs auth login --url http://${window.location.host} --username <用户> --password-stdin`}
            </Paragraph>
          </div>
        )}

        {info && (
          <List
            size="small"
            header={
              <Space size={8}>
                <Text strong style={{ fontSize: 13 }}>
                  技能包内容
                </Text>
                <Text type="secondary" style={{ fontSize: 12 }}>
                  {info.files.length} 个文件
                </Text>
              </Space>
            }
            bordered
            dataSource={info.files}
            style={{ maxHeight: 260, overflow: 'auto' }}
            renderItem={(file) => (
              <List.Item
                actions={[
                  <Tooltip title="复制该文件的直连地址" key="copy">
                    <Button
                      type="text"
                      size="small"
                      icon={<CopyOutlined />}
                      onClick={() => copy(`${info.files_url}${file}`, `「${file}」的地址`)}
                    />
                  </Tooltip>,
                  <Tooltip title="打开" key="open">
                    <Button
                      type="text"
                      size="small"
                      icon={<ExportOutlined />}
                      onClick={() => openSkillPage(`${info.files_url}${file}`)}
                    />
                  </Tooltip>,
                ]}
              >
                <Text code style={{ fontSize: 12.5 }}>
                  {file}
                </Text>
              </List.Item>
            )}
          />
        )}

        {desktop && (
          <Alert
            type="info"
            showIcon
            message="桌面端说明"
            description="桌面端内嵌服务只监听本机回环地址，因此这里的直连地址只有本机能访问；需要给局域网其它机器用时，请改用 Web 版部署的面板。"
          />
        )}

        <Space size={6} wrap>
          {['SKILL.md', 'references/', 'cli/', '只读令牌'].map((t) => (
            <Tag key={t} color="default" style={{ marginInlineEnd: 0 }}>
              {t}
            </Tag>
          ))}
          <Tooltip title="重新生成令牌">
            <Button size="small" type="link" icon={<ReloadOutlined />} onClick={() => refresh.mutate()}>
              换一个
            </Button>
          </Tooltip>
        </Space>
      </Space>
    </Card>
  );
}
