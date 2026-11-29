import { describe, expect, test } from "vitest";
import sharp from "sharp";
import { readImageHeader } from "./image-header";

/*
 * sharp ใช้เป็นเครื่องมือสร้างไฟล์ตัวอย่างในเทสเท่านั้น ไม่ได้อยู่ในโค้ด production
 * แล้ว (Workers โหลด native addon ไม่ได้) การสร้างไฟล์ด้วยตัวเข้ารหัสจริงสำคัญ
 * กว่าการเขียนไบต์ด้วยมือ เพราะเราต้องอ่านไฟล์ที่กล้องและเบราว์เซอร์สร้างจริงออก
 */
function canvas(width: number, height: number) {
  return sharp({ create: { width, height, channels: 3, background: "#168b98" } });
}

describe("readImageHeader", () => {
  test("อ่าน PNG", async () => {
    const bytes = await canvas(300, 200).png().toBuffer();
    expect(readImageHeader(bytes)).toEqual({ format: "png", width: 300, height: 200 });
  });

  test("อ่าน JPEG baseline", async () => {
    const bytes = await canvas(321, 123).jpeg().toBuffer();
    expect(readImageHeader(bytes)).toEqual({ format: "jpeg", width: 321, height: 123 });
  });

  test("อ่าน JPEG progressive ซึ่งใช้ SOF2 ไม่ใช่ SOF0", async () => {
    const bytes = await canvas(64, 48).jpeg({ progressive: true }).toBuffer();
    expect(readImageHeader(bytes)).toEqual({ format: "jpeg", width: 64, height: 48 });
  });

  test("อ่าน JPEG ที่มี EXIF คั่นอยู่ก่อน SOF", async () => {
    const bytes = await canvas(200, 400).withMetadata({ orientation: 6 }).jpeg().toBuffer();
    expect(readImageHeader(bytes)).toEqual({ format: "jpeg", width: 200, height: 400 });
  });

  test("อ่าน WebP lossy", async () => {
    const bytes = await canvas(300, 200).webp().toBuffer();
    expect(readImageHeader(bytes)).toEqual({ format: "webp", width: 300, height: 200 });
  });

  test("อ่าน WebP lossless ซึ่งเก็บขนาดเป็นค่าลบหนึ่งแบบอัดบิต", async () => {
    const bytes = await canvas(300, 200).webp({ lossless: true }).toBuffer();
    expect(readImageHeader(bytes)).toEqual({ format: "webp", width: 300, height: 200 });
  });

  test("อ่าน WebP ที่มี alpha ซึ่งใช้หัว VP8X", async () => {
    const bytes = await sharp({ create: { width: 128, height: 96, channels: 4, background: { r: 1, g: 2, b: 3, alpha: 0.5 } } })
      .webp()
      .toBuffer();
    expect(readImageHeader(bytes)).toEqual({ format: "webp", width: 128, height: 96 });
  });

  test("คืน null เมื่อไม่ใช่รูป", () => {
    expect(readImageHeader(Buffer.from("not-an-image"))).toBeNull();
  });

  test("คืน null เมื่อไฟล์ถูกตัดกลางทาง ไม่ใช่เดาขนาดหรือโยน error", async () => {
    const bytes = await canvas(300, 200).jpeg().toBuffer();
    expect(readImageHeader(bytes.subarray(0, 4))).toBeNull();
  });

  test("คืน null เมื่อหัว PNG บอกว่าเป็น IHDR แต่ไฟล์สั้นกว่าที่อ้าง", async () => {
    const bytes = await canvas(300, 200).png().toBuffer();
    expect(readImageHeader(bytes.subarray(0, 20))).toBeNull();
  });

  test("อ่านขนาดจาก header ได้โดยไม่ต้องมีเนื้อภาพครบ จึงกันรูประเบิดก่อน decode", async () => {
    const bytes = await canvas(1200, 900).png().toBuffer();
    // 64 KB แรกคือทั้งหมดที่ฝั่งเบราว์เซอร์อ่านก่อนตัดสินใจ
    expect(readImageHeader(bytes.subarray(0, 65_536))).toEqual({ format: "png", width: 1200, height: 900 });
  });
});
