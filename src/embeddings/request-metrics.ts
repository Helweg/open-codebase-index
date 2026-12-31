import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { ProviderRequestError } from "../utils/operation-control.js";
import { collectorLookup } from "./collector-lookup.js";

const PROVIDERS = ["custom", "openai", "google", "ollama"] as const;
const OUTCOMES = ["success", "error", "timeout", "cancelled"] as const;
type Provider = typeof PROVIDERS[number];
export type EmbeddingAttemptOutcome = typeof OUTCOMES[number];
export type SettleEmbeddingAttempt = (outcome: EmbeddingAttemptOutcome) => void;
type PushResult = "accepted" | "rejected" | "unconfirmed";
type Job = "ocbi_index" | "ocbi_mcp";

const ITEMS = "ocbi_embedding_request_items";
const DURATION = "ocbi_embedding_request_duration_seconds";
const ITEM_BOUNDS = [...Array.from({ length: 129 }, (_, index) => index), 256, 512, 1024];
const DURATION_BOUNDS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 120];
const PUSH_TIMEOUT_MS = 1_000;

interface Histogram {
  buckets: number[];
  count: number;
  sum: number;
}

interface ProviderStats {
  maxItems: number;
  items: Histogram;
  duration: Partial<Record<EmbeddingAttemptOutcome, Histogram>>;
}

export interface EmbeddingTelemetrySession {
  stopPeriodic(): void;
  close(): Promise<void>;
}

function observe(histogram: Histogram, bucket: number, value: number): void {
  histogram.count++;
  histogram.sum += value;
  if (bucket >= 0) histogram.buckets[bucket]++;
}

function appendHistogram(lines: string[], name: string, labels: string, bounds: number[], histogram: Histogram): void {
  let cumulative = 0;
  for (const [index, bound] of bounds.entries()) {
    cumulative += histogram.buckets[index];
    lines.push(`${name}_bucket{${labels},le="${bound}"} ${cumulative}`);
  }
  lines.push(
    `${name}_bucket{${labels},le="+Inf"} ${histogram.count}`,
    `${name}_sum{${labels}} ${histogram.sum}`,
    `${name}_count{${labels}} ${histogram.count}`,
  );
}

function render(observations: Partial<Record<Provider, ProviderStats>>): string {
  const items = [`# HELP ${ITEMS} Input items per embedding provider attempt.`, `# TYPE ${ITEMS} histogram`];
  const maximum = [`# HELP ${ITEMS}_max Largest observed input count per embedding provider attempt in this process.`, `# TYPE ${ITEMS}_max gauge`];
  const duration = [`# HELP ${DURATION} Seconds spent on an embedding provider attempt.`, `# TYPE ${DURATION} histogram`];
  for (const provider of PROVIDERS) {
    const stats = observations[provider];
    if (!stats) continue;
    const labels = `provider="${provider}"`;
    appendHistogram(items, ITEMS, labels, ITEM_BOUNDS, stats.items);
    maximum.push(`${ITEMS}_max{${labels}} ${stats.maxItems}`);
    for (const outcome of OUTCOMES) {
      const completed = stats.duration[outcome];
      if (completed) appendHistogram(duration, DURATION, `${labels},outcome="${outcome}"`, DURATION_BOUNDS, completed);
    }
  }
  return [...items, ...maximum, ...duration, ""].join("\n");
}

function putSnapshot(url: URL, body: string, cutoff: number): Promise<PushResult> {
  const timeoutMs = Math.floor(cutoff - performance.now());
  if (timeoutMs <= 0) return Promise.resolve("unconfirmed");
  return new Promise<PushResult>((resolve) => {
    const controller = new AbortController();
    const deadline = setTimeout(() => {
      controller.abort();
      resolve("unconfirmed");
    }, timeoutMs);
    function settle(result: PushResult): void {
      clearTimeout(deadline);
      resolve(result);
    }
    try {
      const send = url.protocol === "https:" ? httpsRequest : httpRequest;
      const outbound = send(url, {
        method: "PUT",
        agent: false,
        signal: controller.signal,
        lookup: collectorLookup(controller.signal),
        rejectUnauthorized: true,
        headers: { "Content-Type": "text/plain; version=0.0.4; charset=utf-8", "Content-Length": Buffer.byteLength(body) },
      }, (response) => {
        const status = response.statusCode ?? 0;
        settle(status >= 200 && status < 300 ? "accepted" : "rejected");
        response.destroy();
      });
      outbound.once("error", () => settle("unconfirmed"));
      outbound.end(body);
    } catch {
      controller.abort();
      settle("unconfirmed");
    }
  });
}

