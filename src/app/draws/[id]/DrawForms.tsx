"use client";

import { createContext, startTransition, useActionState, useContext, type ReactNode } from "react";
import {
  approveResultAction,
  approveSettlementAction,
  calculateSettlementAction,
  enterResultAction,
  enterResultsBatchAction,
  proposeResultCorrectionAction,
  rejectResultAction,
  type ActionState,
} from "./actions";

const INITIAL: ActionState = { error: null, message: null };

function Feedback({ state }: { state: ActionState }) {
  return (
    <>
      {state.error !== null && (
        <span className="error" role="alert">
          {state.error}
        </span>
      )}
      {state.message !== null && <span role="status">{state.message}</span>}
    </>
  );
}

type BulkSave = { state: ActionState; save: (formData: FormData) => void; pending: boolean };

const BulkSaveContext = createContext<BulkSave | null>(null);

function useBulkSave(): BulkSave {
  const value = useContext(BulkSaveContext);
  if (!value) throw new Error("ต้องอยู่ภายใน BulkResultProvider");
  return value;
}

/** ให้ปุ่มบันทึกด้านบน (การ์ดกรอกเลข 6 หลัก) กับแถบบันทึกท้ายตารางใช้สถานะเดียวกัน กดซ้ำสองที่ไม่ได้ */
export function BulkResultProvider({ children }: { children: ReactNode }) {
  const [state, save, pending] = useActionState(enterResultsBatchAction, INITIAL);
  return (
    <BulkSaveContext value={{ state, save, pending }}>
      {/* อยู่นอกการ์ดและแถบบันทึก เพราะทั้งสองหายไปเมื่อผลครบ ข้อความว่าบันทึกและคำนวณแล้วต้องยังเห็น */}
      {state.message !== null && <p className="result-saved-notice" role="status">✓ {state.message}</p>}
      {children}
    </BulkSaveContext>
  );
}

/** ปุ่มบันทึกชุดเดียวกับท้ายตาราง แต่ทวนเลขทุกรางวัลจากช่องที่จะบันทึกจริงก่อน */
export function ConfirmSaveResultsButton({ formId, disabled }: { formId: string; disabled: boolean }) {
  const { state, pending } = useBulkSave();

  function confirmAndSave() {
    const form = document.getElementById(formId);
    if (!(form instanceof HTMLFormElement) || !form.reportValidity()) return;
    const lines = new Map<string, string[]>();
    document.querySelectorAll<HTMLInputElement>("input[data-prize-code]").forEach((input) => {
      const name = input.dataset.prizeName ?? "";
      lines.set(name, [...(lines.get(name) ?? []), input.value]);
    });
    const summary = [...lines].map(([name, values]) => `${name}: ${values.join(" · ")}`).join("\n");
    if (window.confirm(`ยืนยันผลรางวัลนี้ใช่ไหม?\n\n${summary}\n\nกดตกลงแล้วระบบจะบันทึกและคำนวณการเงินทันที`)) form.requestSubmit();
  }

  return (
    <>
      <button type="button" className="result-filler-save" onClick={confirmAndSave} disabled={disabled || pending}>
        {pending ? "กำลังบันทึกและคำนวณ..." : "✓ บันทึกผลและคำนวณ"}
      </button>
      {state.error !== null && <span className="error" role="alert">{state.error}</span>}
    </>
  );
}

export function SaveAllResultsForm({ drawId, formId, editableCount }: { drawId: string; formId: string; editableCount: number }) {
  const { state, save, pending } = useBulkSave();
  return (
    <form
      id={formId}
      action={save}
      className="bulk-result-save-bar"
      onSubmit={(event) => {
        // ส่งเองแทนการปล่อยให้ React ส่ง เพราะ React ล้างช่องกรอกหลังส่งเสมอ บันทึกไม่ผ่านแล้วเลขที่กรอกไว้จะหายหมด
        event.preventDefault();
        const formData = new FormData(event.currentTarget);
        startTransition(() => save(formData));
      }}
    >
      <input type="hidden" name="drawId" value={drawId} />
      <div><strong>กรอกผลให้ครบแล้วบันทึกพร้อมกัน</strong><small>ระบบจะตรวจทุกแถวก่อน หากมีแถวผิดจะยังไม่บันทึกรายการใด · เมื่อผลครบทุกรางวัลจะคำนวณการเงินให้ทันที</small></div>
      <button type="submit" disabled={pending || editableCount === 0}>
        {pending ? "กำลังบันทึกและคำนวณ..." : `✓ บันทึกผลทั้งหมดและคำนวณ (${editableCount})`}
      </button>
      {state.error !== null && <span className="error" role="alert">{state.error}</span>}
    </form>
  );
}

export function EnterResultForm({
  drawId,
  prizeTypeId,
  code,
  currentValue,
  hint,
  resultLength,
}: {
  drawId: string;
  prizeTypeId: string;
  code: number;
  currentValue: string;
  hint: string;
  /** ความยาวของผลที่ประกาศ ไม่ใช่ความยาวของเลขที่แทง (ดู expectedResultLength) */
  resultLength: number;
}) {
  const [state, formAction, pending] = useActionState(enterResultAction, INITIAL);

  return (
    <form action={formAction} className="inline-form result-entry-form">
      <input type="hidden" name="drawId" value={drawId} />
      <input type="hidden" name="prizeTypeId" value={prizeTypeId} />
      <input
        name="value"
        inputMode="numeric"
        pattern="[0-9]*"
        maxLength={resultLength}
        defaultValue={currentValue}
        placeholder={`กรอกเลขที่ออก · ${hint}`}
        aria-label={`ผลรางวัลที่ ${code}`}
        required
      />
      <button type="submit" disabled={pending} className="result-save-button">
        {pending ? "กำลังบันทึก..." : "✓ บันทึกผลและคำนวณ"}
      </button>
      <Feedback state={state} />
    </form>
  );
}

