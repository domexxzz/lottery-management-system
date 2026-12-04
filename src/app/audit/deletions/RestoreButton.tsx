"use client";

import { useActionState } from "react";
import { restoreDeletedBillAction, type RestoreState } from "./actions";

const INITIAL: RestoreState = { error: null };

export function RestoreButton({ billId, label }: { billId: string; label: string }) {
  const [state, action, pending] = useActionState(restoreDeletedBillAction, INITIAL);
  return <form action={action} className="deletion-restore" onSubmit={(event) => {
    if (!window.confirm(`ดึงบิล ${label} กลับมาใช้งานและนำยอดกลับเข้าการคำนวณใช่ไหม?`)) event.preventDefault();
  }}>
    <input type="hidden" name="billId" value={billId} />
    <button type="submit" disabled={pending}>{pending ? "กำลังดึงกลับ…" : "ดึงบิลกลับ"}</button>
    {state.error && <small role="alert">{state.error}</small>}
  </form>;
}
