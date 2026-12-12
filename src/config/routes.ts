import { Hono } from "hono";
import { etag } from "hono/etag";
import { z } from "zod";
import { Problem } from "../http/problem.ts";

const scaffoldManifest = {
  schemaVersion: 1,
  releaseId: "58a8feb5-467a-4989-b94a-9fb134ed0822",
  publishedAt: "2026-12-12T00:00:00Z",
  datasets: [],
  campaigns: [],
  betaFeatures: [
    { key: "bank-alert-capture", enabled: false },
    { key: "on-device-category-suggestions", enabled: false },
  ],
};

const demoCampaigns = [
  {
    id: "demo-food-30",
    name: "ทดลอง · อาหารลด ฿30",
    terms: "แคมเปญตัวอย่างสำหรับส่วนลดค่าอาหาร",
    benefitRule: { kind: "discount", calculation: "fixed", amountSatang: 3000, minimumSpendSatang: 10000, maximumBenefitSatang: 3000 },
  },
  {
    id: "demo-transit-15",
    name: "ทดลอง · ค่าเดินทางลด 15%",
    terms: "แคมเปญตัวอย่าง ลดทันที 15% ของค่าโดยสาร",
    benefitRule: { kind: "discount", calculation: "percentage", rateBasisPoints: 1500, minimumSpendSatang: 4000, maximumBenefitSatang: 6000 },
  },
  {
    id: "demo-phone-cashback-5",
    name: "ทดลอง · ซื้อโทรศัพท์คืนเงิน 5%",
    terms: "แคมเปญตัวอย่าง คาดว่าจะได้รับเงินคืน 5% ของยอดจ่ายจริงภายหลัง",
    benefitRule: { kind: "cashback", calculation: "percentage", rateBasisPoints: 500, minimumSpendSatang: 500000, maximumBenefitSatang: 50000, monthlyCashbackCapSatang: 100000 },
  },
].map((campaign) => ({
  ...campaign,
  status: "active",
  startsAt: "2026-01-01T00:00:00+07:00",
  endsAt: "2099-12-31T23:59:59+07:00",
}));

export function campaignManifest(enableDemoCampaigns: boolean) {
  return enableDemoCampaigns ? {
    ...scaffoldManifest,
    releaseId: "745fdae5-b4bd-48fd-b778-08e7b2d92ebb",
    campaigns: demoCampaigns,
  } : scaffoldManifest;
}

export function configRoutes(manifest: ReturnType<typeof campaignManifest>) {
  return new Hono().get("/config", etag(), (c) => {
    if (!z.string().trim().min(1).max(64).safeParse(c.req.query("appVersion")).success) {
      throw new Problem(400, "APP_VERSION_REQUIRED", "Provide the client app version in appVersion.");
    }
    return c.json(manifest);
  });
}
