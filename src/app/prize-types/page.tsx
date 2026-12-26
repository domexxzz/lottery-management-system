import Link from "next/link";
import { redirect } from "next/navigation";
import { getActor } from "@/lib/auth/context";
import { orgScope } from "@/lib/auth/context";
import { can } from "@/lib/auth/permissions";
import { prisma } from "@/lib/db";
import { listRestrictions } from "@/lib/draws/restrictions";
import { capLabel, fullNumbersByDraw } from "@/lib/draws/number-cap";
import { compactRate, drawDateLabel, lotteryLabel } from "@/lib/bills/betting";
import { laoSideLabel } from "@/lib/draws/family";
import { groupReportDraws } from "@/lib/reports/draw-groups";
import { listPrizeTypes } from "@/lib/prizeTypes/service";
import { RestrictionManager } from "../draws/[id]/RestrictionManager";
import { PrizeTypeRow } from "./PrizeTypeRow";
import { RulebookDrawPicker } from "./RulebookDrawPicker";
import { buildLaoSetPayoutRows, LAO_SET_PAYOUT_COLUMNS } from "@/lib/lao/set-package-rates";
import "./rulebook.css";
import { moneyDecimal, moneyDecimalOrNull, rateDecimal } from "@/lib/money";

export const dynamic = "force-dynamic";

const MATCH_RULE_LABEL: Record<string, string> = {
  EXACT: "ตรงทุกหลัก",
  PERMUTATION: "โต๊ด",
  CONTAINS_DIGIT: "วิ่ง",
};

