import React, { useState, useRef, useCallback } from "react";
import {
  Button, Modal, Select, InputNumber, Table, Alert, Space, Typography, message
} from "antd";
import type { ApiSubscription } from "../../api/types";
import { getSubscriptions, getPaymentPlans, createPaymentPlan } from "../../api";
import { recurringPlanDates } from "../../logic/recurringPlans";
import { koreaDateKey } from "../../logic/businessDate";
import { TodayInput } from "../TodayInput";

const { Text } = Typography;

interface ApiPaymentPlan {
  subscription_id: number | null;
  due_date: string | null;
  transaction_id: number | null;
}

interface Props {
  subs: ApiSubscription[];
  onRefresh: () => Promise<unknown>;
}

interface PreviewRow {
  date: string;
  existing: boolean;
}

interface SubSnapshot {
  id: number;
  name: string;
  expected_amount: number;
  recurrence: string;
  next_due: string | null;
  payment_day: number | null;
  active: boolean;
  fingerprint: string;
}

interface PostResult {
  created: number;
  skipped: number;
  unattempted: number;
  uncertainDate: string | null;
  error: string | null;
  refreshError: string | null;
}

function makeFingerprint(s: ApiSubscription): string {
  return JSON.stringify([s.id, s.name, s.expected_amount, s.recurrence, s.next_due, s.payment_day, s.active]);
}

