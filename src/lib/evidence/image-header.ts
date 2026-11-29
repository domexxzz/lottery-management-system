/**
 * อ่านขนาดรูปจาก header โดยไม่ decode ทั้งไฟล์
 *
 * เดิมงานนี้เป็นของ sharp แต่ sharp เป็น native addon (.node) ซึ่ง Cloudflare
 * Workers โหลดไม่ได้เลย โค้ดชุดนี้จึงเป็น JS ล้วน รันได้ทั้ง Node และ Workers
 *
 * การอ่านจาก header ปลอดภัยกว่าการ decode ด้วยซ้ำ เพราะด่านกันรูประเบิด
 * (ไฟล์เล็กแต่คลายออกเป็นหลายพันล้านพิกเซลจนกินหน่วยความจำหมดเครื่อง)
 * ได้ตัดสินก่อนที่จะมีการจัดสรรหน่วยความจำสำหรับพิกเซลใด ๆ ขณะที่
 * limitInputPixels ของ sharp ต้องเริ่ม decode ก่อนจึงจะรู้ว่าเกิน
 */

export type ImageFormat = "jpeg" | "png" | "webp";

export type ImageHeader = {
  format: ImageFormat;
  width: number;
  height: number;
};

export function readImageHeader(bytes: Uint8Array): ImageHeader | null {
  if (isJpeg(bytes)) return jpegHeader(bytes);
  if (isPng(bytes)) return pngHeader(bytes);
  if (isWebp(bytes)) return webpHeader(bytes);
  return null;
}

export function isJpeg(bytes: Uint8Array): boolean {
  return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

export function isPng(bytes: Uint8Array): boolean {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length < 8) return false;
  return signature.every((byte, index) => bytes[index] === byte);
}

export function isWebp(bytes: Uint8Array): boolean {
  return bytes.length >= 12
    && ascii(bytes, 0, 4) === "RIFF"
    && ascii(bytes, 8, 4) === "WEBP";
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  let out = "";
  for (let index = offset; index < offset + length && index < bytes.length; index += 1) {
    out += String.fromCharCode(bytes[index]!);
  }
  return out;
}

/*
 * JPEG เก็บขนาดไว้ใน segment SOF ซึ่งอยู่หลัง APPn ทุกตัว จึงต้องเดินข้าม
 * segment ไปเรื่อย ๆ ไม่ใช่อ่านตำแหน่งคงที่
 *
 * SOF มีหลายรหัสเพราะมีหลายโหมดบีบอัด (baseline, progressive, arithmetic,
 * lossless) ต้องรับทุกตัว ไม่ใช่แค่ C0 ไม่งั้นรูปจากมือถือบางรุ่นอ่านไม่ออก
 * ยกเว้น C4 (ตาราง Huffman), C8 (JPG ที่สงวนไว้) และ CC (ตาราง arithmetic)
 * ซึ่งเลขอยู่ในช่วงเดียวกันแต่ไม่ใช่ SOF
 */
function jpegHeader(bytes: Uint8Array): ImageHeader | null {
  let offset = 2;
  while (offset + 3 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      // ไม่ได้อยู่ต้น marker แปลว่าไฟล์เพี้ยน ไม่เดาต่อ
      return null;
    }
    let marker = bytes[offset + 1]!;
    // marker อาจมี 0xff ซ้ำเป็น fill byte คั่นได้ตามสเปก
    let cursor = offset + 1;
    while (marker === 0xff && cursor + 1 < bytes.length) {
      cursor += 1;
      marker = bytes[cursor]!;
    }

    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd9)) {
      offset = cursor + 1;
      continue;
    }
    if (marker === 0xda) return null; // ถึงข้อมูลภาพแล้วแต่ยังไม่พบ SOF

    const length = (bytes[cursor + 1]! << 8) | bytes[cursor + 2]!;
    if (length < 2) return null;

    const isStartOfFrame =
      (marker >= 0xc0 && marker <= 0xcf)
      && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;

    if (isStartOfFrame) {
      // payload: precision(1) height(2) width(2) components(1)
      if (cursor + 7 >= bytes.length) return null;
      const height = (bytes[cursor + 4]! << 8) | bytes[cursor + 5]!;
      const width = (bytes[cursor + 6]! << 8) | bytes[cursor + 7]!;
      if (!width || !height) return null;
      return { format: "jpeg", width, height };
    }

    offset = cursor + 1 + length;
  }
  return null;
}

function pngHeader(bytes: Uint8Array): ImageHeader | null {
  // signature(8) length(4) "IHDR"(4) width(4) height(4)
  if (bytes.length < 24 || ascii(bytes, 12, 4) !== "IHDR") return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  if (!width || !height) return null;
  return { format: "png", width, height };
}

/*
 * WebP มีสามแบบและเก็บขนาดไว้ไม่เหมือนกันเลย
 *   VP8X  ไฟล์ที่มี alpha, animation หรือ metadata — ขนาดอยู่ในหัว chunk นี้
 *   VP8   lossy ปกติ — ขนาดอยู่หลัง sync code 9d 01 2a เป็น 14 บิต
 *   VP8L  lossless — ขนาดเป็น 14 บิตอัดติดกันและเก็บค่า "ลบหนึ่ง"
 * ต้องอ่าน VP8X ก่อนเสมอ เพราะไฟล์ VP8X มี VP8/VP8L ซ้อนอยู่ข้างในด้วย
 * และขนาดของ canvas คือตัวที่ถือเป็นขนาดรูปจริง
 */
function webpHeader(bytes: Uint8Array): ImageHeader | null {
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const fourCC = ascii(bytes, offset, 4);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const size = view.getUint32(offset + 4, true);
    const payload = offset + 8;

    if (fourCC === "VP8X" && payload + 10 <= bytes.length) {
      const width = 1 + (bytes[payload + 4]! | (bytes[payload + 5]! << 8) | (bytes[payload + 6]! << 16));
      const height = 1 + (bytes[payload + 7]! | (bytes[payload + 8]! << 8) | (bytes[payload + 9]! << 16));
      return { format: "webp", width, height };
    }
    if (fourCC === "VP8 " && payload + 10 <= bytes.length) {
      if (bytes[payload + 3] !== 0x9d || bytes[payload + 4] !== 0x01 || bytes[payload + 5] !== 0x2a) return null;
      const width = ((bytes[payload + 7]! << 8) | bytes[payload + 6]!) & 0x3fff;
      const height = ((bytes[payload + 9]! << 8) | bytes[payload + 8]!) & 0x3fff;
      if (!width || !height) return null;
      return { format: "webp", width, height };
    }
    if (fourCC === "VP8L" && payload + 5 <= bytes.length) {
      if (bytes[payload] !== 0x2f) return null;
      const packed = bytes[payload + 1]!
        | (bytes[payload + 2]! << 8)
        | (bytes[payload + 3]! << 16)
        | (bytes[payload + 4]! << 24);
      const width = (packed & 0x3fff) + 1;
      const height = ((packed >>> 14) & 0x3fff) + 1;
      return { format: "webp", width, height };
    }

    // chunk ถูก pad ให้ยาวเป็นเลขคู่เสมอ ถ้าไม่บวกจะหลุด alignment ทั้งไฟล์
    offset = payload + size + (size % 2);
  }
  return null;
}
