#!/usr/bin/env node
/**
 * Coinglass MCP Server — Remote HTTP (Streamable HTTP transport)
 * Deploys to Render.com FREE tier
 * Claude.ai Pro connects via: https://your-app.onrender.com/mcp
 */

import express from "express";
import cors from "cors";
import https from "https";

const app  = express();
const PORT = process.env.PORT || 3000;
const CG_KEY  = process.env.CG_API_KEY || "";
const CG_BASE = "https://open-api-v4.coinglass.com/api";

app.use(cors());
app.use(express.json());

// ── CG FETCH ──────────────────────────────────────────────────
function cgFetch(path) {
  return new Promise((resolve, reject) => {
    const url  = `${CG_BASE}/${path}`;
    const opts = {
      headers: {
        "CG-API-KEY": CG_KEY,
        "User-Agent": "Mozilla/5.0",
        "Accept": "application/json",
      },
      rejectUnauthorized: false,
    };
    https.get(url, opts, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => {
        try {
          const j = JSON.parse(body);
          if (j.code === "0") resolve(j.data);
          else reject(new Error(j.msg || `code ${j.code}`));
        } catch (e) { reject(e); }
      });
    }).on("error", reject);
  });
}

// ── MCP MANIFEST ─────────────────────────────────────────────
app.get("/mcp", (req, res) => {
  res.json({
    name: "coinglass-7rules",
    version: "1.0.0",
    description: "Coinglass API — 7 Rules Trading Strategy",
    tools: [
      {
        name: "analyze_7rules",
        description: "Full 7-rule analysis: Liquidity, OI, Who Hunted, Structure, Netflow, Smart Money, Crowd Pressure",
        inputSchema: {
          type: "object",
          properties: {
            symbol: { type: "string", description: "Coin e.g. BTC, ETH, SOL" }
          },
          required: ["symbol"]
        }
      },
      {
        name: "get_netflow",
        description: "Futures netflow 8H and 24H — money flowing into futures",
        inputSchema: {
          type: "object",
          properties: {
            symbol:   { type: "string", description: "Coin e.g. BTC" },
            interval: { type: "string", default: "h8" }
          },
          required: ["symbol"]
        }
      },
      {
        name: "get_liquidation_map",
        description: "Liquidation price levels — where are liq clusters?",
        inputSchema: {
          type: "object",
          properties: {
            symbol: { type: "string", description: "Coin e.g. BTC" }
          },
          required: ["symbol"]
        }
      },
      {
        name: "scan_signals",
        description: "Scan all coins — returns top signals sorted by strength",
        inputSchema: { type: "object", properties: {} }
      },
      {
        name: "get_oi_history",
        description: "Open Interest history — R2 of 7 rules",
        inputSchema: {
          type: "object",
          properties: {
            symbol:   { type: "string" },
            interval: { type: "string", default: "h1" }
          },
          required: ["symbol"]
        }
      },
      {
        name: "get_smart_money",
        description: "Top trader (whale) positioning — R6 Smart Money",
        inputSchema: {
          type: "object",
          properties: {
            symbol: { type: "string" }
          },
          required: ["symbol"]
        }
      }
    ]
  });
});

