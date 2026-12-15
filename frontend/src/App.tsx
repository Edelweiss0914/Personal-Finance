import { useState } from 'react';
import { ConfigProvider } from 'antd';
import koKR from 'antd/locale/ko_KR';
import { Dashboard } from './components/Dashboard';
import { EditPanel } from './components/EditPanel';
import { ReviewQueue } from './components/ReviewQueue';
import { syntheticState } from './data/synthetic';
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
  const [state, setState] = useState<FinancialState>(syntheticState);
  return (
    <ConfigProvider locale={koKR} theme={theme}>
      <div className="app-layout">
        <Dashboard state={state} />
        <ReviewQueue />
        <EditPanel state={state} onChange={setState} />
      </div>
    </ConfigProvider>
  );
}
export default App;
