"use client";

import { useActionState, useState } from "react";
import { DatePicker } from "@/components/calendar";
import {
  createUserAction,
  clearUserPromotionAction,
  deleteUserAction,
  setUserPasswordAction,
  setUserStatusAction,
  updateUserAction,
  type UserActionState,
} from "./actions";

const INITIAL: UserActionState = { error: null, ok: false };

/** ชื่อผู้ใช้และรหัสผ่านที่เพิ่งตั้ง พร้อมปุ่มคัดลอกไปส่งให้เจ้าของบัญชี */
function CredentialsCard({ login, password }: { login: string; password: string }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(`ชื่อผู้ใช้: ${login}\nรหัสผ่าน: ${password}`);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  }
  return <div className="user-credentials" role="status">
    <div><span>ชื่อผู้ใช้</span><strong>{login}</strong></div>
    <div><span>รหัสผ่าน</span><strong>{password}</strong></div>
    <button type="button" onClick={copy}>{copied ? "คัดลอกแล้ว ✓" : "คัดลอก"}</button>
    <small>ระบบไม่เก็บรหัสผ่านไว้ให้ดูภายหลัง คัดลอกส่งให้เจ้าของบัญชีตอนนี้ ถ้าลืมให้ตั้งใหม่ได้ทุกเมื่อ</small>
  </div>;
}

export function CreateUserForm({ nextAgentLogin }: { nextAgentLogin: string }) {
  const [role, setRole] = useState<"ADMIN" | "AGENT">("AGENT");
  const [state, action, pending] = useActionState(createUserAction, INITIAL);
  const isAgent = role === "AGENT";
  return <form action={action} className="user-create-form">
    <label>บทบาท<select name="role" value={role} onChange={(event) => setRole(event.target.value as "ADMIN" | "AGENT")}><option value="AGENT">Agent — ขายและดูบิลของตนเอง</option><option value="ADMIN">Admin — ตรวจหลักฐานและจัดการงวด</option></select></label>
    {isAgent ? (
      <div className="user-auto-identity">
        <div><span>ชื่อผู้ใช้</span><strong>{nextAgentLogin}</strong></div>
        <div><span>รหัส Agent</span><strong>{nextAgentLogin}</strong></div>
        <small>ระบบตั้งให้อัตโนมัติ เรียงต่อกันไป A1, A2, A3 …</small>
      </div>
    ) : (
      <label>ชื่อผู้ใช้<input name="login" required maxLength={64} autoComplete="off" placeholder="เช่น admin2" /><small className="user-field-hint">ภาษาอังกฤษตัวเล็ก ตัวเลข จุด หรือขีด อย่างน้อย 3 ตัว</small></label>
    )}
    <label>ชื่อที่แสดง<input name="displayName" required maxLength={120} placeholder={isAgent ? "เช่น ตัวแทน โคราช, พี่เบส" : "เช่น แอดมินบัญชี"} /><small className="user-field-hint">ชื่อนี้จะแสดงในบิล รายงาน และรายชื่อ Agent</small></label>
    <label>รหัสผ่าน<input name="password" type="text" required maxLength={256} autoComplete="off" spellCheck={false} placeholder="ตั้งได้ตามต้องการ" /><small className="user-field-hint">ไม่มีข้อกำหนด ตั้งอะไรก็ได้ เจ้าของบัญชีใช้รหัสนี้เข้าได้เลย</small></label>
    {isAgent && <fieldset className="agent-account-fields"><legend>ข้อมูล Agent</legend><label>ค่าคอมหวยรัฐบาล (%)<input name="commissionRate" inputMode="decimal" value="30" readOnly aria-describedby="agent-thai-commission-help" /><small id="agent-thai-commission-help">ค่าเริ่มต้น 30% ของยอดเดิมพันหวยรัฐบาล</small></label><label>ค่าคอมหวยลาวและหวยลาวชุด (%)<input name="laoCommissionRate" inputMode="decimal" value="28" readOnly aria-describedby="agent-lao-commission-help" /><small id="agent-lao-commission-help">ค่าเริ่มต้น 28% ใช้ร่วมกันทั้งหวยลาวและหวยลาวชุด</small></label><label>วงเงินรวมต่องวด<input name="creditLimit" inputMode="decimal" placeholder="เว้นว่าง = ไม่จำกัด" /></label><label>วงเงินต่อเลข<input name="perNumberLimit" inputMode="decimal" placeholder="เว้นว่าง = ไม่จำกัด" /></label></fieldset>}
    {state.error && <p className="error" role="alert">{state.error}</p>}
    {state.ok && state.message && <p className="success" role="status">{state.message}</p>}
    {state.ok && state.credentials && <CredentialsCard login={state.credentials.login} password={state.credentials.password} />}
    <button type="submit" disabled={pending}>{pending ? "กำลังสร้างบัญชี..." : `สร้างบัญชี ${isAgent ? "Agent" : "Admin"}`}</button>
  </form>;
}

