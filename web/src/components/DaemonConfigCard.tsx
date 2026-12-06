import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Alert,
  App as AntApp,
  Button,
  Card,
  Col,
  Divider,
  Form,
  Input,
  Row,
  Select,
  Space,
  Switch,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import { CopyOutlined, ReloadOutlined, SaveOutlined } from '@ant-design/icons';
import { daemonApi } from '../api/endpoints';
import type { DaemonConfigForm, DaemonExtraRow } from '../api/types';
import { useAuth } from '../contexts/AuthContext';
import { useHost } from '../contexts/HostContext';
import { useBreakpoint } from '../hooks/useBreakpoint';

const { Text } = Typography;

const FIELD = { marginBottom: 12 } as const;

const LOG_DRIVERS = [
  { value: 'json-file', label: 'json-file（默认）' },
  { value: 'local', label: 'local（压缩、推荐新部署）' },
  { value: 'journald', label: 'journald' },
  { value: 'syslog', label: 'syslog' },
  { value: 'none', label: 'none（不记录）' },
];

/**
 * Docker 守护进程参数（daemon.json）。
 *
 * 重要前提写在界面上而不是藏在文档里：Docker 的 HTTP API **没有**
 * 修改守护进程配置的接口，面板通过 tcp 连远端 daemon 时也没有宿主机
 * 文件系统的写权限。所以这里做的是「填表单 → 生成 daemon.json → 复制 →
 * 你到宿主机上落盘并 reload」。假装一键下发只会让人以为改完了，
 * 重启后配置却不见了。
 */
