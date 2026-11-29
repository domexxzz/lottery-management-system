import { createHash } from "node:crypto";
import { extname } from "node:path";
import { ValidationError } from "@/lib/errors";
import { getStorageConfig } from "@/lib/storage/config";
import { readImageHeader, type ImageFormat } from "./image-header";
import { stripImageMetadata } from "./metadata-strip";

/**
 * ตรวจและทำความสะอาดรูปหลักฐาน — JS ล้วน รันได้ทั้ง Node และ Cloudflare Workers
 *
 * เดิมงานนี้ใช้ sharp ย่อรูปและแปลงเป็น webp ที่เซิร์ฟเวอร์ แต่ sharp เป็น
 * native addon (.node) ซึ่ง Workers โหลดไม่ได้เลย ไม่ใช่เรื่องเวอร์ชันหรือ
 * การตั้งค่า จึงย้ายงาน "ย่อและแปลงฟอร์แมต" ไปทำในเบราว์เซอร์ก่อนส่ง
 * (ดู client-image.ts) และเหลือไว้ที่นี่เฉพาะด่านที่ห้ามพึ่งฝั่งลูกข่าย
 *
 * สิ่งที่ยังรับประกันที่เซิร์ฟเวอร์เสมอ ไม่ว่าไฟล์จะมาจากทางไหน
 *   1. เป็นรูปจริงตามลายเซ็นไฟล์ ไม่ใช่ไฟล์อื่นเปลี่ยนนามสกุล
 *   2. นามสกุลและ MIME ที่แจ้งมาตรงกับเนื้อไฟล์
 *   3. จำนวนพิกเซลไม่เกินเพดาน กันรูประเบิดที่ไฟล์เล็กแต่คลายออกมหาศาล
 *   4. ไม่มี GPS, รุ่นเครื่อง หรือ thumbnail ของภาพก่อนแก้ ติดไปกับไฟล์
 *
 * สิ่งที่ย้ายไปพึ่งเบราว์เซอร์ และยอมรับว่าพึ่งไม่ได้ร้อยเปอร์เซ็นต์
 *   การย่อลง 2400px และแปลงเป็น webp — ใครยิง API ตรงจะได้ไฟล์ใหญ่กว่าและ
 *   เป็นฟอร์แมตเดิม ซึ่งเปลืองที่เก็บแต่ไม่กระทบความถูกต้องหรือความปลอดภัย
 *   เพดานขนาดไฟล์ 5MB ยังคุมเพดานที่แย่ที่สุดไว้อยู่
 */

const MIME_BY_FORMAT = {
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
} as const;

/** นามสกุลที่ใช้ตั้งชื่อ object ใน storage ให้ตรงกับเนื้อไฟล์จริง */
const EXTENSION_BY_FORMAT = {
  jpeg: "jpg",
  png: "png",
  webp: "webp",
} as const;

export type EvidenceMimeType = (typeof MIME_BY_FORMAT)[ImageFormat];

export type ProcessedEvidenceImage = {
  body: Buffer;
  mimeType: EvidenceMimeType;
  /** นามสกุลของเนื้อไฟล์จริง ไม่ใช่ของชื่อไฟล์ที่ผู้ใช้ส่งมา */
  extension: (typeof EXTENSION_BY_FORMAT)[ImageFormat];
  originalChecksum: string;
  width: number;
  height: number;
};

function extensionMatches(fileName: string, format: ImageFormat): boolean {
  const extension = extname(fileName).toLowerCase();
  if (format === "jpeg") return extension === ".jpg" || extension === ".jpeg";
  return extension === `.${format}`;
}

export async function validateAndProcessEvidenceImage(input: {
  bytes: Buffer;
  fileName: string;
  declaredMimeType: string;
}): Promise<ProcessedEvidenceImage> {
  const config = getStorageConfig();
  if (input.bytes.length === 0) throw new ValidationError("ไฟล์รูปว่างเปล่า");
  if (input.bytes.length > config.maxFileSizeBytes) {
    throw new ValidationError(`รูปต้องมีขนาดไม่เกิน ${Math.round(config.maxFileSizeBytes / 1024 / 1024)} MB`);
  }

  /*
   * อ่านขนาดจาก header เลย ไม่ decode
   *
   * ผลพลอยได้คือด่านกันรูประเบิดตัดสินก่อนจัดสรรหน่วยความจำสำหรับพิกเซลใด ๆ
   * ต่างจากเดิมที่ limitInputPixels ของ sharp ต้องเริ่ม decode ก่อนจึงจะรู้
   */
  const header = readImageHeader(input.bytes);
  if (!header) throw new ValidationError("รองรับเฉพาะไฟล์ JPG, JPEG, PNG และ WEBP ที่เป็นรูปจริง");
  if (!extensionMatches(input.fileName, header.format)) {
    throw new ValidationError("นามสกุลไฟล์ไม่ตรงกับเนื้อหาไฟล์จริง");
  }
  if (input.declaredMimeType !== MIME_BY_FORMAT[header.format]) {
    throw new ValidationError("MIME Type ไม่ตรงกับเนื้อหาไฟล์จริง");
  }
  if (header.width * header.height > config.maxImagePixels) {
    throw new ValidationError("รูปมีจำนวนพิกเซลเกินขีดจำกัดความปลอดภัย");
  }

  const cleaned = stripImageMetadata(input.bytes, header.format);

  return {
    body: Buffer.from(cleaned),
    mimeType: MIME_BY_FORMAT[header.format],
    extension: EXTENSION_BY_FORMAT[header.format],
    // checksum ของไฟล์ที่ผู้ใช้ส่งมา ไม่ใช่ของไฟล์หลังลบ metadata
    // เพื่อให้ตรวจย้อนหลังได้ว่าเป็นไฟล์เดียวกับที่ถืออยู่ในมือ
    originalChecksum: createHash("sha256").update(input.bytes).digest("hex"),
    width: header.width,
    height: header.height,
  };
}
