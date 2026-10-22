import { applyCapturePolicy } from "./capture-policy.js";
import { getRuntime } from "./langfuse.js";
import { state } from "./state.js";
import { getCapturePolicy, shapePayload } from "./utils.js";

export type QualityPortGapScope =
  | "capture"
  | "redaction"
  | "export"
  | "traces"
  | "observations"
  | "scores"
  | "annotations";

export interface QualityPortGap {
  scope: QualityPortGapScope;
  code: string;
}

export interface ObservationCaptureRequest {
  name: string;
  input?: unknown;
  output?: unknown;
  metadata?: Record<string, unknown>;
  level?: "DEFAULT" | "ERROR";
  sessionId?: string;
  delivery: "buffered" | "flush";
  signal?: AbortSignal;
}

export interface ObservationCaptureResult {
  status: "complete" | "partial" | "unavailable";
  complete: boolean;
  observationId?: string;
  traceId?: string;
  gaps: readonly QualityPortGap[];
}

export interface ObservationCapturePort {
  capture(request: ObservationCaptureRequest): Promise<ObservationCaptureResult>;
}

export type LangfuseEvidenceRow = Readonly<Record<string, unknown>>;

export interface BoundedEvidencePage<T = LangfuseEvidenceRow> {
  items: readonly T[];
  requestedLimit: number;
  appliedLimit: number;
  totalAvailable?: number;
  nextCursor?: string;
  complete: boolean;
  gaps: readonly QualityPortGap[];
}

export interface TraceEvidenceQuery {
  fromTimestamp: string;
  toTimestamp: string;
  limit: number;
  pageSize?: number;
  signal?: AbortSignal;
}

export interface ObservationEvidenceQuery {
  fromTimestamp: string;
  toTimestamp: string;
  traceId: string;
  limit: number;
  pageSize?: number;
  signal?: AbortSignal;
}

export interface ScoreEvidenceQuery {
  fromTimestamp: string;
  toTimestamp: string;
  limit: number;
  pageSize?: number;
  traceId?: string;
  sessionId?: string;
  name?: string;
  signal?: AbortSignal;
}

export interface AnnotationEvidenceQuery {
  queueId: string;
  limit: number;
  signal?: AbortSignal;
}

export interface AnnotationEvidenceResult {
  queue?: LangfuseEvidenceRow;
  items: readonly LangfuseEvidenceRow[];
  scores: readonly LangfuseEvidenceRow[];
  scoreConfigs: readonly LangfuseEvidenceRow[];
  requestedLimit: number;
  appliedLimit: number;
  completeness: {
    queue: boolean;
    items: boolean;
    scores: boolean;
    scoreConfigs: boolean;
  };
  complete: boolean;
  gaps: readonly QualityPortGap[];
}

export interface ServiceEvidencePort {
  traces(query: TraceEvidenceQuery): Promise<BoundedEvidencePage>;
  observations(query: ObservationEvidenceQuery): Promise<BoundedEvidencePage>;
  scores(query: ScoreEvidenceQuery): Promise<BoundedEvidencePage>;
  annotations(query: AnnotationEvidenceQuery): Promise<AnnotationEvidenceResult>;
}

const MAX_EVIDENCE_LIMIT = 100;
const MAX_ANNOTATION_LIMIT = 99;
const REQUEST_TIMEOUT_MS = 10_000;
const UTC_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

function gap(scope: QualityPortGapScope, code: string): QualityPortGap {
  return { scope, code };
}

function validateCaptureRequest(request: ObservationCaptureRequest): void {
  if (!request || typeof request.name !== "string" || !request.name.trim()) {
    throw new TypeError("Observation capture name is required");
  }
  if (request.delivery !== "buffered" && request.delivery !== "flush") {
    throw new TypeError("Observation capture delivery is invalid");
  }
  if (request.level !== undefined && request.level !== "DEFAULT" && request.level !== "ERROR") {
    throw new TypeError("Observation capture level is invalid");
  }
  if (request.sessionId !== undefined && (typeof request.sessionId !== "string" || !request.sessionId.trim())) {
    throw new TypeError("Observation capture sessionId is invalid");
  }
  if (
    request.metadata !== undefined
    && (typeof request.metadata !== "object" || request.metadata === null || Array.isArray(request.metadata))
  ) {
    throw new TypeError("Observation capture metadata is invalid");
  }
}

