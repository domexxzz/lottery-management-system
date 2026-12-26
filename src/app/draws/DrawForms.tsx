"use client";

import { useActionState, useRef, useState } from "react";
import { drawNameForDate, drawWindowDefaults, parseBangkokDateTimeLocal, toBangkokDateTimeLocal } from "@/lib/draws/schedule";
import { createDrawAction, createLaoDrawAction, deleteDrawAction, lockDrawAction, reopenDrawAction, updateDrawScheduleAction, type ActionState } from "./actions";
import { DatePicker, DateTimePicker } from "@/components/calendar";
import { LAO_DEFAULT_TIMES, isLaoDrawDay } from "@/lib/lao/rules";

const INITIAL: ActionState = { error: null, message: null };
const DATE_TIME = new Intl.DateTimeFormat("th-TH", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Bangkok" });

function defaultWindow(drawDate: string) {
  const window = drawWindowDefaults(drawDate);
  return {
    opensAt: window ? toBangkokDateTimeLocal(window.opensAt) : "",
    cutoffAt: window ? toBangkokDateTimeLocal(window.cutoffAt) : "",
  };
}

function displayDateTime(value: string) {
  const date = parseBangkokDateTimeLocal(value);
  return date ? `${DATE_TIME.format(date)} น.` : "ยังไม่ได้กำหนด";
}

/** เตือนลำดับเวลาที่ผิดปกติแต่ไม่ขวางการสร้าง ค่าเป็น "YYYY-MM-DDTHH:mm" จึงเทียบเป็นข้อความได้ */
function DrawTimeNotice({ opensAt, cutoffAt, resultAt = "" }: { opensAt: string; cutoffAt: string; resultAt?: string }) {
  if (!cutoffAt) return null;
  return <>
    {opensAt !== "" && cutoffAt <= opensAt && <p className="draw-duplicate-warning" role="status"><strong>เวลาปิดรับไม่ได้อยู่หลังเวลาเปิดรับ</strong><span>สร้างได้ตามที่ตั้ง ระบบจะหยุดรับบิลเมื่อถึงเวลาปิดรับ</span></p>}
    {resultAt !== "" && resultAt < cutoffAt && <p className="draw-duplicate-warning" role="status"><strong>เวลาปิดรับอยู่หลังเวลาออกผล</strong><span>สร้างได้ตามที่ตั้ง แต่ระบบจะยังรับบิลหลังผลออกจนถึงเวลาปิดรับ</span></p>}
  </>;
}

export type CreationPrizeType = { id: string; name: string; digits: number; lotteryType: string };
type RestrictionDraft = { id: string; prizeTypeId: string; number: string; kind: "REDUCED_RATE" | "CLOSED" };

function RestrictionDraftEditor({ rows, setRows, prizeTypes }: {
  rows: RestrictionDraft[];
  setRows: React.Dispatch<React.SetStateAction<RestrictionDraft[]>>;
  prizeTypes: CreationPrizeType[];
}) {
  function add(kind: RestrictionDraft["kind"]) {
    setRows((current) => [...current, { id: crypto.randomUUID(), prizeTypeId: prizeTypes[0]?.id ?? "", number: "", kind }]);
  }
  return <section className="draw-review-restrictions" aria-label="ตั้งเลขอั้นและเลขเต็ม">
    <header><div><strong>เลขอั้นและเลขเต็ม</strong><small>เพิ่มได้หลายรายการก่อนสร้างงวด</small></div><div><button type="button" onClick={() => add("REDUCED_RATE")} disabled={prizeTypes.length === 0}>＋ เลขอั้น</button><button type="button" onClick={() => add("CLOSED")} disabled={prizeTypes.length === 0}>＋ เลขเต็ม</button></div></header>
    {rows.length === 0 ? <p>ยังไม่ได้ตั้งเลขอั้นหรือเลขเต็ม</p> : <div className="draw-review-restriction-rows">{rows.map((row, index) => {
      const selected = prizeTypes.find((item) => item.id === row.prizeTypeId) ?? prizeTypes[0];
      return <div key={row.id} className={`draw-review-restriction-row is-${row.kind.toLowerCase()}`}>
        <span>{row.kind === "REDUCED_RATE" ? "เลขอั้น" : "เลขเต็ม"}</span>
        <label>ประเภทรางวัล<select value={row.prizeTypeId} onChange={(event) => setRows((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, prizeTypeId: event.target.value, number: "" } : item))}>{prizeTypes.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
        <label>เลข<input value={row.number} inputMode="numeric" pattern="\d*" maxLength={selected?.digits ?? 6} placeholder={"0".repeat(selected?.digits ?? 3)} onChange={(event) => setRows((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, number: event.target.value.replace(/\D/g, "").slice(0, selected?.digits ?? 6) } : item))} required /></label>
        <button type="button" className="is-remove" aria-label={`ลบ${row.kind === "REDUCED_RATE" ? "เลขอั้น" : "เลขเต็ม"}รายการที่ ${index + 1}`} onClick={() => setRows((current) => current.filter((_, itemIndex) => itemIndex !== index))}>ลบ</button>
      </div>;
    })}</div>}
  </section>;
}

