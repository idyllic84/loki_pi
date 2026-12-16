/**
 * Live quota / usage query from Loki `GET /quota`.
 *
 * Queries only the cloud endpoint; never reads or persists local session history.
 */

import { CREDIT_TO_USD, LOKI_HEADERS, UPSTREAM } from "./config.ts";
import { extractLokiTrace, formatLokiTrace, recordLokiError } from "./trace.ts";

/** Loki's `/quota` endpoint currently accepts only API version `2026-09-28`. */
export const LOKI_QUOTA_API_VERSION = "2026-09-28";

export interface LokiQuotaSnapshot {
	source?: string;
	service?: string;
	accessState?: string;
	capacityState?: string;
	hasQuota?: boolean;
	reason?: string | null;
	availableQuantity?: number;
	entitledQuantity?: number;
	usageState?: string;
	usageUnit?: string;
	usageScope?: string;
	consumedQuantity?: number;
	usageQueriedAt?: string;
	usageCycleStart?: string;
	usageResetOn?: string;
}

export interface LokiQuotaResponse {
	quotaSnapshots?: Record<string, LokiQuotaSnapshot | undefined>;
}

/** Fetch live quota snapshots from `<baseUrl>/quota`. */
export async function fetchLokiQuota(
	token: string,
	baseUrl: string = UPSTREAM,
	signal: AbortSignal = AbortSignal.timeout(20_000),
): Promise<Record<string, LokiQuotaSnapshot>> {
	if (!token) {
		throw new Error("Loki is not authenticated. Run /login loki before querying /quota.");
	}
	const normalized = (baseUrl || UPSTREAM).replace(/\/+$/, "");
	const response = await fetch(`${normalized}/quota`, {
		headers: {
			Accept: "application/json",
			Authorization: `Bearer ${token}`,
			...LOKI_HEADERS,
			"X-Llm-Api-Version": LOKI_QUOTA_API_VERSION,
		},
		signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
	});
	if (!response.ok) {
		let detail = "";
		try {
			const errBody = (await response.json()) as { error?: { message?: unknown; code?: unknown } } | null;
			const msg = typeof errBody?.error?.message === "string" ? errBody.error.message.trim() : "";
			const code = typeof errBody?.error?.code === "string" ? errBody.error.code.trim() : "";
			if (msg || code) {
				detail = ` (${[code, msg].filter(Boolean).join(": ")})`;
			}
		} catch {
			// Ignore non-JSON error responses
		}
		const trace = extractLokiTrace(response.headers);
		const suffix = formatLokiTrace(trace);
		const baseMsg = `Loki GET /quota failed: HTTP ${response.status}${detail}.`;
		recordLokiError({ operation: "GET /quota", endpoint: normalized, status: response.status, trace, message: baseMsg });
		throw new Error(`${baseMsg}${suffix ? ` ${suffix}` : ""}`);
	}

	let body: LokiQuotaResponse | null;
	try {
		body = (await response.json()) as LokiQuotaResponse | null;
	} catch {
		throw new Error("Invalid Loki /quota JSON response");
	}
	if (!body || !body.quotaSnapshots || typeof body.quotaSnapshots !== "object" || Array.isArray(body.quotaSnapshots)) {
		throw new Error("Invalid Loki /quota response format");
	}

	const result: Record<string, LokiQuotaSnapshot> = {};
	for (const [key, value] of Object.entries(body.quotaSnapshots)) {
		if (value && typeof value === "object" && !Array.isArray(value)) {
			result[key] = value;
		}
	}
	return result;
}

function formatDate(iso: string | undefined): string {
	if (!iso) return "n/a";
	const parsed = new Date(iso);
	if (Number.isNaN(parsed.getTime())) return iso;
	return parsed.toISOString().replace(/\.\d+Z$/, "Z");
}

function formatNumber(n: number): string {
	return n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** Format the cloud `/quota` snapshots for display. */
export function formatLokiQuota(snapshots: Record<string, LokiQuotaSnapshot>, baseUrl: string): string {
	const entries = Object.entries(snapshots);
	if (entries.length === 0) {
		return `Loki /quota (${baseUrl}): no quota snapshots returned.`;
	}

	const lines: string[] = [`Loki Cloud Quota (${baseUrl}/quota):`];
	for (const [bucket, snap] of entries) {
		const consumed = typeof snap.consumedQuantity === "number" ? snap.consumedQuantity : 0;
		const unit = snap.usageUnit || "ai_credits";
		const usd = unit === "ai_credits" ? ` (~$${formatNumber(consumed * CREDIT_TO_USD)})` : "";
		const entitled =
			typeof snap.entitledQuantity === "number" && snap.entitledQuantity >= 0
				? formatNumber(snap.entitledQuantity)
				: "Unlimited";
		const available =
			typeof snap.availableQuantity === "number" && snap.availableQuantity >= 0
				? formatNumber(snap.availableQuantity)
				: "Unlimited";

		lines.push(
			`  [${bucket}] service=${snap.service || "n/a"} | scope=${snap.usageScope || "n/a"} | access=${snap.accessState || "n/a"} | capacity=${snap.capacityState || "n/a"}`,
			`  Consumed : ${formatNumber(consumed)} ${unit}${usd}`,
			`  Limit    : ${entitled} (available: ${available})`,
			`  Cycle    : ${formatDate(snap.usageCycleStart)} -> ${formatDate(snap.usageResetOn)}`,
			`  Queried  : ${formatDate(snap.usageQueriedAt)}`,
		);
	}
	return lines.join("\n");
}