export type EditableUser = {
  id: string;
  login: string;
  displayName: string;
  role: "ADMIN" | "AGENT";
  status: "ACTIVE" | "SUSPENDED";
  agent: null | {
    code: string;
    name: string;
    commissionRate: string;
    laoCommissionRate: string;
    commissionPromotionStartsOn: string;
    commissionPromotionEndsOn: string;
    commissionPromotionThaiMinGross: string;
    commissionPromotionLaoMinGross: string;
    commissionPromotionThaiRate: string;
    commissionPromotionLaoRate: string;
    creditLimit: string;
    perNumberLimit: string;
  };
};

/** ฟอร์มแก้ไขเต็มหน้า Username เป็นข้อมูลอ้างอิงและไม่มี field ที่ service รับไปแก้ */
export function EditUserForm({ user }: { user: EditableUser }) {
  const [role, setRole] = useState<"ADMIN" | "AGENT">(user.role);
  const [state, action, pending] = useActionState(updateUserAction, INITIAL);
  const isAgent = role === "AGENT";

  return <form action={action} className="user-edit-form">
    <input type="hidden" name="userId" value={user.id} />
    <section className="user-edit-section">
      <header><span>1</span><div><h2>ข้อมูลบัญชี</h2><p>Username ใช้อ้างอิงประวัติและไม่สามารถแก้ไขได้</p></div></header>
      <div className="user-edit-grid">
        <label>Username<input value={user.login} readOnly aria-readonly="true" className="user-readonly-input" /><small>ล็อกถาวรเพื่อให้บิลและ Audit อ้างอิงบัญชีเดิมได้ถูกต้อง</small></label>
        <label>ชื่อที่แสดง<input name="displayName" defaultValue={user.displayName} required maxLength={120} /><small>ชื่อที่เห็นในเมนู บิล และรายงาน</small></label>
        <label>บทบาท<select name="role" value={role} onChange={(event) => setRole(event.target.value as "ADMIN" | "AGENT")}><option value="AGENT">Agent — ขายและดูข้อมูลของตนเอง</option><option value="ADMIN">Admin — จัดการงานประจำวัน</option></select></label>
        <label>สถานะ<select name="status" defaultValue={user.status}><option value="ACTIVE">ใช้งาน</option><option value="SUSPENDED">ระงับสิทธิ์</option></select><small>ระงับแล้วบัญชีจะเข้าสู่ระบบไม่ได้</small></label>
      </div>
    </section>

    {isAgent && <section className="user-edit-section">
      <header><span>2</span><div><h2>ข้อมูล Agent</h2><p>ใช้คำนวณค่าคอมและควบคุมวงเงินรับบิล</p></div></header>
      <div className="user-edit-grid user-edit-agent-grid">
        <label>รหัส Agent<input name="agentCode" defaultValue={user.agent?.code ?? ""} maxLength={32} placeholder="เว้นว่างให้ระบบสร้างอัตโนมัติ" /><small>ใช้ A-Z, 0-9, จุด ขีดกลาง หรือขีดล่าง</small></label>
        <label>ชื่อ Agent<input name="agentName" defaultValue={user.agent?.name ?? user.displayName} maxLength={120} required /></label>
        <label>ค่าคอมหวยรัฐบาล (%)<input name="commissionRate" type="number" min="0" max="100" step="0.0001" defaultValue={user.agent?.commissionRate ?? "30"} required /><small>ใช้เฉพาะยอดขายหวยรัฐบาล</small></label>
        <label>ค่าคอมหวยลาวและหวยลาวชุด (%)<input name="laoCommissionRate" type="number" min="0" max="100" step="0.0001" defaultValue={user.agent?.laoCommissionRate ?? "28"} required /><small>ใช้ร่วมกันทั้งหวยลาวปกติและหวยลาวชุด</small></label>
        <label>วงเงินรวมต่องวด<input name="creditLimit" type="number" min="0.01" step="0.01" defaultValue={user.agent?.creditLimit ?? ""} placeholder="ไม่จำกัด" /><small>เว้นว่าง = ไม่จำกัด</small></label>
        <label>วงเงินต่อเลข<input name="perNumberLimit" type="number" min="0.01" step="0.01" defaultValue={user.agent?.perNumberLimit ?? ""} placeholder="ไม่จำกัด" /><small>เว้นว่าง = ไม่จำกัด</small></label>
      </div>
    </section>}

    {isAgent && <section className="user-edit-section user-promotion-section">
      <header><span>3</span><div><h2>โปรโมชั่นค่าคอม</h2><p>ตั้งช่วงเวลาและยอดขายขั้นต่ำสะสมแยกหวยรัฐบาลกับหวยลาว หากยอดรวมในช่วงนั้นไม่ถึงเกณฑ์ ระบบใช้ค่าคอมปกติด้านบน</p></div></header>
      <div className="user-promotion-note">
        <strong>วิธีคิด</strong>
        <span>รวมยอดขายของ Agent ตลอดช่วงโปรโมชั่น โดยไม่รวมยอดไทยกับลาวเข้าด้วยกัน · หวยลาวและหวยลาวชุดรวมเป็น Lao Family เดียวกัน · เมื่อยอดสะสมถึงเกณฑ์ ระบบปรับค่าคอมของทุกงวดในช่วงนั้นให้ทันที</span>
      </div>
      <div className="user-edit-grid user-promotion-grid">
        <div className="user-calendar-field"><label htmlFor="commission-promotion-start">วันเริ่มโปรโมชั่น</label><DatePicker id="commission-promotion-start" name="commissionPromotionStartsOn" defaultValue={user.agent?.commissionPromotionStartsOn ?? ""} placeholder="เลือกวันเริ่มโปรโมชั่น" ariaLabel="เลือกวันเริ่มโปรโมชั่น" /><small>นับรวมวันเริ่มต้น โดยดูจากวันออกรางวัลของงวด</small></div>
        <div className="user-calendar-field"><label htmlFor="commission-promotion-end">วันสิ้นสุดโปรโมชั่น</label><DatePicker id="commission-promotion-end" name="commissionPromotionEndsOn" defaultValue={user.agent?.commissionPromotionEndsOn ?? ""} placeholder="เลือกวันสิ้นสุดโปรโมชั่น" ariaLabel="เลือกวันสิ้นสุดโปรโมชั่น" /><small>นับรวมวันสิ้นสุด</small></div>
        <label>ยอดขายขั้นต่ำหวยรัฐบาลในช่วงโปรฯ (บาท)<input name="commissionPromotionThaiMinGross" type="number" min="0.01" step="0.01" defaultValue={user.agent?.commissionPromotionThaiMinGross ?? ""} placeholder="เช่น 20000" /><small>รวมยอดหวยรัฐบาลทุกงวดภายในช่วงโปรโมชั่น</small></label>
        <label>ค่าคอมโปรโมชั่นหวยรัฐบาล (%)<input name="commissionPromotionThaiRate" type="number" min="0" max="100" step="0.0001" defaultValue={user.agent?.commissionPromotionThaiRate ?? ""} placeholder="เช่น 32" /><small>ใช้เมื่อยอดหวยรัฐบาลถึงเกณฑ์</small></label>
        <label>ยอดขายขั้นต่ำหวยลาว Family ในช่วงโปรฯ (บาท)<input name="commissionPromotionLaoMinGross" type="number" min="0.01" step="0.01" defaultValue={user.agent?.commissionPromotionLaoMinGross ?? ""} placeholder="เช่น 15000" /><small>รวมยอดหวยลาวและหวยลาวชุดทุกงวดในช่วงโปรโมชั่น</small></label>
        <label>ค่าคอมโปรโมชั่นหวยลาว Family (%)<input name="commissionPromotionLaoRate" type="number" min="0" max="100" step="0.0001" defaultValue={user.agent?.commissionPromotionLaoRate ?? ""} placeholder="เช่น 30" /><small>ใช้อัตราเดียวกันกับหวยลาวและหวยลาวชุด</small></label>
      </div>
      <p className="user-promotion-clear">ตั้งเฉพาะประเภทที่ต้องการได้ โดยกรอกยอดขั้นต่ำและค่าคอมเป็นคู่ · ต้องการปิดโปรโมชั่นทั้งหมด ให้ล้างทั้ง 6 ช่องแล้วบันทึก</p>
      {(user.agent?.commissionPromotionStartsOn || user.agent?.commissionPromotionEndsOn) && (
        <button
          type="submit"
          formAction={clearUserPromotionAction}
          formNoValidate
          className="user-promotion-delete"
          disabled={pending}
          onClick={(event) => { if (!window.confirm("ลบโปรโมชั่นของ Agent คนนี้และกลับไปใช้ค่าคอมปกติใช่ไหม?")) event.preventDefault(); }}
        >ลบโปรโมชั่น</button>
      )}
    </section>}

    <section className="user-edit-section">
      <header><span>{isAgent ? "4" : "2"}</span><div><h2>ความปลอดภัย</h2><p>เว้นรหัสผ่านว่างไว้หากไม่ต้องการเปลี่ยน</p></div></header>
      <div className="user-edit-grid">
        <label>รหัสผ่านใหม่<input name="password" type="text" maxLength={256} autoComplete="off" spellCheck={false} placeholder="ไม่เปลี่ยนรหัสผ่าน" /><small>ถ้ากรอก ระบบจะออกจากระบบบัญชีนี้ทุกอุปกรณ์</small></label>
      </div>
    </section>

    {state.error && <p className="error user-edit-message" role="alert">{state.error}</p>}
    {state.ok && state.message && <p className="success user-edit-message" role="status">{state.message}</p>}
    {state.ok && state.credentials && <CredentialsCard login={state.credentials.login} password={state.credentials.password} />}
    <div className="user-edit-actions"><a href="/users">ยกเลิก</a><button type="submit" disabled={pending}>{pending ? "กำลังบันทึก..." : "บันทึกการแก้ไข"}</button></div>
  </form>;
}