class PushgatewayRecorder implements EmbeddingTelemetrySession {
  private readonly observations: Partial<Record<Provider, ProviderStats>> = {};
  private revision = 0;
  private acceptedRevision = 0;
  private attemptedRevision = 0;
  private pending?: Promise<PushResult>;
  private shutdownOverlap?: Promise<PushResult>;
  private periodic?: NodeJS.Timeout;
  private closing?: Promise<void>;
  private warned = false;

  constructor(private readonly target: URL, job: Job) {
    if (job === "ocbi_mcp") {
      this.periodic = setInterval(() => {
        if (!this.pending && this.revision !== this.acceptedRevision) void this.publish(performance.now() + PUSH_TIMEOUT_MS);
      }, 10_000).unref();
    }
  }

  public dispatch(provider: Provider, items: number): SettleEmbeddingAttempt {
    const started = performance.now();
    const stats = this.observations[provider] ??= {
      maxItems: 0,
      items: { buckets: Array<number>(ITEM_BOUNDS.length).fill(0), count: 0, sum: 0 },
      duration: {},
    };
    stats.maxItems = Math.max(stats.maxItems, items);
    observe(stats.items, items <= 128 ? items : ITEM_BOUNDS.findIndex((bound) => items <= bound), items);
    this.revision++;
    return (outcome) => {
      const elapsed = (performance.now() - started) / 1_000;
      observe(stats.duration[outcome] ??= { buckets: Array<number>(DURATION_BOUNDS.length).fill(0), count: 0, sum: 0 },
        DURATION_BOUNDS.findIndex((bound) => elapsed <= bound), elapsed);
      this.revision++;
    };
  }

  private publish(deadline: number): Promise<PushResult> {
    const revision = this.attemptedRevision = this.revision;
    const pending = putSnapshot(this.target, render(this.observations), deadline).then((result) => {
      if (result === "accepted") this.acceptedRevision = revision;
      else if (!this.warned) {
        this.warned = true;
        console.error("[codebase-index] Could not publish embedding request telemetry.");
      }
      this.pending = undefined;
      return result;
    });
    this.pending = pending;
    return pending;
  }

  public stopPeriodic(): void {
    // Preserve the overlapping PUT's outcome even if it settles while MCP
    // releases its leases and closes the transport.
    this.shutdownOverlap ??= this.pending;
    clearInterval(this.periodic);
    this.periodic = undefined;
  }

  public close(): Promise<void> {
    return this.closing ??= this.finalize();
  }

  private async finalize(): Promise<void> {
    this.stopPeriodic();
    const deadline = performance.now() + PUSH_TIMEOUT_MS;
    try {
      // Any earlier publish has its own deadline no later than this deadline.
      // A disconnected or timed-out PUT may already have reached the collector.
      if (this.shutdownOverlap && await this.shutdownOverlap === "unconfirmed") return;
      if (performance.now() < deadline && this.revision !== this.attemptedRevision) await this.publish(deadline);
    } finally {
      if (activeRecorder === this) activeRecorder = undefined;
    }
  }
}

let activeRecorder: PushgatewayRecorder | undefined;

export function startEmbeddingRequestTelemetry(job: Job): EmbeddingTelemetrySession | undefined {
  const configured = process.env.OCBI_EMBEDDING_METRICS_PUSHGATEWAY;
  if (!configured || activeRecorder) return undefined;
  try {
    if (!/^https?:\/\/[^/?#@\s\\]+\/?$/i.test(configured)) throw new Error("Expected a collector origin");
    const url = new URL(configured);
    url.pathname = `/metrics/job/${job}`;
    return activeRecorder = new PushgatewayRecorder(url, job);
  } catch {
    console.error("[codebase-index] Invalid embedding request telemetry collector origin.");
    return undefined;
  }
}

export function beginEmbeddingAttempt(provider: Provider, items: number, signal: AbortSignal): SettleEmbeddingAttempt | undefined {
  if (!activeRecorder || items === 0 || signal.aborted) return undefined;
  return activeRecorder.dispatch(provider, items);
}

export function embeddingAttemptFailure(
  error: unknown, request: AbortSignal, caller: AbortSignal | undefined, abortErrorIsTimeout = false,
): EmbeddingAttemptOutcome {
  if (request.aborted) return caller?.aborted ? "cancelled" : "timeout";
  if (error instanceof ProviderRequestError && error.timedOut) return "timeout";
  if (abortErrorIsTimeout && error instanceof Error && error.name === "AbortError") return "timeout";
  return "error";
}
