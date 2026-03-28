import * as cheerio from "cheerio";
import express from "express";
import cors from "cors";
import "dotenv/config";
import OpenAI from "openai";
import fs from "node:fs/promises";
import path from "node:path";

const app = express();
const PORT = process.env.PORT ? Number(process.env.PORT) : 3001;
const FETCH_TIMEOUT_MS = 30_000;
const OPENAI_TIMEOUT_MS = 60_000;

app.use(cors());
app.use(express.json());

// --- OpenAI setup ---
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;

if (!OPENAI_API_KEY) {
  console.warn(
    "⚠️ OPENAI_API_KEY is missing. /api/extract-contacts will fail until you add it to server/.env"
  );
}

const openai = OPENAI_API_KEY ? new OpenAI({ apiKey: OPENAI_API_KEY }) : null;

// --- helpers ---
function stripJsonFences(text: string) {
  return text.replace(/```json\s*/i, "").replace(/```/g, "").trim();
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string) {
  let timeoutId: NodeJS.Timeout | null = null;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timeoutId = setTimeout(() => {
      reject(new Error(`${label} timed out after ${ms}ms`));
    }, ms);
  });

  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timeoutId) clearTimeout(timeoutId);
  });
}

function normalizeNameTokens(name: string) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((token) => token.length >= 3);
}

