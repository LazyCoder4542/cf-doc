/**
 * Welcome to Cloudflare Workers! This is your first worker.
 *
 * - Run `npm run dev` in your terminal to start a development server
 * - Open a browser tab at http://localhost:8787/ to see your worker in action
 * - Run `npm run deploy` to publish your worker
 *
 * Bind resources to your worker in `wrangler.jsonc`. After adding bindings, a type definition for the
 * `Env` object can be regenerated with `npm run cf-typegen`.
 *
 * Learn more at https://developers.cloudflare.com/workers/
 */


// ============================================
// CF Recommender — Cloudflare Worker API
// ============================================
// Routes:
//   POST /api/recommend  → Get AI problem recommendations
//   POST /api/solved     → Mark a problem as solved
//   GET  /api/history    → Get solved problems history
//   GET  /api/profile    → Fetch Codeforces user profile
//   Everything else      → Served from ./public (static assets)
// ============================================

// ============================================
// Type definitions
// ============================================

export interface Env {
  AI: Ai;
  SOLVED_PROBLEMS: KVNamespace;
}

interface RecommendRequest {
  handle: string;
  weakTopics?: string[];
}

interface MarkSolvedRequest {
  handle: string;
  problemId: string;
}

interface Problem {
  problemId: string;
  name: string;
  rating: number;
  topic: string;
  url: string;
  hint: string;
}

interface RecommendResponse {
  handle: string;
  rating: number;
  solved: string[];
  recommendations: Problem[];
	analysis?: WeaknessReport;
  raw?: string;
}

interface SolvedResponse {
  success: boolean;
  handle: string;
  solved: string[];
}

interface HistoryResponse {
  handle: string;
  solved: string[];
}

interface ProfileResponse {
  handle: string;
  rating: number;
}

interface ErrorResponse {
  error: string;
}

interface CodeforcesUserInfo {
  status: string;
  result?: Array<{
    handle: string;
    rating?: number;
    maxRating?: number;
    rank?: string;
    maxRank?: string;
    contribution?: number;
    registrationTimeSeconds?: number;
  }>;
}

interface CodeforcesSubmission {
  id: number;
  contestId?: number;
  problem: {
    contestId?: number;
    index: string;
    name: string;
    rating?: number;
    tags: string[];
  };
  verdict?: string;
}

interface CodeforcesSubmissionsResponse {
  status: string;
  result?: CodeforcesSubmission[];
}

interface TopicAnalysis {
  topic: string;
  solved: number;
  attempted: number;
  avgSolvedRating: number;
  avgFailedRating: number;
  weaknessScore: number; // 0 (strong) to 1 (very weak)
}

interface WeaknessReport {
  topics: TopicAnalysis[];
  solvedProblemIds: string[];
  totalSolved: number;
  totalAttempted: number;
}

interface AiTextResponse {
  response: string;
}

// ============================================
// CORS headers
// ============================================

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function jsonResponse<T>(data: T, status: number = 200): Response {
  return Response.json(data, {
    status,
    headers: CORS_HEADERS,
  });
}

function errorResponse(message: string, status: number = 400): Response {
  return jsonResponse<ErrorResponse>({ error: message }, status);
}

// ============================================
// Main Worker entry point
// ============================================

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // Handle CORS preflight
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: CORS_HEADERS });
    }

    try {
      switch (true) {
        case url.pathname === "/api/recommend" && request.method === "POST":
          return await handleRecommend(request, env);

        case url.pathname === "/api/solved" && request.method === "POST":
          return await handleMarkSolved(request, env);

        case url.pathname.startsWith("/api/history"):
          return await handleHistory(url, env);

        case url.pathname.startsWith("/api/profile"):
          return await handleProfile(url);

				case url.pathname.startsWith("/api/analyze"):
          return await handleAnalyze(url);

        default:
          // Static assets are handled by the [assets] binding in wrangler.toml
          return new Response("Not found", { status: 404 });
      }
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Internal server error";
      return errorResponse(message, 500);
    }
  },
} satisfies ExportedHandler<Env>;