export function CreateDrawForm({ automaticDrawDate, createdDrawDates, prizeTypes, autoPrepare = false }: { automaticDrawDate: string; createdDrawDates: string[]; prizeTypes: CreationPrizeType[]; autoPrepare?: boolean }) {
  const [state, formAction, pending] = useActionState(createDrawAction, INITIAL);
  const formRef = useRef<HTMLFormElement>(null);
  const reviewRef = useRef<HTMLDialogElement>(null);
  const reviewConfirmedRef = useRef(false);
  const [reviewEditing, setReviewEditing] = useState(false);
  const [restrictions, setRestrictions] = useState<RestrictionDraft[]>([]);
  // เข้ามาจากขั้นเลือกประเภทหวยแล้ว: เตรียมงวดถัดไปพร้อมเวลาให้ทันที ไม่ต้องกดอีกปุ่ม
  const [drawDate, setDrawDate] = useState(autoPrepare ? automaticDrawDate : "");
  // null = ใช้ค่าเริ่มต้นตามวันออกผล · ตั้งเองแล้วเปลี่ยนวันออกผลกี่ครั้งก็ไม่ถูกเขียนทับ
  const [customOpensAt, setOpensAt] = useState<string | null>(null);
  const [customCutoffAt, setCutoffAt] = useState<string | null>(null);
  const defaults = defaultWindow(drawDate);
  const opensAt = customOpensAt ?? defaults.opensAt;
  const cutoffAt = customCutoffAt ?? defaults.cutoffAt;
  const [prepared, setPrepared] = useState(autoPrepare && automaticDrawDate !== "");
  const drawName = drawNameForDate(drawDate);
  const createdDrawDateSet = new Set(createdDrawDates);
  const isDuplicate = createdDrawDateSet.has(drawDate);

  function applyAutomaticSchedule() {
    setDrawDate(automaticDrawDate);
    setOpensAt(null);
    setCutoffAt(null);
    setPrepared(automaticDrawDate !== "");
  }

  return (
    <form ref={formRef} action={formAction} onSubmit={(event) => {
      if (!reviewConfirmedRef.current) {
        event.preventDefault();
        setReviewEditing(false);
        reviewRef.current?.showModal();
        return;
      }
      reviewConfirmedRef.current = false;
      if (isDuplicate && !window.confirm(`งวด ${drawName ?? drawDate} เคยถูกสร้างแล้ว ต้องการสร้างซ้ำหรือไม่?`)) {
        event.preventDefault();
      }
    }}>
      <input type="hidden" name="drawDate" value={drawDate} />
      <input type="hidden" name="opensAt" value={opensAt} />
      <input type="hidden" name="cutoffAt" value={cutoffAt} />
      <input type="hidden" name="restrictions" value={JSON.stringify(restrictions)} />

      {!autoPrepare && <div className="draw-create-toolbar" aria-label="วิธีตั้งค่างวด">
        <button type="button" className={prepared ? "active" : ""} onClick={applyAutomaticSchedule}>สร้างอัตโนมัติ</button>
      </div>}

      {!prepared && <div className="draw-create-empty" aria-live="polite"><strong>ยังไม่ได้เตรียมข้อมูลงวด</strong><span>กด “สร้างอัตโนมัติ” เพื่อให้ระบบคำนวณงวดและเวลา แล้วตรวจสอบก่อนยืนยัน</span></div>}

      {prepared && <section className="draw-schedule-preview" aria-label="ข้อมูลก่อนสร้างงวด" aria-live="polite">
        <div><span>งวดที่จะสร้าง</span><strong>{drawName ?? "ยังไม่มีงวดที่เปิดได้"}</strong><small>{drawDate === automaticDrawDate ? "เลือกอัตโนมัติตามวันที่ปัจจุบัน" : "เลือกเอง"}</small></div>
        <div><span>วันเวลาเปิดรับ</span><strong>{displayDateTime(opensAt)}</strong><small>{customOpensAt === null ? "ค่าเริ่มต้น แก้ได้" : "ตั้งเอง"}</small></div>
        <div><span>วันเวลาปิดรับ</span><strong>{displayDateTime(cutoffAt)}</strong><small>{customCutoffAt === null ? "ค่าเริ่มต้น แก้ได้" : "ตั้งเอง"}</small></div>
      </section>}

      {prepared && <section className="draw-manual-settings" aria-label="แก้ไขงวดและวันเวลา">
        <p className="draw-edit-hint"><strong>แก้ไขข้อมูลก่อนยืนยัน</strong><span>สามารถเปลี่ยนงวด วันเวลาเปิดรับ และวันเวลาปิดรับได้ · สร้างแล้วยังแก้ได้อีกที่ปุ่ม “แก้ไขวันและเวลา” ในตารางงวด</span></p>
        <label htmlFor="drawDate">เลือกงวดที่จะเปิด (วันออกผล)<DatePicker id="drawDate" value={drawDate} onChange={setDrawDate} required /></label>
        <small className="draw-edit-hint">วันออกผล วันเวลาเปิดรับ และวันเวลาปิดรับ ตั้งเป็นวันไหนเวลาไหนก็ได้ ไม่ผูกกัน · ระบบใส่เวลาเริ่มต้นให้ ช่องที่ตั้งเองแล้วจะไม่เปลี่ยนตามวันออกผล</small>
        <label htmlFor="opensAt">วันเวลาเปิดรับ<DateTimePicker id="opensAt" value={opensAt} onChange={setOpensAt} required /></label>
        <label htmlFor="cutoffAt">วันเวลาปิดรับ<DateTimePicker id="cutoffAt" value={cutoffAt} onChange={setCutoffAt} required /></label>
      </section>}
      {prepared && <DrawTimeNotice opensAt={opensAt} cutoffAt={cutoffAt} />}

      {prepared && isDuplicate && <p className="draw-duplicate-warning" role="status"><strong>กำลังสร้างงวดซ้ำ</strong><span>งวด {drawName} เคยถูกสร้างแล้ว ระบบจะเก็บรายการใหม่นี้เป็นคนละงวด</span></p>}

      {state.error !== null && (
        <p className="error" role="alert">
          {state.error}
        </p>
      )}
      {state.message !== null && <p role="status">{state.message}</p>}

      {prepared && <div className="draw-create-submit"><small>กดตรวจสอบเพื่อดูสรุปทั้งหมดและแก้ไขก่อนสร้างจริง</small><button type="submit" disabled={pending || !drawDate || !opensAt || !cutoffAt}>{pending ? "กำลังบันทึก..." : "ตรวจสอบก่อนสร้าง"}</button></div>}

      <dialog ref={reviewRef} className="draw-create-review" aria-labelledby="thai-create-review-title" onClose={() => setReviewEditing(false)}>
        <div className="draw-create-review-body">
          <header><div><p>ตรวจสอบก่อนสร้าง</p><h3 id="thai-create-review-title">สรุปงวดหวยรัฐบาล</h3></div><button type="button" aria-label="ปิด" onClick={() => reviewRef.current?.close()}>×</button></header>
          <dl className="draw-create-review-summary">
            <div><dt>ชื่องวด</dt><dd>{drawName ?? "ยังไม่ได้กำหนด"}</dd></div>
            <div><dt>ประเภทหวย</dt><dd>หวยรัฐบาล</dd></div>
            <div><dt>เปิดรับ</dt><dd>{displayDateTime(opensAt)}</dd></div>
            <div><dt>ปิดรับ</dt><dd>{displayDateTime(cutoffAt)}</dd></div>
            <div><dt>เลขอั้น</dt><dd className={restrictions.some((row) => row.kind === "REDUCED_RATE") ? "is-set" : "is-unset"}>{restrictions.filter((row) => row.kind === "REDUCED_RATE").length || "ยังไม่ได้ตั้ง"}</dd></div>
            <div><dt>เลขเต็ม</dt><dd className={restrictions.some((row) => row.kind === "CLOSED") ? "is-set" : "is-unset"}>{restrictions.filter((row) => row.kind === "CLOSED").length || "ยังไม่ได้ตั้ง"}</dd></div>
          </dl>
          <DrawTimeNotice opensAt={opensAt} cutoffAt={cutoffAt} />
          <RestrictionDraftEditor rows={restrictions} setRows={setRestrictions} prizeTypes={prizeTypes} />
          {reviewEditing && <section className="draw-create-review-edit" aria-label="แก้ไขข้อมูลงวดก่อนสร้าง">
            <label htmlFor="reviewThaiDrawDate">งวด (วันออกผล)<DatePicker id="reviewThaiDrawDate" value={drawDate} onChange={setDrawDate} required /></label>
            <label htmlFor="reviewThaiOpensAt">วันเวลาเปิดรับ<DateTimePicker id="reviewThaiOpensAt" value={opensAt} onChange={setOpensAt} required /></label>
            <label htmlFor="reviewThaiCutoffAt">วันเวลาปิดรับ<DateTimePicker id="reviewThaiCutoffAt" value={cutoffAt} onChange={setCutoffAt} required /></label>
          </section>}
          <footer>
            <button type="button" className="secondary-button" onClick={() => setReviewEditing((value) => !value)}>{reviewEditing ? "ดูสรุป" : "แก้ไขข้อมูล"}</button>
            <button type="button" className="secondary-button" onClick={() => reviewRef.current?.close()}>ยกเลิก</button>
            <button type="button" onClick={() => { reviewConfirmedRef.current = true; reviewRef.current?.close(); formRef.current?.requestSubmit(); }}>{isDuplicate ? "ยืนยันสร้างงวดซ้ำ" : "ยืนยันสร้างงวด"}</button>
          </footer>
        </div>
      </dialog>
    </form>
  );
}

