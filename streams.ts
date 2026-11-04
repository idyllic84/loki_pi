/**
 * Thin wrapper around pi's built-in API implementations.
 *
 * Request conversion, SSE parsing, tool handling, usage accounting and
 * cancellation are all delegated to pi. This layer only adds Loki's required
 * headers and rewrites the Anthropic request body before it is sent.
 */

import type {
	AssistantMessageEventStream,
	Model,
	ProviderHeaders,
	SimpleStreamOptions,
	StreamOptions,
	TranscriptContext,
} from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/compat";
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

/**
 * Turn a setup failure into a terminal `error` event.
 *
 * Only failures before the inner stream starts reach this path; once the inner
 * stream is running it emits its own terminal event.
 */
function errorStream(model: Model<LokiApi>, error: unknown): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();
	stream.push({
		type: "error",
		reason: "error",
		error: {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "error",
			errorMessage: error instanceof Error ? error.message : String(error),
			timestamp: Date.now(),
		},
	});
	stream.end();
	return stream;
}

/** Forward every event of `inner` to `outer`, ending `outer` when `inner` ends. */
function pipe(
	model: Model<LokiApi>,
	outer: AssistantMessageEventStream,
	run: () => AssistantMessageEventStream,
): void {
	void (async () => {
		try {
			for await (const event of run()) outer.push(event);
			outer.end();
		} catch (error) {
			for await (const event of errorStream(model, error)) outer.push(event);
			outer.end();
		}
	})();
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
	const wrap =
		<TOptions extends StreamOptions>(
			call: (model: Model<TApi>, context: TranscriptContext, options?: TOptions) => AssistantMessageEventStream,
		) =>
		(model: Model<TApi>, context: TranscriptContext, options?: TOptions): AssistantMessageEventStream => {
			const outer = createAssistantMessageEventStream();
			pipe(model, outer, () => call(model, context, withLokiOptions(model, context, options)));
			return outer;
		};

	return {
		stream: wrap<StreamOptions>((model, context, options) => inner.stream(model, context, options)),
		streamSimple: wrap<SimpleStreamOptions>((model, context, options) => inner.streamSimple(model, context, options)),
	};
}
