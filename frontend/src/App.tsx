import { ConfigProvider, Spin, Alert, Tabs } from 'antd';
import koKR from 'antd/locale/ko_KR';
import { Dashboard } from './components/Dashboard';
import { ManagePanel } from './components/ManagePanel';
import { ReviewQueue } from './components/ReviewQueue';
import { ChartsPanel } from './components/ChartsPanel';
import { useFinancialData } from './hooks/useFinancialData';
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
  const { state, loading, error, reload, currentPeriod, lastUpdated } = useFinancialData();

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
        <div style={{ textAlign: 'right', fontSize: 12, color: '#6b7280', marginBottom: 8 }}>
          최종 갱신:{' '}
          {lastUpdated
            ? lastUpdated.toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })
            : '알 수 없음'}
        </div>
        {error && (
          <Alert
            type="warning"
            showIcon
            message={`API 연결 실패 — ${error}`}
            style={{ marginBottom: 16 }}
            action={<a onClick={reload} style={{ cursor: 'pointer' }}>재시도</a>}
          />
        )}
        <Tabs
          tabPosition="top"
          type="line"
          items={[
            {
              key: 'dashboard',
              label: '대시보드',
              children: (
                <>
                  <Dashboard state={state} currentPeriod={currentPeriod} onReload={reload} />
                  <ReviewQueue onChanged={reload} />
                </>
              ),
            },
            {
              key: 'charts',
              label: '차트',
              children: <ChartsPanel state={state} currentPeriod={currentPeriod} />,
            },
            {
              key: 'manage',
              label: '데이터 관리',
              children: <ManagePanel onChanged={reload} />,
            },
          ]}
        />
      </div>
    </ConfigProvider>
  );
}
export default App;