/**
 * เสนอแก้ผลที่ประกาศไปแล้ว
 *
 * แยกจากช่องกรอกผลปกติโดยตั้งใจ เพราะเป็นคนละการกระทำ:
 * การกรอกผลจบในขั้นตอนเดียว ส่วนการแก้ต้องมีเหตุผล
 * Admin รอ Owner อนุมัติ แต่ Owner บันทึกแล้วใช้ผลใหม่ทันที
 */
export function ProposeCorrectionForm({
  drawId,
  prizeTypeId,
  code,
  currentValues,
  resultLength,
  valueCount,
  appliesImmediately,
}: {
  drawId: string;
  prizeTypeId: string;
  code: number;
  currentValues: string[];
  resultLength: number;
  valueCount: number;
  appliesImmediately: boolean;
}) {
  const [state, formAction, pending] = useActionState(proposeResultCorrectionAction, INITIAL);

  return (
    <details className="result-correction">
      <summary>{appliesImmediately ? "แก้ผลทันที" : "แก้ผลที่ประกาศแล้ว"}</summary>
      <form action={formAction} className="inline-form">
        <input type="hidden" name="drawId" value={drawId} />
        <input type="hidden" name="prizeTypeId" value={prizeTypeId} />
        <p className="muted">
          ผลปัจจุบันคือ {currentValues.join(" · ")} · {appliesImmediately
            ? "เมื่อบันทึก ผลใหม่จะมีผลทันทีและระบบจะคำนวณยอดใหม่"
            : "ผลเดิมยังมีผลบังคับจนกว่า Owner จะอนุมัติการแก้"}
        </p>
        {Array.from({ length: valueCount }, (_, valueIndex) => (
          <input
            key={valueIndex}
            name="value"
            inputMode="numeric"
            pattern="[0-9]*"
            maxLength={resultLength}
            placeholder={`ผลที่ถูกต้อง${valueCount > 1 ? ` ช่อง ${valueIndex + 1}` : ""} · ${resultLength} หลัก`}
            aria-label={`ผลที่ถูกต้องของรางวัลที่ ${code}${valueCount > 1 ? ` เลขที่ ${valueIndex + 1}` : ""}`}
            required
          />
        ))}
        <input
          name="reason"
          maxLength={200}
          placeholder="เหตุผลที่ต้องแก้"
          aria-label={`เหตุผลที่แก้ผลรางวัลที่ ${code}`}
          required
        />
        <button type="submit" disabled={pending}>
          {pending ? "กำลังบันทึก..." : appliesImmediately ? "บันทึกและใช้ผลใหม่" : "ส่งคำขอแก้ผล"}
        </button>
        <Feedback state={state} />
      </form>
    </details>
  );
}

export function ApproveResultForm({ drawId, resultId }: { drawId: string; resultId: string }) {
  const [state, formAction, pending] = useActionState(approveResultAction, INITIAL);

  return (
    <form action={formAction} className="inline-form">
      <input type="hidden" name="drawId" value={drawId} />
      <input type="hidden" name="resultId" value={resultId} />
      <button type="submit" disabled={pending}>
        {pending ? "..." : "อนุมัติผล"}
      </button>
      <Feedback state={state} />
    </form>
  );
}

export function RejectResultForm({ drawId, resultId }: { drawId: string; resultId: string }) {
  const [state, formAction, pending] = useActionState(rejectResultAction, INITIAL);

  return (
    <form action={formAction} className="inline-form">
      <input type="hidden" name="drawId" value={drawId} />
      <input type="hidden" name="resultId" value={resultId} />
      <input name="reason" required maxLength={200} placeholder="เหตุผลที่ตีกลับ" />
      <button type="submit" disabled={pending}>
        {pending ? "..." : "ตีกลับ"}
      </button>
      <Feedback state={state} />
    </form>
  );
}

export function CalculateForm({ drawId }: { drawId: string }) {
  const [state, formAction, pending] = useActionState(calculateSettlementAction, INITIAL);

  return (
    <form action={formAction}>
      <input type="hidden" name="drawId" value={drawId} />
      <button type="submit" disabled={pending}>
        {pending ? "กำลังคำนวณ..." : "คำนวณใหม่"}
      </button>
      <p className="muted">
        ระบบคำนวณให้อัตโนมัติเมื่อบันทึกผลครบ ใช้ปุ่มนี้เมื่อต้องการคำนวณซ้ำ ผลลัพธ์เท่าเดิมเสมอ
        เพราะอ่านอัตราจ่ายที่ล็อกไว้ตอนยืนยันบิล
      </p>
      <Feedback state={state} />
    </form>
  );
}

export function ApproveSettlementForm({ drawId }: { drawId: string }) {
  const [state, formAction, pending] = useActionState(approveSettlementAction, INITIAL);

  return (
    <form action={formAction}>
      <input type="hidden" name="drawId" value={drawId} />
      <button type="submit" disabled={pending}>
        {pending ? "กำลังปิดบัญชี..." : "อนุมัติและปิดบัญชีงวด"}
      </button>
      <Feedback state={state} />
    </form>
  );
}
