"use client";

import Link from "next/link";

/**
 * หน้าบิลโหลดไม่ขึ้น
 *
 * ผู้ใช้มาถึงหน้านี้ทันทีหลังกดยืนยันบิล ซึ่งบิลบันทึกเสร็จแล้วก่อนเปลี่ยนหน้า ข้อความ error ทั่วไป
 * ทำให้เข้าใจว่าบิลหายและคีย์ซ้ำทั้งใบ (17 ธ.ค. 2569) จึงต้องบอกให้ตรวจในประวัติก่อนเสมอ
 */
export default function BillError({ error, retry }: { error: Error & { digest?: string }; retry: () => void }) {
  return (
    <section className="route-state" aria-labelledby="route-error-title">
      <div className="card">
        <h1 id="route-error-title">เปิดหน้าบิลนี้ไม่สำเร็จ</h1>
        <p role="alert">
          <strong>ถ้าเพิ่งกดยืนยันบิล ไม่ต้องคีย์ใหม่</strong> บิลถูกบันทึกก่อนมาหน้านี้แล้ว ตรวจได้ที่หน้าประวัติรายการ
        </p>
        <button type="button" onClick={retry}>ลองอีกครั้ง</button>{" "}
        <Link href="/bills" prefetch={false}>ไปหน้าประวัติรายการ</Link>
        {error.digest && <p><small>รหัสอ้างอิงสำหรับแจ้งผู้ดูแล: {error.digest}</small></p>}
      </div>
    </section>
  );
}