// ============================================
// POST /api/recommend
// Body: { handle: string, weakTopics?: string[] }
// ============================================

async function handleRecommend(request: Request, env: Env): Promise<Response> {
  const body = (await request.json()) as Partial<RecommendRequest>;
  const { handle, weakTopics } = body;

  if (!handle) {
    return errorResponse("Please provide a Codeforces handle");
  }

  // 1. Fetch user rating from Codeforces API
  const rating = await fetchUserRating(handle);

  // 2. Analyze weaknesses from submission history
  const analysis = await analyzeWeaknesses(handle);

  // 3. Get manually tracked solved problems from KV (merged with CF data)
  const kvSolved = await getSolvedProblems(env, handle);
  const allSolved = [...new Set([...analysis.solvedProblemIds, ...kvSolved])];

  // 4. Build prompt — use auto-detected weaknesses, optionally filtered by user's topics
  const prompt = buildPrompt(handle, rating, analysis, weakTopics);

  // 5. Ask Llama 3.3 for recommendations
  const aiResult = await env.AI.run(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    "@cf/meta/llama-3.3-70b-instruct-fp8-fast" as any,
    {
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: prompt },
      ],
      temperature: 0.7,
      max_tokens: 2000,
    }
  );

  const aiResponse = aiResult as AiTextResponse;

  // 6. Parse AI response — try to extract JSON
  let recommendations: Problem[];

  try {
    recommendations = parseAIResponse(aiResponse.response);
  } catch {
    return jsonResponse<RecommendResponse>({
      handle,
      rating,
      solved: allSolved,
      analysis,
      raw: aiResponse.response,
      recommendations: [],
    });
  }

  return jsonResponse<RecommendResponse>({
    handle,
    rating,
    solved: allSolved,
    analysis,
    recommendations,
  });
}

// ============================================
// POST /api/solved
// Body: { handle: string, problemId: string }
// ============================================

async function handleMarkSolved(request: Request, env: Env): Promise<Response> {
  const body = (await request.json()) as Partial<MarkSolvedRequest>;
  const { handle, problemId } = body;

  if (!handle || !problemId) {
    return errorResponse("Please provide handle and problemId");
  }

  const solved = await getSolvedProblems(env, handle);

  if (!solved.includes(problemId)) {
    solved.push(problemId);
    await env.SOLVED_PROBLEMS.put(handle, JSON.stringify(solved));
  }

  return jsonResponse<SolvedResponse>({ success: true, handle, solved });
}

// ============================================
// GET /api/history?handle=LazyCoder000
// ============================================

async function handleHistory(url: URL, env: Env): Promise<Response> {
  const handle = url.searchParams.get("handle");

  if (!handle) {
    return errorResponse("Please provide a handle query parameter");
  }

  const solved = await getSolvedProblems(env, handle);
  return jsonResponse<HistoryResponse>({ handle, solved });
}

// ============================================
// GET /api/profile?handle=LazyCoder000
// ============================================

async function handleProfile(url: URL): Promise<Response> {
  const handle = url.searchParams.get("handle");

  if (!handle) {
    return errorResponse("Please provide a handle query parameter");
  }

  const rating = await fetchUserRating(handle);
  return jsonResponse<ProfileResponse>({ handle, rating });
}

// ============================================
// GET /api/analyze?handle=LazyCoder000
// Returns weakness analysis without recommendations
// ============================================

async function handleAnalyze(url: URL): Promise<Response> {
  const handle = url.searchParams.get("handle");

  if (!handle) {
    return errorResponse("Please provide a handle query parameter");
  }

  const rating = await fetchUserRating(handle);
  const analysis = await analyzeWeaknesses(handle);

  return jsonResponse({ handle, rating, analysis });
}

// ============================================
// Helper functions
// ============================================

async function fetchUserRating(handle: string): Promise<number> {
  const response = await fetch(
    `https://codeforces.com/api/user.info?handles=${encodeURIComponent(handle)}`
  );
  const data = (await response.json()) as CodeforcesUserInfo;

  if (data.status !== "OK" || !data.result?.length) {
    throw new Error(`Codeforces user "${handle}" not found`);
  }

  return data.result[0].rating ?? 800; // Default to 800 if unrated
}

