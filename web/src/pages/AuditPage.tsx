import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Card, Input, Pagination, Space, Table, Tag, Typography, Tooltip } from 'antd';
import { ReloadOutlined, SearchOutlined } from '@ant-design/icons';
import { auditApi } from '../api/endpoints';
import { useBreakpoint } from '../hooks/useBreakpoint';
import { MobileCardList, MobileField } from '../components/MobileCardList';
import { formatTime } from '../utils/format';
import type { AuditLog } from '../api/types';

const { Text } = Typography;

/** 结果标签：成功 / 拒绝 / 失败 */
function ResultTag({ status }: { status: string }) {
  return (
    <Tag color={status === 'ok' ? 'success' : status === 'denied' ? 'warning' : 'error'}>
      {status === 'ok' ? '成功' : status === 'denied' ? '拒绝' : '失败'}
    </Tag>
  );
}

export default function AuditPage() {
  const { isCompact, isMobile } = useBreakpoint();
  const [keyword, setKeyword] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);

  const query = useQuery({
    queryKey: ['audit', page, pageSize, keyword],
    queryFn: () => auditApi.list({ page, page_size: pageSize, keyword: keyword || undefined }),
    refetchInterval: 30_000,
  });

  const columns = [
    {
      title: '时间',
      dataIndex: 'created_at',
      width: 165,
      render: (ts: number) => <Text style={{ fontSize: 12 }}>{formatTime(ts)}</Text>,
    },
    {
      title: '操作人',
      dataIndex: 'username',
      width: 120,
      render: (v: string | null) => v ?? <Text type="secondary">-</Text>,
    },
    {
      title: '动作',
      dataIndex: 'action',
      width: 170,
      render: (v: string) => <Tag className="dp-mono">{v}</Tag>,
    },
    {
      title: '目标',
      dataIndex: 'target',
      width: 240,
      render: (v: string | null) =>
        v ? (
          <Tooltip title={v}>
            <span
              className="dp-mono"
              style={{
                display: 'inline-block',
                maxWidth: 220,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                verticalAlign: 'bottom',
              }}
            >
              {v}
            </span>
          </Tooltip>
        ) : (
          '-'
        ),
    },
    {
      title: '结果',
      dataIndex: 'status',
      width: 90,
      render: (v: string) => <ResultTag status={v} />,
    },
    {
      title: '详情',
      dataIndex: 'detail',
      width: 260,
      className: 'dp-hide-mobile',
      render: (v: string | null) =>
        v ? (
          <Tooltip title={v}>
            <Text
              type="secondary"
              style={{
                fontSize: 12,
                display: 'inline-block',
                maxWidth: 240,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                verticalAlign: 'bottom',
              }}
            >
              {v}
            </Text>
          </Tooltip>
        ) : (
          '-'
        ),
    },
  ];

  const items = query.data?.items ?? [];

  return (
    <Space direction="vertical" size={isMobile ? 12 : 16} style={{ width: '100%' }}>
      <Card size="small" styles={{ body: { padding: 12 } }}>
        <Space style={{ width: '100%', justifyContent: 'space-between' }} wrap>
          <Input
            allowClear
            prefix={<SearchOutlined />}
            placeholder="搜索用户 / 动作 / 目标"
            value={keyword}
            onChange={(e) => {
              setKeyword(e.target.value);
              setPage(1);
            }}
            style={{ width: isMobile ? '100%' : 280 }}
          />
          <Space size={8}>
            <Text type="secondary" style={{ fontSize: 12 }}>
              共 {query.data?.total ?? 0} 条
            </Text>
            <ReloadOutlined
              spin={query.isFetching}
              onClick={() => query.refetch()}
              style={{ cursor: 'pointer' }}
            />
          </Space>
        </Space>
      </Card>

      {isCompact ? (
        <Space direction="vertical" size={10} style={{ width: '100%' }}>
          <MobileCardList<AuditLog>
            items={items}
            rowKey={(r) => String(r.id)}
            loading={query.isLoading}
            empty="没有匹配的记录"
            render={(r) => (
              <Space direction="vertical" size={6} style={{ width: '100%' }}>
                <Space style={{ width: '100%', justifyContent: 'space-between' }} align="start">
                  <Space size={8} wrap>
                    <Text strong className="dp-mono" style={{ fontSize: 13 }}>
                      {r.action}
                    </Text>
                    {!isMobile && r.username && (
                      <Tag style={{ marginInlineEnd: 0 }}>{r.username}</Tag>
                    )}
                    {!isMobile && (
                      <Text type="secondary" style={{ fontSize: 11 }}>
                        {formatTime(r.created_at)}
                      </Text>
                    )}
                  </Space>
                  <ResultTag status={r.status} />
                </Space>
                {isMobile && r.username && (
                  <MobileField label="操作人">
                    <Tag style={{ marginInlineEnd: 0 }}>{r.username}</Tag>
                  </MobileField>
                )}
                {r.target && (
                  <MobileField label="目标" mono>
                    {r.target}
                  </MobileField>
                )}
                {r.detail && <MobileField label="详情">{r.detail}</MobileField>}
                {isMobile && (
                  <Text type="secondary" style={{ fontSize: 11 }}>
                    {formatTime(r.created_at)}
                  </Text>
                )}
              </Space>
            )}
          />
          <Pagination
            size="small"
            align="center"
            current={page}
            pageSize={pageSize}
            total={query.data?.total ?? 0}
            showSizeChanger={false}
            onChange={(p) => setPage(p)}
          />
        </Space>
      ) : (
        <Card styles={{ body: { padding: 0 } }}>
          <Table<AuditLog>
            rowKey="id"
            size="middle"
            loading={query.isLoading}
            dataSource={items}
            scroll={{ x: 980 }}
            pagination={{
              current: page,
              pageSize,
              total: query.data?.total ?? 0,
              showSizeChanger: true,
              onChange: (p, ps) => {
                setPage(p);
                setPageSize(ps);
              },
            }}
            columns={columns}
          />
        </Card>
      )}
    </Space>
  );
}
