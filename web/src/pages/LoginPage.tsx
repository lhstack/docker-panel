import { useState } from 'react';
import { Alert, Button, Form, Input, Typography } from 'antd';
import { LockOutlined, UserOutlined } from '@ant-design/icons';
import { useAuth } from '../contexts/AuthContext';
import { ApiError } from '../api/client';
import { useSite } from '../contexts/SiteContext';

const { Title, Text } = Typography;

export default function LoginPage() {
  const { login } = useAuth();
  const { siteName, loginNotice } = useSite();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const onFinish = async (values: { username: string; password: string }) => {
    setLoading(true);
    setError(null);
    try {
      await login(values.username.trim(), values.password);
    } catch (e) {
      if (e instanceof ApiError) {
        if (e.status === 401) setError('用户名或密码错误');
        else if (e.status === 429) setError('登录尝试过于频繁，请稍后再试');
        else setError(e.message);
      } else {
        setError('网络异常，请稍后重试');
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="dp-login">
      <div className="dp-login-card">
        <div className="dp-login-brand">
          <div className="dp-logo-mark" style={{ width: 44, height: 44, fontSize: 20, borderRadius: 12 }}>
            D
          </div>
          <Title level={4} style={{ margin: 0 }}>
            {siteName}
          </Title>
          <Text type="secondary" style={{ fontSize: 13 }}>
            容器管理控制台 · Web / H5 / 桌面
          </Text>
        </div>

        {loginNotice && (
          <Alert
            type="info"
            showIcon
            message={loginNotice}
            style={{ marginBottom: 16 }}
          />
        )}

        {error && (
          <Alert
            type="error"
            showIcon
            message={error}
            style={{ marginBottom: 16 }}
            closable
            onClose={() => setError(null)}
          />
        )}

        <Form layout="vertical" onFinish={onFinish} requiredMark={false} size="large">
          <Form.Item
            name="username"
            label="用户名"
            rules={[{ required: true, message: '请输入用户名' }]}
          >
            <Input prefix={<UserOutlined />} placeholder="admin" autoComplete="username" />
          </Form.Item>
          <Form.Item
            name="password"
            label="密码"
            rules={[{ required: true, message: '请输入密码' }]}
          >
            <Input.Password
              prefix={<LockOutlined />}
              placeholder="请输入密码"
              autoComplete="current-password"
            />
          </Form.Item>
          <Form.Item style={{ marginBottom: 12 }}>
            <Button type="primary" htmlType="submit" block loading={loading}>
              登录
            </Button>
          </Form.Item>
        </Form>

        <Text type="secondary" style={{ fontSize: 12 }}>
          首次启动请查看服务端日志获取初始管理员密码，登录后请及时修改。
        </Text>
      </div>
    </div>
  );
}