export function LockDrawForm({ drawId }: { drawId: string }) {
  const [state, formAction, pending] = useActionState(lockDrawAction, INITIAL);

  return (
    <form action={formAction} onSubmit={(event) => {
      const confirmation = "ปิดรับงวดนี้และยกเลิกบิลร่างที่ค้างอยู่ใช่ไหม?";
      if (!window.confirm(confirmation)) event.preventDefault();
    }}>
      <input type="hidden" name="drawId" value={drawId} />
      {state.error !== null && (
        <p className="error" role="alert">
          {state.error}
        </p>
      )}
      {state.message !== null && <p role="status">{state.message}</p>}
      <button type="submit" disabled={pending}>
        {pending ? "กำลังปิดงวด..." : "ปิดงวดตอนนี้"}
      </button>
    </form>
  );
}

/**
 * แก้วันออกผล เวลาเปิดรับ และเวลาปิดรับของงวดหวยรัฐบาลที่ยังเปิดรับ
 * เปลี่ยนงวดแล้วเวลาเปิด/ปิดรับถูกตั้งเป็นค่ามาตรฐานของงวดใหม่ให้ก่อน จากนั้นแก้เป็นเวลาใดก็ได้
 */
export function EditDrawScheduleForm({
  drawId,
  drawName,
  drawDate: initialDrawDate,
  opensAt: initialOpensAt,
  cutoffAt: initialCutoffAt,
}: {
  drawId: string;
  drawName: string;
  drawDate: string;
  opensAt: string;
  cutoffAt: string;
}) {
  const [state, formAction, pending] = useActionState(updateDrawScheduleAction, INITIAL);
  const [drawDate, setDrawDate] = useState(initialDrawDate);
  const [opensAt, setOpensAt] = useState(initialOpensAt);
  const [cutoffAt, setCutoffAt] = useState(initialCutoffAt);
  const unchanged = drawDate === initialDrawDate && opensAt === initialOpensAt && cutoffAt === initialCutoffAt;

  return <details className="reopen-draw-form edit-draw-schedule-form">
    <summary>แก้ไขวันและเวลา</summary>
    <form action={formAction} onSubmit={(event) => {
      const newName = drawNameForDate(drawDate) ?? drawDate;
      const message = `บันทึกวันและเวลาของงวด “${drawName}”${newName !== drawName ? ` (เปลี่ยนเป็นงวด ${newName})` : ""} ใช่ไหม?\nปิดรับ ${displayDateTime(cutoffAt)}`;
      if (!window.confirm(message)) event.preventDefault();
    }}>
      <input type="hidden" name="drawId" value={drawId} />
      <input type="hidden" name="drawDate" value={drawDate} />
      <input type="hidden" name="opensAt" value={opensAt} />
      <input type="hidden" name="cutoffAt" value={cutoffAt} />
      <label htmlFor={`edit-draw-date-${drawId}`}>งวด (วันออกผล)<DatePicker id={`edit-draw-date-${drawId}`} value={drawDate} onChange={(value) => {
        setDrawDate(value);
        if (value !== initialDrawDate) {
          const window = defaultWindow(value);
          setOpensAt(window.opensAt);
          setCutoffAt(window.cutoffAt);
        } else {
          setOpensAt(initialOpensAt);
          setCutoffAt(initialCutoffAt);
        }
      }} required /></label>
      <label htmlFor={`edit-opens-${drawId}`}>วันเวลาเปิดรับ<DateTimePicker id={`edit-opens-${drawId}`} value={opensAt} onChange={setOpensAt} required /></label>
      <label htmlFor={`edit-cutoff-${drawId}`}>วันเวลาปิดรับ<DateTimePicker id={`edit-cutoff-${drawId}`} value={cutoffAt} onChange={setCutoffAt} required /></label>
      <small>เลือกวันออกผลได้ทุกวัน · แก้เวลาเปิด–ปิดได้อิสระจนกว่าจะปิดรับ · เวลาปิดต้องยังไม่ผ่านไปแล้ว · บิลที่ยืนยันแล้วไม่เปลี่ยน</small>
      {state.error !== null && <p className="error" role="alert">{state.error}</p>}
      {state.message !== null && <p role="status">{state.message}</p>}
      <button type="submit" disabled={pending || unchanged || !drawDate || !opensAt || !cutoffAt}>{pending ? "กำลังบันทึก..." : "บันทึกวันและเวลา"}</button>
    </form>
  </details>;
}