function normalizeSchoolName(name: string) {
  return name
    .toLowerCase()
    .replace(/\bst\.\b/g, "state")
    .replace(/\bst\b/g, "state")
    .replace(/\buniv\.\b/g, "university")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeAbbreviation(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function hostnameToken(hostname?: string) {
  if (!hostname) return "";

  const firstPart = hostname.replace(/^www\./, "").split(".")[0] ?? "";
  return firstPart.replace(/[^a-z0-9]/gi, " ").trim();
}

function findSocialUrl(text: string, platform: "instagram" | "facebook", name: string) {
  if (!text) return "";

  const tokens = normalizeNameTokens(name);
  if (tokens.length === 0) return "";

  const regex =
    platform === "instagram"
      ? /https?:\/\/(?:www\.)?instagram\.com\/[^\s"']+/gi
      : /https?:\/\/(?:www\.)?facebook\.com\/[^\s"']+/gi;

  const matches = text.match(regex) ?? [];
  if (matches.length === 0) return "";

  for (const url of matches) {
    const lower = url.toLowerCase();
    if (tokens.some((token) => lower.includes(token))) {
      return url;
    }
  }

  return "";
}

type SchoolRankEntry = {
  rank: string;
  name: string;
  normalized: string;
  programNormalized: string;
};

let schoolRankCache: {
  map: Map<string, SchoolRankEntry>;
  list: SchoolRankEntry[];
} | null = null;

async function loadSchoolRanks() {
  if (schoolRankCache) return schoolRankCache;

  const dataPath = path.resolve(process.cwd(), "..", "Data", "top_100_schools.csv");
  const content = await fs.readFile(dataPath, "utf8");
  const lines = content.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (lines.length <= 1) {
    schoolRankCache = { map: new Map(), list: [] };
    return schoolRankCache;
  }

  const headerLine = lines[0];
  if (!headerLine) {
    schoolRankCache = { map: new Map(), list: [] };
    return schoolRankCache;
  }

  const header = parseCsvLine(headerLine);
  const rankIndex = header.indexOf("rank");
  const nameIndex = header.indexOf("university_name");
  const abbrevIndex = header.indexOf("abbreviation");
  const programIndex = header.indexOf("football_program");

  const map = new Map<string, SchoolRankEntry>();
  const list: SchoolRankEntry[] = [];

  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;

    const fields = parseCsvLine(line);
    const rank = (fields[rankIndex] ?? "").trim();
    const name = (fields[nameIndex] ?? "").trim();
    if (!rank || !name) continue;

    const normalized = normalizeSchoolName(name);
    const program = (fields[programIndex] ?? "").trim();
    const programNormalized = program ? normalizeSchoolName(program) : "";
    const entry = { rank, name, normalized, programNormalized };
    map.set(normalized, entry);

    const abbrev = (fields[abbrevIndex] ?? "").trim();
    if (abbrev) {
      map.set(normalizeAbbreviation(abbrev), entry);
    }

    if (program) {
      map.set(programNormalized, entry);
    }

    list.push(entry);
  }

  schoolRankCache = { map, list };
  return schoolRankCache;
}

function findSchoolRank(
  candidates: string[],
  rankData: { map: Map<string, SchoolRankEntry>; list: SchoolRankEntry[] }
) {
  const cleanedCandidates = candidates
    .map((candidate) => candidate.trim())
    .filter((candidate) => candidate.length > 0);

  const expandVariants = (value: string) => {
    const normalized = normalizeSchoolName(value);
    const variants = new Set<string>();
    if (normalized) variants.add(normalized);
    if (normalized.startsWith("go") && normalized.length > 4) {
      variants.add(normalized.slice(2));
    }
    if (normalized.endsWith("athletics")) {
      variants.add(normalized.replace(/\bathletics\b/g, "").trim());
    }
    return Array.from(variants).filter((v) => v.length > 0);
  };

  for (const candidate of cleanedCandidates) {
    for (const variant of expandVariants(candidate)) {
      const exact = rankData.map.get(variant);
      if (exact) return exact;
    }

    const abbrev = normalizeAbbreviation(candidate);
    const abbrevMatch = rankData.map.get(abbrev);
    if (abbrevMatch) return abbrevMatch;
  }

  let bestMatch: SchoolRankEntry | null = null;
  let bestScore = 0;

  for (const candidate of cleanedCandidates) {
    const variants = expandVariants(candidate);
    if (variants.length === 0) continue;

    for (const entry of rankData.list) {
      for (const variant of variants) {
        const matchesName =
          variant.includes(entry.normalized) || entry.normalized.includes(variant);
        const matchesProgram =
          entry.programNormalized &&
          (variant.includes(entry.programNormalized) ||
            entry.programNormalized.includes(variant));

        if (matchesName || matchesProgram) {
          const score = Math.min(variant.length, entry.normalized.length);
          if (score > bestScore) {
            bestScore = score;
            bestMatch = entry;
          }
        }
      }
    }
  }

  return bestMatch;
}

const CONTACT_HEADERS = [
  "school_rank",
  "school_name",
  "school_wikipedia_url",
  "athletics_site_url",
  "directory_url",
  "contact_name",
  "title",
  "department",
  "email",
  "phone",
  "location",
  "confidence",
  "why_selected",
  "source_urls",
  "notes",
  "status",
  "instagram",
  "facebook",
];

type ContactRow = Record<string, string>;

async function ensureDataDir() {
  const dataDir = path.resolve(process.cwd(), "..", "Data");
  await fs.mkdir(dataDir, { recursive: true });
  return dataDir;
}

function escapeCsvValue(value: string) {
  const safe = value ?? "";
  if (/[",\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

function parseCsvLine(line: string) {
  const fields: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    const next = line[i + 1];

    if (char === '"' && inQuotes && next === '"') {
      current += '"';
      i += 1;
      continue;
    }

    if (char === '"') {
      inQuotes = !inQuotes;
      continue;
    }

    if (char === "," && !inQuotes) {
      fields.push(current);
      current = "";
      continue;
    }

    current += char;
  }

  fields.push(current);
  return fields;
}

async function ensureCsvFile(filePath: string, headers: string[]) {
  try {
    await fs.access(filePath);
  } catch {
    const headerLine = `${headers.map(escapeCsvValue).join(",")}\n`;
    await fs.writeFile(filePath, headerLine, "utf8");
  }
}

async function readExistingEmails(filePath: string) {
  try {
    const content = await fs.readFile(filePath, "utf8");
    if (!content.trim()) {
      return new Set<string>();
    }

    const lines = content.split(/\r?\n/).filter((line) => line.length > 0);
    if (lines.length === 0) {
      return new Set<string>();
    }

    const headerLine = lines[0];
    if (!headerLine) {
      return new Set<string>();
    }

    const headers = parseCsvLine(headerLine);
    const emailIndex = headers.indexOf("email");
    if (emailIndex === -1) {
      return new Set<string>();
    }

    const emails = new Set<string>();
    for (let i = 1; i < lines.length; i += 1) {
      const line = lines[i];
      if (!line) {
        continue;
      }

      const fields = parseCsvLine(line);
      const email = (fields[emailIndex] ?? "").trim().toLowerCase();
      if (email) {
        emails.add(email);
      }
    }

    return emails;
  } catch {
    return new Set<string>();
  }
}

function buildCsvRow(headers: string[], row: ContactRow) {
  return (
    headers
      .map((header) => escapeCsvValue((row[header] ?? "").toString()))
      .join(",") + "\n"
  );
}

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, message: "server is healthy" });
});

app.post("/api/fetch", async (req, res) => {
  try {
    const {
      url,
      school_rank,
      school_name,
      school_wikipedia_url,
      athletics_site_url,
    } = req.body as {
      url?: string;
      school_rank?: string | number;
      school_name?: string;
      school_wikipedia_url?: string;
      athletics_site_url?: string;
    };

    if (!url || typeof url !== "string") {
      return res.status(400).json({ ok: false, error: "Missing url" });
    }

    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return res.status(400).json({ ok: false, error: "Invalid URL" });
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

    const response = await fetch(parsed.toString(), {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome Safari",
      },
      signal: controller.signal,
    }).finally(() => clearTimeout(timeoutId));

    if (!response.ok) {
      return res.status(400).json({
        ok: false,
        error: `Fetch failed: ${response.status} ${response.statusText}`,
      });
    }

    const html = await response.text();

    const $ = cheerio.load(html);
    $("script, style, noscript").remove();

    const main = $("#mw-content-text");
    const rawText = (main.length ? main : $("body")).text();

    const text = rawText.replace(/\s+/g, " ").trim();
    const preview = text.slice(0, 2000);

    return res.json({
      ok: true,
      url: parsed.toString(),
      preview,
      length: text.length,
    });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: err instanceof Error ? err.message : "Unknown error",
    });
  }
});