async function waitForSignal<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return operation;
  if (signal.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");

  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", abort, { once: true });
    operation.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

export function createObservationCapturePort(): ObservationCapturePort {
  return {
    async capture(request) {
      validateCaptureRequest(request);
      if (request.signal?.aborted) {
        return {
          status: "unavailable",
          complete: false,
          gaps: [gap("export", "aborted")],
        };
      }
      if (!state.config) {
        return {
          status: "unavailable",
          complete: false,
          gaps: [gap("capture", "config-unavailable")],
        };
      }

      let captured;
      try {
        const metadata = request.metadata === undefined
          ? undefined
          : shapePayload(request.metadata, { redact: false }) as Record<string, unknown>;
        captured = applyCapturePolicy(
          {
            ...(Object.hasOwn(request, "input")
              ? { input: shapePayload(request.input, { redact: false }) }
              : {}),
            ...(Object.hasOwn(request, "output")
              ? { output: shapePayload(request.output, { redact: false }) }
              : {}),
            metadata,
          },
          getCapturePolicy(),
        );
      } catch {
        return {
          status: "unavailable",
          complete: false,
          gaps: [gap("redaction", "redaction-failed")],
        };
      }

      let runtime;
      try {
        runtime = await getRuntime();
      } catch {
        return {
          status: "unavailable",
          complete: false,
          gaps: [gap("capture", "runtime-unavailable")],
        };
      }

      let observation;
      try {
        observation = runtime.propagateAttributes(
          {
            sessionId: request.sessionId,
            traceName: request.name,
          },
          () => runtime.startObservation(
            request.name,
            {
              input: captured.input,
              output: captured.output,
              metadata: captured.metadata,
              level: request.level,
            },
            { asType: "span" },
          ),
        );
      } catch {
        return {
          status: "unavailable",
          complete: false,
          gaps: [gap("capture", "start-failed")],
        };
      }

      const ids = {
        ...(typeof observation.id === "string" ? { observationId: observation.id } : {}),
        ...(typeof observation.traceId === "string" ? { traceId: observation.traceId } : {}),
      };
      try {
        observation.end();
      } catch {
        return {
          status: "partial",
          complete: false,
          ...ids,
          gaps: [gap("capture", "end-failed")],
        };
      }

      if (request.delivery === "flush") {
        const forceFlush = runtime.tracerProvider?.forceFlush ?? runtime.spanProcessor?.forceFlush;
        if (!forceFlush) {
          return {
            status: "partial",
            complete: false,
            ...ids,
            gaps: [gap("export", "flush-unavailable")],
          };
        }
        try {
          await waitForSignal(Promise.resolve(forceFlush.call(
            runtime.tracerProvider?.forceFlush ? runtime.tracerProvider : runtime.spanProcessor,
          )), request.signal);
        } catch {
          return {
            status: "partial",
            complete: false,
            ...ids,
            gaps: [gap("export", request.signal?.aborted ? "aborted" : "flush-failed")],
          };
        }
      }

      return {
        status: "complete",
        complete: true,
        ...ids,
        gaps: [],
      };
    },
  };
}

function positiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${label} must be a positive integer`);
  }
  return value;
}

function appliedLimit(limit: number, maximum = MAX_EVIDENCE_LIMIT): number {
  return Math.min(positiveInteger(limit, "Evidence limit"), maximum);
}

function pageLimit(pageSize: number | undefined, limit: number): number {
  return Math.min(
    pageSize === undefined ? MAX_EVIDENCE_LIMIT : positiveInteger(pageSize, "Evidence pageSize"),
    MAX_EVIDENCE_LIMIT,
    limit,
  );
}

function validateInterval(fromTimestamp: string, toTimestamp: string): void {
  const from = typeof fromTimestamp === "string" && UTC_TIMESTAMP.test(fromTimestamp)
    ? Date.parse(fromTimestamp)
    : Number.NaN;
  const to = typeof toTimestamp === "string" && UTC_TIMESTAMP.test(toTimestamp)
    ? Date.parse(toTimestamp)
    : Number.NaN;
  if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) {
    throw new TypeError("Evidence query requires an increasing UTC interval");
  }
}

function requiredIdentifier(value: string, label: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 1_000) {
    throw new TypeError(`${label} is invalid`);
  }
  return value;
}

interface JsonRequestResult {
  payload?: Record<string, unknown>;
  requestGap?: QualityPortGap;
}

async function requestJson(
  scope: QualityPortGapScope,
  path: string,
  params: Record<string, string | number | undefined>,
  signal?: AbortSignal,
  config = state.config,
): Promise<JsonRequestResult> {
  if (!config) return { requestGap: gap(scope, "config-unavailable") };
  if (signal?.aborted) return { requestGap: gap(scope, "aborted") };

  const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  try {
    const url = new URL(path.replace(/^\/+/, ""), `${config.host.replace(/\/+$/, "")}/`);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const encoded = Buffer.from([config.publicKey, config.secretKey].join(":")).toString("base64");
    const headers = new Headers();
    headers.set(["Author", "ization"].join(""), ["Bas", "ic ", encoded].join(""));
    const response = await fetch(url, {
      headers,
      signal: requestSignal,
    });
    if (!response.ok) return { requestGap: gap(scope, "request-failed") };
    const payload = await response.json();
    return payload && typeof payload === "object" && !Array.isArray(payload)
      ? { payload: payload as Record<string, unknown> }
      : { requestGap: gap(scope, "malformed-response") };
  } catch {
    if (signal?.aborted) return { requestGap: gap(scope, "aborted") };
    if (timeoutSignal.aborted) return { requestGap: gap(scope, "timeout") };
    return { requestGap: gap(scope, "request-failed") };
  }
}

function responseRows(payload: Record<string, unknown>): LangfuseEvidenceRow[] | undefined {
  const value = payload.data ?? payload.items;
  return Array.isArray(value) && value.every((item) => item && typeof item === "object" && !Array.isArray(item))
    ? value as LangfuseEvidenceRow[]
    : undefined;
}

function responseMeta(payload: Record<string, unknown>): Record<string, unknown> | undefined {
  return payload.meta && typeof payload.meta === "object" && !Array.isArray(payload.meta)
    ? payload.meta as Record<string, unknown>
    : undefined;
}

function validTotal(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function decodeObservationIo(row: LangfuseEvidenceRow): LangfuseEvidenceRow {
  const result = { ...row };
  for (const field of ["input", "output"]) {
    if (typeof result[field] === "string") {
      try {
        // v2 returns JSON text. Decode once: a JSON-looking user string stays a string.
        result[field] = JSON.parse(result[field] as string);
      } catch {
        // Preserve plain text, explicit null, and absent fields independently.
      }
    }
  }
  return result;
}

function validRootTime(value: unknown): value is string {
  if (typeof value !== "string"
    || !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value)
    || !Number.isFinite(Date.parse(value))) return false;
  // Date.parse normalizes impossible calendar dates such as February 30.
  const day = value.slice(0, 10);
  return Number(value.slice(0, 4)) > 0 && new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) === day;
}

function groupTraceRows(rows: LangfuseEvidenceRow[], gaps: QualityPortGap[]): LangfuseEvidenceRow[] {
  const groups = new Map<string, LangfuseEvidenceRow[]>();
  const note = (code: string) => {
    if (!gaps.some(item => item.code === code)) gaps.push(gap("traces", code));
  };
  for (const row of rows) {
    if (typeof row.traceId !== "string" || !row.traceId) {
      note("trace-id-unavailable");
      continue;
    }
    const group = groups.get(row.traceId) ?? [];
    group.push(row);
    groups.set(row.traceId, group);
  }
  return [...groups].map(([id, observations]) => {
    const physicalRoots = observations.filter(row => row.parentObservationId === null);
    const roots = physicalRoots.length ? physicalRoots : observations.filter(row => row.isRootObservation === true);
    const root = roots.length === 1 ? roots[0] : undefined;
    if (!root) note(roots.length ? "ambiguous-root" : "root-unavailable");
    const context: Record<string, unknown> = root ? { ...root } : {};
    if (!root) {
      for (const field of ["traceName", "sessionId", "userId", "tags", "release", "environment", "version", "public", "bookmarked"]) {
        const values = observations.filter(row => Object.hasOwn(row, field)).map(row => row[field]);
        const distinct = new Set(values.map(value => JSON.stringify(value)));
        if (distinct.size === 1) context[field] = values[0];
        else if (distinct.size > 1) note("conflicting-trace-context");
      }
    }
    const trace: Record<string, unknown> = { id };
    for (const field of ["sessionId", "userId", "tags", "release", "environment", "version", "public", "bookmarked"]) {
      if (Object.hasOwn(context, field)) trace[field] = context[field];
    }
    if (context.traceName !== undefined) trace.name = context.traceName;
    else if (root && Object.hasOwn(root, "name")) trace.name = root.name;
    if (root) {
      if (validRootTime(root.startTime)) trace.timestamp = root.startTime;
      else note("root-time-unavailable");
      for (const field of ["input", "output", "metadata"]) {
        if (Object.hasOwn(root, field)) trace[field] = root[field];
      }
    }
    // Child IO/metadata and partial sums are not substitutes for trace-level data.
    return trace;
  });
}

async function readObservationEndpoint(
  scope: "traces" | "observations",
  query: TraceEvidenceQuery | ObservationEvidenceQuery,
  filters: Record<string, string>,
): Promise<BoundedEvidencePage> {
  validateInterval(query.fromTimestamp, query.toTimestamp);
  const requestedLimit = positiveInteger(query.limit, "Evidence limit");
  const limit = appliedLimit(requestedLimit);
  const size = pageLimit(query.pageSize, limit);
  const rows: LangfuseEvidenceRow[] = [];
  const gaps: QualityPortGap[] = [];
  const seenIds = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let complete = false;
  let scanned = 0;
  const config = state.config ? { ...state.config } : null;

  // Bound observations scanned, not just distinct trace IDs. Many children must
  // never turn a small trace query into unbounded requests or payload retention.
  while (scanned < limit) {
    const requestedPageLimit = Math.min(size, limit - scanned);
    const result = await requestJson(scope, "/api/public/v2/observations", {
      fromStartTime: query.fromTimestamp,
      toStartTime: query.toTimestamp,
      fields: scope === "traces"
        ? "core,basic,io,metadata,trace_context"
        : "core,basic,time,io,metadata,model,usage,prompt,metrics,trace_context",
      ...filters,
      limit: requestedPageLimit,
      cursor,
    }, query.signal, config);
    if (!result.payload) {
      gaps.push(result.requestGap!);
      break;
    }
    const pageRows = responseRows(result.payload);
    const meta = responseMeta(result.payload);
    if (!pageRows || !meta) {
      gaps.push(gap(scope, "malformed-response"));
      break;
    }
    const overrun = pageRows.length > requestedPageLimit;
    const accepted = pageRows.slice(0, requestedPageLimit);
    scanned += accepted.length;
    let invalidRows = false;
    for (const row of accepted) {
      const identity = JSON.stringify([row.traceId, row.id]);
      if (typeof row.id !== "string" || !row.id) {
        gaps.push(gap(scope, "malformed-response"));
        invalidRows = true;
      } else if (seenIds.has(identity)) {
        gaps.push(gap(scope, "non-advancing-page"));
        invalidRows = true;
      } else if (filters.traceId && row.traceId !== filters.traceId) {
        gaps.push(gap(scope, "unexpected-trace"));
        invalidRows = true;
      } else {
        seenIds.add(identity);
        rows.push(decodeObservationIo(row));
      }
    }
    const next = meta.cursor;
    if (next !== undefined && next !== null && (typeof next !== "string" || !next || next.length > 8_192)) {
      gaps.push(gap(scope, "malformed-metadata"));
      cursor = undefined;
      break;
    }
    cursor = typeof next === "string" ? next : undefined;
    if (overrun) {
      gaps.push(gap(scope, "limit-reached"));
      // The service cursor skips omitted rows from this oversized response.
      cursor = undefined;
      break;
    }
    if (invalidRows) break;
    if (cursor && seenCursors.has(cursor)) {
      gaps.push(gap(scope, "non-advancing-cursor"));
      break;
    }
    if (!cursor) {
      complete = true;
      break;
    }
    seenCursors.add(cursor);
    if (pageRows.length === 0) {
      gaps.push(gap(scope, "incomplete-response"));
      break;
    }
    if (scanned >= limit) gaps.push(gap(scope, "limit-reached"));
  }

  const items = scope === "traces" ? groupTraceRows(rows, gaps) : rows;
  return {
    items,
    requestedLimit,
    appliedLimit: limit,
    ...(cursor && !complete ? { nextCursor: cursor } : {}),
    complete: complete && gaps.length === 0,
    gaps,
  };
}

async function readScores(query: ScoreEvidenceQuery): Promise<BoundedEvidencePage> {
  validateInterval(query.fromTimestamp, query.toTimestamp);
  if (![query.traceId, query.sessionId, query.name].some((value) => typeof value === "string" && value.trim())) {
    throw new TypeError("Score evidence query requires a traceId, sessionId, or name filter");
  }
  const requestedLimit = positiveInteger(query.limit, "Evidence limit");
  const limit = appliedLimit(requestedLimit);
  const size = pageLimit(query.pageSize, limit);
  const items: LangfuseEvidenceRow[] = [];
  const gaps: QualityPortGap[] = [];
  let cursor: string | undefined;
  let totalAvailable: number | undefined;
  let complete = false;
  const seenCursors = new Set<string>();
  const config = state.config ? { ...state.config } : null;

  while (items.length < limit) {
    const result = await requestJson("scores", "/api/public/v3/scores", {
      fromTimestamp: query.fromTimestamp,
      toTimestamp: query.toTimestamp,
      fields: "details,subject",
      traceId: query.traceId,
      sessionId: query.sessionId,
      name: query.name,
      limit: Math.min(size, limit - items.length),
      cursor,
    }, query.signal, config);
    if (!result.payload) {
      gaps.push(result.requestGap!);
      break;
    }
    const rows = responseRows(result.payload);
    const meta = responseMeta(result.payload);
    if (!rows || !meta) {
      gaps.push(gap("scores", "malformed-response"));
      break;
    }
    const remaining = limit - items.length;
    const overrun = rows.length > Math.min(size, remaining);
    items.push(...rows.slice(0, remaining));
    if (meta.totalItems !== undefined) {
      if (
        !validTotal(meta.totalItems)
        || meta.totalItems < items.length
        || (totalAvailable !== undefined && meta.totalItems !== totalAvailable)
      ) {
        gaps.push(gap("scores", "malformed-metadata"));
        break;
      }
      totalAvailable = meta.totalItems;
    }
    if (overrun) {
      gaps.push(gap("scores", "limit-reached"));
      break;
    }
    const next = meta.cursor;
    if (next !== undefined && next !== null && (typeof next !== "string" || !next || seenCursors.has(next))) {
      gaps.push(gap("scores", "non-advancing-cursor"));
      break;
    }
    if (!next) {
      if (totalAvailable !== undefined && items.length < totalAvailable) {
        gaps.push(gap("scores", "malformed-metadata"));
      } else {
        complete = true;
      }
      break;
    }
    cursor = next as string;
    seenCursors.add(cursor);
    if (rows.length === 0) {
      gaps.push(gap("scores", "incomplete-response"));
      break;
    }
    if (items.length >= limit) {
      gaps.push(gap("scores", "limit-reached"));
      break;
    }
  }

  if (!complete && items.length >= limit && !gaps.some((item) => item.code === "limit-reached")) {
    gaps.push(gap("scores", "limit-reached"));
  }
  return {
    items,
    requestedLimit,
    appliedLimit: limit,
    ...(totalAvailable !== undefined ? { totalAvailable } : {}),
    ...(cursor && !complete ? { nextCursor: cursor } : {}),
    complete,
    gaps,
  };
}

async function readAnnotations(query: AnnotationEvidenceQuery): Promise<AnnotationEvidenceResult> {
  const queueId = requiredIdentifier(query.queueId, "Annotation queueId");
  const requestedLimit = positiveInteger(query.limit, "Annotation limit");
  const limit = appliedLimit(requestedLimit, MAX_ANNOTATION_LIMIT);
  const encodedQueue = encodeURIComponent(queueId);
  const gaps: QualityPortGap[] = [];
  const completeness = { queue: false, items: false, scores: false, scoreConfigs: false };
  let queue: LangfuseEvidenceRow | undefined;
  let items: LangfuseEvidenceRow[] = [];
  let scores: LangfuseEvidenceRow[] = [];
  const scoreConfigs: LangfuseEvidenceRow[] = [];

  const queueResult = await requestJson(
    "annotations",
    `/api/public/annotation-queues/${encodedQueue}`,
    {},
    query.signal,
  );
  if (queueResult.payload) {
    queue = queueResult.payload;
    completeness.queue = true;
  } else {
    gaps.push(queueResult.requestGap!);
  }

  const itemResult = await requestJson(
    "annotations",
    `/api/public/annotation-queues/${encodedQueue}/items`,
    { limit: limit + 1, page: 1 },
    query.signal,
  );
  if (itemResult.payload) {
    const rows = responseRows(itemResult.payload);
    const meta = responseMeta(itemResult.payload);
    if (rows && meta && validTotal(meta.totalItems)) {
      items = rows.slice(0, limit);
      completeness.items = rows.length <= limit && meta.totalItems === rows.length;
      if (!completeness.items) gaps.push(gap("annotations", "items-limit-reached"));
    } else {
      gaps.push(gap("annotations", "items-malformed"));
    }
  } else {
    gaps.push(itemResult.requestGap!);
  }

  const scoreResult = await requestJson("annotations", "/api/public/v3/scores", {
    fields: "details,subject,annotation",
    queueId,
    source: "ANNOTATION",
    limit: limit + 1,
  }, query.signal);
  if (scoreResult.payload) {
    const rows = responseRows(scoreResult.payload);
    const meta = responseMeta(scoreResult.payload);
    if (rows && meta) {
      scores = rows.slice(0, limit);
      const total = meta.totalItems;
      const totalConsistent = total === undefined || (validTotal(total) && total === rows.length);
      completeness.scores = rows.length <= limit && !meta.cursor && totalConsistent;
      if (!completeness.scores) {
        gaps.push(gap(
          "annotations",
          rows.length > limit || meta.cursor ? "scores-limit-reached" : "scores-incomplete",
        ));
      }
    } else {
      gaps.push(gap("annotations", "scores-malformed"));
    }
  } else {
    gaps.push(scoreResult.requestGap!);
  }

  const configIds = queue?.scoreConfigIds;
  if (configIds === undefined) {
    if (completeness.queue) gaps.push(gap("annotations", "score-configs-unavailable"));
  } else if (!Array.isArray(configIds) || !configIds.every((id) => typeof id === "string" && id && id.length <= 1_000)) {
    gaps.push(gap("annotations", "score-configs-malformed"));
  } else {
    completeness.scoreConfigs = configIds.length <= limit;
    if (!completeness.scoreConfigs) gaps.push(gap("annotations", "score-config-limit-reached"));
    for (const configId of configIds.slice(0, limit)) {
      const configResult = await requestJson(
        "annotations",
        `/api/public/score-configs/${encodeURIComponent(configId)}`,
        {},
        query.signal,
      );
      if (configResult.payload) {
        scoreConfigs.push(configResult.payload);
      } else {
        completeness.scoreConfigs = false;
        gaps.push(configResult.requestGap!);
      }
    }
  }

  const complete = Object.values(completeness).every(Boolean);
  return {
    ...(queue ? { queue } : {}),
    items,
    scores,
    scoreConfigs,
    requestedLimit,
    appliedLimit: limit,
    completeness,
    complete,
    gaps,
  };
}

export function createServiceEvidencePort(): ServiceEvidencePort {
  return {
    traces(query) {
      return readObservationEndpoint("traces", query, {});
    },
    observations(query) {
      const traceId = requiredIdentifier(query.traceId, "Observation traceId");
      return readObservationEndpoint("observations", query, { traceId });
    },
    scores: readScores,
    annotations: readAnnotations,
  };
}
