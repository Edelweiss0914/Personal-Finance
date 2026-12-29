/**
 * Korea (Asia/Seoul) date helpers.
 * koreaDateKey returns YYYY-MM-DD in KST for the given instant.
 * Returns '' for invalid dates.
 */
export function koreaDateKey(date: Date = new Date()): string {
  if (!(date instanceof Date) || isNaN(date.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const get = (type: string) => parts.find(p => p.type === type)?.value ?? '';
  const y = get('year');
  const m = get('month');
  const d = get('day');
  if (!y || !m || !d) return '';
  return `${y}-${m}-${d}`;
}