/** คำแนะนำสำหรับ Owner อ่านก่อนสร้างหรือจัดการบัญชี */
export function AccountGuide() {
  return <details className="user-guide" open>
    <summary>วิธีใช้งาน</summary>
    <ol>
      <li><b>ชื่อผู้ใช้และรหัส Agent</b> ระบบตั้งให้อัตโนมัติเรียงกัน A1, A2, A3 … ไม่ต้องคิดเอง เข้าสู่ระบบจะพิมพ์ A1 หรือ a1 ก็ได้</li>
      <li><b>ชื่อที่แสดง</b> ตั้งเป็นชื่อที่เรียกกันจริง เช่น &ldquo;ตัวแทน โคราช&rdquo; หรือ &ldquo;พี่เบส&rdquo; ชื่อนี้จะขึ้นในบิลและรายงาน</li>
      <li><b>รหัสผ่าน</b> ตั้งอะไรก็ได้ ไม่มีข้อกำหนด เจ้าของบัญชีเข้าใช้ได้ทันทีโดยไม่ต้องเปลี่ยนรหัส</li>
      <li><b>ดูรหัสผ่าน</b> จะเห็นทันทีหลังสร้างหรือหลังตั้งใหม่ พร้อมปุ่มคัดลอก ระบบไม่เก็บรหัสผ่านไว้ให้เปิดดูภายหลัง เพื่อความปลอดภัยถ้าข้อมูลรั่ว</li>
      <li><b>ลืมรหัสผ่าน</b> กด &ldquo;ตั้งรหัสผ่านใหม่&rdquo; ที่แถวของบัญชีนั้น ตั้งแล้วบัญชีนั้นจะถูกออกจากระบบทุกเครื่องและต้องใช้รหัสใหม่</li>
      <li><b>ระงับสิทธิ์</b> ปิดการเข้าใช้ชั่วคราว เปิดกลับได้ภายหลัง</li>
      <li><b>ลบบัญชี</b> บัญชีที่ยังไม่เคยใช้งานจะถูกลบทิ้ง ส่วนบัญชีที่มีบิลแล้วจะถูกซ่อนและเข้าใช้ไม่ได้ แต่บิลและรายงานเดิมยังอยู่ครบ และเลข A ของบัญชีนั้นจะไม่ถูกนำกลับมาใช้</li>
    </ol>
  </details>;
}

