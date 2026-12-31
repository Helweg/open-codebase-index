import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

// Only built-in provider kinds and the two outcomes can become labels.
type Provider = "custom" | "google" | "ollama" | "openai";
type Outcome = "success" | "failure";
type StartAttempt = (provider: Provider, items: number) => (succeeded: boolean) => void;

const ITEMS = "ocbi_embedding_request_items";
const DURATION = "ocbi_embedding_request_duration_seconds";
const ITEM_BOUNDS = [0, 1, 2, 3, 4, 8, 16, 20, 32, 64, 96, 128, 256, 512, 1024];
const DURATION_BOUNDS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120];

interface Histogram {
  buckets: number[];
  sum: number;
}

interface AttemptStats {
  count: number;
  maxItems: number;
  items: Histogram;
  duration: Histogram;
}

type Observations = Map<Provider, Partial<Record<Outcome, AttemptStats>>>;

function observe(histogram: Histogram, bounds: number[], value: number): void {
  histogram.sum += value;
  const bucket = bounds.findIndex((bound) => value <= bound);
  if (bucket !== -1) histogram.buckets[bucket]++;
}

function appendHistogram(
  lines: string[], name: string, labels: string, bounds: number[], histogram: Histogram, count: number,
): void {
  let cumulative = 0;
  for (const [index, bound] of bounds.entries()) {
    cumulative += histogram.buckets[index];
    lines.push(`${name}_bucket{${labels},le="${bound}"} ${cumulative}`);
  }
  lines.push(
    `${name}_bucket{${labels},le="+Inf"} ${count}`,
    `${name}_sum{${labels}} ${histogram.sum}`,
    `${name}_count{${labels}} ${count}`,
  );
}

function render(observations: Observations): string {
  const lines = [
    `# HELP ${ITEMS} Input items per embedding provider attempt.`,
    `# TYPE ${ITEMS} histogram`,
  ];
  const duration = [
    `# HELP ${DURATION} Seconds spent on an embedding provider attempt.`,
    `# TYPE ${DURATION} histogram`,
  ];
  const maximum = [
    `# HELP ${ITEMS}_max Largest observed input count per embedding provider attempt in this process.`,
    `# TYPE ${ITEMS}_max gauge`,
  ];
  for (const [provider, outcomes] of observations) {
    for (const outcome of ["success", "failure"] as const) {
      const stats = outcomes[outcome];
      if (!stats) continue;
      const labels = `provider="${provider}",outcome="${outcome}"`;
      appendHistogram(lines, ITEMS, labels, ITEM_BOUNDS, stats.items, stats.count);
      appendHistogram(duration, DURATION, labels, DURATION_BOUNDS, stats.duration, stats.count);
      maximum.push(`${ITEMS}_max{${labels}} ${stats.maxItems}`);
    }
  }
  return [...lines, ...duration, ...maximum, ""].join("\n");
}

function publish(file: string, observations: Observations): void {
  const stage = mkdtempSync(join(dirname(file), ".ocbi-embedding-metrics-"));
  try {
    const snapshot = join(stage, "snapshot");
    writeFileSync(snapshot, render(observations));
    renameSync(snapshot, file);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

function createObserver(file: string): StartAttempt {
  const observations: Observations = new Map();
  let pending: NodeJS.Timeout | undefined;
  let warned = false;

  function flush(): void {
    pending = undefined;
    try {
      publish(file, observations);
    } catch {
      if (!warned) {
        warned = true;
        console.warn("[codebase-index] Could not publish embedding request metrics textfile.");
      }
    }
  }

  function schedule(): void {
    pending ??= setTimeout(flush, 1_000).unref();
  }

  // A run that instantiates a provider but only finds cache hits publishes no samples.
  schedule();
  process.once("exit", () => {
    if (pending) flush();
  });

  return (provider, items) => {
    const started = performance.now();
    return (succeeded) => {
      const elapsed = (performance.now() - started) / 1_000;
      const outcome = succeeded ? "success" : "failure";
      let outcomes = observations.get(provider);
      if (!outcomes) {
        outcomes = {};
        observations.set(provider, outcomes);
      }
      const stats = outcomes[outcome] ??= {
        count: 0,
        maxItems: 0,
        items: { buckets: Array<number>(ITEM_BOUNDS.length).fill(0), sum: 0 },
        duration: { buckets: Array<number>(DURATION_BOUNDS.length).fill(0), sum: 0 },
      };
      stats.count++;
      stats.maxItems = Math.max(stats.maxItems, items);
      observe(stats.items, ITEM_BOUNDS, items);
      observe(stats.duration, DURATION_BOUNDS, elapsed);
      schedule();
    };
  };
}

const metricsPath = process.env.OCBI_EMBEDDING_METRICS_FILE;
let observer: StartAttempt | undefined;

export function getEmbeddingRequestObserver(): StartAttempt | undefined {
  if (!metricsPath || !isAbsolute(metricsPath) || !metricsPath.endsWith(".prom")) return undefined;
  return observer ??= createObserver(metricsPath);
}
