#!/usr/bin/env node
/**
 * Coinglass MCP Server — Streamable HTTP (Claude.ai compatible)
 * Uses official MCP SDK with HTTP transport
 */

import express from "express";
import cors from "cors";
import https from "https";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const app  = express();
const PORT = process.env.PORT || 3000;
const CG_KEY  = process.env.CG_API_KEY || "";
const CG_BASE = "https://open-api-v4.coinglass.com/api";

app.use(cors({ origin: "*" }));
app.use(express.json());

// ── CG FETCH ──────────────────────────────────────────────────
function cgFetch(path) {
  return new Promise((resolve, reject) => {
    const url  = `${CG_BASE}/${path}`;
    const opts = {
      headers: { "CG-API-KEY": CG_KEY, "User-Agent": "Mozilla/5.0", "Accept": "application/json" },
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

// ── CREATE MCP SERVER ─────────────────────────────────────────
function createMcpServer() {
  const server = new McpServer({
    name: "coinglass-7rules",
    version: "1.0.0",
  });

  // TOOL 1: Full 7-rules analysis
  server.tool(
    "analyze_7rules",
    "Full 7-rule analysis for any coin: Liquidity, OI, Who Hunted, Structure, Netflow, Smart Money, Crowd Pressure",
    { symbol: z.string().describe("Coin symbol e.g. BTC, ETH, SOL") },
    async ({ symbol }) => {
      const sym = symbol.toUpperCase().replace("USDT","");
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

      // R1
      if(liqH.status==="fulfilled"&&Array.isArray(liqH.value)){
        let lL=0,lS=0; liqH.value.forEach(x=>{lL+=parseFloat(x.longLiquidationUsd||0);lS+=parseFloat(x.shortLiquidationUsd||0);});
        const sig=lS>lL*1.2?"LONG":lL>lS*1.2?"SHORT":"NEUTRAL";
        results.R1_Liquidity={signal:sig,reason:`Shorts liqd $${(lS/1e6).toFixed(2)}M vs Longs $${(lL/1e6).toFixed(2)}M → ${sig}`};
      } else errors.push("R1: "+(liqH.reason?.message||"no data"));

      // R2
      if(oiH.status==="fulfilled"&&oiH.value?.length>=2){
        const d=oiH.value; const o1=parseFloat(d[d.length-2]?.c||0); const o2=parseFloat(d[d.length-1]?.c||0);
        const chg=o1>0?((o2-o1)/o1)*100:0;
        results.R2_OI={changePercent:Math.round(chg*100)/100,signal:chg>0.5?"RISING":chg<-0.5?"FALLING":"FLAT",
          reason:`OI ${chg>0?"+":""}${chg.toFixed(2)}% → ${chg>0?"new money entering":"money leaving"}`};
      } else errors.push("R2: "+(oiH.reason?.message||"no data"));

      // R3
      if(lsrH.status==="fulfilled"&&lsrH.value?.length){
        const r=parseFloat(lsrH.value[lsrH.value.length-1]?.longShortRatio||0);
        const lp=r>0?(r/(1+r))*100:50; const sp=100-lp;
        const r1sig=results.R1_Liquidity?.signal;
        const hunted=r1sig==="LONG"&&sp>55?"SHORTS":r1sig==="SHORT"&&lp>55?"LONGS":r1sig==="LONG"?"SHORTS":"LONGS";
        results.R3_WhoHunted={longPct:Math.round(lp*10)/10,shortPct:Math.round(sp*10)/10,hunted,
          tradeDirection:hunted==="SHORTS"?"LONG":"SHORT",
          reason:`${Math.round(sp)}% shorts → ${hunted} being hunted → trade ${hunted==="SHORTS"?"LONG":"SHORT"}`};
      } else errors.push("R3: "+(lsrH.reason?.message||"no data"));

      // R4
      results.R4_Structure={note:"Check 4H chart manually",action:"HH+HL = BULLISH | LH+LL = BEARISH"};

      // R5
      if(nf.status==="fulfilled"&&Array.isArray(nf.value)){
        const total=nf.value.map(x=>parseFloat(x?.netflow??x?.c??0)||0).reduce((a,b)=>a+b,0);
        results.R5_Netflow={netflow8h:`$${(total/1e6).toFixed(2)}M`,signal:total>0?"LONG":total<0?"SHORT":"NEUTRAL",
          reason:`Futures netflow 8H: ${total>0?"+":""}${(total/1e6).toFixed(2)}M → ${total>0?"LONG money dominant":"SHORT money dominant"}`};
      } else if(taker.status==="fulfilled"&&Array.isArray(taker.value)){
        let b=0,s=0; taker.value.forEach(x=>{b+=parseFloat(x.buyVol||0);s+=parseFloat(x.sellVol||0);});
        results.R5_Netflow={signal:b>s?"LONG":"SHORT",reason:`Taker Buy $${(b/1e6).toFixed(1)}M vs Sell $${(s/1e6).toFixed(1)}M`};
      } else errors.push("R5: needs Startup plan ($79)");

      // R6
      if(topLS.status==="fulfilled"&&topLS.value?.length){
        const r=parseFloat(topLS.value[topLS.value.length-1]?.longShortRatio||0);
        const tl=r>0?(r/(1+r))*100:50; const rl=results.R3_WhoHunted?.longPct||50;
        const sig=tl>58&&rl<50?"LONG":tl<42&&rl>50?"SHORT":tl>55?"LONG":tl<45?"SHORT":"NEUTRAL";
        results.R6_SmartMoney={whaleLongPct:Math.round(tl*10)/10,retailLongPct:rl,signal:sig,
          reason:`Whales ${tl.toFixed(0)}%L vs Retail ${rl}%L → ${sig}`};
      } else errors.push("R6: "+(topLS.reason?.message||"no data"));

      // R7
      if(fundH.status==="fulfilled"&&fundH.value?.length){
        const rate=parseFloat(fundH.value[fundH.value.length-1]?.fundingRate||0)*100;
        const oiChg=Math.abs(results.R2_OI?.changePercent||0);
        const cp=Math.round(Math.abs(rate)*oiChg*100)/100;
        const zone=cp<1?"NORMAL":cp<3?"DANGER":"EXTREME";
        results.R7_CrowdPressure={fundingRate:rate.toFixed(4)+"%",cpScore:cp,zone,
          reason:`CP=${cp} → ${zone}${zone==="EXTREME"?" ⚡ SQUEEZE IMMINENT!":""}`};
      } else errors.push("R7: "+(fundH.reason?.message||"no data"));

      const dir=results.R3_WhoHunted?.tradeDirection||"UNKNOWN";
      const confirmed=[
        results.R1_Liquidity?.signal!=="NEUTRAL",
        results.R2_OI?.signal==="RISING",
        !!results.R3_WhoHunted,
        results.R5_Netflow?.signal===dir,
        results.R6_SmartMoney?.signal===dir,
        results.R7_CrowdPressure?.zone!=="NORMAL",
      ].filter(Boolean).length;

      const finalSignal=confirmed>=5?`✅ STRONG ${dir} (${confirmed}/6 rules)`:
                        confirmed>=4?`⚠️ POSSIBLE ${dir} (${confirmed}/6 rules)`:
                        `❌ WAIT — only ${confirmed}/6 rules aligned`;

      return { content:[{ type:"text", text: JSON.stringify({
        symbol:sym, finalSignal, direction:dir, rulesConfirmed:confirmed,
        rules:results, errors, note:"R4 needs manual 4H chart check"
      }, null, 2)}]};
    }
  );

  // TOOL 2: Netflow
  server.tool("get_netflow","Futures netflow 8H — R5 of strategy",
    {symbol:z.string(), interval:z.string().default("h8")},
    async({symbol,interval})=>{
      const sym=symbol.toUpperCase();
      try{
        const data=await cgFetch(`furures/coin/netflow?symbol=${sym}&interval=${interval}&limit=6`);
        const total=data.map(x=>parseFloat(x?.netflow??x?.c??0)||0).reduce((a,b)=>a+b,0);
        return{content:[{type:"text",text:JSON.stringify({symbol:sym,netflow:`$${(total/1e6).toFixed(2)}M`,
          signal:total>0?"LONG":"SHORT",reason:`${total>0?"Long":"Short"} money dominant`},null,2)}]};
      }catch(e){return{content:[{type:"text",text:`Error: ${e.message}`}]};}
    }
  );

  // TOOL 3: Liquidation map
  server.tool("get_liquidation_map","Liquidation price levels — R1 of strategy",
    {symbol:z.string()},
    async({symbol})=>{
      const sym=symbol.toUpperCase();
      try{
        const data=await cgFetch(`futures/liquidation/aggregated-map?symbol=${sym}`);
        return{content:[{type:"text",text:JSON.stringify({symbol:sym,data},null,2)}]};
      }catch(e){return{content:[{type:"text",text:`Error: ${e.message}`}]};}
    }
  );

  // TOOL 4: Scan all
  server.tool("scan_signals","Scan all coins — top signals by funding rate",{},
    async()=>{
      try{
        const data=await cgFetch("futures/coins-markets");
        if(!Array.isArray(data)) throw new Error("Needs Startup plan ($79)");
        const signals=data.map(c=>{
          const f=parseFloat(c.avg_funding_rate_by_oi||0)*100;
          const oi=parseFloat(c.open_interest_change_percent_1h||0);
          const lr=parseFloat(c.long_short_ratio||0);
          const lp=lr>0?(lr/(1+lr))*100:50;
          return{symbol:c.symbol,funding:f.toFixed(4)+"%",oi1h:oi.toFixed(2)+"%",
            longPct:Math.round(lp*10)/10,signal:f<-0.02?"LONG":f>0.02?"SHORT":"NEUTRAL"};
        }).filter(c=>c.signal!=="NEUTRAL")
          .sort((a,b)=>Math.abs(parseFloat(b.funding))-Math.abs(parseFloat(a.funding)))
          .slice(0,20);
        return{content:[{type:"text",text:JSON.stringify({top_signals:signals,count:signals.length},null,2)}]};
      }catch(e){return{content:[{type:"text",text:`Error: ${e.message}`}]};}
    }
  );

  return server;
}

// ── STREAMABLE HTTP ENDPOINT ──────────────────────────────────
app.all("/mcp", async (req, res) => {
  try {
    const server = createMcpServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // stateless
    });
    await server.connect(transport);
    await transport.handleRequest(req, res);
  } catch (e) {
    console.error("MCP error:", e);
    if (!res.headersSent) res.status(500).json({ error: e.message });
  }
});

// ── HEALTH ────────────────────────────────────────────────────
app.get("/", (req, res) => {
  res.json({ status:"running", server:"Coinglass 7-Rules MCP",
    mcp_url:`${req.protocol}://${req.get("host")}/mcp`,
    tools:["analyze_7rules","get_netflow","get_liquidation_map","scan_signals"] });
});

app.listen(PORT, () => {
  console.log(`✅ Coinglass MCP Server on port ${PORT}`);
});
