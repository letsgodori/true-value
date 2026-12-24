const fs = require("fs");
const path = require("path");

// 발표 중 동일 건물 재클릭 시 즉각 응답을 위한 메모리 캐시
const responseCache = new Map();

function loadData() {
  const filePath = path.join(process.cwd(), "data", "buildings.json");
  return JSON.parse(fs.readFileSync(filePath, "utf-8"));
}

// 에이전트에게 제공할 3종 도구 스키마 (Gemini Function Calling 규격)
const TOOL_DECLARATIONS = [
  {
    name: "get_spatial_valuation",
    description: "대상 건물의 공간오차모형(SEM) 기반 적정가, 기초가치, 공간 파급효과(λWu), 괴리율 및 주요 가격 요인 기여도를 조회합니다.",
    parameters: {
      type: "OBJECT",
      properties: {
        building_id: { type: "STRING", description: "건물 ID (예: seongsu_04)" }
      },
      required: ["building_id"]
    }
  },
  {
    name: "get_nearby_comparables",
    description: "대상 건물 반경 내 최근접 상업용 부동산 실거래 비교 사례 5건을 조회합니다.",
    parameters: {
      type: "OBJECT",
      properties: {
        building_id: { type: "STRING", description: "건물 ID (예: seongsu_04)" }
      },
      required: ["building_id"]
    }
  },
  {
    name: "get_district_insight",
    description: "대상 건물이 속한 성수동 세부 상권의 평균 토지 평당가, 핵심 상승 동력 및 리스크를 조회합니다.",
    parameters: {
      type: "OBJECT",
      properties: {
        subdistrict: { type: "STRING", description: "세부 상권명 (예: 연무장길 핵심 상권)" }
      },
      required: ["subdistrict"]
    }
  }
];

function executeTool(name, args, data) {
  const b = data.demo_buildings.find((item) => item.id === args.building_id);
  if (name === "get_spatial_valuation" && b) {
    return {
      name: b.name,
      subdistrict: b.subdistrict,
      specs: b.specs,
      transaction: b.transaction,
      valuation: b.valuation,
      top_factors: b.factor_contributions.slice(0, 4),
      model_metrics: data.model_comparison.sem
    };
  }
  if (name === "get_nearby_comparables" && b) {
    return { target: b.name, comparables: b.nearby_comparables };
  }
  if (name === "get_district_insight") {
    return data.district_insights[args.subdistrict] || { summary: "성수동 상권 데이터 없음" };
  }
  return { error: "요청한 데이터를 찾을 수 없습니다." };
}

function buildFallbackReport(b, data) {
  const v = b.valuation;
  const insight = data.district_insights[b.subdistrict];
  const sign = v.sem_spatial_spillover_pct >= 0 ? "+" : "";
  return {
    mode: "fallback",
    agent_trace: [
      { step: 1, tool: "get_spatial_valuation", status: "done", summary: `SEM 적정가 ${v.sem_fair_price_202612_eok}억 / 공간효과 ${sign}${v.sem_spatial_spillover_pct}% 조회` },
      { step: 2, tool: "get_nearby_comparables", status: "done", summary: `반경 내 비교 사례 ${b.nearby_comparables.length}건 대조 완료` },
      { step: 3, tool: "get_district_insight", status: "done", summary: `${b.subdistrict} 상권 리포트 결합 완료` }
    ],
    report:
      `[True Value AI 감정평가 요약 — ${b.name}]\n\n` +
      `1. 적정가 판정: 최근 실거래가 ${b.transaction.actual_price_eok}억 원은 공간오차모형(SEM) 거래시점 적정가(${v.sem_fair_price_at_trade_eok}억 원) 대비 ${v.gap_pct}% 괴리를 보여 '${v.status_label}' 구간으로 판정됩니다. 2026년 12월 기준 시점 보정 적정가는 ${v.sem_fair_price_202612_eok}억 원(토지 평당 ${v.sem_fair_pplp_202612_manwon.toLocaleString()}만 원)입니다.\n\n` +
      `2. 공간 파급효과 분석: 건물 자체 기초가치(${v.sem_intrinsic_price_eok}억 원)에 주변 상권의 공간 파급효과(${sign}${v.sem_spatial_spillover_eok}억 원, ${sign}${v.sem_spatial_spillover_pct}%)가 반영되었습니다. 일반 다중회귀(OLS, ${v.ols_fair_price_eok}억 원)가 놓치는 인접 입지 프리미엄을 정량적으로 보정한 결과입니다.\n\n` +
      `3. 상권 및 투자 제언: ${insight ? insight.summary : ""} 핵심 리스크(${insight ? insight.risks[0] : "임대 수익률 변동성"})를 점검하고 인근 비교 사례 대비 매입 단가 적정성을 최종 검토할 것을 권고합니다.`
  };
}