// ── MCP TOOL CALLS ────────────────────────────────────────────
app.post("/mcp", async (req, res) => {
  const { tool, input } = req.body;

  try {
    // ── TOOL: analyze_7rules ─────────────────────────────────
    if (tool === "analyze_7rules") {
      const sym = (input.symbol || "BTC").toUpperCase().replace("USDT","");
      const results = {};
      const errors  = [];

      const [liqH, oiH, fundH, lsrH, topLS, nf, taker] = await Promise.allSettled([
        cgFetch(`futures/liquidation/aggregated-history?symbol=${sym}&interval=h4&limit=3`),
        cgFetch(`futures/open-interest/aggregated-history?symbol=${sym}&interval=h1&limit=4`),
        cgFetch(`futures/funding-rate/oi-weight-history?symbol=${sym}&interval=h8&limit=3`),
        cgFetch(`futures/global-long-short-account-ratio/history?symbol=${sym}&interval=h1&limit=2`),
        cgFetch(`futures/top-long-short-position-ratio/history?symbol=${sym}&interval=h1&limit=2`),
        cgFetch(`furures/coin/netflow?symbol=${sym}&interval=h8&limit=6`),
        cgFetch(`futures/aggregated-taker-buy-sell-volume/history?symbol=${sym}&interval=h4&limit=4`),
      ]);

      // R1: Liquidity
      if (liqH.status==="fulfilled" && Array.isArray(liqH.value)) {
        let lL=0, lS=0;
        liqH.value.forEach(x=>{ lL+=parseFloat(x.longLiquidationUsd||0); lS+=parseFloat(x.shortLiquidationUsd||0); });
        const sig = lS>lL*1.2?"LONG":lL>lS*1.2?"SHORT":"NEUTRAL";
        results.R1 = { signal:sig, longLiq:`$${(lL/1e6).toFixed(2)}M`, shortLiq:`$${(lS/1e6).toFixed(2)}M`,
          reason:`Shorts liqd ${(lS/1e6).toFixed(2)}M vs Longs ${(lL/1e6).toFixed(2)}M → ${sig}` };
      } else errors.push("R1: "+liqH.reason?.message);

      // R2: OI
      if (oiH.status==="fulfilled" && oiH.value?.length>=2) {
        const d=oiH.value; const o1=parseFloat(d[d.length-2]?.c||0); const o2=parseFloat(d[d.length-1]?.c||0);
        const chg = o1>0?((o2-o1)/o1)*100:0;
        results.R2 = { changePercent:Math.round(chg*100)/100, signal:chg>0.5?"RISING":chg<-0.5?"FALLING":"FLAT",
          reason:`OI ${chg>0?"+":""}${chg.toFixed(2)}% → ${chg>0?"new money entering":"money leaving"}` };
      } else errors.push("R2: "+oiH.reason?.message);

      // R3: Who Hunted
      if (lsrH.status==="fulfilled" && lsrH.value?.length) {
        const r=parseFloat(lsrH.value[lsrH.value.length-1]?.longShortRatio||0);
        const lp=r>0?(r/(1+r))*100:50; const sp=100-lp;
        const r1sig=results.R1?.signal;
        const hunted=r1sig==="LONG"&&sp>55?"SHORTS":r1sig==="SHORT"&&lp>55?"LONGS":r1sig==="LONG"?"SHORTS":"LONGS";
        results.R3 = { longPct:Math.round(lp*10)/10, shortPct:Math.round(sp*10)/10, hunted,
          tradeDirection:hunted==="SHORTS"?"LONG":"SHORT",
          reason:`${Math.round(sp)}% shorts + R1=${r1sig} → ${hunted} hunted → trade ${hunted==="SHORTS"?"LONG":"SHORT"}` };
      } else errors.push("R3: "+lsrH.reason?.message);

      // R4: Structure
      results.R4 = { note:"Check 4H chart manually", signal:"Use Binance klines for HH/HL or LH/LL",
        binance:`https://fapi.binance.com/fapi/v1/klines?symbol=${sym}USDT&interval=4h&limit=10` };

      // R5: Netflow
      if (nf.status==="fulfilled" && Array.isArray(nf.value)) {
        const total=nf.value.map(x=>parseFloat(x?.netflow??x?.c??0)||0).reduce((a,b)=>a+b,0);
        results.R5 = { netflow8h:`$${(total/1e6).toFixed(2)}M`, signal:total>0?"LONG":total<0?"SHORT":"NEUTRAL",
          reason:`Futures netflow 8H: ${total>0?"+":""}${(total/1e6).toFixed(2)}M → ${total>0?"LONG money":"SHORT money"}` };
      } else if (taker.status==="fulfilled" && Array.isArray(taker.value)) {
        let b=0,s=0; taker.value.forEach(x=>{b+=parseFloat(x.buyVol||0);s+=parseFloat(x.sellVol||0);});
        results.R5 = { buyVol:`$${(b/1e6).toFixed(1)}M`, sellVol:`$${(s/1e6).toFixed(1)}M`,
          signal:b>s?"LONG":b<s?"SHORT":"NEUTRAL",
          reason:`Taker: Buy ${(b/1e6).toFixed(1)}M vs Sell ${(s/1e6).toFixed(1)}M → ${b>s?"LONG":"SHORT"}` };
      } else errors.push("R5: plan upgrade needed ($79)");

      // R6: Smart Money
      if (topLS.status==="fulfilled" && topLS.value?.length) {
        const r=parseFloat(topLS.value[topLS.value.length-1]?.longShortRatio||0);
        const tl=r>0?(r/(1+r))*100:50; const rl=results.R3?.longPct||50;
        const sig=tl>58&&rl<50?"LONG":tl<42&&rl>50?"SHORT":tl>55?"LONG":tl<45?"SHORT":"NEUTRAL";
        results.R6 = { whaleLongPct:Math.round(tl*10)/10, retailLongPct:rl,
          divergence:Math.round(Math.abs(tl-rl)*10)/10, signal:sig,
          reason:`Whales ${tl.toFixed(0)}%L vs Retail ${rl}%L — ${Math.abs(tl-rl)>15?"STRONG divergence":"mild"} → ${sig}` };
      } else errors.push("R6: "+topLS.reason?.message);

      // R7: CP
      if (fundH.status==="fulfilled" && fundH.value?.length) {
        const rate=parseFloat(fundH.value[fundH.value.length-1]?.fundingRate||0)*100;
        const oiChg=Math.abs(results.R2?.changePercent||0);
        const cp=Math.round(Math.abs(rate)*oiChg*100)/100;
        const zone=cp<1?"NORMAL":cp<3?"DANGER":"EXTREME";
        results.R7 = { fundingRate:rate.toFixed(4)+"%", cpScore:cp, zone,
          reason:`CP=${Math.abs(rate).toFixed(4)}×${oiChg.toFixed(1)}%=${cp} → ${zone}${zone==="EXTREME"?" ⚡ SQUEEZE IMMINENT!":""}` };
      } else errors.push("R7: "+fundH.reason?.message);

      // Final
      const dir=results.R3?.tradeDirection||"UNKNOWN";
      const confirmed=["R1","R2","R5","R6","R7"].filter(r=>{
        if(r==="R1") return results.R1?.signal!=="NEUTRAL";
        if(r==="R2") return results.R2?.signal==="RISING";
        if(r==="R5") return results.R5?.signal===dir;
        if(r==="R6") return results.R6?.signal===dir;
        if(r==="R7") return results.R7?.zone!=="NORMAL";
        return false;
      }).length;

      return res.json({ result: {
        symbol:sym, direction:dir, rulesConfirmed:confirmed,
        finalSignal: confirmed>=5?`✅ STRONG ${dir} (${confirmed}/6)`:confirmed>=4?`⚠️ POSSIBLE ${dir} (${confirmed}/6)`:`❌ WAIT (${confirmed}/6)`,
        rules:results, errors,
        note:"R4 requires manual 4H chart check"
      }});
    }

    // ── TOOL: get_netflow ────────────────────────────────────
    if (tool === "get_netflow") {
      const sym=(input.symbol||"BTC").toUpperCase(); const iv=input.interval||"h8";
      try {
        const data=await cgFetch(`furures/coin/netflow?symbol=${sym}&interval=${iv}&limit=6`);
        const vals=data.map(x=>parseFloat(x?.netflow??x?.c??0)||0);
        const total=vals.reduce((a,b)=>a+b,0);
        return res.json({ result:{ symbol:sym, interval:iv, netflow:`$${(total/1e6).toFixed(2)}M`,
          signal:total>0?"LONG (money entering futures)":"SHORT (money leaving futures)",
          periods:vals.length, values:vals }});
      } catch(e) { return res.json({ result:`Error: ${e.message} — needs Startup plan ($79)` }); }
    }

    // ── TOOL: get_liquidation_map ────────────────────────────
    if (tool === "get_liquidation_map") {
      const sym=(input.symbol||"BTC").toUpperCase();
      try {
        const data=await cgFetch(`futures/liquidation/aggregated-map?symbol=${sym}`);
        return res.json({ result:{ symbol:sym, data }});
      } catch(e) { return res.json({ result:`Error: ${e.message}` }); }
    }

    // ── TOOL: scan_signals ───────────────────────────────────
    if (tool === "scan_signals") {
      try {
        const data=await cgFetch("futures/coins-markets");
        if (!Array.isArray(data)) throw new Error("Need Startup plan ($79)");
        const signals=data.map(c=>{
          const f=parseFloat(c.avg_funding_rate_by_oi||0)*100;
          const oi=parseFloat(c.open_interest_change_percent_1h||0);
          const lr=parseFloat(c.long_short_ratio||0);
          const lp=lr>0?(lr/(1+lr))*100:50;
          const cp=Math.round(Math.abs(f)*Math.abs(oi)*100)/100;
          return { symbol:c.symbol, funding:f.toFixed(4)+"%", oi1h:oi.toFixed(2)+"%",
            longPct:Math.round(lp*10)/10, cp, signal:f<-0.02?"LONG":f>0.02?"SHORT":"NEUTRAL" };
        }).filter(c=>c.signal!=="NEUTRAL")
          .sort((a,b)=>Math.abs(parseFloat(b.funding))-Math.abs(parseFloat(a.funding)))
          .slice(0,20);
        return res.json({ result:{ top_signals:signals, count:signals.length }});
      } catch(e) { return res.json({ result:`Error: ${e.message}` }); }
    }

    // ── TOOL: get_oi_history ─────────────────────────────────
    if (tool === "get_oi_history") {
      const sym=(input.symbol||"BTC").toUpperCase(); const iv=input.interval||"h1";
      try {
        const data=await cgFetch(`futures/open-interest/aggregated-history?symbol=${sym}&interval=${iv}&limit=6`);
        const vals=data.map(x=>parseFloat(x?.c||0));
        const chg=vals.length>=2?((vals[vals.length-1]-vals[vals.length-2])/vals[vals.length-2]*100):0;
        return res.json({ result:{ symbol:sym, changePercent:Math.round(chg*100)/100,
          signal:chg>0.5?"RISING (fuel)":chg<-0.5?"FALLING (dying)":"FLAT", values:vals }});
      } catch(e) { return res.json({ result:`Error: ${e.message}` }); }
    }

    // ── TOOL: get_smart_money ────────────────────────────────
    if (tool === "get_smart_money") {
      const sym=(input.symbol||"BTC").toUpperCase();
      try {
        const data=await cgFetch(`futures/top-long-short-position-ratio/history?symbol=${sym}&interval=h1&limit=3`);
        const latest=data[data.length-1];
        const r=parseFloat(latest?.longShortRatio||0);
        const tl=r>0?(r/(1+r))*100:50;
        return res.json({ result:{ symbol:sym, whaleLongPct:Math.round(tl*10)/10,
          whaleShortPct:Math.round((100-tl)*10)/10,
          signal:tl>58?"LONG (whales buying)":tl<42?"SHORT (whales selling)":"NEUTRAL",
          raw:data }});
      } catch(e) { return res.json({ result:`Error: ${e.message}` }); }
    }

    res.json({ error: `Unknown tool: ${tool}` });

  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ── HEALTH CHECK ──────────────────────────────────────────────
app.get("/", (req, res) => {
  res.json({ status:"running", server:"Coinglass 7-Rules MCP", 
    tools:["analyze_7rules","get_netflow","get_liquidation_map","scan_signals","get_oi_history","get_smart_money"],
    connect:`${req.protocol}://${req.get("host")}/mcp` });
});

app.listen(PORT, () => {
  console.log(`✅ Coinglass MCP Server running on port ${PORT}`);
  console.log(`   Connect Claude at: https://YOUR-APP.onrender.com/mcp`);
});
