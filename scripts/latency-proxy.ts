import { createServer, connect } from "node:net";

/**
 * พร็อกซี TCP ที่ใส่ค่าหน่วงเครือข่ายให้ Postgres ในเครื่อง
 *
 * ทำไมต้องมี
 *   เครื่องพัฒนาคุยกับ Postgres ผ่าน localhost ซึ่งค่าหน่วงเกือบเป็นศูนย์
 *   แต่ production เดิน Worker ไป Hyperdrive ไป Render ทุกรอบไปกลับมีค่าหน่วง
 *   จริง คิวรีที่ยิงคำสั่งเรียงต่อกันหลายรอบจะช้ากว่าที่วัดได้ในเครื่องมาก
 *   ขณะที่คิวรีที่ยิงคำสั่งเดียวหรือยิงขนานกันจะช้าขึ้นแค่รอบเดียว
 *
 *   เคยลองนับจำนวนคำสั่งและความลึกของลำดับด้วยการแพตช์ pg.Client.prototype.query
 *   แต่ตรวจตัววัดแล้วพบว่ามันไม่อยู่ในเส้นทางจริง (คิวรีที่สั่งหลับ 300 ms วัดได้
 *   0.5 ms) จึงทิ้งวิธีนั้นและมาวัดด้วยเวลาจริงผ่านค่าหน่วงจำลองแทน
 *   ซึ่งตรวจสอบตัวเองได้: คิวรีคำสั่งเดียวต้องช้าขึ้นประมาณหนึ่งรอบพอดี
 *
 * วิธีใช้
 *   npm run benchmark:latency            # ค่าหน่วง 40 ms ต่อรอบไปกลับ
 *   BENCHMARK_LATENCY_MS=80 npm run benchmark:latency
 */

const LISTEN_PORT = Number(process.env.LATENCY_PROXY_PORT ?? 5544);
const TARGET_HOST = process.env.LATENCY_TARGET_HOST ?? "127.0.0.1";
const TARGET_PORT = Number(process.env.LATENCY_TARGET_PORT ?? 5433);
/** ค่าหน่วงหนึ่งรอบไปกลับ แบ่งครึ่งใส่แต่ละทิศ */
const ROUND_TRIP_MS = Number(process.env.BENCHMARK_LATENCY_MS ?? 40);
const ONE_WAY_MS = ROUND_TRIP_MS / 2;

/*
 * เลื่อนเวลาปล่อยแต่ละ chunk ไปข้างหน้าเท่าค่าหน่วงทางเดียว แต่ไม่สะสม
 *
 * รุ่นแรกเขียนเป็นสายโซ่ Promise ที่รอ ONE_WAY_MS ต่อ chunk "หลังจาก" chunk
 * ก่อนหน้าปล่อยเสร็จ ซึ่งผิด เพราะคำตอบที่มีหลายพันแถวถูกส่งมาเป็นหลายสิบ
 * chunk ติดกัน แล้วแต่ละ chunk ไปบวกค่าหน่วงเพิ่มอีกรอบ คิวรีที่คืนข้อมูลมาก
 * จึงดูช้ากว่าความจริงหลายเท่า ตัวเลขที่วัดได้ตอนนั้นจึงสับสนระหว่าง
 * ค่าหน่วง (latency) กับปริมาณข้อมูล (throughput) ซึ่งเป็นสองเรื่องกัน
 *
 * เครือข่ายจริงหน่วงไบต์แรกของแต่ละรอบ ไบต์ที่เหลือไหลตามมาด้วยความเร็วสาย
 * จึงคิดเวลาปล่อยเป็น max(เวลาที่มาถึง + ค่าหน่วง, เวลาปล่อยของ chunk ก่อน)
 * chunk ที่มาถึงพร้อมกันทั้งก้อนจะถูกปล่อยพร้อมกันหลังค่าหน่วงเดียว และยัง
 * เรียงลำดับถูกต้องเสมอ ซึ่งจำเป็นเพราะโปรโตคอล Postgres เป็นสตรีม
 */
function pipeWithDelay(from: NodeJS.ReadableStream, to: NodeJS.WritableStream) {
  let lastRelease = 0;
  let pending = 0;
  let ended = false;

  from.on("data", (chunk: Buffer) => {
    const releaseAt = Math.max(Date.now() + ONE_WAY_MS, lastRelease);
    lastRelease = releaseAt;
    pending += 1;
    setTimeout(() => {
      to.write(chunk);
      pending -= 1;
      if (ended && pending === 0) to.end();
    }, Math.max(0, releaseAt - Date.now()));
  });

  const finish = () => {
    ended = true;
    if (pending === 0) to.end();
  };
  from.on("end", finish);
  from.on("error", finish);
}

const server = createServer((incoming) => {
  const upstream = connect(TARGET_PORT, TARGET_HOST);
  upstream.on("error", () => incoming.destroy());
  incoming.on("error", () => upstream.destroy());
  pipeWithDelay(incoming, upstream);
  pipeWithDelay(upstream, incoming);
});

server.listen(LISTEN_PORT, "127.0.0.1", () => {
  console.log(`พร็อกซีค่าหน่วง: 127.0.0.1:${LISTEN_PORT} -> ${TARGET_HOST}:${TARGET_PORT}`);
  console.log(`ค่าหน่วง ${ROUND_TRIP_MS} ms ต่อรอบไปกลับ (${ONE_WAY_MS} ms ต่อทิศ)`);
  console.log("พร้อมแล้ว · กด Ctrl+C เพื่อหยุด");
});
