import { describe, expect, test } from "vitest";
import sharp from "sharp";
import { stripImageMetadata } from "./metadata-strip";

/*
 * sharp ใช้สร้างและตรวจไฟล์ตัวอย่างในเทสเท่านั้น ไม่ได้อยู่ในโค้ด production
 *
 * เทสชุดนี้ต้องยืนยันสองอย่างที่ขัดกันเอง
 *   1. ข้อมูลส่วนตัวต้องหายไปจริง — ตรวจด้วยการหาสตริงในไบต์ ไม่ใช่เชื่อ parser
 *   2. ไฟล์ต้องยังเปิดได้และพิกเซลต้องไม่เปลี่ยน — ตรวจด้วยการ decode จริง
 * ถ้าตรวจแต่ข้อแรก โค้ดที่ลบมั่วจนไฟล์เสียก็ผ่าน
 */
const SECRET = "GPS-13.7563-100.5018";

function canvas(width: number, height: number) {
  return sharp({ create: { width, height, channels: 3, background: "#168b98" } });
}

function contains(bytes: Uint8Array, text: string): boolean {
  return Buffer.from(bytes).includes(text);
}

describe("stripImageMetadata — JPEG", () => {
  test("ลบ EXIF ส่วนตัวแต่คงการหมุนภาพไว้", async () => {
    const original = await canvas(200, 400)
      .withMetadata({ orientation: 6, exif: { IFD0: { Copyright: SECRET } } })
      .jpeg()
      .toBuffer();
    expect(contains(original, SECRET)).toBe(true);

    const cleaned = stripImageMetadata(original, "jpeg");

    expect(contains(cleaned, SECRET)).toBe(false);
    const metadata = await sharp(Buffer.from(cleaned)).metadata();
    // orientation ต้องรอด ไม่งั้นรูปแนวตั้งจากมือถือจะตะแคงถาวรบนหน้าจอ
    expect(metadata.orientation).toBe(6);
    expect(metadata.width).toBe(200);
    expect(metadata.height).toBe(400);
  });

  test("ไม่แทรก EXIF กลับเมื่อรูปไม่ต้องหมุน", async () => {
    const original = await canvas(120, 80)
      .withMetadata({ orientation: 1, exif: { IFD0: { Copyright: SECRET } } })
      .jpeg()
      .toBuffer();

    const cleaned = stripImageMetadata(original, "jpeg");

    expect(contains(cleaned, "Exif")).toBe(false);
    const metadata = await sharp(Buffer.from(cleaned)).metadata();
    expect(metadata.exif).toBeUndefined();
    expect(metadata.width).toBe(120);
  });

  test("พิกเซลไม่เปลี่ยนเลย เพราะไม่ได้ encode ใหม่", async () => {
    const original = await canvas(64, 64)
      .withMetadata({ exif: { IFD0: { Copyright: SECRET } } })
      .jpeg()
      .toBuffer();

    const cleaned = stripImageMetadata(original, "jpeg");

    const before = await sharp(original).raw().toBuffer();
    const after = await sharp(Buffer.from(cleaned)).raw().toBuffer();
    expect(Buffer.from(after).equals(before)).toBe(true);
  });

  test("เล็กลงจริงและไม่โยน error กับไฟล์ที่ไม่มี metadata อยู่แล้ว", async () => {
    const original = await canvas(64, 64).jpeg().toBuffer();
    const cleaned = stripImageMetadata(original, "jpeg");
    expect(cleaned.length).toBeLessThanOrEqual(original.length);
    await expect(sharp(Buffer.from(cleaned)).metadata()).resolves.toMatchObject({ format: "jpeg" });
  });

  test("ไฟล์ที่ถูกตัดกลางทางไม่ทำให้ฟังก์ชันพัง", async () => {
    const original = await canvas(64, 64).jpeg().toBuffer();
    expect(() => stripImageMetadata(original.subarray(0, 30), "jpeg")).not.toThrow();
  });
});

describe("stripImageMetadata — PNG", () => {
  test("ลบ chunk ข้อความทิ้งแต่ไฟล์ยังเปิดได้", async () => {
    const original = await canvas(150, 90)
      .withMetadata({ exif: { IFD0: { Copyright: SECRET } } })
      .png()
      .toBuffer();

    const cleaned = stripImageMetadata(original, "png");

    expect(contains(cleaned, SECRET)).toBe(false);
    const metadata = await sharp(Buffer.from(cleaned)).metadata();
    expect(metadata.format).toBe("png");
    expect(metadata.width).toBe(150);
    expect(metadata.height).toBe(90);
  });

  test("พิกเซลไม่เปลี่ยน เพราะ chunk ภาพถูกลอกทั้งก้อนรวม CRC เดิม", async () => {
    const original = await canvas(40, 40).png().toBuffer();
    const cleaned = stripImageMetadata(original, "png");
    const before = await sharp(original).raw().toBuffer();
    const after = await sharp(Buffer.from(cleaned)).raw().toBuffer();
    expect(Buffer.from(after).equals(before)).toBe(true);
  });
});

describe("stripImageMetadata — WebP", () => {
  test("ลบ chunk EXIF และปิดธงในหัว VP8X ให้ตรงกัน", async () => {
    const original = await canvas(128, 96)
      .withMetadata({ exif: { IFD0: { Copyright: SECRET } } })
      .webp()
      .toBuffer();
    expect(contains(original, SECRET)).toBe(true);

    const cleaned = stripImageMetadata(original, "webp");

    expect(contains(cleaned, SECRET)).toBe(false);
    // ถ้าเขียนขนาด RIFF หรือธง VP8X ผิด sharp จะอ่านไม่ออกตรงนี้
    const metadata = await sharp(Buffer.from(cleaned)).metadata();
    expect(metadata.format).toBe("webp");
    expect(metadata.width).toBe(128);
    expect(metadata.height).toBe(96);
    expect(metadata.exif).toBeUndefined();
  });

  test("คืนไบต์เดิมเมื่อไม่มีอะไรต้องลบ", async () => {
    const original = await canvas(32, 32).webp().toBuffer();
    const cleaned = stripImageMetadata(original, "webp");
    expect(Buffer.from(cleaned).equals(original)).toBe(true);
  });
});
