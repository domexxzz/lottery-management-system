/**
 * ลบ metadata ออกจากรูป โดยคงการหมุนภาพไว้
 *
 * ทำไมต้องลบ
 *   รูปจากมือถือพก GPS พิกัดบ้านลูกค้า รุ่นเครื่อง เลขเครื่อง วันเวลาถ่าย
 *   และบางครั้งพกรูปย่อ (thumbnail) ของภาพ "ก่อนแก้" ไว้ด้วย หลักฐานการสั่งซื้อ
 *   ถูกส่งต่อให้คนอื่นดูได้ในระบบ ข้อมูลพวกนี้จึงต้องไม่ติดไปกับไฟล์
 *
 * ทำไมไม่ลบทิ้งทั้งก้อน
 *   JPEG บอกการหมุนภาพไว้ใน EXIF (ช่อง Orientation) ถ้าลบทั้งก้อน รูปที่ถ่าย
 *   แนวตั้งจะกลายเป็นนอนตะแคงบนหน้าจอทันที เพราะไฟล์เก็บพิกเซลเป็นแนวนอน
 *   แล้วพึ่ง EXIF บอกให้โปรแกรมหมุนเอง เราจึงเขียน EXIF ก้อนใหม่ที่มี
 *   Orientation อย่างเดียว ขนาด 34 ไบต์ แทนก้อนเดิมที่มีทุกอย่าง
 *
 * ปกติไฟล์ที่ผ่านหน้าเว็บจะไม่มี metadata อยู่แล้ว เพราะเบราว์เซอร์ encode ใหม่
 * ด่านนี้มีไว้สำหรับไฟล์ที่ยิง API เข้ามาตรง ซึ่งข้ามหน้าเว็บไป
 */

const JPEG_SEGMENTS_TO_DROP = new Set([
  0xe1, // APP1 — EXIF (GPS, รุ่นเครื่อง, thumbnail) และ XMP
  0xe2, // APP2 — ยอมเสีย ICC profile เพื่อไม่ให้ Flashpix/MPF ที่ซ่อนรูปอีกใบหลุดไป
  0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xeb,
  0xec, // APP12 — Ducky
  0xed, // APP13 — IPTC/Photoshop
  0xee, // APP14 — Adobe
  0xef,
  0xfe, // COM — คอมเมนต์อิสระ
]);

/** Orientation = 1 คือ "ไม่ต้องหมุน" ซึ่งเท่ากับไม่มี EXIF จึงไม่ต้องเขียนกลับ */
const NO_ROTATION = 1;

export function stripImageMetadata(bytes: Uint8Array, format: "jpeg" | "png" | "webp"): Uint8Array {
  if (format === "jpeg") return stripJpeg(bytes);
  if (format === "png") return stripPng(bytes);
  return stripWebp(bytes);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  let out = "";
  for (let index = offset; index < offset + length && index < bytes.length; index += 1) {
    out += String.fromCharCode(bytes[index]!);
  }
  return out;
}

/** EXIF ก้อนเล็กสุดที่ถูกต้องตามสเปก มี IFD0 หนึ่งช่องคือ Orientation */
function minimalOrientationExif(orientation: number): Uint8Array {
  const payload = 6 + 8 + 2 + 12 + 4; // "Exif\0\0" + TIFF header + จำนวนช่อง + ช่อง + ตัวชี้ IFD ถัดไป
  const segment = new Uint8Array(4 + payload);
  let at = 0;
  segment[at++] = 0xff;
  segment[at++] = 0xe1;
  segment[at++] = ((payload + 2) >> 8) & 0xff; // ความยาวนับรวมตัวเองสองไบต์
  segment[at++] = (payload + 2) & 0xff;
  segment.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], at); // "Exif\0\0"
  at += 6;
  segment.set([0x4d, 0x4d, 0x00, 0x2a], at); // "MM" = big-endian, เลขวิเศษ 42
  at += 4;
  segment.set([0x00, 0x00, 0x00, 0x08], at); // IFD0 เริ่มที่ไบต์ที่ 8 ของ TIFF header
  at += 4;
  segment.set([0x00, 0x01], at); // มีหนึ่งช่อง
  at += 2;
  segment.set([0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01], at); // tag 0x0112, type SHORT, count 1
  at += 8;
  // ค่าของ SHORT วางชิดซ้ายในช่องสี่ไบต์ ตามสเปก TIFF
  segment.set([0x00, orientation & 0xff, 0x00, 0x00], at);
  at += 4;
  segment.set([0x00, 0x00, 0x00, 0x00], at); // ไม่มี IFD ถัดไป
  return segment;
}