export function UserPasswordForm({ userId, name }: { userId: string; name: string }) {
  const [state, action, pending] = useActionState(setUserPasswordAction, INITIAL);
  return <details className="user-row-editor">
    <summary>ตั้งรหัสผ่านใหม่</summary>
    <form action={action}>
      <input type="hidden" name="userId" value={userId} />
      <label>รหัสผ่านใหม่ของ {name}<input name="password" type="text" required maxLength={256} autoComplete="off" spellCheck={false} placeholder="ตั้งได้ตามต้องการ" /></label>
      {state.error && <small className="error" role="alert">{state.error}</small>}
      {state.ok && state.credentials && <CredentialsCard login={state.credentials.login} password={state.credentials.password} />}
      <button type="submit" disabled={pending}>{pending ? "กำลังบันทึก..." : "บันทึกรหัสผ่าน"}</button>
    </form>
  </details>;
}

export function UserDeleteForm({ userId, name }: { userId: string; name: string }) {
  const [state, action, pending] = useActionState(deleteUserAction, INITIAL);
  return <details className="user-row-editor is-danger">
    <summary>ลบบัญชี</summary>
    <form action={action}>
      <input type="hidden" name="userId" value={userId} />
      <p>ลบบัญชี <b>{name}</b>? บัญชีจะเข้าใช้ไม่ได้อีก ถ้ามีบิลแล้วระบบจะเก็บประวัติบิลและรายงานไว้</p>
      {state.error && <small className="error" role="alert">{state.error}</small>}
      <button type="submit" className="danger" disabled={pending}>{pending ? "กำลังลบ..." : "ยืนยันลบบัญชี"}</button>
    </form>
  </details>;
}

export function UserStatusForm({ userId, currentStatus }: { userId: string; currentStatus: string }) {
  const [state, action, pending] = useActionState(setUserStatusAction, INITIAL);
  const nextStatus = currentStatus === "ACTIVE" ? "SUSPENDED" : "ACTIVE";
  const label = nextStatus === "SUSPENDED" ? "ระงับสิทธิ์" : "เปิดใช้งาน";
  return <form action={action} className="user-status-form">
    <input type="hidden" name="userId" value={userId} /><input type="hidden" name="status" value={nextStatus} />
    <input name="reason" required maxLength={200} placeholder={`เหตุผลที่${label}`} aria-label={`เหตุผลที่${label}`} />
    {state.error && <small className="error" role="alert">{state.error}</small>}
    <button type="submit" className={nextStatus === "SUSPENDED" ? "danger" : "secondary"} disabled={pending}>{pending ? "กำลังบันทึก..." : label}</button>
  </form>;
}
