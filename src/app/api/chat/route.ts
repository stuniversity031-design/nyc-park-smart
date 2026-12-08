import { NextRequest, NextResponse } from "next/server";
import Groq from "groq-sdk";
import axios from "axios";

export const maxDuration = 30;

const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });
const SODA = "https://data.cityofnewyork.us/resource";
const BOROUGHS = ["Manhattan", "Brooklyn", "Queens", "Bronx", "Staten Island"];

function sodaHeaders(): Record<string, string> {
  const t = process.env.NYC_OPEN_DATA_TOKEN;
  return t ? { "X-App-Token": t } : {};
}

function streetPattern(raw: string) {
  const tokens = raw
    .toUpperCase()
    .replace(/[^A-Z0-9 ]/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .map((t) => t.replace(/^(\d+)(ST|ND|RD|TH)$/, "$1"));
  return "%" + tokens.join("%") + "%";
}

function clean(s: unknown) {
  return String(s || "").replace(/\s+/g, " ").trim();
}

async function lookupSigns(args: any) {
  const street = clean(args.street);
  if (!street) return { error: "street is required" };
  const cross = clean(args.cross_street);
  const borough = BOROUGHS.find(
    (b) => b.toLowerCase() === clean(args.borough).toLowerCase()
  );

  let where = `record_type='Current' AND on_street like '${streetPattern(street)}'`;
  if (borough) where += ` AND borough='${borough}'`;
  if (cross) {
    const p = streetPattern(cross);
    where += ` AND (from_street like '${p}' OR to_street like '${p}')`;
  }

  const res = await axios.get(`${SODA}/nfid-uabd.json`, {
    headers: sodaHeaders(),
    params: {
      $limit: 600,
      $where: where,
      $select: "on_street,from_street,to_street,side_of_street,sign_description,borough",
    },
    timeout: 8000,
  });

  const blocks: Record<string, { street_cleaning: string[]; other_rules: string[] }> = {};
  for (const r of res.data) {
    const desc = clean(
      String(r.sign_description || "")
        .replace(/\(SUPERSEDES[^)]*\)/g, "")
        .replace(/<->|-->|<--/g, "")
    );
    if (!desc || /LOCATOR NUMBER/.test(desc)) continue;
    const key = `${clean(r.on_street)} between ${clean(r.from_street)} and ${clean(r.to_street)}, ${clean(r.side_of_street) || "?"} side, ${clean(r.borough)}`;
    if (!blocks[key]) blocks[key] = { street_cleaning: [], other_rules: [] };
    const list = /BROOM/.test(desc) ? blocks[key].street_cleaning : blocks[key].other_rules;
    if (!list.includes(desc)) list.push(desc);
  }

  const keys = Object.keys(blocks).sort();
  if (keys.length === 0) return { found: false, message: "No current parking signs found for that street in the city records." };
  return {
    found: true,
    total_blocks: keys.length,
    showing: Math.min(keys.length, 12),
    blocks: keys.slice(0, 12).map((k) => ({ block: k, ...blocks[k] })),
    note: "These are the city's records of posted signs. Direction arrows are not included, so the user must read the actual sign.",
  };
}

async function findPlace(args: any) {
  const q = clean(args.query).slice(0, 200);
  const token = (process.env.MAPBOX_TOKEN || process.env.NEXT_PUBLIC_MAPBOX_TOKEN);
  if (!q || !token) return { error: "query or token missing" };
  const res = await axios.get(
    `https://api.mapbox.com/geocoding/v5/mapbox.places/${encodeURIComponent(q)}.json`,
    {
      params: { access_token: token, country: "US", bbox: "-74.27,40.49,-73.68,40.92", limit: 1 },
      timeout: 8000,
    }
  );
  const f = res.data.features?.[0];
  if (!f) return { found: false };
  const [lon, lat] = f.center;
  const postcode = (f.context || []).find((c: any) => String(c.id).startsWith("postcode"));
  const zip = postcode ? postcode.text : String(f.id).startsWith("postcode") ? f.text : null;
  return { found: true, place: f.place_name, lat, lon, zip };
}

async function callOwnRoute(origin: string, path: string) {
  const res = await fetch(origin + path);
  return res.json();
}

async function runTool(name: string, args: any, origin: string) {
  if (name === "lookup_signs") return lookupSigns(args);
  if (name === "find_place") return findPlace(args);
  if (name === "nearby_meters") {
    const lat = Number(args.lat);
    const lon = Number(args.lon);
    if (Number.isNaN(lat) || Number.isNaN(lon)) return { error: "lat and lon required" };
    return callOwnRoute(origin, `/api/meters?lat=${lat}&lon=${lon}`);
  }
  if (name === "nearby_garages") {
    const lat = Number(args.lat);
    const lon = Number(args.lon);
    const zip = clean(args.zip);
    if (Number.isNaN(lat) || Number.isNaN(lon) || !/^\d{5}$/.test(zip)) return { error: "lat, lon and a 5-digit zip are required" };
    return callOwnRoute(origin, `/api/garages?zip=${zip}&lat=${lat}&lon=${lon}`);
  }
  return { error: "unknown tool" };
}

