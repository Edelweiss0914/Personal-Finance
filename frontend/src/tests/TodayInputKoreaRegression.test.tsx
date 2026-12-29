import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { TodayInput } from '../components/TodayInput';

afterEach(() => { cleanup(); vi.useRealTimers(); });
describe('Korea today regression on existing component', () => {
  it('chooses Korea date at 00:30, not previous UTC day', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-29T15:30:00Z'));
    const changed = vi.fn();
    render(<TodayInput onChange={changed} />);
    fireEvent.click(screen.getByText('오늘'));
    expect(changed).toHaveBeenCalledWith('2026-12-30');
  });
});

it('Today is a focusable native button that does not submit its enclosing form', () => {
  const submit = vi.fn((event: React.FormEvent) => event.preventDefault());
  const changed = vi.fn();
  render(<form onSubmit={submit}><TodayInput onChange={changed} /></form>);
  const button = screen.getByRole('button', { name: '오늘' }) as HTMLButtonElement;
  expect(button.type).toBe('button');
  button.focus();
  expect(document.activeElement).toBe(button);
  fireEvent.click(button);
  expect(changed).toHaveBeenCalledTimes(1);
  expect(submit).not.toHaveBeenCalled();
});