export function ReopenDrawForm({
  drawId,
  drawName,
  suggestedCutoffAt,
}: {
  drawId: string;
  drawName: string;
  suggestedCutoffAt: string;
}) {
  const [state, formAction, pending] = useActionState(reopenDrawAction, INITIAL);
  const [cutoffAt, setCutoffAt] = useState(suggestedCutoffAt);

  return <details className="reopen-draw-form">
    <summary>เปิดรับอีกครั้ง</summary>
    <form action={formAction} onSubmit={(event) => {
      if (!window.confirm(`เปิดรับงวด “${drawName}” อีกครั้งจนถึงเวลาที่กำหนดใช่ไหม?`)) event.preventDefault();
    }}>
      <input type="hidden" name="drawId" value={drawId} />
      <input type="hidden" name="cutoffAt" value={cutoffAt} />
      <label htmlFor={`reopen-cutoff-${drawId}`}>เวลาปิดรับใหม่<DateTimePicker id={`reopen-cutoff-${drawId}`} value={cutoffAt} onChange={setCutoffAt} required /></label>
      <small>บิลที่ล็อกไว้จะกลับมาใช้งาน และ Agent จะสร้าง/แก้บิลได้จนถึงเวลานี้</small>
      {state.error !== null && <p className="error" role="alert">{state.error}</p>}
      {state.message !== null && <p role="status">{state.message}</p>}
      <button type="submit" disabled={pending || !cutoffAt}>{pending ? "กำลังเปิดรับ..." : "ยืนยันเปิดรับอีกครั้ง"}</button>
    </form>
  </details>;
}

