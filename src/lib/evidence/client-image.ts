import { readImageHeader } from "./image-header";

/**
 * ย่อรูปและแปลงเป็น webp ในเบราว์เซอร์ก่อนอัปโหลด
 *
 * ทำไมต้องย้ายมาทำที่นี่
 *   เดิมเซิร์ฟเวอร์ย่อให้ด้วย sharp แต่ sharp เป็น native addon ซึ่ง
 *   Cloudflare Workers โหลดไม่ได้ ไม่มีทางแก้ด้วยการตั้งค่า
 *
 * ผลพลอยได้ที่ผู้ใช้ได้จริง
 *   รูปจากมือถือมักเป็น jpeg 3–5 MB ย่อแล้วเหลือราว 200–400 KB จึงอัปโหลด
 *   เร็วขึ้นหลายเท่าบนเน็ตมือถือ และไม่ติดเพดาน 5 MB อีก
 *
 * ข้อตกลงสำคัญ: ฟังก์ชันนี้ "ช่วยให้เร็วและเล็ก" ไม่ใช่ด่านความปลอดภัย
 *   ถ้าอะไรพลาดจะคืนไฟล์เดิมไปเฉย ๆ ไม่โยน error ไม่บล็อกการอัปโหลด
 *   เพราะเซิร์ฟเวอร์ตรวจลายเซ็นไฟล์ เพดานพิกเซล และลบ metadata ให้อีกชั้น
 *   อยู่แล้ว การแปลงที่นี่ล้มเหลวจึงต้องไม่ทำให้คนแนบหลักฐานไม่ได้
 */

const MAX_EDGE = 2400;
const WEBP_QUALITY = 0.9;

/*
 * เพดานพิกเซลฝั่งลูกข่าย กัน tab ค้างตอน decode รูประเบิด
 *
 * ค่านี้ต้องไม่น้อยกว่า ATTACHMENT_MAX_IMAGE_PIXELS ของเซิร์ฟเวอร์ (ค่าเริ่มต้น
 * 40 ล้าน) ไม่งั้นเราจะปฏิเสธรูปที่เซิร์ฟเวอร์ยอมรับ ซึ่งผู้ใช้จะงงว่าทำไม
 * บางเครื่องแนบได้บางเครื่องไม่ได้ — ที่นี่เพียงข้ามการย่อ ไม่ได้ปฏิเสธไฟล์
 */
const CLIENT_PIXEL_CEILING = 80_000_000;

const EXTENSION_BY_MIME: Record<string, string> = {
  "image/webp": "webp",
  "image/png": "png",
  "image/jpeg": "jpg",
};

export type PreparedImage = {
  file: File;
  /** true เมื่อย่อหรือแปลงฟอร์แมตสำเร็จ false เมื่อคืนไฟล์เดิม */
  converted: boolean;
};

export async function prepareEvidenceImage(file: File): Promise<PreparedImage> {
  const original: PreparedImage = { file, converted: false };
  if (typeof document === "undefined") return original;

  try {
    const bytes = new Uint8Array(await file.slice(0, 65_536).arrayBuffer());
    const header = readImageHeader(bytes);
    if (!header) return original; // ไม่ใช่รูปที่เรารู้จัก ปล่อยให้เซิร์ฟเวอร์ปฏิเสธและอธิบายเอง
    if (header.width * header.height > CLIENT_PIXEL_CEILING) return original;

    const bitmap = await decode(file);
    if (!bitmap) return original;

    // HTMLImageElement.width สะท้อน layout ไม่ใช่ขนาดจริงของไฟล์ จึงต้องอ่าน natural*
    const sourceWidth = bitmap instanceof HTMLImageElement ? bitmap.naturalWidth : bitmap.width;
    const sourceHeight = bitmap instanceof HTMLImageElement ? bitmap.naturalHeight : bitmap.height;
    if (!sourceWidth || !sourceHeight) return original;

    const scale = Math.min(1, MAX_EDGE / Math.max(sourceWidth, sourceHeight));
    const width = Math.max(1, Math.round(sourceWidth * scale));
    const height = Math.max(1, Math.round(sourceHeight * scale));

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) return original;
    context.drawImage(bitmap, 0, 0, width, height);
    if ("close" in bitmap) bitmap.close();

    const blob = await toBlob(canvas);
    if (!blob) return original;

    /*
     * Safari บางรุ่นไม่ encode webp แล้วคืน png ให้เงียบ ๆ โดยไม่แจ้ง error
     * ต้องเช็ค type ที่ได้จริง ไม่ใช่ type ที่ขอไป เพราะนามสกุลและ MIME
     * ที่ส่งไปต้องตรงกับเนื้อไฟล์ ไม่งั้นเซิร์ฟเวอร์ปฏิเสธด้วยข้อความที่
     * อ่านแล้วเหมือนผู้ใช้ทำผิด
     */
    const extension = EXTENSION_BY_MIME[blob.type];
    if (!extension) return original;

    // ถ้าแปลงแล้วใหญ่กว่าเดิม (เกิดกับ png ภาพลายเส้นหรือรูปที่เล็กอยู่แล้ว) ใช้ของเดิม
    if (blob.size >= file.size && scale === 1) return original;

    return {
      file: new File([blob], renameTo(file.name, extension), { type: blob.type, lastModified: Date.now() }),
      converted: true,
    };
  } catch {
    return original;
  }
}

function renameTo(fileName: string, extension: string): string {
  const base = fileName.replace(/\.[^.]+$/, "") || "evidence";
  return `${base}.${extension}`;
}

async function decode(file: File): Promise<ImageBitmap | HTMLImageElement | null> {
  /*
   * imageOrientation: "from-image" คือตัวที่หมุนรูปแนวตั้งจากมือถือให้ตรง
   * ตาม EXIF ก่อนวาดลง canvas เมื่อ encode ใหม่ EXIF จะหายไปพร้อมกัน
   * จึงต้องหมุนตอนนี้ ไม่งั้นรูปที่เก็บจะตะแคงถาวรและกู้ไม่ได้
   */
  if (typeof createImageBitmap === "function") {
    try {
      return await createImageBitmap(file, { imageOrientation: "from-image" });
    } catch {
      // เบราว์เซอร์เก่าไม่รับ options แล้วโยนทิ้ง ตกไปใช้ <img> ข้างล่าง
    }
  }

  // <img> หมุนตาม EXIF ให้เองอยู่แล้ว เพราะ image-orientation: from-image
  // เป็นค่าเริ่มต้นของ CSS มาตั้งแต่ปี 2020
  return await new Promise<HTMLImageElement | null>((resolve) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      URL.revokeObjectURL(url);
      resolve(image);
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(null);
    };
    image.src = url;
  });
}

function toBlob(canvas: HTMLCanvasElement): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), "image/webp", WEBP_QUALITY);
  });
}