export default async function PrizeTypesPage({
  searchParams,
}: {
  searchParams: Promise<{ drawId?: string }>;
}) {
  const actor = await getActor();
  if (!actor) redirect("/login");
  if (actor.mustChangePassword) redirect("/change-password");

  const query = await searchParams;
  const [prizeTypes, openDraws] = await Promise.all([
    listPrizeTypes(actor),
    prisma.draw.findMany({
      where: { ...orgScope(actor), status: "OPEN" },
      orderBy: [{ cutoffAt: "asc" }, { createdAt: "desc" }],
      select: { id: true, name: true, drawDate: true, cutoffAt: true, status: true, numberCap: true, lotteryType: true, laoFamilyId: true },
    }),
  ]);
  const visiblePrizeTypes = prizeTypes.filter((prizeType) => ![10, 11].includes(prizeType.code));
  const canEdit = can(actor.role, "draw.manage");
  const confirmedItems = visiblePrizeTypes.reduce((sum, p) => sum + p._count.billItems, 0);
  // งวดหวยลาวเป็นตัวเลือกเดียว เลขอั้นและเพดานของเลข 2-3 ตัวกับแบบชุดตั้งจากที่เดียวกัน
  const drawChoices = groupReportDraws(openDraws).reverse();
  const selectedDraw = drawChoices.find((draw) => draw.memberIds.includes(query.drawId ?? "")) ?? drawChoices[0];
  const sides = openDraws.filter((draw) => selectedDraw?.memberIds.includes(draw.id)).sort((a, b) => Number(a.lotteryType === "LAO_SET") - Number(b.lotteryType === "LAO_SET"));
  const restrictionRows = (await Promise.all(sides.map((side) => listRestrictions(actor, side.id)))).flat();
  const restrictionPrizeTypes = sides.flatMap((side) => visiblePrizeTypes.filter((prizeType) => prizeType.isActive && prizeType.lotteryType === side.lotteryType).map((prizeType) => ({ ...prizeType, drawId: side.id })));
  const capTexts = sides.map((side) => `เลขละ ${capLabel(moneyDecimalOrNull(side.numberCap))}${side.numberCap ? " บาท" : ""}`);
  const capText = new Set(capTexts).size <= 1 ? capTexts[0] ?? "" : sides.map((side, index) => `${laoSideLabel(side.lotteryType)} ${capTexts[index]}`).join(" · ");
  const lotteryGroups = ([["THAI_GOVERNMENT", "หวยรัฐบาล"], ["LAO", "หวยลาว · เลข 2-3 ตัว"], ["LAO_SET", "หวยลาว · แบบชุด"]] as const)
    .map(([lotteryType, label]) => ({ lotteryType, label, items: visiblePrizeTypes.filter((prizeType) => prizeType.lotteryType === lotteryType) }))
    .filter((group) => group.items.length > 0);
  const fullByDraw = await fullNumbersByDraw(prisma, actor.organizationId, sides);
  const fullNumberRows = sides.flatMap((side) => fullByDraw.get(side.id) ?? []);
  const prizeNameById = new Map(prizeTypes.map((prizeType) => [prizeType.id, prizeType.name]));
  const laoSetRateByCode = new Map(visiblePrizeTypes.filter((prizeType) => prizeType.lotteryType === "LAO_SET").map((prizeType) => [prizeType.code, prizeType.payoutRate]));
  const laoSetPayoutRows = buildLaoSetPayoutRows((code) => Number(rateDecimal(laoSetRateByCode.get(code) ?? null)));

  return (
    <main className="workspace-page rulebook-page">
      <section className="card workspace-card rulebook-hero-card" aria-labelledby="rulebook-heading">
        <p><Link href="/">← หน้าภาพรวม</Link></p>
        <header className="page-hero"><div className="page-hero-copy"><p className="page-eyebrow">Prize Configuration</p><h1 id="rulebook-heading">Rulebook รางวัล</h1><p>จัดการอัตราจ่ายและเลขอั้นจากศูนย์กลางเดียว</p></div><span className="rulebook-count">{visiblePrizeTypes.length}<small>ประเภทรางวัล</small></span></header>
        <nav className="rulebook-jump" aria-label="หัวข้อ Rulebook">
          <a href="#payout-rates"><span>1</span>กำหนดอัตราจ่าย</a>
          <a href="#number-restrictions"><span>2</span>กำหนดเลขอั้น</a>
        </nav>
      </section>

      <section id="payout-rates" className="card workspace-card rulebook-section" aria-labelledby="payout-rates-heading">
        <header className="rulebook-section-heading">
          <span>1</span>
          <div><p className="page-eyebrow">Payout Rules</p><h2 id="payout-rates-heading">กำหนดอัตราจ่าย</h2><p>กำหนดประเภท อัตราจ่าย วิธีตรวจรางวัล และวงเงินต่อรายการ</p></div>
        </header>

        <p className="muted">
          ค่าในหน้านี้คือสิ่งที่ LOT-28 และ LOT-31 ต้องยืนยัน การแก้ที่นี่ไม่ต้อง deploy ใหม่
          และทุกการแก้บันทึกลง Audit Log พร้อมเหตุผล
        </p>

        <p className="notice">
          การแก้อัตราจ่ายไม่กระทบบิลที่ยืนยันไปแล้ว เพราะแต่ละรายการเก็บอัตราจ่าย
          ของตัวเองไว้ตั้งแต่ตอนยืนยัน ขณะนี้มี {confirmedItems} รายการที่ล็อกอัตราไว้แล้ว
        </p>

        {!canEdit && <p className="muted">บทบาทของคุณดูได้อย่างเดียว</p>}

        {lotteryGroups.map((group) => (
        <div key={group.lotteryType} className="rulebook-lottery-group">
        <h3 className="rulebook-lottery-heading">{group.label} <small>{group.lotteryType === "LAO_SET" ? "3 ราคาชุด · 8 รางวัล" : `${group.items.length} ประเภท`}</small></h3>
        {group.lotteryType === "LAO_SET" ? (
          <div className="rulebook-lao-set-wrap">
            <p className="rulebook-lao-set-note">ราคาชุดและยอดจ่ายเป็นค่าคงที่ ใช้ตารางเดียวกับหน้ากติกาและระบบคำนวณรางวัล แก้ไขจาก Rulebook ไม่ได้</p>
            <div className="rulebook-lao-set-scroll">
              <table className="rulebook-lao-set-table">
                <thead><tr><th>ราคาชุด</th>{LAO_SET_PAYOUT_COLUMNS.map((column) => <th key={column.key}>{column.label}</th>)}</tr></thead>
                <tbody>{laoSetPayoutRows.map((item) => (
                  <tr key={item.price}>
                    <th scope="row">{item.price.toLocaleString("th-TH")} บาท</th>
                    {LAO_SET_PAYOUT_COLUMNS.map((column) => <td key={column.key}>{item[column.key].toLocaleString("th-TH")}</td>)}
                  </tr>
                ))}</tbody>
              </table>
            </div>
            <p className="rulebook-lao-set-foot">กรอกเลข 4 หลัก 1 รายการ ระบบตรวจครบทั้ง 8 รางวัล แต่เลือกจ่ายรางวัลที่มีมูลค่าสูงที่สุดเพียง 1 รางวัลต่อรายการและราคาชุด</p>
          </div>
        ) : (
        <div className="rulebook-prize-list">
          {group.items.map((p) =>
              canEdit ? (
                <PrizeTypeRow
                  key={p.id}
                  data={{
                    id: p.id,
                    code: p.code,
                    name: p.name,
                    digits: p.digits,
                    resultDigits: p.resultDigits?.toString() ?? "",
                    matchRule: p.matchRule,
                    payoutRate: compactRate(rateDecimal(p.payoutRate)),
                    maxStakePerItem: p.maxStakePerItem ? compactRate(moneyDecimal(p.maxStakePerItem)) : "",
                    isActive: p.isActive,
                    usedInItems: p._count.billItems,
                  }}
                />
              ) : (
                <article key={p.id} className={`rulebook-prize-readonly ${p.isActive ? "is-active" : "is-inactive"}`}>
                  <span className="rulebook-prize-code">{p.code}</span>
                  <div><strong>{p.name}</strong><small>แทง {p.digits} หลัก · {MATCH_RULE_LABEL[p.matchRule] ?? p.matchRule}</small></div>
                  <p><small>จ่ายบาทละ</small><strong>{rateDecimal(p.payoutRate).toNumber().toLocaleString("th-TH", { maximumFractionDigits: 4 })}</strong></p>
                  <span className={`rulebook-prize-status ${p.isActive ? "is-on" : "is-off"}`}>{p.isActive ? "เปิดใช้งาน" : "ปิดใช้งาน"}</span>
                </article>
              ),
          )}
        </div>
        )}
        </div>
        ))}
      </section>

      <section id="number-restrictions" className="card workspace-card rulebook-section" aria-labelledby="number-restrictions-heading">
        <header className="rulebook-section-heading">
          <span>2</span>
          <div><p className="page-eyebrow">Number Controls</p><h2 id="number-restrictions-heading">กำหนดเลขอั้น</h2><p>เลือกงวด ขอบเขต และใส่เลขที่ต้องการลดอัตราจ่าย</p></div>
        </header>

        {openDraws.length === 0 || !selectedDraw ? (
          <p className="notice">ยังไม่มีงวดที่เปิดรับ จึงยังไม่สามารถกำหนดเลขอั้นได้</p>
        ) : (
          <>
            <RulebookDrawPicker
              value={selectedDraw.id}
              draws={drawChoices.map((draw) => ({
                id: draw.id,
                name: draw.name,
                lotteryType: draw.lotteryType,
                dateLabel: draw.drawDate
                  ? `${draw.lotteryType === "THAI_GOVERNMENT" ? "" : `${lotteryLabel(draw.lotteryType)} · `}${new Intl.DateTimeFormat("th-TH", { dateStyle: "long", timeZone: "Asia/Bangkok" }).format(draw.drawDate)} (${new Intl.DateTimeFormat("th-TH", { day: "2-digit", month: "2-digit", year: "numeric", timeZone: "Asia/Bangkok" }).format(draw.drawDate)})`
                  : `งวด ${drawDateLabel(draw)}`,
                cutoffLabel: new Intl.DateTimeFormat("th-TH", {
                  dateStyle: "medium",
                  timeStyle: "short",
                  timeZone: "Asia/Bangkok",
                }).format(draw.cutoffAt),
              }))}
            />
            <p className="rulebook-draw-note">กำลังตั้งค่าสำหรับ <strong>งวด {drawDateLabel(selectedDraw)}{selectedDraw.category === "LAO_COMBINED" ? " · หวยลาว" : ""}</strong> · ปิดรับ {selectedDraw.cutoffAt.toLocaleString("th-TH", { timeZone: "Asia/Bangkok" })}</p>
            <RestrictionManager
              key={selectedDraw.id}
              editable={canEdit}
              prizeTypes={restrictionPrizeTypes.map((prizeType) => ({
                id: prizeType.id,
                drawId: prizeType.drawId,
                code: prizeType.code,
                name: prizeType.name,
                digits: prizeType.digits,
                payoutRate: compactRate(rateDecimal(prizeType.payoutRate)),
              }))}
              rows={restrictionRows.map((row) => ({
                id: row.id,
                number: row.number,
                kind: row.kind,
                payoutRate: row.payoutRate ? compactRate(rateDecimal(row.payoutRate)) : null,
                prizeTypeName: row.prizeType.name,
                normalRate: compactRate(rateDecimal(row.prizeType.payoutRate)),
              }))}
              numberCaps={sides.map((side) => ({ drawId: side.id, label: sides.length > 1 ? laoSideLabel(side.lotteryType) : null, numberCap: side.numberCap ? String(moneyDecimal(side.numberCap).toNumber()) : "" }))}
              capLabel={capText}
              fullNumbers={fullNumberRows.map((row) => ({
                key: `${row.prizeTypeId}:${row.number}`,
                prizeTypeName: prizeNameById.get(row.prizeTypeId) ?? "-",
                number: row.number,
                used: Number(row.used).toLocaleString("th-TH", { maximumFractionDigits: 2 }),
              }))}
            />
          </>
        )}
      </section>
    </main>
  );
}