export function DeleteDrawForm({ drawId, drawName, billCount }: { drawId: string; drawName: string; billCount: number }) {
  const [state, formAction, pending] = useActionState(deleteDrawAction, INITIAL);
  const confirmation = billCount > 0
    ? `ลบงวด “${drawName}” พร้อมบิล ${billCount} ใบ รายการเลข และหลักฐานทั้งหมดถาวรใช่ไหม? การดำเนินการนี้ย้อนกลับไม่ได้`
    : `ลบงวด “${drawName}” ถาวรใช่ไหม? การดำเนินการนี้ย้อนกลับจากหน้าเว็บไม่ได้`;

  return (
    <form className="delete-draw-form" action={formAction} onSubmit={(event) => {
      if (!window.confirm(confirmation)) event.preventDefault();
    }}>
      <input type="hidden" name="drawId" value={drawId} />
      {state.error !== null && <p className="error" role="alert">{state.error}</p>}
      {state.message !== null && <p role="status">{state.message}</p>}
      {billCount > 0 && <p className="notice">งวดนี้มีบิล {billCount} ใบ การลบจะลบบิล รายการเลข และหลักฐานของงวดนี้ทั้งหมด</p>}
      <button type="submit" className="danger-button" disabled={pending}>
        {pending ? "กำลังลบ..." : billCount > 0 ? `ลบงวดพร้อม ${billCount} บิล` : "ลบงวด"}
      </button>
    </form>
  );
}

/** วันจันทร์–ศุกร์ที่ใกล้ที่สุดตั้งแต่วันนี้ (เวลาไทย) */
function nextLaoDrawDate(now: Date): string {
  const date = new Date(now.getTime() + 7 * 3_600_000);
  for (let index = 0; index < 7; index += 1) {
    const value = date.toISOString().slice(0, 10);
    if (isLaoDrawDay(value)) return value;
    date.setUTCDate(date.getUTCDate() + 1);
  }
  return date.toISOString().slice(0, 10);
}

