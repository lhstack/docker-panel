import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  App as AntApp,
  Button,
  Card,
  Divider,
  Form,
  Input,
  InputNumber,
  Radio,
  Space,
  Switch,
  Tabs,
  Tag,
  Typography,
} from 'antd';
import { LockOutlined, SaveOutlined } from '@ant-design/icons';
import { authApi, settingsApi } from '../api/endpoints';
import SkillsCard from '../components/SkillsCard';
import { useAuth } from '../contexts/AuthContext';
import { useSite } from '../contexts/SiteContext';
import { useBreakpoint } from '../hooks/useBreakpoint';
import { roleLabel } from '../utils/format';

const { Text, Title } = Typography;

export default function SettingsPage() {
  const { user, canAdmin, refresh } = useAuth();
  const { siteName, version } = useSite();
  const { isMobile } = useBreakpoint();

  return (
    <Space direction="vertical" size={isMobile ? 12 : 16} style={{ width: '100%' }}>
      <Title level={isMobile ? 5 : 4} style={{ margin: 0 }}>
        设置
      </Title>

      <Tabs
        items={[
          { key: 'account', label: '账号', children: <AccountTab /> },
          ...(canAdmin ? [{ key: 'system', label: '系统设置', children: <SystemTab /> }] : []),
          { key: 'skills', label: 'Skills', children: <SkillsCard /> },
          {
            key: 'about',
            label: '关于',
            children: (
              <Card size="small">
                <Space direction="vertical" size={8}>
                  <Text strong>
                    {siteName} {version ? `v${version}` : ''}
                  </Text>
                  <Text type="secondary" style={{ fontSize: 13 }}>
                    基于 Rust + Tokio + SQLite + React + Ant Design 的 Docker 管理面板，
                    同一份前端产物同时支持 Web、H5 与桌面端（Tauri）。
                  </Text>
                  <Space size={6} wrap>
                    <Tag color="blue">Rust</Tag>
                    <Tag color="blue">Axum</Tag>
                    <Tag color="green">SQLite</Tag>
                    <Tag color="purple">React</Tag>
                    <Tag color="orange">Ant Design</Tag>
                  </Space>
                  <Divider style={{ margin: '8px 0' }} />
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    当前账号：{user?.username}（{user ? roleLabel(user.role) : '-'}）
                  </Text>
                </Space>
              </Card>
            ),
          },
        ]}
      />
    </Space>
  );

  function AccountTab() {
    const { message } = AntApp.useApp();
    const [form] = Form.useForm<{ old_password: string; new_password: string; confirm: string }>();

    const mutation = useMutation({
      mutationFn: (v: { old_password: string; new_password: string }) =>
        authApi.changePassword(v.old_password, v.new_password),
      onSuccess: async () => {
        message.success('密码已更新');
        form.resetFields();
        await refresh();
      },
      onError: (e: Error) => message.error(e.message),
    });

    return (
      <Card size="small" title="修改密码">
        <Form
          form={form}
          layout="vertical"
          style={{ maxWidth: 420 }}
          onFinish={({ old_password, new_password }) => mutation.mutate({ old_password, new_password })}
        >
          <Form.Item name="old_password" label="当前密码" rules={[{ required: true, message: '请输入当前密码' }]}>
            <Input.Password prefix={<LockOutlined />} autoComplete="current-password" />
          </Form.Item>
          <Form.Item
            name="new_password"
            label="新密码"
            rules={[
              { required: true, message: '请输入新密码' },
              { min: 8, message: '至少 8 位' },
            ]}
          >
            <Input.Password prefix={<LockOutlined />} autoComplete="new-password" />
          </Form.Item>
          <Form.Item
            name="confirm"
            label="确认新密码"
            dependencies={['new_password']}
            rules={[
              { required: true, message: '请再次输入新密码' },
              ({ getFieldValue }) => ({
                validator(_, value) {
                  if (!value || getFieldValue('new_password') === value) return Promise.resolve();
                  return Promise.reject(new Error('两次输入的密码不一致'));
                },
              }),
            ]}
          >
            <Input.Password prefix={<LockOutlined />} autoComplete="new-password" />
          </Form.Item>
          <Button type="primary" htmlType="submit" loading={mutation.isPending} icon={<SaveOutlined />}>
            保存
          </Button>
        </Form>
      </Card>
    );
  }

  function SystemTab() {
    const { message } = AntApp.useApp();
    const qc = useQueryClient();
    const [form] = Form.useForm<Record<string, unknown>>();
    const [dirty, setDirty] = useState(false);

    const query = useQuery({ queryKey: ['settings'], queryFn: settingsApi.get });

    useEffect(() => {
      if (!query.data) return;
      form.setFieldsValue({
        site_name: query.data.site_name ?? 'Docker Panel',
        default_theme: query.data.default_theme ?? 'system',
        metrics_enabled: query.data.metrics_enabled !== '0',
        metrics_interval_s: Number(query.data.metrics_interval_s ?? 30),
        metrics_retention_h: Number(query.data.metrics_retention_h ?? 72),
        alert_enabled: query.data.alert_enabled !== '0',
        docker_timeout_s: Number(query.data.docker_timeout_s ?? 30),
        login_notice: query.data.login_notice ?? '',
      });
      setDirty(false);
    }, [query.data, form]);

    const mutation = useMutation({
      mutationFn: (values: Record<string, string>) => settingsApi.update(values),
      onSuccess: () => {
        message.success('设置已保存');
        setDirty(false);
        // 站点名称可能变化：刷新设置与公开配置
        void qc.invalidateQueries({ queryKey: ['settings'] });
        void qc.invalidateQueries({ queryKey: ['public-config'] });
      },
      onError: (e: Error) => message.error(e.message),
    });

    const submit = async () => {
      const v = await form.validateFields();
      mutation.mutate({
        site_name: String(v.site_name ?? ''),
        default_theme: String(v.default_theme ?? 'system'),
        metrics_enabled: v.metrics_enabled ? '1' : '0',
        metrics_interval_s: String(v.metrics_interval_s ?? 30),
        metrics_retention_h: String(v.metrics_retention_h ?? 72),
        alert_enabled: v.alert_enabled ? '1' : '0',
        docker_timeout_s: String(v.docker_timeout_s ?? 30),
        login_notice: String(v.login_notice ?? ''),
      });
    };

    return (
      <Card size="small" title="系统设置" loading={query.isLoading}>
        <Form
          form={form}
          layout="vertical"
          style={{ maxWidth: 480 }}
          onValuesChange={() => setDirty(true)}
        >
          <Form.Item
            name="default_theme"
            label="默认主题"
            extra="新设备/新浏览器的默认外观；个人在此处选择后以本机选择为准"
          >
            <Radio.Group optionType="button" buttonStyle="solid">
              <Radio.Button value="light">浅色</Radio.Button>
              <Radio.Button value="dark">深色</Radio.Button>
              <Radio.Button value="system">跟随系统</Radio.Button>
            </Radio.Group>
          </Form.Item>

          <Form.Item name="site_name" label="站点名称" rules={[{ max: 40, message: '最多 40 个字符' }]}>
            <Input placeholder="Docker Panel" />
          </Form.Item>

          <Form.Item
            name="login_notice"
            label="登录公告"
            extra="显示在登录页顶部的提示，留空则不显示（最多 200 字）"
          >
            <Input.TextArea rows={2} maxLength={200} showCount placeholder="例如：系统将于今晚 22:00 维护" />
          </Form.Item>

          <Divider orientation="left" plain style={{ fontSize: 13 }}>
            指标采集
          </Divider>

          <Form.Item name="metrics_enabled" label="启用后台采样" valuePropName="checked">
            <Switch />
          </Form.Item>
          <Form.Item
            name="metrics_interval_s"
            label="采样间隔（秒）"
            extra="范围 5 - 3600 秒，修改后下一个周期生效"
          >
            <InputNumber min={5} max={3600} style={{ width: 180 }} />
          </Form.Item>
          <Form.Item name="metrics_retention_h" label="历史数据保留（小时）" extra="超期数据每小时自动清理">
            <InputNumber min={1} max={8760} style={{ width: 180 }} />
          </Form.Item>

          <Divider orientation="left" plain style={{ fontSize: 13 }}>
            告警
          </Divider>

          <Form.Item name="alert_enabled" label="启用告警判定" valuePropName="checked">
            <Switch />
          </Form.Item>

          <Divider orientation="left" plain style={{ fontSize: 13 }}>
            Docker 连接
          </Divider>

          <Form.Item
            name="docker_timeout_s"
            label="请求超时（秒）"
            extra="范围 5 - 600 秒，保存后立即生效"
          >
            <InputNumber min={5} max={600} style={{ width: 180 }} />
          </Form.Item>

          <Button
            type="primary"
            icon={<SaveOutlined />}
            loading={mutation.isPending}
            disabled={!dirty}
            onClick={submit}
          >
            保存设置
          </Button>
          {dirty && (
            <Text type="secondary" style={{ marginInlineStart: 12, fontSize: 12 }}>
              有未保存的修改
            </Text>
          )}
        </Form>
      </Card>
    );
  }
}
