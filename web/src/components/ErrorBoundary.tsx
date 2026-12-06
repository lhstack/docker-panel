import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Button, Result, Typography } from 'antd';

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
}

/**
 * 顶层错误边界。
 *
 * 没有它的时候，任意一个页面在渲染期抛错（例如接口返回的结构和类型对不上，
 * 对 v?.foo.bar 这种取值）都会让 React 卸载整棵树，用户看到的是纯白屏，
 * 连导航栏和「返回」都没有，只能刷新——刷新后往往又落回同一个错误页。
 *
 * 这里兜住错误并提供「重试 / 回首页」两个出口，同时把栈打到控制台便于排查。
 */
export default class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    // 保留完整栈信息：生产环境没有 sourcemap 时，组件栈是唯一的定位线索
    console.error('页面渲染出错:', error, info.componentStack);
  }

  private reset = () => {
    this.setState({ error: null });
  };

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;

    return (
      <div style={{ display: 'grid', placeItems: 'center', minHeight: '100vh', padding: 24 }}>
        <Result
          status="error"
          title="页面出错了"
          subTitle="当前页面渲染失败，可以重试；若反复出现，请把控制台信息反馈给管理员。"
          extra={[
            <Button type="primary" key="retry" onClick={this.reset}>
              重试
            </Button>,
            <Button
              key="home"
              onClick={() => {
                window.location.href = '/';
              }}
            >
              回到首页
            </Button>,
          ]}
        >
          <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 0 }}>
            {error.message}
          </Typography.Paragraph>
        </Result>
      </div>
    );
  }
}
