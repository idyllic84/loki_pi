/**
 * Lightweight error-trace extraction and local logging for Loki HTTP failures.
 *
 * Captures server-generated correlation headers (`request-id`, `x-correlationid`,
 * `ms-cv`) and the request's `X-ConversationId` without sending extra request
 * headers or logging sensitive payloads/tokens.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const MAX_LOG_BYTES = 512 * 1024;

export interface LokiTrace {
	requestId?: string;
	correlationId?: string;
	msCv?: string;
	conversationId?: string;
}

export interface LokiErrorRecord {
	operation: string;
	endpoint?: string;
	model?: string;
	status?: number;
	trace: LokiTrace;
	message: string;
}

export function getErrorLogPath(): string {
	const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
	return join(agentDir, "loki-errors.log");
}

function getHeader(headers: Headers | Record<string, string> | undefined, name: string): string | undefined {
	if (!headers) return undefined;
	if (typeof (headers as Headers).get === "function") {
		const v = (headers as Headers).get(name)?.trim();
		return v || undefined;
	}
	const low = name.toLowerCase();
	for (const [k, v] of Object.entries(headers)) {
		if (k.toLowerCase() === low && typeof v === "string" && v.trim()) return v.trim();
	}
	return undefined;
}

export function extractLokiTrace(
	headers: Headers | Record<string, string> | undefined,
	conversationId?: string,
): LokiTrace {
	return {
		requestId: getHeader(headers, "request-id") || getHeader(headers, "x-ms-request-id") || getHeader(headers, "x-request-id"),
		correlationId: getHeader(headers, "x-correlationid") || getHeader(headers, "x-ms-correlation-request-id"),
		msCv: getHeader(headers, "ms-cv"),
		conversationId: conversationId?.trim() || undefined,
	};
}

export function formatLokiTrace(trace: LokiTrace): string {
	const parts: string[] = [];
	if (trace.requestId) parts.push(`request-id=${trace.requestId}`);
	if (trace.correlationId) parts.push(`x-correlationid=${trace.correlationId}`);
	if (trace.msCv) parts.push(`ms-cv=${trace.msCv}`);
	if (trace.conversationId) parts.push(`conversation-id=${trace.conversationId}`);
	return parts.length > 0 ? `[${parts.join(", ")}]` : "";
}

export function recordLokiError(record: LokiErrorRecord): void {
	try {
		const path = getErrorLogPath();
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		if (existsSync(path) && statSync(path).size > MAX_LOG_BYTES) {
			const content = readFileSync(path, "utf8");
			const half = content.slice(Math.floor(content.length / 2));
			const nl = half.indexOf("\n");
			writeFileSync(path, nl >= 0 ? half.slice(nl + 1) : half, { encoding: "utf8", mode: 0o600 });
		}
		const entry = {
			timestamp: new Date().toISOString(),
			operation: record.operation,
			...(record.endpoint ? { endpoint: record.endpoint } : {}),
			...(record.model ? { model: record.model } : {}),
			...(record.status !== undefined ? { status: record.status } : {}),
			...(record.trace.requestId ? { requestId: record.trace.requestId } : {}),
			...(record.trace.correlationId ? { correlationId: record.trace.correlationId } : {}),
			...(record.trace.msCv ? { msCv: record.trace.msCv } : {}),
			...(record.trace.conversationId ? { conversationId: record.trace.conversationId } : {}),
			message: record.message.slice(0, 500),
		};
		appendFileSync(path, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
	} catch {
		// Never break the main error path because local log writing failed.
	}
}
