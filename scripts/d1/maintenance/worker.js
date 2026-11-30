/**
 * หน้าปิดปรับปรุงระหว่างย้ายข้อมูลจาก Postgres ไป D1
 *
 * deploy ทับ worker lottery789 ชั่วคราว (npx wrangler deploy --config scripts/d1/maintenance/wrangler.jsonc)
 * ระหว่างนี้ไม่มีคำขอไหนถึงแอปเดิม จึงไม่มีบิลใหม่เข้าฐานเดิมระหว่างคัดลอก (บิลที่เข้ามาระหว่างนั้นจะหายตอนสลับ)
 * ไม่แตะฐานข้อมูลใด ๆ ทั้งสิ้น ย้อนกลับได้ด้วย npx wrangler rollback --name lottery789
 */
const PAGE = `<!doctype html>
<html lang="th">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="60">
<title>ปิดปรับปรุงชั่วคราว</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
         background: #f4f7f6; color: #10302c; padding: 16px; box-sizing: border-box; }
  main { max-width: 440px; text-align: center; background: #fff; border-radius: 16px; padding: 32px 24px; box-shadow: 0 10px 30px rgb(16 48 44 / 10%); }
  h1 { font-size: 1.4rem; margin: 0 0 12px; }
  p { margin: 0 0 8px; line-height: 1.6; color: #3d5c58; }
  @media (prefers-color-scheme: dark) { body { background: #0e1a19; color: #e6f2f0; } main { background: #16302c; } p { color: #b5ccc8; } }
</style>
</head>
<body>
<main>
  <h1>ระบบกำลังปิดปรับปรุงชั่วคราว</h1>
  <p>กำลังย้ายข้อมูลไปยังระบบใหม่ ข้อมูลทุกบิลถูกเก็บไว้ครบ</p>
  <p>กรุณารอสักครู่ หน้านี้จะลองเปิดใหม่ให้เองทุก 1 นาที</p>
</main>
</body>
</html>`;

export default {
  async fetch(request) {
    const isApi = new URL(request.url).pathname.startsWith("/api/");
    const headers = { "Retry-After": "300", "Cache-Control": "no-store" };
    if (isApi) return Response.json({ status: "maintenance", error: "ระบบปิดปรับปรุงชั่วคราว" }, { status: 503, headers });
    return new Response(PAGE, { status: 503, headers: { ...headers, "Content-Type": "text/html; charset=utf-8" } });
  },
};
