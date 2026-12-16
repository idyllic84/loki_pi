/**
 * Thin wrapper around pi's built-in API implementations.
 *
 * Request conversion, SSE parsing, tool handling, usage accounting and
 * cancellation are all delegated to pi. This layer adds Loki's required
 * headers, rewrites the Anthropic request body, and captures server correlation
 * headers (`request-id`, `x-correlationid`, `ms-cv`) via pi's `onResponse` hook
 * so failed requests include actionable trace IDs in both UI/session history
 * and `~/.pi/agent/loki-errors.log`.
 */

import {
	type AssistantMessageEvent,
	type AssistantMessageEventStream,
	lazyStream,
	type Model,
	type ProviderHeaders,
	type SimpleStreamOptions,
	type StreamOptions,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { LOKI_HEADERS, type LokiApi } from "./config.ts";
import { deriveConversationId, sanitizeLokiAnthropicPayload } from "./sanitize.ts";
import { extractLokiTrace, formatLokiTrace, recordLokiError } from "./trace.ts";

interface CapturedResponse {
	status?: number;
	headers?: Record<string, string>;
}

/** Add Loki headers, payload hook, and response-header trace capture. */
function withLokiOptions<TOptions extends StreamOptions>(
	model: Model<LokiApi>,
	context: TranscriptContext,
	options: TOptions | undefined,
): { wrapped: TOptions; conversationId: string; captured: CapturedResponse } {
	const conversationId = options?.sessionId || deriveConversationId(context);
	const headers: ProviderHeaders = {
		...LOKI_HEADERS,
		...model.headers,
		...options?.headers,
		"X-ConversationId": conversationId,
	};
	const isAnthropic = model.api === "anthropic-messages";
	const captured: CapturedResponse = {};

	const wrapped = {
		...options,
		headers,
		onPayload: async (payload: unknown, payloadModel: Model<LokiApi>) => {
			// Only the Anthropic body needs rewriting; the OpenAI Responses body is
			// already in a shape Loki accepts.
			const next: unknown = isAnthropic ? sanitizeLokiAnthropicPayload(payload, model.id) : payload;
			return (await options?.onPayload?.(next, payloadModel)) ?? next;
		},
		onResponse: async (response: { status: number; headers: Record<string, string> }, responseModel: Model<LokiApi>) => {
			captured.status = response?.status;
			captured.headers = response?.headers;
			await options?.onResponse?.(response, responseModel);
		},
	} as TOptions;

	return { wrapped, conversationId, captured };
}

async function* observeErrors(
	source: AsyncIterable<AssistantMessageEvent>,
	model: Model<LokiApi>,
	conversationId: string,
	captured: CapturedResponse,
): AsyncGenerator<AssistantMessageEvent> {
	for await (const event of source) {
		if (event.type === "error" && event.reason !== "aborted") {
			const trace = extractLokiTrace(captured.headers, conversationId);
			const suffix = formatLokiTrace(trace);
			const baseMessage = event.error.errorMessage || "Unknown Loki stream error";
			if (suffix && !baseMessage.includes(suffix)) {
				event.error.errorMessage = `${baseMessage} ${suffix}`;
			}
			recordLokiError({
				operation: `stream:${model.api}`,
				endpoint: model.baseUrl,
				model: model.id,
				status: captured.status,
				trace,
				message: baseMessage,
			});
		}
		yield event;
	}
}

interface ApiStreams<TApi extends LokiApi> {
	stream(model: Model<TApi>, context: TranscriptContext, options?: StreamOptions): AssistantMessageEventStream;
	streamSimple(
		model: Model<TApi>,
		context: TranscriptContext,
		options?: SimpleStreamOptions,
	): AssistantMessageEventStream;
}

/** Wrap a built-in API implementation so every request carries Loki's options and error trace capture. */
export function wrapLokiStreams<TApi extends LokiApi>(inner: ApiStreams<TApi>): ApiStreams<TApi> {
	return {
		stream: (model, context, options) => {
			const { wrapped, conversationId, captured } = withLokiOptions(model, context, options);
			return lazyStream(
				model,
				async () => observeErrors(inner.stream(model, context, wrapped), model, conversationId, captured),
				undefined,
				options?.signal,
			);
		},
		streamSimple: (model, context, options) => {
			const { wrapped, conversationId, captured } = withLokiOptions(model, context, options);
			return lazyStream(
				model,
				async () => observeErrors(inner.streamSimple(model, context, wrapped), model, conversationId, captured),
				undefined,
				options?.signal,
			);
		},
	};
}
