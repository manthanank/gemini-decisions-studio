import { NextRequest, NextResponse } from "next/server";
import { GoogleGenAI } from "@google/genai";
import { validateDecisionRequest } from "@/lib/decisions/validation";
import { runSimulatedDecisions } from "@/lib/decisions/simulator";
import type {
  DecisionAnswerResult,
  DecisionEvaluateResponse,
  DecisionInputBlock,
  QuestionConfig,
} from "@/lib/decisions/types";

type EvaluateBody = {
  inputBlocks: DecisionInputBlock[];
  questions: QuestionConfig[];
  forceSimulate?: boolean;
};

function toSdkQuestions(questions: QuestionConfig[]) {
  const map: Record<string, unknown> = {};
  for (const q of questions) {
    if (q.type === "noul") {
      const trueDesc = q.criteria?.true_description?.trim();
      const falseDesc = q.criteria?.false_description?.trim();
      const hasCriteria = Boolean(trueDesc || falseDesc);
      map[q.id] = {
        type: "noul",
        instructions: q.instructions.trim(),
        ...(hasCriteria
          ? {
              criteria: {
                ...(trueDesc ? { true_description: trueDesc } : {}),
                ...(falseDesc ? { false_description: falseDesc } : {}),
              },
            }
          : {}),
      };
    } else if (q.type === "choice") {
      map[q.id] = {
        type: "choice",
        instructions: q.instructions.trim(),
        criteria: q.criteria,
      };
    } else {
      map[q.id] = {
        type: "score",
        instructions: q.instructions.trim(),
        criteria: q.criteria,
      };
    }
  }
  return map;
}

function toSdkInput(inputBlocks: DecisionInputBlock[]) {
  const nonEmptyBlocks = inputBlocks.filter((block) => {
    if (block.type === "text") return block.text.trim().length > 0;
    return Boolean(block.data || block.uri);
  });

  if (nonEmptyBlocks.length === 1 && nonEmptyBlocks[0].type === "text") {
    return nonEmptyBlocks[0].text;
  }

  return nonEmptyBlocks;
}

export async function GET() {
  const hasServerApiKey = Boolean(process.env.GEMINI_API_KEY?.trim());
  return NextResponse.json({
    hasServerApiKey,
    model: "gemini-decision-1",
    apiVersion: "v1beta",
  });
}

const MAX_REQUEST_BYTES = 10 * 1024 * 1024;
const RATE_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_ENTRIES = 1_000;
const rateBuckets = new Map<string, { count: number; resetAt: number }>();

function getClientIp(req: NextRequest): string {
  const xff = req.headers.get("x-forwarded-for");
  if (xff) return xff.split(",")[0]?.trim() || "unknown";
  return req.headers.get("x-real-ip")?.trim() || "unknown";
}

function checkRateLimit(key: string, maxRequests: number): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  const existing = rateBuckets.get(key);
  if (!existing || now >= existing.resetAt) {
    if (rateBuckets.size >= RATE_LIMIT_MAX_ENTRIES) {
      for (const [k, v] of rateBuckets) {
        if (now >= v.resetAt) rateBuckets.delete(k);
      }
      if (rateBuckets.size >= RATE_LIMIT_MAX_ENTRIES) {
        const oldest = rateBuckets.keys().next().value;
        if (oldest !== undefined) rateBuckets.delete(oldest);
      }
    }
    rateBuckets.set(key, { count: 1, resetAt: now + RATE_WINDOW_MS });
    return { allowed: true, retryAfterSec: 0 };
  }
  if (existing.count >= maxRequests) {
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)) };
  }
  existing.count += 1;
  return { allowed: true, retryAfterSec: 0 };
}

