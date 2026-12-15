import { useState } from 'react';
import { Dashboard } from './components/Dashboard';
import { EditPanel } from './components/EditPanel';
import { syntheticState } from './data/synthetic';
import type { FinancialState } from './types/finance';
import './index.css';

function App() {
  const [state, setState] = useState<FinancialState>(syntheticState);

  return (
    <div className="app">
      <Dashboard state={state} />
      <EditPanel state={state} onChange={setState} />
    </div>
  );
}

export default App;
