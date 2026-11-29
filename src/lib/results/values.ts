export function resultValueCount(prizeCode: number): number {
  return prizeCode === 3 || prizeCode === 4 ? 2 : 1;
}

/**
 * เลขที่ออกทั้งหมดของผลรางวัล
 *
 * คอลัมน์ values เป็น Json (อาร์เรย์ของข้อความ) ตั้งแต่ migration 20261130120000_result_values_json
 * เพื่อให้ schema ของ Postgres กับ D1 เหมือนกัน ชนิดจึงตรวจที่คอมไพเลอร์ไม่ได้ ตรวจที่นี่แทน
 *
 * ค่าที่ผิดรูปต้องโยน ห้ามถอยไปใช้ value: รางวัลที่ออกสองเลข (3 ตัวหน้า/ท้าย) จะเหลือเลขเดียว
 * แล้ว Settlement ไม่จ่ายผู้ถูกเลขที่สองโดยไม่มีใครรู้
 * อาร์เรย์ว่างหรือไม่มีค่า (แถวรุ่นก่อนมีคอลัมน์นี้) ยังใช้ value ตามเดิม
 */
export function storedResultValues(result: { value: string; values?: unknown }): string[] {
  const raw = result.values;
  if (raw === null || raw === undefined) return [result.value];
  if (!Array.isArray(raw) || raw.some((value) => typeof value !== "string")) {
    throw new Error(`ผลรางวัลเก็บเลขผิดรูป ต้องเป็นอาร์เรย์ของข้อความ: ${JSON.stringify(raw)}`);
  }
  const values = (raw as string[]).map((value) => value.trim()).filter(Boolean);
  return values.length > 0 ? values : [result.value];
}

export function displayResultValues(result: { value: string; values?: unknown }): string {
  return storedResultValues(result).join(" · ");
}