export async function POST(req: NextRequest) {
  const declaredLength = Number(req.headers.get("content-length") ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_REQUEST_BYTES) {
    return NextResponse.json({ error: "Request payload exceeds 10 MB limit." }, { status: 413 });
  }

  let rawText: string;
  try {
    rawText = await req.text();
  } catch {
    return NextResponse.json({ error: "Failed to read request body." }, { status: 400 });
  }

  if (Buffer.byteLength(rawText, "utf8") > MAX_REQUEST_BYTES) {
    return NextResponse.json({ error: "Request payload exceeds 10 MB limit." }, { status: 413 });
  }

  let body: EvaluateBody;
  try {
    const parsed: unknown = JSON.parse(rawText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return NextResponse.json({ error: "Request body must be a JSON object." }, { status: 400 });
    }
    body = parsed as EvaluateBody;
  } catch {
    return NextResponse.json({ error: "Invalid JSON request body." }, { status: 400 });
  }

  const inputBlocks = Array.isArray(body.inputBlocks) ? body.inputBlocks : [];
  const questions = Array.isArray(body.questions) ? body.questions : [];
  let validation;
  try {
    validation = validateDecisionRequest(inputBlocks, questions);
  } catch {
    return NextResponse.json({ error: "Malformed decision request payload." }, { status: 400 });
  }

  if (!validation.valid) {
    return NextResponse.json(
      { error: validation.errors[0], details: validation.errors },
      { status: 400 },
    );
  }

  const headerKey = req.headers.get("x-gemini-api-key")?.trim();
  const envKey = process.env.GEMINI_API_KEY?.trim();
  const apiKey = headerKey || envKey;
  const isSimulated = Boolean(body.forceSimulate || !apiKey);

  const ip = getClientIp(req);
  const limit = checkRateLimit(
    `decisions:${isSimulated ? "sim" : "live"}:${ip}`,
    isSimulated ? 60 : 20,
  );
  if (!limit.allowed) {
    return NextResponse.json(
      { error: "Too many evaluation requests. Please wait before retrying." },
      { status: 429, headers: { "Retry-After": String(limit.retryAfterSec) } },
    );
  }

  if (isSimulated) {
    const simulated = runSimulatedDecisions(inputBlocks, questions);
    return NextResponse.json(simulated);
  }

  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    const start = Date.now();
    const ai = new GoogleGenAI({ apiVersion: "v1beta", apiKey });

    const sdkQuestions = toSdkQuestions(questions);
    const sdkInput = toSdkInput(inputBlocks);

    const rawResult = await Promise.race([
      ai.decisions.create({
        model: "gemini-decision-1",
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        input: sdkInput as any,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        questions: sdkQuestions as any,
      }),
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => {
          reject(Object.assign(new Error("Gemini request timed out"), { status: 504 }));
        }, 30_000);
      }),
    ]);

    const latencyMs = Date.now() - start;
    const totalInput = rawResult.usage?.total_input_tokens ?? 0;
    const totalOutput = rawResult.usage?.total_output_tokens ?? 0;
    const modalityTokens =
      rawResult.usage?.input_tokens_by_modality?.map((m) => ({
        modality: m.modality ?? "text",
        tokens: m.tokens ?? 0,
      })) ?? [];

    const responsePayload: DecisionEvaluateResponse = {
      mode: "live",
      model: "gemini-decision-1",
      latencyMs,
      answers: (rawResult.answers ?? {}) as Record<string, DecisionAnswerResult>,
      usage: {
        total_input_tokens: totalInput,
        input_tokens_by_modality: modalityTokens,
        total_output_tokens: totalOutput,
        total_tokens: rawResult.usage?.total_tokens ?? totalInput + totalOutput,
      },
      estimatedPaidCostUsd: (totalInput / 1_000_000) * 0.1,
    };

    return NextResponse.json(responsePayload);
  } catch (err: unknown) {
    console.error(
      "[Gemini Decisions API] Evaluation error:",
      err instanceof Error ? err.message : "Unknown error",
    );
    const status =
      typeof err === "object" &&
      err !== null &&
      "status" in err &&
      typeof (err as { status: unknown }).status === "number"
        ? (err as { status: number }).status
        : 500;
    const safeStatus = status >= 400 && status < 600 ? status : 500;
    const clientMessage =
      safeStatus === 400
        ? "Invalid Gemini Decisions API request parameters."
        : safeStatus === 401 || safeStatus === 403
          ? "Gemini API authentication failed. Verify your API key."
          : safeStatus === 429
            ? "Gemini API rate limit exceeded. Try again shortly or use Simulator Mode."
            : safeStatus === 504
              ? "Gemini API request timed out. Try again or use Simulator Mode."
              : "Failed to evaluate Gemini Decisions API request.";

    return NextResponse.json(
      {
        error: clientMessage,
      },
      { status: safeStatus },
    );
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}