const tools: any[] = [
  {
    type: "function",
    function: {
      name: "lookup_signs",
      description:
        "Look up the city's records of posted parking signs for a street, including alternate side parking (street cleaning, marked with a sanitation broom symbol), meters, and no-parking or no-standing rules. Results are grouped by block and side of street. Use this for any question about rules on a specific street or block.",
      parameters: {
        type: "object",
        properties: {
          street: { type: "string", description: "Street name, e.g. Knickerbocker Avenue" },
          cross_street: { type: "string", description: "Optional cross street to narrow to nearby blocks, e.g. Decatur Street" },
          borough: { type: "string", description: "Manhattan, Brooklyn, Queens, Bronx or Staten Island" },
        },
        required: ["street"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "find_place",
      description: "Turn a street address, intersection or landmark in New York City into coordinates and a zip code. Use before nearby_meters or nearby_garages.",
      parameters: {
        type: "object",
        properties: { query: { type: "string", description: "e.g. Knickerbocker Ave and Decatur St, Brooklyn" } },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "nearby_meters",
      description: "Find metered blocks and their posted hours near coordinates.",
      parameters: {
        type: "object",
        properties: { lat: { type: "number" }, lon: { type: "number" } },
        required: ["lat", "lon"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "nearby_garages",
      description: "Find licensed garages and parking lots near coordinates. Needs the 5-digit zip from find_place.",
      parameters: {
        type: "object",
        properties: { lat: { type: "number" }, lon: { type: "number" }, zip: { type: "string" } },
        required: ["lat", "lon", "zip"],
      },
    },
  },
];

export async function POST(req: NextRequest) {
  try {
    const { messages, context } = await req.json();
    const ctx = context || {};
    const origin = new URL(req.url).origin;

    const systemPrompt = `You are NYC Park Smart, a parking assistant for New York City residents.

Live context from the app:
Location: ${ctx.locationName || "NYC"}
Zip: ${ctx.zip || "Unknown"}
Borough: ${ctx.borough || "Unknown"}
Weather: ${ctx.weather || "Unknown"}
Alternate side parking today: ${ctx.aspStatus || "Unknown"}
Next ASP suspension: ${ctx.nextSuspension || "Unknown"}
BQE traffic: ${ctx.bqeStatus || "Unknown"}
LIE traffic: ${ctx.lieStatus || "Unknown"}
Atlantic Ave traffic: ${ctx.atlanticStatus || "Unknown"}
Van Wyck traffic: ${ctx.vanWyckStatus || "Unknown"}

You have tools. Rules:
- For any question about a specific street or block, call lookup_signs first. Default the borough to the borough above unless the user names another.
- To find meters or garages near an address or intersection, call find_place first, then nearby_meters or nearby_garages.
- Never say you can look something up unless you actually call a tool. Never invent rules, days or times.
- Quote sign text from the tool results. Street cleaning signs have a sanitation broom symbol. Different blocks and sides of the same street can have different rules, so report each block and side separately and never blend them.
- If a street has many blocks, give the first few and ask for the cross street.
- If a tool finds nothing, say so, and suggest the NYC DOT alternate side parking page or 311.
- Sign records are the city's records and can lag the street. Always tell the user to confirm on the posted sign before parking.
- Plain text only. No markdown, no bullet symbols, no bold. Keep answers short.
- Stay on NYC parking, traffic and transit.`;

    const msgs: any[] = [{ role: "system", content: systemPrompt }, ...messages];

    for (let i = 0; i < 5; i++) {
      const completion = await groq.chat.completions.create({
        model: "openai/gpt-oss-120b",
        messages: msgs,
        tools,
        tool_choice: "auto",
        temperature: 0.3,
        max_tokens: 1500,
      } as any);

      const msg: any = (completion as any).choices?.[0]?.message;
      if (!msg) break;

      if (msg.tool_calls && msg.tool_calls.length > 0) {
        msgs.push({ role: "assistant", content: msg.content || "", tool_calls: msg.tool_calls });
        for (const call of msg.tool_calls) {
          let result: any;
          try {
            const args = JSON.parse(call.function.arguments || "{}");
            result = await runTool(call.function.name, args, origin);
          } catch (e: any) {
            result = { error: String(e.message || e) };
          }
          msgs.push({
            role: "tool",
            tool_call_id: call.id,
            content: JSON.stringify(result).slice(0, 6000),
          });
        }
        continue;
      }

      return NextResponse.json({ reply: msg.content || "I could not process that request." });
    }

    return NextResponse.json({
      reply: "I could not finish that lookup. Please try again with the street and the cross street.",
    });
  } catch (err: any) {
    return NextResponse.json(
      { error: "Chat failed", details: err.message },
      { status: 500 }
    );
  }
}