type LaoType = "LAO" | "LAO_SET";
/** สิ่งที่งวดหวยลาวเปิดรับ แยกให้เลือกเฉพาะตอนสร้าง ส่วนที่อื่นเป็นหวยลาวงวดเดียว */
const LAO_SIDES: { value: LaoType; label: string; detail: string }[] = [
  { value: "LAO", label: "เลข 2-3 ตัว", detail: "บน ล่าง หน้า ท้าย และโต๊ด" },
  { value: "LAO_SET", label: "แบบชุด 4 ตัว", detail: "ชุดละ 30 / 60 / 120 บาท ลุ้น 8 รางวัล" },
];

/**
 * สร้างงวดหวยลาว
 *
 * ระบบใส่ค่ามาตรฐานให้ (วันจันทร์–ศุกร์ถัดไป เปิด 10:00 รับถึง 20:30 ออกผล 20:30) แก้ได้ทุกช่อง
 * ปกติเปิดรับทั้งเลข 2-3 ตัวและแบบชุดในงวดเดียว เอาออกฝั่งใดฝั่งหนึ่งได้ ใช้ผลชุดเดียวกัน
 */
export function CreateLaoDrawForm({ createdDates, prizeTypes }: { createdDates: { date: string; lotteryType: string }[]; prizeTypes: CreationPrizeType[] }) {
  const [state, formAction, pending] = useActionState(createLaoDrawAction, INITIAL);
  const formRef = useRef<HTMLFormElement>(null);
  const reviewRef = useRef<HTMLDialogElement>(null);
  const reviewConfirmedRef = useRef(false);
  const [reviewEditing, setReviewEditing] = useState(false);
  const [restrictions, setRestrictions] = useState<RestrictionDraft[]>([]);
  const [sides, setSides] = useState<LaoType[]>(["LAO", "LAO_SET"]);
  const [drawDate, setDrawDate] = useState(() => nextLaoDrawDate(new Date()));
  // null = ใช้เวลามาตรฐานของวันออกผล · ตั้งเองแล้วเปลี่ยนวันออกผลก็ไม่ถูกเขียนทับ
  const [customOpensAt, setOpensAt] = useState<string | null>(null);
  const [customCutoffAt, setCutoffAt] = useState<string | null>(null);
  const [customResultAt, setResultAt] = useState<string | null>(null);
  const defaultAt = (time: string) => drawDate ? `${drawDate}T${time}` : "";
  const opensAt = customOpensAt ?? defaultAt(LAO_DEFAULT_TIMES.opens);
  const cutoffAt = customCutoffAt ?? defaultAt(LAO_DEFAULT_TIMES.cutoff);
  const resultAt = customResultAt ?? defaultAt(LAO_DEFAULT_TIMES.result);
  const isDuplicate = createdDates.some((row) => row.date === drawDate && sides.includes(row.lotteryType as LaoType));
  const weekend = drawDate !== "" && !isLaoDrawDay(drawDate);

  function toggleSide(side: LaoType, enabled: boolean) {
    const next = LAO_SIDES.map((item) => item.value).filter((value) => value === side ? enabled : sides.includes(value));
    if (next.length === 0) return;
    setSides(next);
    const allowedIds = new Set(prizeTypes.filter((item) => next.includes(item.lotteryType as LaoType)).map((item) => item.id));
    setRestrictions((current) => current.filter((row) => allowedIds.has(row.prizeTypeId)));
  }

  const sidePicker = (
    <fieldset className="lao-sides">
      <legend>เปิดรับ</legend>
      {LAO_SIDES.map((side) => {
        const checked = sides.includes(side.value);
        return <label key={side.value} className="lao-companion">
          <input type="checkbox" checked={checked} disabled={checked && sides.length === 1} onChange={(event) => toggleSide(side.value, event.target.checked)} />
          <span>{side.label}</span>
          <small>{side.detail}</small>
        </label>;
      })}
    </fieldset>
  );

  return (
    <form ref={formRef} action={formAction} className="lao-draw-form" onSubmit={(event) => {
      if (!reviewConfirmedRef.current) {
        event.preventDefault();
        setReviewEditing(false);
        reviewRef.current?.showModal();
        return;
      }
      reviewConfirmedRef.current = false;
      if (isDuplicate && !window.confirm("งวดหวยลาวของวันนี้มีอยู่แล้ว ต้องการสร้างซ้ำหรือไม่?")) event.preventDefault();
    }}>
      <input type="hidden" name="drawDate" value={drawDate} />
      <input type="hidden" name="opensAt" value={opensAt} />
      <input type="hidden" name="cutoffAt" value={cutoffAt} />
      <input type="hidden" name="resultAt" value={resultAt} />
      {sides.map((side) => <input key={side} type="hidden" name="lotteryType" value={side} />)}
      <input type="hidden" name="restrictions" value={JSON.stringify(restrictions)} />

      <section className="draw-manual-settings lao-draw-settings" aria-label="ตั้งค่างวดหวยลาว">
        <label htmlFor="laoDrawDate">วันออกผล
          <DatePicker id="laoDrawDate" value={drawDate} onChange={setDrawDate} required />
        </label>
        <label htmlFor="laoResultAt">เวลาออกผล<DateTimePicker id="laoResultAt" value={resultAt} onChange={setResultAt} required /></label>
        <label htmlFor="laoOpensAt">วันเวลาเปิดรับ<DateTimePicker id="laoOpensAt" value={opensAt} onChange={setOpensAt} required /></label>
        <label htmlFor="laoCutoffAt">วันเวลาปิดรับ<DateTimePicker id="laoCutoffAt" value={cutoffAt} onChange={setCutoffAt} required /></label>
      </section>
      <p className="draw-form-note">ค่าเริ่มต้น: ออกผลจันทร์–ศุกร์ 20:30 น. เปิดรับ 10:00 รับถึง 20:30 แก้ได้ทุกช่อง ไม่ผูกกัน</p>
      <DrawTimeNotice opensAt={opensAt} cutoffAt={cutoffAt} resultAt={resultAt} />
      {weekend && <p className="draw-duplicate-warning" role="status"><strong>วันที่เลือกเป็นวันเสาร์หรืออาทิตย์</strong><span>ปกติหวยลาวไม่ออกวันนี้ ตรวจให้แน่ใจก่อนสร้าง</span></p>}
      {isDuplicate && <p className="draw-duplicate-warning" role="status"><strong>กำลังสร้างงวดซ้ำ</strong><span>งวดหวยลาวของวันนี้มีอยู่แล้ว ระบบจะเก็บงวดใหม่เป็นคนละงวด</span></p>}

      {sidePicker}

      {state.error !== null && <p className="error" role="alert">{state.error}</p>}
      {state.message !== null && <p role="status">{state.message}</p>}
      <div className="draw-create-submit">
        <small>กดตรวจสอบเพื่อดูสรุปทั้งหมดและแก้ไขก่อนสร้างจริง</small>
        <button type="submit" disabled={pending || !drawDate || !opensAt || !cutoffAt || !resultAt}>
          {pending ? "กำลังสร้าง..." : "ตรวจสอบก่อนสร้าง"}
        </button>
      </div>

      <dialog ref={reviewRef} className="draw-create-review" aria-labelledby="lao-create-review-title" onClose={() => setReviewEditing(false)}>
        <div className="draw-create-review-body">
          <header><div><p>ตรวจสอบก่อนสร้าง</p><h3 id="lao-create-review-title">สรุปงวดหวยลาว</h3></div><button type="button" aria-label="ปิด" onClick={() => reviewRef.current?.close()}>×</button></header>
          <dl className="draw-create-review-summary">
            <div><dt>ชื่องวด</dt><dd>งวด {drawDate || "ยังไม่ได้กำหนด"}</dd></div>
            <div><dt>ประเภทหวย</dt><dd>หวยลาว</dd></div>
            <div><dt>เปิดรับ</dt><dd>{LAO_SIDES.filter((side) => sides.includes(side.value)).map((side) => side.label).join(" และ ")}</dd></div>
            <div><dt>เวลาเปิดรับ</dt><dd>{displayDateTime(opensAt)}</dd></div>
            <div><dt>เวลาปิดรับ</dt><dd>{displayDateTime(cutoffAt)}</dd></div>
            <div><dt>ออกผล</dt><dd>{displayDateTime(resultAt)}</dd></div>
            <div><dt>เลขอั้น</dt><dd className={restrictions.some((row) => row.kind === "REDUCED_RATE") ? "is-set" : "is-unset"}>{restrictions.filter((row) => row.kind === "REDUCED_RATE").length || "ยังไม่ได้ตั้ง"}</dd></div>
            <div><dt>เลขเต็ม</dt><dd className={restrictions.some((row) => row.kind === "CLOSED") ? "is-set" : "is-unset"}>{restrictions.filter((row) => row.kind === "CLOSED").length || "ยังไม่ได้ตั้ง"}</dd></div>
          </dl>
          <DrawTimeNotice opensAt={opensAt} cutoffAt={cutoffAt} resultAt={resultAt} />
          <RestrictionDraftEditor rows={restrictions} setRows={setRestrictions} prizeTypes={prizeTypes.filter((item) => sides.includes(item.lotteryType as LaoType))} />
          {reviewEditing && <section className="draw-create-review-edit is-lao" aria-label="แก้ไขข้อมูลงวดก่อนสร้าง">
            <label htmlFor="reviewLaoDrawDate">วันออกผล<DatePicker id="reviewLaoDrawDate" value={drawDate} onChange={setDrawDate} required /></label>
            <label htmlFor="reviewLaoResultAt">เวลาออกผล<DateTimePicker id="reviewLaoResultAt" value={resultAt} onChange={setResultAt} required /></label>
            <label htmlFor="reviewLaoOpensAt">วันเวลาเปิดรับ<DateTimePicker id="reviewLaoOpensAt" value={opensAt} onChange={setOpensAt} required /></label>
            <label htmlFor="reviewLaoCutoffAt">วันเวลาปิดรับ<DateTimePicker id="reviewLaoCutoffAt" value={cutoffAt} onChange={setCutoffAt} required /></label>
            {sidePicker}
          </section>}
          <footer>
            <button type="button" className="secondary-button" onClick={() => setReviewEditing((value) => !value)}>{reviewEditing ? "ดูสรุป" : "แก้ไขข้อมูล"}</button>
            <button type="button" className="secondary-button" onClick={() => reviewRef.current?.close()}>ยกเลิก</button>
            <button type="button" onClick={() => { reviewConfirmedRef.current = true; reviewRef.current?.close(); formRef.current?.requestSubmit(); }}>ยืนยันสร้างงวดหวยลาว</button>
          </footer>
        </div>
      </dialog>
    </form>
  );
}