app.post("/api/extract-contacts", async (req, res) => {
  try {
    const {
      url,
      school_rank,
      school_name,
      school_wikipedia_url,
      athletics_site_url,
    } = req.body as {
      url?: string;
      school_rank?: string | number;
      school_name?: string;
      school_wikipedia_url?: string;
      athletics_site_url?: string;
    };

    if (!url || typeof url !== "string") {
      return res.status(400).json({ ok: false, error: "Missing url" });
    }

    if (!openai) {
      return res
        .status(500)
        .json({ ok: false, error: "OPENAI_API_KEY not set in server/.env" });
    }

    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return res.status(400).json({ ok: false, error: "Invalid URL" });
    }

    // Fetch HTML ourselves
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

    const response = await fetch(parsed.toString(), {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome Safari",
      },
      signal: controller.signal,
    }).finally(() => clearTimeout(timeoutId));

    if (!response.ok) {
      return res.status(400).json({
        ok: false,
        error: `Fetch failed: ${response.status} ${response.statusText}`,
      });
    }

    const html = await response.text();

    // Extract readable text (try common content areas first; #mw-content-text is Wikipedia-specific)
    const $ = cheerio.load(html);
    $("script, style, noscript").remove();

    const contentEl =
      $("#mw-content-text").length > 0
        ? $("#mw-content-text")
        : $("main").length > 0
          ? $("main")
          : $('article, [role="main"], .content, .main-content').first();
    const rawText = contentEl.length > 0 ? contentEl.text() : $("body").text();
    const pageText = rawText.replace(/\s+/g, " ").trim();
    const pageTitle = $("title").first().text().trim();
    const pageH1 = $("h1").first().text().trim();
    const ogSiteName = $("meta[property='og:site_name']").attr("content")?.trim() ?? "";

    // Keep it reasonable
    const trimmedText = pageText.slice(0, 25000);

    if (!trimmedText || trimmedText.length < 50) {
      return res.status(400).json({
        ok: false,
        error:
          "Page has little or no extractable text. The site may be JavaScript-rendered (SPA) or block scrapers.",
        pageTitle,
        textLength: trimmedText.length,
      });
    }

    const prompt = `
You are extracting PUBLIC contact information from a university athletics or administration directory page.

Return JSON only. No extra text. No markdown fences.

Return this JSON shape exactly:
{
  "contacts": [
    {
      "school_rank": "",
      "school_name": "",
      "school_wikipedia_url": "",
      "athletics_site_url": "",
      "directory_url": "",
      "contact_name": "",
      "title": "",
      "department": "",
      "email": "",
      "phone": "",
      "location": "",
      "confidence": "",
      "why_selected": "",
      "source_urls": "",
      "notes": "",
      "status": "",
      "instagram": "",
      "facebook": ""
    }
  ]
}

Rules:
- Only include contacts that appear in the provided text.
- If a field is not found, use "".
- directory_url MUST be the URL below.
- source_urls can be one or more URLs (pipe-separated) that support the contact.
- school_name MUST be included for every contact and MUST match the current directory URL context.
- Do NOT mix contacts or school names from other schools or previous pages.
- Only include Instagram/Facebook profile URLs that contain the person's name.

DIRECTORY URL:
${parsed.toString()}

PAGE TEXT:
${trimmedText}
`.trim();

    let result;
    try {
      result = await withTimeout(
        openai.chat.completions.create({
          model: "gpt-4o-mini",
          response_format: { type: "json_object" },
          messages: [
            {
              role: "system",
              content:
                "You extract structured JSON only. No extra text, no markdown.",
            },
            { role: "user", content: prompt },
          ],
        }),
        OPENAI_TIMEOUT_MS,
        "OpenAI request"
      );
    } catch (apiErr) {
      const msg = apiErr instanceof Error ? apiErr.message : String(apiErr);
      console.error("OpenAI API error:", msg);
      return res.status(500).json({
        ok: false,
        error: `OpenAI API failed: ${msg}`,
      });
    }

    const text = result.choices[0]?.message?.content ?? "";
    if (!text.trim()) {
      return res.status(500).json({
        ok: false,
        error: "OpenAI returned empty response",
      });
    }
    const cleaned = stripJsonFences(text);

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(cleaned);
    } catch {
      return res.status(200).json({
        ok: false,
        error: "Model did not return valid JSON",
        raw: text,
      });
    }

    const dataDir = await ensureDataDir();
    const rankData = await loadSchoolRanks();
    const matchedSchool = findSchoolRank(
      [
        school_name ?? "",
        pageTitle,
        pageH1,
        ogSiteName,
        hostnameToken(parsed.hostname),
      ],
      rankData
    );
    const allRecordsPath = path.join(dataDir, "all_records.csv");
    const contactInfoPath = path.join(dataDir, "contacts_with_email.csv");

    const contacts = Array.isArray((parsedJson as { contacts?: unknown }).contacts)
      ? ((parsedJson as { contacts?: ContactRow[] }).contacts ?? [])
      : [];

    await ensureCsvFile(allRecordsPath, CONTACT_HEADERS);
    await ensureCsvFile(contactInfoPath, CONTACT_HEADERS);

    const existingEmails = await readExistingEmails(contactInfoPath);

    let allRecordsPayload = "";
    let contactInfoPayload = "";
    const duplicates: { email: string; contact_name: string }[] = [];

    for (const contact of contacts) {
      const normalized: ContactRow = {};
      for (const header of CONTACT_HEADERS) {
        const value = contact?.[header];
        normalized[header] = typeof value === "string" ? value : value ? String(value) : "";
      }

      if (!normalized.school_rank && school_rank !== undefined) {
        normalized.school_rank = String(school_rank);
      }
      if (!normalized.school_rank && matchedSchool) {
        normalized.school_rank = matchedSchool.rank;
      }
      if (!normalized.school_rank && normalized.school_name) {
        const contactMatch = findSchoolRank([normalized.school_name], rankData);
        if (contactMatch) {
          normalized.school_rank = contactMatch.rank;
        }
      }
      if (!normalized.school_name) {
        normalized.school_name = school_name ?? matchedSchool?.name ?? "";
      }
      if (!normalized.school_wikipedia_url) {
        normalized.school_wikipedia_url = school_wikipedia_url ?? "";
      }
      if (!normalized.athletics_site_url) {
        normalized.athletics_site_url = athletics_site_url ?? "";
      }
      if (!normalized.directory_url) {
        normalized.directory_url = parsed.toString();
      }
      if (!normalized.status) {
        normalized.status = "ok";
      }

      if (!normalized.source_urls) {
        normalized.source_urls = parsed.toString();
      }

      if (!normalized.instagram) {
        normalized.instagram = findSocialUrl(
          html,
          "instagram",
          normalized.contact_name ?? ""
        );
      }

      if (!normalized.facebook) {
        normalized.facebook = findSocialUrl(
          html,
          "facebook",
          normalized.contact_name ?? ""
        );
      }

      const email = (normalized.email ?? "").trim().toLowerCase();

      if (email && existingEmails.has(email)) {
        duplicates.push({
          email,
          contact_name: normalized.contact_name ?? "",
        });
        console.log(`Duplicate skipped: ${email} (${normalized.contact_name ?? "unknown"})`);
        continue;
      }

      allRecordsPayload += buildCsvRow(CONTACT_HEADERS, normalized);

      if (email) {
        contactInfoPayload += buildCsvRow(CONTACT_HEADERS, normalized);
        existingEmails.add(email);
      }
    }

    if (allRecordsPayload) {
      await fs.appendFile(allRecordsPath, allRecordsPayload, "utf8");
    }

    if (contactInfoPayload) {
      await fs.appendFile(contactInfoPath, contactInfoPayload, "utf8");
    }

    const addedCount = contacts.length - duplicates.length;
    return res.json({
      ok: true,
      data: parsedJson,
      duplicates,
      addedCount,
      duplicateCount: duplicates.length,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Unknown error";
    console.error("Extract-contacts error:", msg);
    if (err instanceof Error && err.stack) {
      console.error(err.stack);
    }
    return res.status(500).json({
      ok: false,
      error: msg,
    });
  }
});

app.listen(PORT, () => {
  console.log(`✅ Server running on http://localhost:${PORT}`);
});
