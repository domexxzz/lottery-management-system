"use client";

import { useEffect, useRef, useState } from "react";
import { governmentPrizeSuggestions, type DrawnPart, type GovernmentResult, type PrizeSuggestion } from "@/lib/results/government";
import { AppDropdown } from "../../AppDropdown";
import { ConfirmSaveResultsButton } from "./DrawForms";

type DrawDateOption = { value: string; label: string };
type Slot = { part: DrawnPart; index: number; length: number; label: string; hint: string };

const SLOTS: Slot[] = [
  { part: "firstPrize", index: 0, length: 6, label: "รางวัลที่ 1 (6 หลัก)", hint: "ระบบคิด 3 ตัวบน โต๊ด 2 ตัวบน และวิ่งบนให้" },
  { part: "last2", index: 0, length: 2, label: "เลขท้าย 2 ตัว (2 ตัวล่าง)", hint: "ระบบลง 2 ตัวล่างและวิ่งล่างให้" },
  { part: "front3", index: 0, length: 3, label: "เลขหน้า 3 ตัว เลขที่ 1", hint: "" },
  { part: "front3", index: 1, length: 3, label: "เลขหน้า 3 ตัว เลขที่ 2", hint: "" },
  { part: "back3", index: 0, length: 3, label: "เลขท้าย 3 ตัว เลขที่ 1", hint: "" },
  { part: "back3", index: 1, length: 3, label: "เลขท้าย 3 ตัว เลขที่ 2", hint: "" },
];

const PART_NAME: Record<Exclude<DrawnPart, "firstPrize">, string> = {
  last2: "เลขท้าย 2 ตัว",
  front3: "เลขหน้า 3 ตัว",
  back3: "เลขท้าย 3 ตัว",
};

const EMPTY: GovernmentResult = { firstPrize: "", last2: "", front3: ["", ""], back3: ["", ""] };

function slotValue(result: GovernmentResult, slot: Slot): string {
  const value = result[slot.part];
  return typeof value === "string" ? value : value[slot.index] ?? "";
}

function withSlot(result: GovernmentResult, slot: Slot, text: string): GovernmentResult {
  const current = result[slot.part];
  return {
    ...result,
    [slot.part]: typeof current === "string" ? text : [0, 1].map((index) => (index === slot.index ? text : current[index] ?? "")),
  };
}

function prizeInputs(): HTMLInputElement[] {
  return [...document.querySelectorAll<HTMLInputElement>("input[data-prize-code]")];
}

/** ลงเลขในตาราง เฉพาะรางวัลที่ผลเปลี่ยน แถวที่แก้เองไว้จึงไม่ถูกทับเมื่อกรอกช่องอื่นต่อ */
function fillTable(before: Record<number, PrizeSuggestion>, after: Record<number, PrizeSuggestion>): void {
  for (const input of prizeInputs()) {
    const code = Number(input.dataset.prizeCode);
    const index = Number(input.dataset.valueIndex ?? "0");
    const next = after[code]?.values[index];
    if (next === before[code]?.values[index]) continue;
    if (next !== undefined) {
      input.value = next;
      input.dataset.autoFilled = "true";
    } else if (input.dataset.autoFilled) {
      // กำลังแก้เลขในการ์ด ล้างผลที่คิดจากเลขเดิมทิ้ง ไม่ให้เลขเก่าค้างแล้วถูกบันทึก
      input.value = "";
      delete input.dataset.autoFilled;
    }
  }
}

function tableProgress(): { filled: number; total: number } {
  const inputs = prizeInputs();
  return { filled: inputs.filter((input) => input.value !== "").length, total: inputs.length };
}

/**
 * ลงผลหวยรัฐบาล: กรอกเลขที่ออกเอง หรือดึงจากกองสลาก ทั้งสองทางเติมตารางด้านล่างด้วยกติกาเดียวกัน
 * ขอเฉพาะเลขที่รางวัลที่เปิดขายต้องใช้ (parts) จึงปกติเหลือแค่เลข 6 หลักกับเลขท้าย 2 ตัว
 */
