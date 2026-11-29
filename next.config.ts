import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // ให้ build ออกมาเป็น standalone server สำหรับใส่ container (ดู Dockerfile)
  output: "standalone",

  /*
   * ปิด image optimizer ของ Next
   *
   * optimizer เรียก sharp ซึ่งเป็น native addon (.node) และ Cloudflare Workers
   * โหลด native addon ไม่ได้ บน production จึงขึ้น
   * "Could not load the sharp module using the linuxnull-x64 runtime"
   * แล้ว fallback ไปส่งไฟล์ดิบอยู่ดี
   *
   * ทั้งโปรเจกต์มี <Image> อยู่ที่เดียว คือไอคอนผู้ช่วยขนาด 48x48 ที่เป็น .webp
   * ขนาดเท่าที่แสดงอยู่แล้ว การ optimize จึงไม่ได้อะไรเลย ปิดทิ้งได้ผลเท่าเดิม
   * แต่หมด warning และหมดการพึ่ง sharp ในเส้นทางนี้
   *
   * ถ้าวันหนึ่งต้องแสดงรูปหลักฐานผ่าน <Image> ให้ใช้ Cloudflare Images loader
   * ไม่ใช่เปิดค่านี้กลับ เพราะ sharp จะไม่กลับมาทำงานบน Workers
   */
  images: { unoptimized: true },

  /*
   * build ด้วย webpack ไม่ใช่ Turbopack — ดู --webpack ใน package.json
   *
   * Turbopack ใช้หน่วยความจำราว 2GB ตอน build ซึ่งเกินที่เครื่อง build
   * ของผู้ให้บริการให้มา มันจะถูก OOM killer ฆ่าระหว่าง static generation
   * แล้วโผล่เป็น TypeError: Cannot read properties of null (reading 'useContext')
   * ที่หน้า /_global-error ซึ่งอ่านแล้วไม่มีทางเดาว่าเป็นเรื่องหน่วยความจำ
   *
   * วัดจริงในคอนเทนเนอร์จำกัดหน่วยความจำ: Turbopack ตายที่ 1GB ผ่านที่ 2GB
   * ส่วน webpack ผ่านตั้งแต่ 768MB
   */

  // จำกัดจำนวน worker ตอน build
  // ค่าเริ่มต้นคือจำนวน CPU ซึ่งบนเครื่องพัฒนาทำให้เปิด worker พร้อมกัน 15 ตัว
  // แต่ละตัวโหลด Prisma client ของตัวเอง จนหน่วยความจำไม่พอและ worker ตาย
  // ด้วย FATAL ERROR: Zone Allocation failed
  experimental: {
    cpus: 4,

    /*
     * ให้ next เตือนเฉพาะการอัปเกรดที่เป็นเรื่องความปลอดภัย
     *
     * ตั้งไว้ตามที่ `next upgrade --agent=security` กำหนด เพื่อให้ CLI รู้ว่า
     * รอบนี้จัดการแล้ว และคราวหน้าจะเตือนก็ต่อเมื่อมี advisory ใหม่เท่านั้น
     * ไม่ใช่ทุกครั้งที่มีเวอร์ชันใหม่ออก
     */
    agentUpgrade: "security",
  },
  async headers() {
    // Security headers ขั้นต้น ส่วนที่เหลืออยู่ใน LOT-16 (P5-3)
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "same-origin" },
        ],
      },
    ];
  },
};

export default nextConfig;
