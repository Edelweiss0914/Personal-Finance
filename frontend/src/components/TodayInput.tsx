import { Input } from 'antd';

interface Props {
  value?: string;
  onChange?: (v: string) => void;
  placeholder?: string;
}

export function TodayInput({ value, onChange, placeholder }: Props) {
  const setToday = () => onChange?.(new Date().toISOString().slice(0, 10));
  return (
    <Input
      value={value}
      onChange={e => onChange?.(e.target.value)}
      placeholder={placeholder ?? 'YYYY-MM-DD'}
      addonAfter={
        <span style={{ cursor: 'pointer', userSelect: 'none' }} onClick={setToday}>
          오늘
        </span>
      }
    />
  );
}
