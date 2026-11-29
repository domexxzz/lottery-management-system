import { afterEach, beforeEach, describe, expect, test } from "vitest";
import sharp from "sharp";
import { resetStorageConfigForTests } from "@/lib/storage/config";
import { validateAndProcessEvidenceImage } from "./image";

beforeEach(() => {
  process.env.STORAGE_PROVIDER = "minio";
  process.env.STORAGE_ENDPOINT = "http://127.0.0.1:9000";
  process.env.STORAGE_REGION = "us-east-1";
  process.env.STORAGE_BUCKET = "bill-private";
  process.env.STORAGE_ACCESS_KEY = "test";
  process.env.STORAGE_SECRET_KEY = "test-secret";
  process.env.ATTACHMENT_MAX_FILE_SIZE_MB = "5";
  process.env.ATTACHMENT_MAX_IMAGE_PIXELS = "40000000";
  resetStorageConfigForTests();
});

afterEach(() => resetStorageConfigForTests());

const SECRET = "GPS-13.7563-100.5018";

function canvas(width: number, height: number) {
  return sharp({ create: { width, height, channels: 3, background: "#168b98" } });
}

describe("validateAndProcessEvidenceImage", () => {
  test("คงฟอร์แมตเดิมและลบ metadata ส่วนตัวออก", async () => {
    const png = await canvas(300, 200)
      .withMetadata({ exif: { IFD0: { Copyright: SECRET } } })
      .png()
      .toBuffer();

    const result = await validateAndProcessEvidenceImage({ bytes: png, fileName: "proof.png", declaredMimeType: "image/png" });

    /*
     * ไม่แปลงเป็น webp ที่เซิร์ฟเวอร์แล้ว เพราะการแปลงต้องใช้ตัวเข้ารหัสรูป
     * ซึ่ง Cloudflare Workers รันไม่ได้ (sharp เป็น native addon)
     * งานแปลงย้ายไปที่เบราว์เซอร์ ดู client-image.ts
     */
    expect(result.mimeType).toBe("image/png");
    expect(result.extension).toBe("png");
    expect(result.width).toBe(300);
    expect(result.height).toBe(200);
    expect(result.originalChecksum).toMatch(/^[0-9a-f]{64}$/);
    expect(result.body.includes(SECRET)).toBe(false);
    await expect(sharp(result.body).metadata()).resolves.toMatchObject({ format: "png", width: 300 });
  });

  test("รับ webp ที่เบราว์เซอร์ย่อมาแล้วตามเส้นทางปกติ", async () => {
    const webp = await canvas(1200, 800).webp({ quality: 90 }).toBuffer();

    const result = await validateAndProcessEvidenceImage({ bytes: webp, fileName: "proof.webp", declaredMimeType: "image/webp" });

    expect(result.mimeType).toBe("image/webp");
    expect(result.extension).toBe("webp");
  });

  test("checksum คือของไฟล์ที่ผู้ใช้ส่งมา ไม่ใช่ของไฟล์หลังลบ metadata", async () => {
    const jpeg = await canvas(80, 60)
      .withMetadata({ exif: { IFD0: { Copyright: SECRET } } })
      .jpeg()
      .toBuffer();

    const result = await validateAndProcessEvidenceImage({ bytes: jpeg, fileName: "proof.jpg", declaredMimeType: "image/jpeg" });

    const { createHash } = await import("node:crypto");
    expect(result.originalChecksum).toBe(createHash("sha256").update(jpeg).digest("hex"));
    expect(result.body.length).toBeLessThan(jpeg.length);
  });

  test("นามสกุล .jpeg ใช้ได้เท่ากับ .jpg", async () => {
    const jpeg = await canvas(10, 10).jpeg().toBuffer();
    const result = await validateAndProcessEvidenceImage({ bytes: jpeg, fileName: "proof.jpeg", declaredMimeType: "image/jpeg" });
    expect(result.extension).toBe("jpg");
  });

  test("ปฏิเสธไฟล์ปลอมที่เปลี่ยนนามสกุล", async () => {
    await expect(validateAndProcessEvidenceImage({
      bytes: Buffer.from("not-an-image"),
      fileName: "fake.jpg",
      declaredMimeType: "image/jpeg",
    })).rejects.toThrow(/รองรับเฉพาะไฟล์/);
  });

  test("ปฏิเสธ MIME และนามสกุลที่ไม่ตรงกับ magic bytes", async () => {
    const png = await canvas(10, 10).png().toBuffer();
    await expect(validateAndProcessEvidenceImage({ bytes: png, fileName: "wrong.jpg", declaredMimeType: "image/jpeg" })).rejects.toThrow(/นามสกุล/);
  });

  test("ปฏิเสธ MIME ที่ไม่ตรงแม้นามสกุลจะตรง", async () => {
    const png = await canvas(10, 10).png().toBuffer();
    await expect(validateAndProcessEvidenceImage({ bytes: png, fileName: "proof.png", declaredMimeType: "image/webp" })).rejects.toThrow(/MIME Type/);
  });

  test("ปฏิเสธไฟล์ว่าง", async () => {
    await expect(validateAndProcessEvidenceImage({
      bytes: Buffer.alloc(0),
      fileName: "proof.png",
      declaredMimeType: "image/png",
    })).rejects.toThrow(/ว่างเปล่า/);
  });

  /*
   * รูประเบิด: ไฟล์เล็กมากแต่หัวไฟล์ประกาศขนาดมหาศาล ถ้าเผลอ decode ก่อนตรวจ
   * จะจัดสรรหน่วยความจำหลายกิกะไบต์จนกระบวนการตาย
   *
   * ปลอมด้วยการเขียนทับขนาดใน IHDR โดยไม่แก้ CRC เพราะเราต้องปฏิเสธจากหัวไฟล์
   * ก่อนที่จะมีใครตรวจ CRC หรือแตะเนื้อภาพ — ถ้าเทสนี้แดง แปลว่าด่านหายไป
   */
  test("ปฏิเสธรูประเบิดจากหัวไฟล์ ก่อนแตะเนื้อภาพ", async () => {
    const png = await canvas(10, 10).png().toBuffer();
    const bomb = Buffer.from(png);
    bomb.writeUInt32BE(30_000, 16); // width
    bomb.writeUInt32BE(30_000, 20); // height — 900 ล้านพิกเซล

    await expect(validateAndProcessEvidenceImage({
      bytes: bomb,
      fileName: "bomb.png",
      declaredMimeType: "image/png",
    })).rejects.toThrow(/พิกเซลเกินขีดจำกัด/);
  });

  test("ปฏิเสธไฟล์ที่ใหญ่เกินเพดาน", async () => {
    process.env.ATTACHMENT_MAX_FILE_SIZE_MB = "1";
    resetStorageConfigForTests();
    const big = Buffer.alloc(2 * 1024 * 1024, 1);

    await expect(validateAndProcessEvidenceImage({
      bytes: big,
      fileName: "proof.png",
      declaredMimeType: "image/png",
    })).rejects.toThrow(/ไม่เกิน 1 MB/);
  });
});
