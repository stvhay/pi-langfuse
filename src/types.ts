import type { CapturePolicy } from "./capture-policy.js";
import type { PayloadLimits } from "./limits.js";
import type { UsageOptions } from "./usage-options.js";

export interface Config {
  publicKey: string;
  secretKey: string;
  host: string;
  userId?: string;
  capturePolicy?: CapturePolicy;
  limits?: PayloadLimits;
  usage?: UsageOptions;
}

export interface LangfuseObservation {
  id?: string;
  traceId?: string;
  update(body?: ObservationUpdate): LangfuseObservation;
  end(body?: ObservationUpdate): void;
  startObservation?(
    name: string,
    body?: ObservationUpdate,
    options?: { asType?: "agent" | "event" | "generation" | "tool" | "span" },
  ): LangfuseObservation;
  setTraceIO?(body?: { input?: unknown; output?: unknown }): void;
}

export interface ObservationUpdate {
  input?: unknown;
  output?: unknown;
  metadata?: Record<string, unknown>;
  model?: string;
  modelParameters?: Record<string, string | number>;
  usageDetails?: Record<string, number>;
  usage?: Record<string, number>;
  costDetails?: Record<string, number>;
  level?: "DEBUG" | "DEFAULT" | "WARNING" | "ERROR";
  statusMessage?: string;
  completionStartTime?: Date;
}

export interface PendingScore {
  id?: string;
  timestamp?: string;
  traceId?: string;
  sessionId?: string;
  observationId?: string;
  name: string;
  value: number;
  dataType?: "NUMERIC" | "BOOLEAN";
  environment?: string;
}

export interface LangfuseRuntimeConfig {
  publicKey: string;
  secretKey: string;
  host: string;
}

export interface LangfuseRuntime {
  startObservation: (
    name: string,
    body?: ObservationUpdate,
    options?: { asType?: "agent" | "event" | "generation" | "tool" | "span" },
  ) => LangfuseObservation;
  propagateAttributes: (
    params: {
      sessionId?: string;
      userId?: string;
      traceName?: string;
      version?: string;
      metadata?: Record<string, unknown>;
      tags?: string[];
    },
    fn: () => LangfuseObservation,
  ) => LangfuseObservation;
  /**
   * Runs `fn` on the OTel root context, so the observations it creates take
   * their propagated attributes only from what is passed explicitly and not
   * from whatever the caller's ambient context happens to carry.
   */
  withRootContext?: <T>(fn: () => T) => T;
  spanProcessor?: { forceFlush?: () => Promise<void>; shutdown?: () => Promise<void> };
  tracerProvider?: { forceFlush?: () => Promise<void>; shutdown?: () => Promise<void> };
  clearTracerProvider?: () => void;
  otelDelivery?: { readonly signal: AbortSignal; beginShutdown: (deadline: number, signal: AbortSignal) => void; abort: () => void };
  pendingScores?: PendingScore[];
  scoreFlushAt?: number;
  scoreFlushIntervalMs?: number;
  scoreRequestTimeoutMs?: number;
  scoreRetryNotBefore?: number;
  scoreFlushTimer?: NodeJS.Timeout;
  scoreFlushPromise?: Promise<void>;
  scoreFlushController?: AbortController;
  scoreFlushStopped?: boolean;
  runtimeConfig?: LangfuseRuntimeConfig;
}

export interface GenerationState {
  observation: LangfuseObservation;
  requestKey: string;
  ended: boolean;
  metadata: Record<string, unknown>;
  modelParameters?: Record<string, string | number>;
  ttftRecorded?: boolean;
}

export interface ToolState {
  observation: LangfuseObservation;
  toolName: string;
  ended: boolean;
  startedAt: number;
  inputByteMetadata: Record<string, unknown>;
  parentToolCallId?: string;
}

export interface AgentState {
  root?: LangfuseObservation;
  activeAttempt?: LangfuseObservation;
  activeTurn?: LangfuseObservation;
  traceId?: string;
  promptInput?: unknown;
  cwd?: string;
  generationSeq: number;
  activeGenerations: Map<string, GenerationState>;
  generationOrder: string[];
  activeTools: Map<string, ToolState>;
  latestAssistantOutput?: unknown;
  sourceMetadata?: Record<string, unknown>;
  providerMetadataByRequest: Map<string, Record<string, unknown>>;
  attemptCount: number;
  lastAgentEndEvent?: Record<string, unknown>;
  promptStateHash?: string;
  toolStateHash?: string;
  systemStateSequence?: number;
  activeToolCount?: number;
  systemStateChangeCount: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  uncachedInputTokens: number;
}
