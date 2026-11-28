// Correlated, redacted telemetry (FR-17, NFR-03). Metric names follow OpenTelemetry conventions; an
// OTLP exporter can read `metrics.snapshot()`. Log records carry only redacted correlation fields:
// never raw message text, phone numbers, handles, tokens, signatures or full identity values.

type Labels = Record<string, string>;

class MetricsRegistry {
  private counters = new Map<string, number>();
  private gauges = new Map<string, number>();
  private histograms = new Map<string, number[]>();

  private key(name: string, labels?: Labels): string {
    if (!labels) return name;
    return `${name}{${Object.keys(labels)
      .sort()
      .map((k) => `${k}=${labels[k]}`)
      .join(",")}}`;
  }

  inc(name: string, labels?: Labels, by = 1): void {
    const k = this.key(name, labels);
    this.counters.set(k, (this.counters.get(k) ?? 0) + by);
  }

  set(name: string, value: number, labels?: Labels): void {
    this.gauges.set(this.key(name, labels), value);
  }

  observe(name: string, value: number, labels?: Labels): void {
    const k = this.key(name, labels);
    const arr = this.histograms.get(k) ?? [];
    arr.push(value);
    this.histograms.set(k, arr);
  }

  get(name: string, labels?: Labels): number {
    const k = this.key(name, labels);
    return this.counters.get(k) ?? this.gauges.get(k) ?? 0;
  }

  snapshot() {
    return {
      counters: Object.fromEntries(this.counters),
      gauges: Object.fromEntries(this.gauges),
      histograms: Object.fromEntries(
        [...this.histograms].map(([k, v]) => [k, { count: v.length, max: Math.max(...v) }]),
      ),
    };
  }

  reset(): void {
    this.counters.clear();
    this.gauges.clear();
    this.histograms.clear();
  }
}

export const metrics = new MetricsRegistry();

/** Redacted correlation id: tenant-scoped trace id plus an operation digest prefix only. */
export function correlation(tenantId: string, intentId: string, state?: string) {
  return {
    tenantTraceId: tenantId.slice(0, 8),
    intentId: `${intentId.slice(0, 10)}…`,
    operationDigestPrefix: intentId.slice(0, 10),
    ...(state ? { state } : {}),
  };
}

const FORBIDDEN_KEYS =
  /^(text|message|phone|handle|alias|token|signature|assertion|privateKey|secret|conversationRef|raw.*)$/i;
const SENSITIVE_VALUE = /(\+?\d[\d\s-]{7,}\d)|(0x[0-9a-fA-F]{130,})|(-----BEGIN)/;

export function redact(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (FORBIDDEN_KEYS.test(k)) {
      out[k] = "[REDACTED]";
    } else if (typeof v === "string" && SENSITIVE_VALUE.test(v)) {
      out[k] = "[REDACTED]";
    } else if (typeof v === "string") {
      out[k] = v.replace(/[\r\n]+/g, " "); // log-injection safe
    } else if (v && typeof v === "object" && !Array.isArray(v)) {
      out[k] = redact(v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export interface LogRecord {
  ts: string;
  level: "info" | "warn" | "error";
  event: string;
  fields: Record<string, unknown>;
}

export const logSink: LogRecord[] = [];

export function log(level: LogRecord["level"], event: string, fields: Record<string, unknown> = {}): void {
  const rec = { ts: new Date().toISOString(), level, event, fields: redact(fields) };
  logSink.push(rec);
  if (logSink.length > 5000) logSink.shift();
  if (process.env.PASSROUND_LOG_STDOUT === "1") process.stdout.write(`${JSON.stringify(rec)}\n`);
}
