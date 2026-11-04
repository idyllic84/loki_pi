/**
 * Request-body rewriting for Loki's Anthropic `/v1/messages` endpoint.
 *
 * Loki is stricter than the public Anthropic API. The differences below were
 * measured against the live endpoint, not inferred:
 *
 *   thinking: {type:"enabled", budget_tokens}  -> 400 invalid_body
 *   thinking: {type:"disabled"}                -> 400 invalid_body  (5.5 models only)
 *   thinking: {type:"adaptive"} / omitted      -> 200
 *
 * Anthropic documents the same constraint for adaptive-thinking models:
 * `"thinking.type.enabled" is not supported for this model. Use
 * "thinking.type.adaptive" and "output_config.effort" to control thinking behavior.`
 * Loki surfaces it as a generic `invalid_body`.
 *
 * Models are sent exactly as selected; there is no model-id remapping.
 */

import { createHash, randomUUID } from "node:crypto";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai/compat";
import { DROP_FIELDS } from "./config.ts";

const HASH_INPUT_LIMIT = 4096;

/**
 * Deterministic conversation id derived from the system prompt and the first
 * user message, so one conversation keeps a stable `X-ConversationId` across
 * turns.
 */
export function deriveConversationId(context: TranscriptContext): string {
	try {
		const hash = createHash("sha256");
		hash.update((getCurrentSystemPrompt(context.messages) || "").slice(0, HASH_INPUT_LIMIT), "utf8");
		for (const message of context.messages) {
			if (message.role !== "user") continue;
			const content = typeof message.content === "string" ? message.content : JSON.stringify(message.content);
			hash.update(content.slice(0, HASH_INPUT_LIMIT), "utf8");
			break;
		}
		const hex = hash.digest().subarray(0, 16).toString("hex");
		return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
	} catch {
		return randomUUID();
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

/**
 * Lift per-message `output_config` to the top level and drop the empty system
 * messages pi emits for mid-conversation effort markers; Loki's `/v1/messages`
 * accepts only `user` and `assistant` roles in `messages[]`.
 */
function normalizeMessages(body: Record<string, unknown>): void {
	if (!Array.isArray(body.messages)) return;
	const cleaned: unknown[] = [];
	for (const raw of body.messages) {
		if (!isRecord(raw)) {
			cleaned.push(raw);
			continue;
		}
		const message = { ...raw };
		if ("output_config" in message) {
			const perMessage = message.output_config;
			delete message.output_config;
			if (isRecord(perMessage)) {
				const top = isRecord(body.output_config) ? body.output_config : {};
				body.output_config = { ...top, ...perMessage };
			}
		}
		if (message.role === "system" && Array.isArray(message.content) && message.content.length === 0) continue;
		cleaned.push(message);
	}
	body.messages = cleaned;
}

/** Coerce `thinking` into a shape Loki accepts for `modelId`. */
function normalizeThinking(body: Record<string, unknown>, modelId: string): void {
	if (!isRecord(body.thinking)) return;
	const thinking = { ...body.thinking };
	// Loki does not accept Anthropic's prefix-mismatch controls.
	delete thinking.block_binding;

	if (thinking.type === "enabled") {
		body.thinking = {
			type: "adaptive",
			display: typeof thinking.display === "string" ? thinking.display : "summarized",
		};
	} else if (thinking.type === "disabled" && isAlwaysThinkingModel(modelId)) {
		// Always-on adaptive thinking models reject an explicit disable.
		delete body.thinking;
	} else {
		body.thinking = thinking;
	}

	// Temperature is rejected alongside adaptive thinking.
	if (isRecord(body.thinking) && body.thinking.type === "adaptive") delete body.temperature;
}

function isAlwaysThinkingModel(modelId: string): boolean {
	return modelId.includes("5.5") || modelId.includes("5-5");
}

/**
 * Rewrite an Anthropic request body for Loki.
 *
 * `catalogModelId` is the selected model, used when the payload omits `model`.
 */
export function sanitizeLokiAnthropicPayload(rawPayload: unknown, catalogModelId: string): Record<string, unknown> {
	if (!isRecord(rawPayload)) return {};
	const body = { ...rawPayload };

	const modelId = String(body.model || catalogModelId);
	body.model = modelId;

	normalizeMessages(body);

	// `fallbacks` is an Anthropic server-side fallback list Loki does not implement.
	for (const key of Object.keys(body)) {
		if (DROP_FIELDS.has(key) || key === "fallbacks") delete body[key];
	}

	normalizeThinking(body, modelId);
	return body;
}