type WizardType = "THAI_GOVERNMENT" | "LAO";

/**
 * สร้างงวดแบบทีละขั้น: กดสร้างงวด → เลือกประเภทหวย → ตั้งวันและเวลา
 */
export function CreateDrawWizard({ thai, laoCreated, prizeTypes }: {
  thai: { automaticDrawDate: string; createdDrawDates: string[] };
  laoCreated: { date: string; lotteryType: string }[];
  prizeTypes: CreationPrizeType[];
}) {
  const [step, setStep] = useState<"idle" | "type" | WizardType>("idle");

  if (step === "idle") {
    return (
      <div className="draw-wizard-start">
        <button type="button" onClick={() => setStep("type")}>＋ สร้างงวดใหม่</button>
        <small>เลือกประเภทหวยก่อน แล้วค่อยตั้งวันและเวลา</small>
      </div>
    );
  }

  if (step === "type") {
    const options: { value: WizardType; title: string; detail: string }[] = [
      { value: "THAI_GOVERNMENT", title: "หวยรัฐบาล", detail: "เลือกวันออกผลได้ทุกวัน ระบบเสนองวดถัดไปและเวลาให้" },
      { value: "LAO", title: "หวยลาว", detail: "ออกผลจันทร์–ศุกร์ 20:30 น. เปิดรับทั้งเลข 2-3 ตัวและแบบชุดในงวดเดียว" },
    ];
    return (
      <div className="draw-wizard">
        <p className="draw-wizard-step"><b>ขั้นที่ 1</b> เลือกประเภทหวยที่จะสร้างงวด</p>
        <div className="draw-wizard-types">
          {options.map((option) => (
            <button key={option.value} type="button" onClick={() => setStep(option.value)}>
              <strong>{option.title}</strong>
              <span>{option.detail}</span>
            </button>
          ))}
        </div>
        <button type="button" className="secondary-button" onClick={() => setStep("idle")}>ยกเลิก</button>
      </div>
    );
  }

  const title = step === "THAI_GOVERNMENT" ? "หวยรัฐบาล" : "หวยลาว";
  return (
    <div className="draw-wizard">
      <div className="draw-wizard-chosen">
        <p className="draw-wizard-step"><b>ขั้นที่ 2</b> ตั้งวันและเวลาของงวด<strong>{title}</strong></p>
        <button type="button" className="secondary-button" onClick={() => setStep("type")}>← เปลี่ยนประเภทหวย</button>
      </div>
      {step === "THAI_GOVERNMENT"
        ? <CreateDrawForm {...thai} prizeTypes={prizeTypes.filter((item) => item.lotteryType === "THAI_GOVERNMENT")} autoPrepare />
        : <CreateLaoDrawForm createdDates={laoCreated} prizeTypes={prizeTypes} />}
    </div>
  );
}