async function getSolvedProblems(env: Env, handle: string): Promise<string[]> {
  const raw = await env.SOLVED_PROBLEMS.get(handle);
  return raw ? (JSON.parse(raw) as string[]) : [];
}

function parseAIResponse(text: string): Problem[] {
  // Try to find a JSON array in the response
  const jsonMatch = text.match(/\[[\s\S]*\]/);
  if (!jsonMatch) {
    throw new Error("Could not parse AI response as JSON");
  }

  const parsed: unknown = JSON.parse(jsonMatch[0]);

  if (!Array.isArray(parsed)) {
    throw new Error("AI response is not an array");
  }

  // Validate each problem has required fields
  return parsed.map((item: unknown): Problem => {
    const p = item as Record<string, unknown>;
    return {
      problemId: String(p.problemId ?? ""),
      name: String(p.name ?? "Unknown"),
      rating: Number(p.rating ?? 0),
      topic: String(p.topic ?? ""),
      url: String(
        p.url ?? `https://codeforces.com/problemset/problem/${String(p.problemId ?? "").replace(/([A-Za-z])/, "/$1")}`
      ),
      hint: String(p.hint ?? "No hint available"),
    };
  });
}

// ============================================
// Weakness analysis from Codeforces submissions
// ============================================

async function analyzeWeaknesses(handle: string): Promise<WeaknessReport> {
  // Fetch last 1000 submissions
  const response = await fetch(
    `https://codeforces.com/api/user.status?handle=${encodeURIComponent(handle)}&count=1000`
  );
  const data = (await response.json()) as CodeforcesSubmissionsResponse;

  if (data.status !== "OK" || !data.result) {
    throw new Error(`Could not fetch submissions for "${handle}"`);
  }

  // Track per-problem best verdict and metadata
  const problemMap = new Map<
    string,
    {
      id: string;
      name: string;
      rating: number;
      tags: string[];
      solved: boolean;
      attempted: boolean;
    }
  >();

  for (const submission of data.result) {
    const contestId = submission.problem.contestId ?? submission.contestId ?? 0;
    const problemId = `${contestId}${submission.problem.index}`;

    const existing = problemMap.get(problemId);

    if (!existing) {
      problemMap.set(problemId, {
        id: problemId,
        name: submission.problem.name,
        rating: submission.problem.rating ?? 0,
        tags: submission.problem.tags,
        solved: submission.verdict === "OK",
        attempted: true,
      });
    } else {
      // If any submission was OK, mark as solved
      if (submission.verdict === "OK") {
        existing.solved = true;
      }
    }
  }

  // Aggregate stats per topic
  const topicStats = new Map<
    string,
    {
      solvedCount: number;
      attemptedUnsolved: number;
      solvedRatings: number[];
      failedRatings: number[];
    }
  >();

  const solvedProblemIds: string[] = [];

  for (const [, problem] of problemMap) {
    if (problem.solved) {
      solvedProblemIds.push(problem.id);
    }

    for (const tag of problem.tags) {
      const stats = topicStats.get(tag) ?? {
        solvedCount: 0,
        attemptedUnsolved: 0,
        solvedRatings: [],
        failedRatings: [],
      };

      if (problem.solved) {
        stats.solvedCount++;
        if (problem.rating > 0) stats.solvedRatings.push(problem.rating);
      } else {
        stats.attemptedUnsolved++;
        if (problem.rating > 0) stats.failedRatings.push(problem.rating);
      }

      topicStats.set(tag, stats);
    }
  }

  // Calculate weakness score per topic
  const topics: TopicAnalysis[] = [];

  for (const [topic, stats] of topicStats) {
    const total = stats.solvedCount + stats.attemptedUnsolved;

    // Skip topics with very few attempts — not enough data
    if (total < 2) continue;

    const weaknessScore =
      total > 0 ? stats.attemptedUnsolved / total : 0;

    const avgSolvedRating =
      stats.solvedRatings.length > 0
        ? Math.round(
            stats.solvedRatings.reduce((a, b) => a + b, 0) /
              stats.solvedRatings.length
          )
        : 0;

    const avgFailedRating =
      stats.failedRatings.length > 0
        ? Math.round(
            stats.failedRatings.reduce((a, b) => a + b, 0) /
              stats.failedRatings.length
          )
        : 0;

    topics.push({
      topic,
      solved: stats.solvedCount,
      attempted: stats.attemptedUnsolved,
      avgSolvedRating,
      avgFailedRating,
      weaknessScore,
    });
  }

  // Sort by weakness score descending — weakest topics first
  topics.sort((a, b) => b.weaknessScore - a.weaknessScore);

  return {
    topics,
    solvedProblemIds,
    totalSolved: solvedProblemIds.length,
    totalAttempted: problemMap.size,
  };
}

