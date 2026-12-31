import type { DecisionInputBlock, QuestionConfig } from "./types";

const QUESTION_KEY_REGEX = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_INLINE_BASE64_CHARS = 10_000_000;
const ALLOWED_MIME_PREFIXES = ["image/", "audio/", "video/"];

function isAllowedMimeType(mime: unknown): boolean {
  if (typeof mime !== "string" || !mime.trim()) return false;
  const lower = mime.toLowerCase().trim();
  return lower === "application/pdf" || ALLOWED_MIME_PREFIXES.some((p) => lower.startsWith(p));
}

function isSafeHttpsUri(uri: unknown): boolean {
  if (typeof uri !== "string") return false;
  try {
    const parsed = new URL(uri.trim());
    return parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export type ValidationResult = {
  valid: boolean;
  errors: string[];
  warnings: string[];
};

/**
 * Validates option keys according to Gemini Decisions API rules:
 * 1..128 chars, <= 512 UTF-8 bytes, no leading/trailing ASCII spaces,
 * no control chars, no non-ASCII whitespace.
 */
export function isValidOptionKey(key: string): { valid: boolean; reason?: string } {
  if (!key || key.length === 0) {
    return { valid: false, reason: "Option key cannot be empty." };
  }
  if (key.length > 128) {
    return { valid: false, reason: "Option key exceeds 128 characters." };
  }
  if (new TextEncoder().encode(key).length > 512) {
    return { valid: false, reason: "Option key exceeds 512 UTF-8 bytes." };
  }
  if (key !== key.trim()) {
    return { valid: false, reason: "Option key cannot have leading or trailing spaces." };
  }
  if (/[\u0000-\u001F\u007F]/.test(key)) {
    return { valid: false, reason: "Option key cannot contain control characters." };
  }
  // Reject non-ASCII whitespace while allowing internal ASCII spaces
  if (/[^\S ]/.test(key)) {
    return { valid: false, reason: "Option key cannot contain tabs, newlines, or non-ASCII whitespace." };
  }
  return { valid: true };
}

/**
 * Validates the full Decisions API payload before dispatching to Google GenAI SDK.
 */
export function validateDecisionRequest(
  inputBlocks: DecisionInputBlock[],
  questions: QuestionConfig[],
): ValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!Array.isArray(inputBlocks) || !Array.isArray(questions)) {
    return {
      valid: false,
      errors: ["inputBlocks and questions must be arrays."],
      warnings: [],
    };
  }

  let hasContent = false;
  for (const block of inputBlocks) {
    if (!block || typeof block !== "object") {
      errors.push("Each input block must be an object.");
      continue;
    }
    if (block.type === "text") {
      if (typeof block.text === "string" && block.text.trim().length > 0) {
        hasContent = true;
      }
      continue;
    }
    if (block.type === "image" || block.type === "audio" || block.type === "video" || block.type === "document") {
      if (!isAllowedMimeType(block.mime_type)) {
        errors.push(`Unsupported media MIME type for "${block.type}" block.`);
      }
      if (block.uri !== undefined && block.uri !== "") {
        if (!isSafeHttpsUri(block.uri)) {
          errors.push(`Media block "${block.type}" URI must be a valid HTTPS URL.`);
        } else {
          hasContent = true;
        }
      } else if (typeof block.data === "string" && block.data.length > 0) {
        if (block.data.length > MAX_INLINE_BASE64_CHARS) {
          errors.push(`Inline media payload for "${block.type}" exceeds maximum allowed size.`);
        } else {
          hasContent = true;
        }
      }
      continue;
    }
    errors.push("Unsupported input block type.");
  }

  if (!hasContent) {
    errors.push("Shared input cannot be empty. Provide text, JSON, or a media attachment.");
  }

  if (questions.length === 0) {
    errors.push("At least 1 decision question is required.");
  }
  if (questions.length > 1000) {
    errors.push("A single request supports at most 1,000 questions.");
  }

  const seenKeys = new Set<string>();

  for (const q of questions) {
    if (!q || typeof q !== "object" || typeof q.id !== "string" || typeof q.instructions !== "string") {
      errors.push("Each question must be an object with string id and instructions.");
      continue;
    }
    if (!QUESTION_KEY_REGEX.test(q.id)) {
      errors.push(
        `Question key "${q.id}" must be 1–64 ASCII characters matching [A-Za-z0-9_-]+.`,
      );
    }
    if (seenKeys.has(q.id)) {
      errors.push(`Duplicate question key "${q.id}". Keys must be unique.`);
    }
    seenKeys.add(q.id);

    if (!q.instructions.trim()) {
      errors.push(`Question "${q.id}" is missing instructions.`);
    }

    if (q.type === "choice") {
      if (!q.criteria || typeof q.criteria !== "object" || Array.isArray(q.criteria)) {
        errors.push(`Choice question "${q.id}" criteria must be an object map.`);
        continue;
      }
      const optionKeys = Object.keys(q.criteria);
      if (optionKeys.length < 2 || optionKeys.length > 255) {
        errors.push(`Choice question "${q.id}" must have between 2 and 255 options.`);
      }
      for (const optKey of optionKeys) {
        const keyCheck = isValidOptionKey(optKey);
        if (!keyCheck.valid) {
          errors.push(`Question "${q.id}" option "${optKey}": ${keyCheck.reason}`);
        }
        if (optKey === "none_of_the_above" || optKey.startsWith("none_")) {
          warnings.push(
            `Question "${q.id}" uses "${optKey}". Choice option keys are sorted alphabetically by UTF-8 byte order; prefer a non-positional key like "other".`,
          );
        }
      }
    } else if (q.type === "score") {
      if (!Array.isArray(q.criteria)) {
        errors.push(`Score question "${q.id}" criteria must be an array of rubric levels.`);
        continue;
      }
      if (q.criteria.length < 2 || q.criteria.length > 255) {
        errors.push(`Score question "${q.id}" must have between 2 and 255 rubric levels.`);
      }
      if (q.criteria.length > 10) {
        warnings.push(
          `Score question "${q.id}" has ${q.criteria.length} levels; 2–10 levels are recommended for crisp calibration.`,
        );
      }
      q.criteria.forEach((level, idx) => {
        if (typeof level !== "string" || !level.trim()) {
          errors.push(`Score question "${q.id}" level ${idx} cannot be empty.`);
        }
      });
    } else if (q.type !== "noul") {
      errors.push(`Question "${String((q as { id?: unknown }).id ?? "unknown")}" has unsupported type.`);
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  };
}
