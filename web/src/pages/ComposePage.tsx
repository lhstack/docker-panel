import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Alert,
  App as AntApp,
  Button,
  Card,
  Col,
  Collapse,
  Empty,
  Form,
  Input,
  Modal,
  Row,
  Space,
  Table,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import {
  CheckCircleOutlined,
  CloudUploadOutlined,
  DeleteOutlined,
  EditOutlined,
  PlayCircleOutlined,
  ReloadOutlined,
} from '@ant-design/icons';
import { composeApi } from '../api/endpoints';
import { useHost } from '../contexts/HostContext';
import { useAuth } from '../contexts/AuthContext';
import { useBreakpoint } from '../hooks/useBreakpoint';
import { MobileField } from '../components/MobileCardList';
import { stateColor, stateLabel } from '../utils/format';
import type { ComposeProject, ComposeValidateResult } from '../api/types';

const { Text, Title } = Typography;

const SAMPLE = `name: demo
services:
  db:
    image: postgres:16
    restart: unless-stopped
    environment:
      POSTGRES_PASSWORD: secret
    volumes:
      - pgdata:/var/lib/postgresql/data
  web:
    image: nginx:1.25-alpine
    restart: unless-stopped
    depends_on:
      - db
    ports:
      - "8080:80"
    environment:
      - TZ=Asia/Shanghai
volumes:
  pgdata: {}
`;