/** อ่านเฉพาะช่อง Orientation จาก EXIF ก้อนเดิม ไม่แตะช่องอื่น */
function readOrientation(exifPayload: Uint8Array): number {
  // exifPayload เริ่มที่ "Exif\0\0"
  if (ascii(exifPayload, 0, 4) !== "Exif") return NO_ROTATION;
  const tiff = exifPayload.subarray(6);
  if (tiff.length < 8) return NO_ROTATION;
  const byteOrder = ascii(tiff, 0, 2);
  if (byteOrder !== "II" && byteOrder !== "MM") return NO_ROTATION;
  const little = byteOrder === "II";
  const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);

  const ifdOffset = view.getUint32(4, little);
  if (ifdOffset + 2 > tiff.length) return NO_ROTATION;
  const count = view.getUint16(ifdOffset, little);

  for (let index = 0; index < count; index += 1) {
    const entry = ifdOffset + 2 + index * 12;
    if (entry + 12 > tiff.length) return NO_ROTATION;
    if (view.getUint16(entry, little) !== 0x0112) continue;
    const value = view.getUint16(entry + 8, little);
    // ค่าที่สเปกรับรู้คือ 1 ถึง 8 นอกช่วงนี้ถือว่าไฟล์เพี้ยน อย่าเขียนกลับ
    return value >= 1 && value <= 8 ? value : NO_ROTATION;
  }
  return NO_ROTATION;
}

function stripJpeg(bytes: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = [bytes.subarray(0, 2)]; // SOI
  let orientation = NO_ROTATION;
  let offset = 2;

  while (offset + 3 < bytes.length) {
    if (bytes[offset] !== 0xff) break;
    let cursor = offset + 1;
    let marker = bytes[cursor]!;
    while (marker === 0xff && cursor + 1 < bytes.length) {
      cursor += 1;
      marker = bytes[cursor]!;
    }

    if (marker === 0xda) {
      // ตั้งแต่ SOS คือข้อมูลภาพ ลอกไปทั้งก้อนโดยไม่แตะ
      parts.push(bytes.subarray(offset));
      offset = bytes.length;
      break;
    }

    const length = (bytes[cursor + 1]! << 8) | bytes[cursor + 2]!;
    if (length < 2) break;
    const segmentEnd = cursor + 1 + length;
    if (segmentEnd > bytes.length) break;

    if (JPEG_SEGMENTS_TO_DROP.has(marker)) {
      if (marker === 0xe1) orientation = pickOrientation(orientation, bytes.subarray(cursor + 3, segmentEnd));
    } else {
      parts.push(bytes.subarray(offset, segmentEnd));
    }
    offset = segmentEnd;
  }

  if (offset < bytes.length) parts.push(bytes.subarray(offset));

  if (orientation !== NO_ROTATION) {
    // EXIF ต้องมาเป็น segment แรกหลัง SOI ตามสเปก จึงแทรกที่ตำแหน่งที่ 1
    parts.splice(1, 0, minimalOrientationExif(orientation));
  }
  return concat(parts);
}

function pickOrientation(current: number, exifPayload: Uint8Array): number {
  if (current !== NO_ROTATION) return current; // APP1 ก้อนแรกชนะ ก้อนหลังคือ XMP หรือของซ้ำ
  return readOrientation(exifPayload);
}

const PNG_CHUNKS_TO_DROP = new Set(["tEXt", "zTXt", "iTXt", "eXIf", "tIME", "dSIG"]);

function stripPng(bytes: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = [bytes.subarray(0, 8)];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;

  while (offset + 8 <= bytes.length) {
    const length = view.getUint32(offset, false);
    const type = ascii(bytes, offset + 4, 4);
    const chunkEnd = offset + 12 + length; // length + type + data + crc
    if (chunkEnd > bytes.length) break;
    // ลอก chunk ทั้งก้อนรวม CRC เดิม จึงไม่ต้องคำนวณ CRC ใหม่และไม่มีทางคำนวณผิด
    if (!PNG_CHUNKS_TO_DROP.has(type)) parts.push(bytes.subarray(offset, chunkEnd));
    offset = chunkEnd;
    if (type === "IEND") break;
  }
  return concat(parts);
}

const WEBP_CHUNKS_TO_DROP = new Set(["EXIF", "XMP "]);

function stripWebp(bytes: Uint8Array): Uint8Array {
  const chunks: Uint8Array[] = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 12;
  let dropped = false;

  while (offset + 8 <= bytes.length) {
    const fourCC = ascii(bytes, offset, 4);
    const size = view.getUint32(offset + 4, true);
    const chunkEnd = offset + 8 + size + (size % 2);
    if (chunkEnd > bytes.length) break;

    if (WEBP_CHUNKS_TO_DROP.has(fourCC)) {
      dropped = true;
    } else if (fourCC === "VP8X") {
      // ต้องปิดธง Exif และ XMP ด้วย ไม่งั้นหัวไฟล์ยังประกาศว่ามี metadata ที่ถูกลบไปแล้ว
      const chunk = bytes.slice(offset, chunkEnd);
      chunk[8] = chunk[8]! & 0xf3;
      chunks.push(chunk);
    } else {
      chunks.push(bytes.subarray(offset, chunkEnd));
    }
    offset = chunkEnd;
  }

  if (!dropped) return bytes;

  const body = concat(chunks);
  const out = new Uint8Array(12 + body.length);
  out.set(bytes.subarray(0, 12));
  out.set(body, 12);
  // ขนาดใน RIFF header นับทุกอย่างหลังช่องขนาดเอง คือ "WEBP" สี่ไบต์บวกตัว chunk
  new DataView(out.buffer).setUint32(4, 4 + body.length, true);
  return out;
}