export function ResultFiller({ drawId, formId, dateOptions, parts }: { drawId: string; formId: string; dateOptions: DrawDateOption[]; parts: DrawnPart[] }) {
  const [result, setResult] = useState<GovernmentResult>(EMPTY);
  const [progress, setProgress] = useState<{ filled: number; total: number } | null>(null);
  const [drawDate, setDrawDate] = useState(dateOptions[0]?.value ?? "");
  const [gloState, setGloState] = useState<{ loading: boolean; error: string | null; imported: string | null }>({ loading: false, error: null, imported: null });
  const inputRefs = useRef<(HTMLInputElement | null)[]>([]);
  const slots = SLOTS.filter((slot) => parts.includes(slot.part));
  const separate = parts.flatMap((part) => (part === "firstPrize" ? [] : [PART_NAME[part]]));
  const complete = progress !== null && progress.filled === progress.total;

  useEffect(() => {
    // แก้เลขในตารางเอง: เลิกนับว่าเป็นช่องที่ระบบเติม และนับช่องที่เหลือใหม่
    const onInput = (event: Event) => {
      if (!(event.target instanceof HTMLInputElement) || !event.target.dataset.prizeCode) return;
      delete event.target.dataset.autoFilled;
      setProgress(tableProgress());
    };
    document.addEventListener("input", onInput);
    return () => document.removeEventListener("input", onInput);
  }, []);

  function typeSlot(position: number, text: string) {
    const slot = slots[position]!;
    const digits = text.replace(/\D/g, "").slice(0, slot.length);
    const next = withSlot(result, slot, digits);
    fillTable(governmentPrizeSuggestions(result), governmentPrizeSuggestions(next));
    setResult(next);
    setProgress(tableProgress());
    if (digits.length === slot.length && slotValue(result, slot).length < slot.length) inputRefs.current[position + 1]?.focus();
  }

  async function importFromGlo() {
    if (gloState.loading) return;
    setGloState({ loading: true, error: null, imported: null });
    try {
      const response = await fetch(`/api/draws/${encodeURIComponent(drawId)}/glo-results`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ drawDate }),
      });
      const payload = await response.json() as { data?: { official: GovernmentResult }; error?: { message?: string } };
      if (!response.ok || !payload.data) throw new Error(payload.error?.message ?? "ไม่สามารถดึงผลจาก GLO ได้");
      const { firstPrize, last2, front3, back3 } = payload.data.official;
      const next = { firstPrize, last2, front3, back3 };
      // ผลทางการทับทั้งตาราง รวมแถวที่แก้เองไว้
      fillTable({}, governmentPrizeSuggestions(next));
      setResult(next);
      setProgress(tableProgress());
      setGloState({ loading: false, error: null, imported: dateOptions.find((option) => option.value === drawDate)?.label ?? drawDate });
    } catch (caught) {
      setGloState({ loading: false, error: caught instanceof Error ? caught.message : "ไม่สามารถดึงผลจาก GLO ได้", imported: null });
    }
  }

  return (
    <section className="result-filler" aria-labelledby="result-filler-heading">
      <header>
        <h3 id="result-filler-heading">กรอกเลขที่ออก ระบบลงผลให้ทุกรางวัล</h3>
        {separate.length > 0 && parts.includes("firstPrize") && <p>{separate.join(" ")} กองสลากออกแยกจากรางวัลที่ 1 จึงต้องกรอกแยกช่อง</p>}
      </header>
      <div className="result-filler-fields">
        {slots.map((slot, position) => (
          <label key={`${slot.part}:${slot.index}`} className={slot.part === "firstPrize" ? "is-first-prize" : undefined}>
            <span>{slot.label}</span>
            <input
              ref={(element) => { inputRefs.current[position] = element; }}
              inputMode="numeric"
              autoComplete="off"
              value={slotValue(result, slot)}
              onChange={(event) => typeSlot(position, event.target.value)}
              placeholder={"0".repeat(slot.length)}
              style={{ width: `${slot.length * 1.05 + 1.6}em` }}
            />
            {slot.hint && <small>{slot.hint}</small>}
          </label>
        ))}
      </div>
      <div className="result-filler-actions">
        <p role="status">
          {progress === null || progress.filled === 0
            ? "กรอกแล้วเลขจะขึ้นในตารางด้านล่างทันที"
            : complete
              ? `ลงผลครบ ${progress.total} ช่องแล้ว ตรวจในตารางแล้วกดบันทึก`
              : `ลงผลแล้ว ${progress.filled} จาก ${progress.total} ช่อง`}
        </p>
        <ConfirmSaveResultsButton formId={formId} disabled={!complete} />
      </div>
      <div className="result-filler-glo">
        <span>หรือดึงผลจากกองสลาก (GLO)</span>
        <AppDropdown value={drawDate} onValueChange={setDrawDate} required searchable={dateOptions.length > 8} searchPlaceholder="ค้นหางวด" placeholder="เลือกงวดวันที่ 1 หรือ 16" options={dateOptions.map((option) => ({ ...option, description: "ผลสลากกินแบ่งรัฐบาล" }))} />
        <button type="button" className="result-filler-glo-button" onClick={importFromGlo} disabled={gloState.loading || !drawDate}>{gloState.loading ? "กำลังดึงผล..." : "ดึงผลจาก GLO"}</button>
        {gloState.imported && <p role="status">เติมผลงวด {gloState.imported} แล้ว ยังไม่บันทึก</p>}
        {gloState.error && <p className="error" role="alert">{gloState.error} · กรอกเลขเองด้านบนแทนได้</p>}
      </div>
    </section>
  );
}
