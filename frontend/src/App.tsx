import { ConfigProvider, Spin, Alert } from 'antd';
import koKR from 'antd/locale/ko_KR';
import { Dashboard } from './components/Dashboard';
import { EditPanel } from './components/EditPanel';
import { ReviewQueue } from './components/ReviewQueue';
import { useFinancialData } from './hooks/useFinancialData';
import type { FinancialState } from './types/finance';
import './index.css';

const theme = {
  token: {
    fontFamily: "'Pretendard', 'Apple SD Gothic Neo', 'Noto Sans KR', system-ui, sans-serif",
    colorPrimary: '#2563eb',
    borderRadius: 8,
    borderRadiusLG: 12,
    colorBgLayout: '#f5f7fa',
    colorBgContainer: '#ffffff',
    colorBorder: 'rgba(17, 24, 39, 0.1)',
    colorText: '#111827',
    colorTextSecondary: '#4b5565',
    fontSize: 14,
  },
};

function App() {
  const { state, setState, loading, error, reload, currentPeriod } = useFinancialData();

  if (loading) {
    return (
      <ConfigProvider locale={koKR} theme={theme}>
        <div className="app-layout" style={{ display: 'flex', justifyContent: 'center', paddingTop: 80 }}>
          <Spin size="large" tip="데이터 로딩 중..." />
        </div>
      </ConfigProvider>
    );
  }

  return (
    <ConfigProvider locale={koKR} theme={theme}>
      <div className="app-layout">
        {error && (
          <Alert
            type="warning"
            showIcon
            message={`API 연결 실패 — ${error}`}
            style={{ marginBottom: 16 }}
            action={<a onClick={reload} style={{ cursor: 'pointer' }}>재시도</a>}
          />
        )}
        <Dashboard state={state} currentPeriod={currentPeriod} onReload={reload} />
        <ReviewQueue />
        <EditPanel state={state} onChange={(next: FinancialState) => setState(next)} />
      </div>
    </ConfigProvider>
  );
}
export default App;
