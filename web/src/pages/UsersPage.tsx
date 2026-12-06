import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  App as AntApp,
  Avatar,
  Button,
  Card,
  Form,
  Input,
  Modal,
  Select,
  Space,
  Switch,
  Table,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import { DeleteOutlined, EditOutlined, PlusOutlined, ReloadOutlined } from '@ant-design/icons';
import { userApi } from '../api/endpoints';
import { useAuth } from '../contexts/AuthContext';
import { useBreakpoint } from '../hooks/useBreakpoint';
import { MobileCardList } from '../components/MobileCardList';
import { formatTime, roleLabel } from '../utils/format';
import type { UserProfile } from '../api/types';

const { Text } = Typography;

interface UserForm {
  username: string;
  password?: string;
  display_name?: string;
  role: 'admin' | 'operator' | 'viewer';
  disabled?: boolean;
}

export default function UsersPage() {
  const qc = useQueryClient();
  const { message, modal } = AntApp.useApp();
  const { user: current } = useAuth();
  const { isMobile, isCompact } = useBreakpoint();

  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<UserProfile | null>(null);
  const [form] = Form.useForm<UserForm>();

  const query = useQuery({ queryKey: ['users'], queryFn: userApi.list });

  const saveMutation = useMutation({
    mutationFn: async (v: UserForm) => {
      if (editing) {
        const payload: Record<string, unknown> = {
          display_name: v.display_name,
          role: v.role,
          disabled: !!v.disabled,
        };
        if (v.password) payload.password = v.password;
        return userApi.update(editing.id, payload);
      }
      return userApi.create({
        username: v.username,
        password: v.password ?? '',
        display_name: v.display_name,
        role: v.role,
      });
    },
    onSuccess: () => {
      message.success(editing ? '用户已更新' : '用户已创建');
      setOpen(false);
      setEditing(null);
      form.resetFields();
      void qc.invalidateQueries({ queryKey: ['users'] });
    },
    onError: (e: Error) => message.error(e.message),
  });

  const removeMutation = useMutation({
    mutationFn: (id: number) => userApi.remove(id),
    onSuccess: () => {
      message.success('用户已删除');
      void qc.invalidateQueries({ queryKey: ['users'] });
    },
    onError: (e: Error) => message.error(e.message),
  });

  const openCreate = () => {
    setEditing(null);
    form.setFieldsValue({ role: 'viewer' });
    setOpen(true);
  };

  const openEdit = (u: UserProfile) => {
    setEditing(u);
    form.setFieldsValue({
      username: u.username,
      display_name: u.display_name ?? undefined,
      role: u.role,
      disabled: false,
      password: undefined,
    });
    setOpen(true);
  };

  const rows = query.data ?? [];

  return (
    <Space direction="vertical" size={isMobile ? 12 : 16} style={{ width: '100%' }}>
      <Card size="small" styles={{ body: { padding: 12 } }}>
        <Space style={{ width: '100%', justifyContent: 'space-between' }}>
          <Text strong>用户与权限</Text>
          <Space size={8}>
            <Tooltip title="刷新">
              <Button icon={<ReloadOutlined spin={query.isFetching} />} onClick={() => query.refetch()} />
            </Tooltip>
            <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
              新建用户
            </Button>
          </Space>
        </Space>
      </Card>

      {isCompact ? (
        <MobileCardList<UserProfile>
          items={rows}
          rowKey={(u) => String(u.id)}
          loading={query.isLoading}
          empty="还没有用户"
          render={(u) => (
            <Space direction="vertical" size={8} style={{ width: '100%' }}>
              <Space style={{ width: '100%', justifyContent: 'space-between' }} align="start">
                <Space size={8}>
                  <Avatar size={32} style={{ background: u.role === 'admin' ? '#1677ff' : '#8c8c8c' }}>
                    {(u.display_name || u.username).slice(0, 1).toUpperCase()}
                  </Avatar>
                  <Space direction="vertical" size={0}>
                    <Text strong>
                      {u.display_name || u.username}
                      {u.id === current?.id && (
                        <Tag color="blue" style={{ marginInlineStart: 6 }}>
                          我
                        </Tag>
                      )}
                    </Text>
                    <Text type="secondary" className="dp-mono" style={{ fontSize: 11 }}>
                      @{u.username}
                    </Text>
                  </Space>
                </Space>
                <Tag color={u.role === 'admin' ? 'blue' : u.role === 'operator' ? 'green' : 'default'} style={{ marginInlineEnd: 0 }}>
                  {roleLabel(u.role)}
                </Tag>
              </Space>
              <Text type="secondary" style={{ fontSize: 11 }}>
                最后登录：{u.last_login_at ? formatTime(u.last_login_at) : '从未登录'}
              </Text>
              <Space size={8}>
                <Button size="small" icon={<EditOutlined />} onClick={() => openEdit(u)}>
                  编辑
                </Button>
                <Button
                  size="small"
                  danger
                  icon={<DeleteOutlined />}
                  disabled={u.id === current?.id}
                  onClick={() =>
                    modal.confirm({
                      title: '删除用户',
                      content: `确定删除用户 ${u.username} 吗？`,
                      okButtonProps: { danger: true },
                      onOk: () => removeMutation.mutateAsync(u.id),
                    })
                  }
                >
                  删除
                </Button>
              </Space>
            </Space>
          )}
        />
      ) : (
      <Card styles={{ body: { padding: 0 } }}>
        <div className="dp-table-wrap">
          <Table<UserProfile>
            rowKey="id"
            size="middle"
            loading={query.isLoading}
            dataSource={rows}
            pagination={false}
            scroll={{ x: 640 }}
            columns={[
              {
                title: '用户',
                key: 'user',
                render: (_: unknown, u: UserProfile) => (
                  <Space>
                    <Avatar size={32} style={{ background: u.role === 'admin' ? '#1677ff' : '#8c8c8c' }}>
                      {(u.display_name || u.username).slice(0, 1).toUpperCase()}
                    </Avatar>
                    <Space direction="vertical" size={0}>
                      <Text strong>
                        {u.display_name || u.username}
                        {u.id === current?.id && <Tag color="blue" style={{ marginInlineStart: 6 }}>我</Tag>}
                      </Text>
                      <Text type="secondary" className="dp-mono" style={{ fontSize: 11 }}>
                        @{u.username}
                      </Text>
                    </Space>
                  </Space>
                ),
              },
              {
                title: '角色',
                dataIndex: 'role',
                width: 110,
                render: (role: string) => (
                  <Tag color={role === 'admin' ? 'blue' : role === 'operator' ? 'green' : 'default'}>
                    {roleLabel(role)}
                  </Tag>
                ),
              },
              {
                title: '最后登录',
                dataIndex: 'last_login_at',
                width: 170,
                className: 'dp-hide-mobile',
                render: (ts: number | null) => (
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    {ts ? formatTime(ts) : '从未登录'}
                  </Text>
                ),
              },
              {
                title: '操作',
                key: 'actions',
                width: 110,
                fixed: 'right' as const,
                render: (_: unknown, u: UserProfile) => (
                  <Space size={2}>
                    <Tooltip title="编辑">
                      <Button size="small" type="text" icon={<EditOutlined />} onClick={() => openEdit(u)} />
                    </Tooltip>
                    <Tooltip title={u.id === current?.id ? '不能删除自己' : '删除用户'}>
                      <Button
                        size="small"
                        type="text"
                        danger
                        icon={<DeleteOutlined />}
                        disabled={u.id === current?.id}
                        onClick={() =>
                          modal.confirm({
                            title: '删除用户',
                            content: `确定删除用户 ${u.username} 吗？`,
                            okButtonProps: { danger: true },
                            onOk: () => removeMutation.mutateAsync(u.id),
                          })
                        }
                      />
                    </Tooltip>
                  </Space>
                ),
              },
            ]}
          />
        </div>
      </Card>
      )}

      <Modal
        open={open}
        title={editing ? '编辑用户' : '新建用户'}
        onCancel={() => {
          setOpen(false);
          setEditing(null);
        }}
        onOk={() => form.submit()}
        confirmLoading={saveMutation.isPending}
        okText="保存"
        cancelText="取消"
      >
        <Form
          form={form}
          layout="vertical"
          onFinish={(v) => saveMutation.mutate(v)}
          style={{ marginTop: 12 }}
        >
          <Form.Item
            name="username"
            label="用户名"
            rules={[
              { required: !editing, message: '请输入用户名' },
              { min: 3, message: '至少 3 个字符' },
            ]}
          >
            <Input placeholder="operator01" disabled={!!editing} />
          </Form.Item>
          <Form.Item
            name="display_name"
            label="显示名称"
          >
            <Input placeholder="运维小王" />
          </Form.Item>
          <Form.Item
            name="password"
            label={editing ? '重置密码（留空则不修改）' : '密码'}
            rules={[
              { required: !editing, message: '请输入密码' },
              { min: 8, message: '至少 8 位' },
            ]}
          >
            <Input.Password placeholder="至少 8 位字符" autoComplete="new-password" />
          </Form.Item>
          <Form.Item name="role" label="角色" rules={[{ required: true }]}>
            <Select
              disabled={editing?.id === current?.id}
              options={[
                { value: 'admin', label: '管理员 — 全部权限' },
                { value: 'operator', label: '运维 — 可操作容器与资源' },
                { value: 'viewer', label: '只读 — 仅查看' },
              ]}
            />
          </Form.Item>
          {editing && editing.id !== current?.id && (
            <Form.Item name="disabled" label="禁用账号" valuePropName="checked">
              <Switch />
            </Form.Item>
          )}
        </Form>
      </Modal>
    </Space>
  );
}