export default function ComposePage() {
  const { hostId } = useHost();
  const { canOperate } = useAuth();
  const { isMobile, isCompact } = useBreakpoint();
  const { message, modal } = AntApp.useApp();
  const qc = useQueryClient();

  const [yaml, setYaml] = useState(SAMPLE);
  const [project, setProject] = useState('');
  const [preview, setPreview] = useState<ComposeValidateResult | null>(null);
  const [upOpen, setUpOpen] = useState(false);
  const [form] = Form.useForm<{ project?: string }>();

  /** 正在编辑的已有项目（null 表示不在编辑态） */
  const [editing, setEditing] = useState<string | null>(null);
  const [editLoading, setEditLoading] = useState(false);

  /**
   * 载入已有项目保存过的 YAML 到编辑器。
   *
   * 面板部署时会把原始 yaml 存进 `compose_projects`，所以这里能读回
   * 「当初到底写了什么」；用户改完再点部署就是同一个项目的新一轮幂等重建。
   */
  const openEdit = async (p: ComposeProject) => {
    setEditLoading(true);
    try {
      const file = await composeApi.projectFile(p.project, hostId);
      setYaml(file.yaml);
      setProject(p.project);
      setEditing(p.project);
      setPreview(null);
      message.success(`已载入项目 ${p.project} 的 YAML，修改后点部署即可更新`);
    } catch (e) {
      // 外部 docker compose 建的项目没有面板存档，这是预期情况
      message.warning(
        `${(e as Error).message}。可以手工粘贴 YAML 后以项目名 ${p.project} 部署。`,
      );
      setProject(p.project);
      setEditing(p.project);
    } finally {
      setEditLoading(false);
    }
  };

  const projectsQuery = useQuery({
    queryKey: ['compose-projects', hostId],
    queryFn: () => composeApi.projects(hostId),
    enabled: hostId !== undefined,
    refetchInterval: 15_000,
  });

  const validateMutation = useMutation({
    mutationFn: () => composeApi.validate(yaml, project || undefined, hostId),
    onSuccess: (res) => {
      setPreview(res);
      message.success(`校验通过，共 ${res.services.length} 个服务`);
    },
    onError: (e: Error) => {
      setPreview(null);
      message.error(e.message);
    },
  });

  const upMutation = useMutation({
    mutationFn: (v: { project?: string }) =>
      composeApi.up(yaml, v.project || project || undefined, hostId),
    onSuccess: (res) => {
      message.success(`项目 ${res.project} 已启动，共 ${res.services.length} 个服务`);
      setUpOpen(false);
      form.resetFields();
      setEditing(null);
      void qc.invalidateQueries({ queryKey: ['compose-projects'] });
      void qc.invalidateQueries({ queryKey: ['containers'] });
      void qc.invalidateQueries({ queryKey: ['overview'] });
    },
    onError: (e: Error) => message.error(e.message),
  });

  const downMutation = useMutation({
    mutationFn: ({ name, volumes }: { name: string; volumes: boolean }) =>
      composeApi.down(name, hostId, volumes),
    onSuccess: (res) => {
      message.success(`已移除 ${res.removed} 个容器`);
      void qc.invalidateQueries({ queryKey: ['compose-projects'] });
      void qc.invalidateQueries({ queryKey: ['containers'] });
      void qc.invalidateQueries({ queryKey: ['overview'] });
    },
    onError: (e: Error) => message.error(e.message),
  });

  const projects = useMemo(() => projectsQuery.data ?? [], [projectsQuery.data]);

  const confirmDown = (p: ComposeProject) => {
    let withVolumes = false;
    modal.confirm({
      title: `停止项目 ${p.project}`,
      content: (
        <Space direction="vertical" size={8} style={{ marginTop: 8 }}>
          <Text>将停止并移除该项目下的 {p.total} 个容器，此操作不可恢复。</Text>
          <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <input
              type="checkbox"
              onChange={(e) => {
                withVolumes = e.target.checked;
              }}
            />
            <Text type="secondary" style={{ fontSize: 12 }}>
              同时删除匿名卷（数据卷）
            </Text>
          </label>
        </Space>
      ),
      okText: '停止并移除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: () => downMutation.mutateAsync({ name: p.project, volumes: withVolumes }),
    });
  };

  return (
    <Space direction="vertical" size={isMobile ? 12 : 16} style={{ width: '100%' }}>
      <Alert
        type="info"
        showIcon
        message="通过 compose 文件编排容器"
        description="面板直接调用 Docker Engine API 完成创建与启动，不依赖本机的 docker compose CLI。支持 image / command / environment / ports / volumes / depends_on / restart / networks；暂不支持 build。"
      />

      <Row gutter={[12, 12]}>
        <Col xs={24} lg={12}>
          <Card
            size="small"
            title={editing ? `编辑项目 ${editing}` : 'compose 文件'}
            extra={
              <Space size={8}>
                <Tooltip title="用示例替换当前内容">
                  <Button size="small" onClick={() => setYaml(SAMPLE)}>
                    示例
                  </Button>
                </Tooltip>
                <Button
                  size="small"
                  icon={<CheckCircleOutlined />}
                  loading={validateMutation.isPending}
                  onClick={() => validateMutation.mutate()}
                >
                  校验
                </Button>
              </Space>
            }
          >
            <Space direction="vertical" size={10} style={{ width: '100%' }}>
              <Input
                placeholder="项目名（可留空，默认取 YAML 里的 name）"
                value={project}
                onChange={(e) => setProject(e.target.value)}
                allowClear
              />
              <Input.TextArea
                value={yaml}
                onChange={(e) => setYaml(e.target.value)}
                autoSize={{ minRows: 14, maxRows: 26 }}
                spellCheck={false}
                style={{
                  fontFamily: "'SFMono-Regular', Consolas, Menlo, monospace",
                  fontSize: 12.5,
                }}
              />
              <Space wrap>
                <Button
                  type="primary"
                  icon={<CloudUploadOutlined />}
                  disabled={!canOperate || !yaml.trim()}
                  loading={editLoading}
                  onClick={() => {
                    form.setFieldsValue({ project: project || undefined });
                    setUpOpen(true);
                  }}
                >
                  {editing ? '重新部署' : '部署'}
                </Button>
                {editing && (
                  <Button
                    onClick={() => {
                      setEditing(null);
                      setProject('');
                      setYaml(SAMPLE);
                      setPreview(null);
                    }}
                  >
                    退出编辑
                  </Button>
                )}
                <Text type="secondary" style={{ fontSize: 12 }}>
                  {editing
                    ? `将以项目名 ${editing} 重新部署：旧容器先移除再按新 YAML 重建`
                    : '同名项目重复部署会先移除旧容器再重建'}
                </Text>
              </Space>
            </Space>
          </Card>
        </Col>

        <Col xs={24} lg={12}>
          <Card size="small" title="解析结果">
            {preview ? (
              <Space direction="vertical" size={10} style={{ width: '100%' }}>
                <Space size={8}>
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    项目
                  </Text>
                  <Tag color="blue">{preview.project}</Tag>
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    启动顺序（依赖优先）
                  </Text>
                </Space>
                {isCompact ? (
                  <Space direction="vertical" size={8} style={{ width: '100%' }}>
                    {preview.services.map((sv, i) => (
                      <Card key={sv.name} size="small" styles={{ body: { padding: 10 } }}>
                        <Space direction="vertical" size={4} style={{ width: '100%' }}>
                          <Space size={6} wrap>
                            <Tag color="blue" style={{ marginInlineEnd: 0 }}>
                              {i + 1}
                            </Tag>
                            <Text strong>{sv.name}</Text>
                            <Text type="secondary" className="dp-mono" style={{ fontSize: 11 }}>
                              {sv.container_name}
                            </Text>
                          </Space>
                          <MobileField label="镜像" mono>
                            {sv.image}
                          </MobileField>
                          <MobileField label="依赖">
                            {sv.depends_on.length ? (
                              <Space size={4} wrap>
                                {sv.depends_on.map((d) => (
                                  <Tag key={d} style={{ marginInlineEnd: 0 }}>
                                    {d}
                                  </Tag>
                                ))}
                              </Space>
                            ) : (
                              <Text type="secondary">无</Text>
                            )}
                          </MobileField>
                          <MobileField label="端口">
                            {sv.ports.length ? (
                              <Space size={4} wrap>
                                {sv.ports.map((pt) => (
                                  <Tag key={pt} style={{ marginInlineEnd: 0 }}>
                                    {pt}
                                  </Tag>
                                ))}
                              </Space>
                            ) : (
                              <Text type="secondary">无</Text>
                            )}
                          </MobileField>
                        </Space>
                      </Card>
                    ))}
                  </Space>
                ) : (
                <Table
                  size="small"
                  rowKey="name"
                  pagination={false}
                  dataSource={preview.services}
                  scroll={{ x: 'max-content' }}
                  columns={[
                    {
                      title: '#',
                      width: 40,
                      render: (_: unknown, __: unknown, i: number) => i + 1,
                    },
                    {
                      title: '服务',
                      dataIndex: 'name',
                      render: (v: string, r) => (
                        <Space direction="vertical" size={0}>
                          <Text strong>{v}</Text>
                          <Text type="secondary" className="dp-mono" style={{ fontSize: 11 }}>
                            {r.container_name}
                          </Text>
                        </Space>
                      ),
                    },
                    {
                      title: '镜像',
                      dataIndex: 'image',
                      render: (v: string) => <span className="dp-mono">{v}</span>,
                    },
                    {
                      title: '依赖',
                      dataIndex: 'depends_on',
                      render: (v: string[]) =>
                        v.length ? (
                          <Space size={4} wrap>
                            {v.map((d) => (
                              <Tag key={d}>{d}</Tag>
                            ))}
                          </Space>
                        ) : (
                          <Text type="secondary">-</Text>
                        ),
                    },
                    {
                      title: '端口',
                      dataIndex: 'ports',
                      render: (v: string[]) => (
                        <Space size={4} wrap>
                          {v.length ? v.map((p) => <Tag key={p}>{p}</Tag>) : '-'}
                        </Space>
                      ),
                    },
                  ]}
                />
                )}
              </Space>
            ) : (
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description="点击「校验」查看解析出的服务与启动顺序"
              />
            )}
          </Card>
        </Col>
      </Row>

      <Card
        size="small"
        title="编排项目"
        extra={
          <Tooltip title="刷新">
            <Button
              size="small"
              icon={<ReloadOutlined spin={projectsQuery.isFetching} />}
              onClick={() => projectsQuery.refetch()}
            />
          </Tooltip>
        }
      >
        {projects.length === 0 ? (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={
              projectsQuery.isLoading ? '加载中…' : '还没有 compose 项目，部署一个试试'
            }
          />
        ) : (
          <Collapse
            accordion={false}
            items={projects.map((p) => ({
              key: p.project,
              label: (
                <Space size={10} wrap>
                  <Text strong>{p.project}</Text>
                  <Tag color={p.running === p.total ? 'green' : 'orange'}>
                    {p.running}/{p.total} 运行中
                  </Tag>
                </Space>
              ),
              extra: (
                <Space size={6} onClick={(e) => e.stopPropagation()}>
                  <Tooltip title="编辑 YAML 并重新部署">
                    <Button
                      size="small"
                      type="text"
                      icon={<EditOutlined />}
                      disabled={!canOperate}
                      onClick={() => openEdit(p)}
                    />
                  </Tooltip>
                  <Tooltip title="停止并移除该项目">
                    <Button
                      size="small"
                      danger
                      type="text"
                      icon={<DeleteOutlined />}
                      disabled={!canOperate}
                      onClick={() => confirmDown(p)}
                    />
                  </Tooltip>
                </Space>
              ),
              children: isCompact ? (
                <Space direction="vertical" size={8} style={{ width: '100%' }}>
                  {p.services.map((sv) => (
                    <div key={sv.id} style={{ borderBottom: '1px solid rgba(127,127,127,0.15)', paddingBottom: 6 }}>
                      <Space direction="vertical" size={3} style={{ width: '100%' }}>
                        <Space size={6} wrap style={{ width: '100%', justifyContent: 'space-between' }}>
                          <Text strong>{sv.service}</Text>
                          <Tag color={stateColor(sv.state)} style={{ marginInlineEnd: 0 }}>
                            {stateLabel(sv.state)}
                          </Tag>
                        </Space>
                        <Text type="secondary" className="dp-mono dp-wrap" style={{ fontSize: 11 }}>
                          {sv.name}
                        </Text>
                        <Text type="secondary" className="dp-mono dp-wrap" style={{ fontSize: 11 }}>
                          {sv.image}
                        </Text>
                      </Space>
                    </div>
                  ))}
                </Space>
              ) : (
                <Table
                  size="small"
                  rowKey="id"
                  pagination={false}
                  dataSource={p.services}
                  scroll={{ x: 'max-content' }}
                  columns={[
                    { title: '服务', dataIndex: 'service', width: 120 },
                    {
                      title: '容器',
                      dataIndex: 'name',
                      render: (v: string) => <span className="dp-mono">{v}</span>,
                    },
                    {
                      title: '镜像',
                      dataIndex: 'image',
                      render: (v: string) => <span className="dp-mono">{v}</span>,
                    },
                    {
                      title: '状态',
                      dataIndex: 'state',
                      width: 100,
                      render: (v: string, r) => (
                        <Tooltip title={r.status}>
                          <Tag color={stateColor(v)}>{stateLabel(v)}</Tag>
                        </Tooltip>
                      ),
                    },
                  ]}
                />
              )
            }))}
          />
        )}
      </Card>

      <Modal
        open={upOpen}
        title={
          <Space>
            <PlayCircleOutlined />
            <span>部署 compose 项目</span>
          </Space>
        }
        onCancel={() => setUpOpen(false)}
        onOk={() => form.submit()}
        confirmLoading={upMutation.isPending}
        okText="部署并启动"
        cancelText="取消"
      >
        <Form
          form={form}
          layout="vertical"
          onFinish={(v) => upMutation.mutate(v)}
          style={{ marginTop: 12 }}
        >
          <Form.Item
            name="project"
            label="项目名"
            extra="留空则使用 YAML 顶层的 name，再退回 default"
            rules={[
              {
                pattern: /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/,
                message: '仅允许字母、数字、_ 和 -',
              },
            ]}
          >
            <Input placeholder="demo" />
          </Form.Item>
          <Title level={5} style={{ marginTop: 0 }}>
            将要创建的服务
          </Title>
          <Space direction="vertical" size={4}>
            {(preview?.services ?? []).map((s) => (
              <Text key={s.name} style={{ fontSize: 13 }}>
                {s.name} → <span className="dp-mono">{s.container_name}</span>
              </Text>
            ))}
            {!preview && (
              <Text type="secondary" style={{ fontSize: 12 }}>
                尚未校验；部署时仍会完整解析并校验一次。
              </Text>
            )}
          </Space>
        </Form>
      </Modal>
    </Space>
  );
}
