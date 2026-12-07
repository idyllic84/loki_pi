/**
 * Thin wrapper around pi's built-in API implementations.
 *
 * Request conversion, SSE parsing, tool handling, usage accounting and
 * cancellation are all delegated to pi. This layer only adds Loki's required
 * headers and rewrites the Anthropic request body before it is sent.
 */

import {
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

/** Add Loki headers and install the payload hook, preserving any caller hook. */
function withLokiOptions<TOptions extends StreamOptions>(
	model: Model<LokiApi>,
	context: TranscriptContext,
	options: TOptions | undefined,
): TOptions {
	const headers: ProviderHeaders = {
		...LOKI_HEADERS,
		...model.headers,
		...options?.headers,
		"X-ConversationId": options?.sessionId || deriveConversationId(context),
	};
	const isAnthropic = model.api === "anthropic-messages";

	return {
		...options,
		headers,
		onPayload: async (payload, payloadModel) => {
			// Only the Anthropic body needs rewriting; the OpenAI Responses body is
			// already in a shape Loki accepts.
			const next: unknown = isAnthropic ? sanitizeLokiAnthropicPayload(payload, model.id) : payload;
			return (await options?.onPayload?.(next, payloadModel)) ?? next;
		},
	} as TOptions;
}

interface ApiStreams<TApi extends LokiApi> {
	stream(model: Model<TApi>, context: TranscriptContext, options?: StreamOptions): AssistantMessageEventStream;
	streamSimple(
		model: Model<TApi>,
		context: TranscriptContext,
		options?: SimpleStreamOptions,
	): AssistantMessageEventStream;
}

/** Wrap a built-in API implementation so every request carries Loki's options. */
export function wrapLokiStreams<TApi extends LokiApi>(inner: ApiStreams<TApi>): ApiStreams<TApi> {
	return {
		stream: (model, context, options) =>
			lazyStream(
				model,
				async () => inner.stream(model, context, withLokiOptions(model, context, options)),
				undefined,
				options?.signal,
			),
		streamSimple: (model, context, options) =>
			lazyStream(
				model,
				async () => inner.streamSimple(model, context, withLokiOptions(model, context, options)),
				undefined,
				options?.signal,
			),
	};
}