export function DaemonConfigCard() {
  const { hostId } = useHost();
  const { canAdmin } = useAuth();
  const { isMobile } = useBreakpoint();
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const [form] = Form.useForm<DaemonConfigForm>();
  const [rendered, setRendered] = useState<string>('');

  const query = useQuery({
    queryKey: ['system-daemon', hostId],
    queryFn: () => daemonApi.get(hostId),
    enabled: hostId !== undefined,
  });

  // 后端存的草稿优先回填：用户上次没复制走的配置要能接着改
  useEffect(() => {
    const draft = query.data?.draft;
    if (!draft) return;
    try {
      const parsed = JSON.parse(draft) as Record<string, unknown>;
      const proxies = (parsed.proxies ?? {}) as Record<string, string>;
      const logOpts = (parsed['log-opts'] ?? {}) as Record<string, string>;
      form.setFieldsValue({
        http_proxy: proxies['http-proxy'] ?? undefined,
        https_proxy: proxies['https-proxy'] ?? undefined,
        no_proxy: proxies['no-proxy'] ?? undefined,
        log_driver: (parsed['log-driver'] as string) ?? undefined,
        log_max_size: logOpts['max-size'] ?? undefined,
        log_max_file: logOpts['max-file'] ?? undefined,
        registry_mirrors: (parsed['registry-mirrors'] as string[]) ?? [],
        data_root: (parsed['data-root'] as string) ?? undefined,
        live_restore: parsed['live-restore'] === true,
        ipv6: parsed.ipv6 === true,
      });
      setRendered(draft);
    } catch {
      // 草稿不是合法 JSON（用户手工改过）：忽略，不要用坏数据覆盖表单
    }
  }, [query.data?.draft, form]);

  const renderMutation = useMutation({
    mutationFn: (save: boolean) =>
      daemonApi.render({ ...form.getFieldsValue(), save } as Record<string, unknown>, hostId),
    onSuccess: (res, save) => {
      setRendered(res.json);
      if (save) {
        message.success('草稿已保存到面板（守护进程尚未改变）');
        void qc.invalidateQueries({ queryKey: ['system-daemon'] });
      }
    },
    onError: (e: Error) => message.error(e.message),
  });

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      message.success('已复制 daemon.json');
    } catch {
      message.error('复制失败，请手动选中文本复制');
    }
  };

  const current = query.data?.current;
  const curRows = useMemo(
    () => [
      { label: 'HTTP 代理', value: current?.http_proxy },
      { label: 'HTTPS 代理', value: current?.https_proxy },
      { label: 'NO_PROXY', value: current?.no_proxy },
      { label: '日志驱动', value: current?.logging_driver },
      { label: '存储驱动', value: current?.storage_driver },
      { label: '数据目录', value: current?.data_root },
      {
        label: '镜像加速',
        value: current?.registry_mirrors?.length ? current.registry_mirrors.join(', ') : undefined,
      },
      {
        label: 'live-restore',
        value: current?.live_restore === undefined ? undefined : current.live_restore ? '已开启' : '关闭',
      },
      { label: 'Cgroup / 内核', value: [current?.cgroup_version, current?.kernel_version].filter(Boolean).join(' / ') || undefined },
    ],
    [current],
  );

  if (!canAdmin) return null;

  return (
    <Card
      size="small"
      title={
        <Space size={8}>
          守护进程参数（daemon.json）
          <Tag color="orange">需在宿主机执行</Tag>
        </Space>
      }
      extra={
        <Tooltip title="重新读取引擎当前生效值">
          <Button
            size="small"
            type="text"
            icon={<ReloadOutlined />}
            loading={query.isLoading}
            onClick={() => void query.refetch()}
            aria-label="刷新守护进程信息"
          />
        </Tooltip>
      }
    >
      <Space direction="vertical" size={12} style={{ width: '100%' }}>
        {query.data?.error && (
          <Alert
            type="warning"
            showIcon
            message="读取引擎当前配置失败"
            description={<span style={{ fontSize: 12 }}>{query.data.error}</span>}
          />
        )}

        <Alert
          type="info"
          showIcon
          message="面板只能生成配置文件，不能替你在宿主机上改 docker"
          description={
            <span style={{ fontSize: 12 }}>
              Docker 的 API 没有「修改守护进程配置」的能力，daemon.json 必须落到宿主机文件系统后重启/重载 docker 才生效。
              代理、数据目录这类参数需要 restart；改完用 <span className="dp-mono">docker info</span> 核对。
            </span>
          }
        />

        {/* 当前生效值：与草稿并排，用户才能看出「我填的」和「正在用的」差在哪 */}
        <div>
          <Text type="secondary" style={{ fontSize: 12 }}>
            当前生效（来自 docker info）
          </Text>
          <Row gutter={[12, 0]} style={{ marginTop: 4 }}>
            {curRows.map((r) => (
              <Col xs={24} sm={12} lg={8} key={r.label}>
                <div style={{ display: 'flex', gap: 8, padding: '3px 0', fontSize: 12 }}>
                  <Text type="secondary" style={{ minWidth: 84, flexShrink: 0 }}>
                    {r.label}
                  </Text>
                  <Text className="dp-mono dp-wrap" style={{ fontSize: 12 }}>
                    {r.value || '-'}
                  </Text>
                </div>
              </Col>
            ))}
          </Row>
        </div>

        <Divider style={{ margin: '4px 0' }} />

        <Form form={form} layout="vertical">
          <Row gutter={[12, 0]}>
            <Col xs={24} md={8}>
              <Form.Item name="http_proxy" label="HTTP 代理" style={FIELD} extra="http://10.0.0.2:7890">
                <Input placeholder="留空则不设置" allowClear />
              </Form.Item>
            </Col>
            <Col xs={24} md={8}>
              <Form.Item name="https_proxy" label="HTTPS 代理" style={FIELD} extra="留空沿用 HTTP 代理">
                <Input placeholder="留空沿用 HTTP 代理" allowClear />
              </Form.Item>
            </Col>
            <Col xs={24} md={8}>
              <Form.Item name="no_proxy" label="不走代理的地址" style={FIELD} extra="逗号分隔">
                <Input placeholder="localhost,127.0.0.1,.local" allowClear />
              </Form.Item>
            </Col>

            <Col xs={24} md={8}>
              <Form.Item name="log_driver" label="默认日志驱动" style={FIELD}>
                <Select allowClear placeholder="不指定（json-file）" options={LOG_DRIVERS} />
              </Form.Item>
            </Col>
            <Col xs={12} md={8}>
              <Form.Item name="log_max_size" label="日志单文件上限" style={FIELD} extra="max-size，如 10m">
                <Input placeholder="10m" allowClear />
              </Form.Item>
            </Col>
            <Col xs={12} md={8}>
              <Form.Item name="log_max_file" label="日志保留份数" style={FIELD} extra="max-file，如 3">
                <Input placeholder="3" allowClear />
              </Form.Item>
            </Col>

            <Col xs={24} md={8}>
              <Form.Item
                name="registry_mirrors"
                label="镜像加速地址"
                style={FIELD}
                extra="每行一个，https:// 开头"
              >
                <Select mode="tags" open={false} placeholder="https://docker.1ms.run" tokenSeparators={[',', ' ']} />
              </Form.Item>
            </Col>
            <Col xs={24} md={8}>
              <Form.Item name="data_root" label="数据目录" style={FIELD} extra="改这个要迁移现有数据，谨慎">
                <Input placeholder="/var/lib/docker" allowClear />
              </Form.Item>
            </Col>
            <Col xs={24} md={8}>
              <div className="dc-switches" style={{ display: 'flex', gap: 24, paddingTop: 22, flexWrap: 'wrap' }}>
                <Form.Item name="live_restore" label="live-restore" valuePropName="checked" style={{ marginBottom: 0 }}>
                  <Switch size="small" />
                </Form.Item>
                <Form.Item name="ipv6" label="启用 IPv6" valuePropName="checked" style={{ marginBottom: 0 }}>
                  <Switch size="small" />
                </Form.Item>
              </div>
            </Col>
          </Row>

          <Divider orientation="left" plain style={{ marginTop: 4 }}>
            附加参数（高级）
          </Divider>
          <Form.List name="extra">
            {(fields, { add, remove }) => (
              <div className="cf-rows">
                {fields.length === 0 && (
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    表单没有覆盖到的参数可以在这里补，值必须是合法 JSON（如 true、"overlay2"、[{"{"}"base":"172.30.0.0/16"{"}"}]）。
                  </Text>
                )}
                {fields.map((field) => (
                  <div className="cf-row" key={field.key}>
                    <div className="cf-row-fields">
                      <Form.Item name={[field.name, 'key']} style={{ flex: 1 }}>
                        <Input placeholder="default-address-pools" aria-label="附加参数名" />
                      </Form.Item>
                      <span className="cf-arrow">=</span>
                      <Form.Item name={[field.name, 'value']} style={{ flex: 1.6 }}>
                        <Input placeholder='[{"base":"172.30.0.0/16","size":24}]' aria-label="附加参数值" />
                      </Form.Item>
                    </div>
                    <Button
                      type="text"
                      size="small"
                      danger
                      aria-label="删除附加参数"
                      onClick={() => remove(field.name)}
                    >
                      删除
                    </Button>
                  </div>
                ))}
                <Button
                  type="dashed"
                  size="small"
                  block
                  onClick={() => add({ key: '', value: '' } as DaemonExtraRow)}
                >
                  添加附加参数
                </Button>
              </div>
            )}
          </Form.List>

          <Space size={8} wrap style={{ marginTop: 12 }}>
            <Button
              type="primary"
              icon={<SaveOutlined />}
              loading={renderMutation.isPending}
              onClick={() => renderMutation.mutate(true)}
            >
              生成并保存草稿
            </Button>
            <Button
              icon={<CopyOutlined />}
              disabled={!rendered}
              onClick={() => void copy(rendered)}
            >
              复制 daemon.json
            </Button>
            <Text type="secondary" style={{ fontSize: 12 }}>
              生成不需要连接宿主机，保存草稿只存在面板库里。
            </Text>
          </Space>
        </Form>

        {rendered && (
          <>
            <Text type="secondary" style={{ fontSize: 12 }}>
              生成的 daemon.json
            </Text>
            <pre
              className="dp-mono"
              style={{
                margin: 0,
                padding: 12,
                borderRadius: 6,
                background: 'rgba(127,127,127,0.08)',
                fontSize: 12,
                lineHeight: 1.6,
                maxHeight: isMobile ? 200 : 260,
                overflow: 'auto',
              }}
              data-testid="daemon-json"
            >
              {rendered}
            </pre>
          </>
        )}

        {query.data?.apply_hint && (
          <Alert type="warning" showIcon message="如何生效" description={
            <span style={{ fontSize: 12 }}>{query.data.apply_hint}</span>
          } />
        )}
      </Space>
    </Card>
  );
}
