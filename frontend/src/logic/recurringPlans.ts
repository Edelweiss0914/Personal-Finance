import type { ApiSubscription } from "../api/types";

function make(y: number, m0: number, d: number): Date {
  const value = new Date(0);
  value.setUTCHours(0, 0, 0, 0);
  value.setUTCFullYear(y, m0, d);
  return value;
}

function parseDate(s: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    throw new Error("날짜 형식이 올바르지 않습니다.");
  }
  const y = parseInt(s.slice(0, 4), 10);
  const m = parseInt(s.slice(5, 7), 10);
  const d = parseInt(s.slice(8, 10), 10);
  if (y < 1 || y > 9999) throw new Error("날짜 형식이 올바르지 않습니다.");
  const dt = make(y, m - 1, d);
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw new Error("날짜 형식이 올바르지 않습니다.");
  }
  return dt;
}

function formatDate(dt: Date): string {
  const y = dt.getUTCFullYear();
  if (y < 1 || y > 9999) throw new Error("날짜 범위를 벗어났습니다.");
  return dt.toISOString().slice(0, 10);
}

function lastDayOf(y: number, m0: number): number {
  return make(y, m0 + 1, 0).getUTCDate();
}

export function recurringPlanDates(
  sub: Pick<ApiSubscription, "recurrence" | "next_due" | "payment_day">,
  from: string,
  count: number
): string[] {
  if (!Number.isInteger(count) || count < 1 || count > 12) {
    throw new Error("반복 횟수가 올바르지 않습니다.");
  }
  if (sub.recurrence !== "weekly" && sub.recurrence !== "monthly" && sub.recurrence !== "yearly") {
    throw new Error("반복 유형이 올바르지 않습니다.");
  }
  if (sub.next_due == null) {
    throw new Error("다음 납부일이 없습니다.");
  }

  const anchor = parseDate(sub.next_due);
  const fromDt = parseDate(from);
  const results: string[] = [];

  if (sub.recurrence === "weekly") {
    const anchorMs = anchor.getTime();
    const fromMs = fromDt.getTime();
    const week = 604800000;
    const diff = fromMs - anchorMs;
    const steps = Math.max(0, Math.ceil(diff / week));
    for (let i = 0; results.length < count; i++) {
      const ms = anchorMs + (steps + i) * week;
      const dt = new Date(ms);
      results.push(formatDate(dt));
    }
    return results;
  }

  if (sub.recurrence === "monthly") {
    const anchorY = anchor.getUTCFullYear();
    const anchorM = anchor.getUTCMonth();
    const anchorDay = anchor.getUTCDate();
    const targetDay = sub.payment_day != null ? sub.payment_day : anchorDay;
    if (!Number.isInteger(targetDay) || targetDay < 1 || targetDay > 31) {
      throw new Error("납부일이 올바르지 않습니다.");
    }
    const fromY = fromDt.getUTCFullYear();
    const fromM = fromDt.getUTCMonth();
    let offset = Math.max(0, (fromY - anchorY) * 12 + (fromM - anchorM));
    while (results.length < count) {
      const totalMonths = anchorM + offset;
      const y = anchorY + Math.floor(totalMonths / 12);
      const m0 = totalMonths % 12;
      if (y > 9999) throw new Error("날짜 범위를 벗어났습니다.");
      const day = Math.min(targetDay, lastDayOf(y, m0));
      const candidate = make(y, m0, day);
      if (candidate >= anchor && candidate >= fromDt) {
        results.push(formatDate(candidate));
      }
      offset++;
    }
    return results;
  }

  // yearly
  const anchorY = anchor.getUTCFullYear();
  const anchorM0 = anchor.getUTCMonth();
  const anchorDay = anchor.getUTCDate();
  const fromY = fromDt.getUTCFullYear();
  let offset = Math.max(0, fromY - anchorY);
  while (results.length < count) {
    const y = anchorY + offset;
    if (y > 9999) throw new Error("날짜 범위를 벗어났습니다.");
    const day = Math.min(anchorDay, lastDayOf(y, anchorM0));
    const candidate = make(y, anchorM0, day);
    if (candidate >= anchor && candidate >= fromDt) {
      results.push(formatDate(candidate));
    }
    offset++;
  }
  return results;
}