// ============================================
// Prompts
// ============================================

const SYSTEM_PROMPT = `You are an expert competitive programming coach specializing in Codeforces problems.

You will receive a detailed analysis of a user's Codeforces submission history, including:
- Their current rating
- Per-topic breakdown: how many problems solved vs attempted-but-unsolved, average ratings for each
- A weakness score (0 = strong, 1 = very weak)

Your job is to recommend specific, real Codeforces problems that target their weakest areas.

RULES:
- Recommend exactly 5 problems
- Each problem should be a REAL Codeforces problem (use actual problem IDs like "1900A", "1734C", etc.)
- Prioritize topics with the highest weakness scores
- For weak topics, target problems slightly above their avg solved rating for that topic
- Do NOT recommend problems the user has already solved
- For each problem, give a hint that guides thinking WITHOUT spoiling the solution
- Respond with ONLY a JSON array, no other text

JSON format:
[
  {
    "problemId": "1900A",
    "name": "Cover in Water",
    "rating": 1200,
    "topic": "greedy",
    "url": "https://codeforces.com/problemset/problem/1900/A",
    "hint": "Think about what happens when you have consecutive empty cells..."
  }
]`;

function buildPrompt(
  handle: string,
  rating: number,
  analysis: WeaknessReport,
  manualTopics?: string[]
): string {
  const lines: string[] = [
    `Codeforces handle: ${handle}`,
    `Current rating: ${rating}`,
    `Total problems solved: ${analysis.totalSolved}`,
    `Total problems attempted: ${analysis.totalAttempted}`,
    "",
    "=== TOPIC ANALYSIS (sorted by weakness, weakest first) ===",
  ];

  // Take top 10 topics to keep prompt concise
  const relevantTopics = manualTopics?.length
    ? analysis.topics.filter((t) => manualTopics.includes(t.topic))
    : analysis.topics;

  const topTopics = relevantTopics.slice(0, 10);

  for (const t of topTopics) {
    const line = [
      `• ${t.topic}:`,
      `solved ${t.solved},`,
      `failed ${t.attempted},`,
      `weakness ${(t.weaknessScore * 100).toFixed(0)}%`,
    ];

    if (t.avgSolvedRating > 0) {
      line.push(`| avg solved rating: ${t.avgSolvedRating}`);
    }
    if (t.avgFailedRating > 0) {
      line.push(`| avg failed rating: ${t.avgFailedRating}`);
    }

    lines.push(line.join(" "));
  }

  if (analysis.solvedProblemIds.length > 0) {
    // Send only last 50 solved IDs to avoid hitting token limits
    const recentSolved = analysis.solvedProblemIds.slice(-50);
    lines.push("");
    lines.push(
      `Recently solved (DO NOT recommend these): ${recentSolved.join(", ")}`
    );
  }

  const minRating = Math.max(800, rating - 100);
  const maxRating = rating + 300;
  lines.push("");
  lines.push(
    `Recommend 5 problems targeting my weakest topics. Difficulty range: ${minRating} to ${maxRating}.`
  );

  return lines.join("\n");
}