module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });

  try {
    const { buildingId, forceRefresh } = req.body || {};
    const data = loadData();
    const b = data.demo_buildings.find((item) => item.id === buildingId);
    if (!b) return res.status(404).json({ error: "건물을 찾을 수 없습니다." });

    if (!forceRefresh && responseCache.has(buildingId)) {
      return res.status(200).json({ ...responseCache.get(buildingId), cached: true });
    }

    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return res.status(200).json(buildFallbackReport(b, data));
    }

    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`;
    const contents = [
      {
        role: "user",
        parts: [
          {
            text:
              `당신은 상업용 부동산 전문 감정평가 AI 서비스 'True Value'의 수석 에이전트입니다.\n` +
              `건물 '${b.name}'(ID: ${b.id}, 상권: ${b.subdistrict})의 적정가와 투자 가치를 평가하세요.\n` +
              `반드시 3가지 도구(get_spatial_valuation, get_nearby_comparables, get_district_insight)를 호출해 실제 수치를 확인한 뒤,\n` +
              `1) 적정가 및 괴리율 판정, 2) 일반회귀(OLS) 대비 공간회귀(SEM) 파급효과 해석, 3) 인근 비교사례 대조 및 투자 리스크 제언 순서로 400~550자 분량의 한국어 전문 감정평가 의견서를 작성하세요.`
          }
        ]
      }
    ];

    const trace = [];
    let finalReport = "";

    // 최대 5회 멀티스텝 Tool-Calling 루프
    for (let step = 1; step <= 5; step++) {
      const apiRes = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents,
          tools: [{ functionDeclarations: TOOL_DECLARATIONS }],
          generationConfig: { temperature: 0.3 }
        })
      });

      if (!apiRes.ok) throw new Error(`Gemini HTTP ${apiRes.status}`);
      const json = await apiRes.json();
      const modelContent = json.candidates?.[0]?.content;
      if (!modelContent) throw new Error("Empty model response");
      contents.push(modelContent);

      const fnCalls = (modelContent.parts || []).filter((p) => p.functionCall);
      if (fnCalls.length === 0) {
        finalReport = (modelContent.parts || []).map((p) => p.text || "").join("\n").trim();
        break;
      }

      const fnResponses = fnCalls.map((part) => {
        const { name, args } = part.functionCall;
        const result = executeTool(name, args || {}, data);
        trace.push({ step: trace.length + 1, tool: name, args, status: "done" });
        return { functionResponse: { name, response: { result } } };
      });

      contents.push({ role: "user", parts: fnResponses });
    }

    const payload = {
      mode: "live_gemini_agent",
      agent_trace: trace,
      report: finalReport || buildFallbackReport(b, data).report
    };
    responseCache.set(buildingId, payload);
    return res.status(200).json(payload);
  } catch (err) {
    // 발표 현장 무중단 보장을 위한 자동 폴백
    const data = loadData();
    const b = data.demo_buildings.find((item) => item.id === req.body?.buildingId) || data.demo_buildings[0];
    return res.status(200).json({ ...buildFallbackReport(b, data), fallback_reason: err.message });
  }
};