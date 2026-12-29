import { Input } from 'antd';
import { koreaDateKey } from '../logic/businessDate';

interface Props {
  value?: string;
  onChange?: (v: string) => void;
  placeholder?: string;
}

export function TodayInput({ value, onChange, placeholder }: Props) {
  const setToday = () => onChange?.(koreaDateKey());
  return (
    <Input
      value={value}
      onChange={e => onChange?.(e.target.value)}
      placeholder={placeholder ?? 'YYYY-MM-DD'}
      addonAfter={
        <button
          type="button"
          style={{ cursor: 'pointer', userSelect: 'none', background: 'none', border: 'none', padding: 0 }}
          onClick={setToday}
        >
          오늘
        </button>
      }
    />
  );
}