export default function RecurringPlansBuilder({ subs, onRefresh }: Props) {
  const [open, setOpen] = useState(false);
  const [selectedSubId, setSelectedSubId] = useState<number | null>(null);
  const [from, setFrom] = useState<string>("");
  const [count, setCount] = useState<number>(3);
  const [preview, setPreview] = useState<PreviewRow[] | null>(null);
  const [previewSnapshot, setPreviewSnapshot] = useState<{ sub: SubSnapshot; from: string; count: number } | null>(null);
  const [selectedDates, setSelectedDates] = useState<string[]>([]);
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<PostResult | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const requestIdRef = useRef(0);
  const postingRef = useRef(false);

  React.useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; ++requestIdRef.current; };
  }, []);

  const resetState = useCallback(() => {
    setSelectedSubId(null);
    setFrom("");
    setCount(3);
    setPreview(null);
    setPreviewSnapshot(null);
    setSelectedDates([]);
    setResult(null);
    setPreviewError(null);
  }, []);

  const handleOpen = useCallback(() => {
    if (postingRef.current) return;
    resetState();
    setFrom(koreaDateKey());
    setOpen(true);
  }, [resetState]);

  const handleClose = useCallback(() => {
    if (postingRef.current) return;
    ++requestIdRef.current;
    setOpen(false);
    resetState();
  }, [resetState]);

  const clearPreviewOnInputChange = useCallback(() => {
    ++requestIdRef.current;
    setPreview(null);
    setPreviewSnapshot(null);
    setSelectedDates([]);
    setPreviewError(null);
    setResult(null);
  }, []);

  const activeSubs = subs.filter(s => s.active);

  const handlePreview = useCallback(async () => {
    if (pending || postingRef.current) return;
    postingRef.current = true;
    const reqId = ++requestIdRef.current;
    setPending(true);
    setPreview(null);
    setPreviewSnapshot(null);
    setSelectedDates([]);
    setPreviewError(null);
    setResult(null);

    try {
      const [freshSubs, plansResp] = await Promise.all([getSubscriptions(), getPaymentPlans()]);
      if (!mountedRef.current || requestIdRef.current !== reqId) return;

      const sub = freshSubs.find(s => s.id === selectedSubId && s.active);
      if (!sub) { setPreviewError("선택한 구독을 찾을 수 없거나 비활성 상태입니다."); return; }
      if (!sub.name.trim()) { setPreviewError("구독 이름이 비어 있습니다."); return; }
      if (!Number.isSafeInteger(sub.expected_amount) || sub.expected_amount <= 0) {
        setPreviewError("구독 금액이 올바르지 않습니다."); return;
      }
      if (from < plansResp.as_of) {
        setPreviewError(`생성 기준일(${from})이 기존 계획 기준일(${plansResp.as_of})보다 이전입니다.`); return;
      }

      let dates: string[];
      try {
        dates = recurringPlanDates(sub, from, count);
      } catch (e: unknown) {
        setPreviewError(e instanceof Error ? e.message : "날짜 계산 오류"); return;
      }

      const existingSet = new Set(
        plansResp.items
          .filter(p => p.subscription_id === sub.id && p.due_date)
          .map(p => p.due_date as string)
      );

      const rows: PreviewRow[] = dates.map(d => ({ date: d, existing: existingSet.has(d) }));
      const snapshot: SubSnapshot = {
        id: sub.id, name: sub.name, expected_amount: sub.expected_amount,
        recurrence: sub.recurrence, next_due: sub.next_due,
        payment_day: sub.payment_day, active: sub.active,
        fingerprint: makeFingerprint(sub),
      };
      setPreview(rows);
      setPreviewSnapshot({ sub: snapshot, from, count });
    } catch {
      if (mountedRef.current && requestIdRef.current === reqId) {
        setPreviewError("미리보기 중 오류가 발생했습니다.");
      }
    } finally {
      postingRef.current = false;
      if (mountedRef.current && requestIdRef.current === reqId) setPending(false);
    }
  }, [pending, selectedSubId, from, count]);

  const handleCreate = useCallback(async () => {
    if (pending || postingRef.current || !previewSnapshot || selectedDates.length === 0) return;
    postingRef.current = true;
    setPending(true);
    setPreviewError(null);

    const snap = previewSnapshot.sub;
    let created = 0, skipped = 0, unattempted = 0;
    let uncertainDate: string | null = null;
    let postError: string | null = null;
    let refreshError: string | null = null;
    let didPost = false;
    let validated = false;

    try {
      // Preflight read
      let freshSubs: ApiSubscription[], plansResp: { as_of: string; items: ApiPaymentPlan[] };
      try {
        [freshSubs, plansResp] = await Promise.all([getSubscriptions(), getPaymentPlans()]);
      } catch {
        setPreviewError("사전 확인 중 오류가 발생했습니다. 미리보기를 다시 실행하세요.");
        setPending(false);
        postingRef.current = false;
        return;
      }

      if (!mountedRef.current) return;

      const currentSub = freshSubs.find(s => s.id === snap.id);
      if (!currentSub || !currentSub.active || currentSub.name !== snap.name ||
          currentSub.expected_amount !== snap.expected_amount ||
          makeFingerprint(currentSub) !== snap.fingerprint) {
        setPreview(null);
        setPreviewSnapshot(null);
        setSelectedDates([]);
        setPreviewError("구독 정보가 변경되었습니다. 미리보기를 다시 실행하세요.");
        setPending(false);
        postingRef.current = false;
        return;
      }

      const existingSet = new Set(
        plansResp.items
          .filter(p => p.subscription_id === snap.id && p.due_date)
          .map(p => p.due_date as string)
      );

      const datesToAttempt = [...selectedDates].sort().filter(d => d >= plansResp.as_of);
      if (datesToAttempt.length !== selectedDates.length) {
        setPreview(null);
        setPreviewSnapshot(null);
        setSelectedDates([]);
        setPreviewError("일부 날짜가 기준일보다 이전입니다. 미리보기를 다시 실행하세요.");
        setPending(false);
        postingRef.current = false;
        return;
      }

      validated = true;
      for (let i = 0; i < datesToAttempt.length; i++) {
        if (!mountedRef.current) { unattempted += datesToAttempt.length - i; break; }
        const date = datesToAttempt[i];
        if (existingSet.has(date)) { skipped++; continue; }
        try {
          await createPaymentPlan({
            subscription_id: snap.id,
            name: snap.name.trim(),
            expected_amount: snap.expected_amount,
            due_date: date,
          });
          didPost = true;
          created++;
        } catch {
          uncertainDate = date;
          postError = `${date} 생성 중 오류 발생 (이미 저장됐을 수 있음)`;
          unattempted += datesToAttempt.length - i - 1;
          didPost = true;
          break;
        }
      }
    } finally {
      if (mountedRef.current) {
        setPreview(null);
        setPreviewSnapshot(null);
        setSelectedDates([]);

        if (didPost || created > 0 || skipped > 0) {
          try {
            await onRefresh();
          } catch {
            refreshError = "목록 갱신 중 오류가 발생했습니다.";
          }
        }

        if (mountedRef.current && validated) setResult({ created, skipped, unattempted, uncertainDate, error: postError, refreshError });
        setPending(false);
        postingRef.current = false;
      }
    }
  }, [pending, previewSnapshot, selectedDates, onRefresh]);

  const handleRefreshRetry = useCallback(async () => {
    if (postingRef.current) return;
    postingRef.current = true;
    setPending(true);
    try {
      await onRefresh();
      setResult(prev => prev ? { ...prev, refreshError: null } : null);
    } catch {
      message.warning("목록 다시 불러오기 실패");
    } finally {
      postingRef.current = false;
      if (mountedRef.current) setPending(false);
    }
  }, [onRefresh]);

  const newDatesSelected = selectedDates.filter(d => preview?.find(r => r.date === d && !r.existing)).length > 0;
  const canCreate = newDatesSelected && !!previewSnapshot && !pending;

  const columns = [
    { title: "날짜", dataIndex: "date", key: "date" },
    {
      title: "상태", key: "status",
      render: (_: unknown, row: PreviewRow) => row.existing ? <Text type="secondary">기존 존재</Text> : <Text type="success">신규</Text>
    },
  ];

  return (
    <>
      <Button onClick={handleOpen} disabled={pending}>정기 회차 생성</Button>
      <Modal title="정기 회차 생성" open={open} onCancel={handleClose} closable={!pending} maskClosable={!pending} keyboard={!pending} footer={null} width={520}>
        <Space direction="vertical" style={{ width: "100%" }}>
          <Alert type="info" showIcon message="예정만 저장합니다. 실제 지출·거래·원장은 자동 기록하지 않으며 구독의 다음 결제일도 변경하지 않습니다." />
          <Text type="secondary">월간은 설정 결제일(없으면 다음 결제일의 일자)을 따릅니다. 짧은 달은 말일로 조정하고 다음 달에는 원래 일자로 돌아갑니다. 연간 2월 29일은 평년에 28일, 윤년에 29일이며 주간은 7일 간격입니다. 기존 예정은 변경하지 않습니다.</Text>
          <div>
            <Text>구독 선택</Text><br />
            <Select
              style={{ width: "100%" }}
              disabled={pending}
              value={selectedSubId}
              onChange={v => { setSelectedSubId(v); clearPreviewOnInputChange(); }}
              placeholder="활성 구독 선택" aria-label="구독 선택"
              options={activeSubs.map(s => ({ value: s.id, label: `${s.name} (${s.recurrence})` }))}
            />
          </div>
          <div>
            <Text>생성 기준일</Text><br />
            <TodayInput value={from} onChange={(v: string) => { setFrom(v); clearPreviewOnInputChange(); }} disabled={pending} />
          </div>
          <div>
            <Text>미리보기 회차 수</Text><br />
            <InputNumber aria-label="미리보기 회차 수" min={1} max={12} value={count} disabled={pending}
              onChange={v => { setCount(v ?? 3); clearPreviewOnInputChange(); }} />
          </div>
          <Button onClick={handlePreview} disabled={!selectedSubId || !from || pending} loading={pending}>
            미리보기
          </Button>
          {previewError && <Alert type="error" message={previewError} showIcon />}
          {preview && (
            <>
              <Text>{previewSnapshot?.sub.name} · 회차당 {previewSnapshot?.sub.expected_amount.toLocaleString('ko-KR')}원</Text>
              <Table
                size="small"
                dataSource={preview}
                columns={columns}
                rowKey="date"
                pagination={false}
                rowSelection={{
                  selectedRowKeys: selectedDates,
                  onChange: keys => setSelectedDates(keys as string[]),
                  getCheckboxProps: (row: PreviewRow) => ({ disabled: row.existing || pending }),
                }}
              />
              <Button type="primary" onClick={handleCreate} disabled={!canCreate} loading={pending}>
                선택한 예정 생성
              </Button>
            </>
          )}
          {result && (
            <Alert
              type={result.error ? "warning" : "success"}
              message={
                <div>
                  <div>생성: {result.created} / 건너뜀: {result.skipped} / 미시도: {result.unattempted}</div>
                  {result.uncertainDate && <div>불확실한 날짜: {result.uncertainDate} (저장됐을 수 있음)</div>}
                  {result.error && <div>{result.error}</div>}
                  {result.refreshError && (
                    <div>
                      {result.refreshError}{" "}
                      <Button size="small" onClick={handleRefreshRetry} disabled={pending}>
                        목록 다시 불러오기
                      </Button>
                    </div>
                  )}
                </div>
              }
              showIcon
            />
          )}
          <Button onClick={handleClose} disabled={pending}>닫기</Button>
        </Space>
      </Modal>
    </>
  );
}
