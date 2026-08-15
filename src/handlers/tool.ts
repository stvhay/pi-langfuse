import { state } from "../state.js";
import { getRuntime, sendScore } from "../langfuse.js";
import { startChildObservation } from "../observation.js";
import {
  getToolCallId,
  getToolName,
  getToolInput,
  extractTextContent,
  truncate,
  prepareToolPayload,
  type PreparedToolPayload,
  getCapturePolicy,
  getLimits,
} from "../utils.js";
import { applyCapturePolicy, type CapturePolicy } from "../capture-policy.js";
import { redactString } from "../redaction.js";

const TOOL_PAYLOAD_BYTES_VERSION = 1;

function payloadByteMetadata(
  direction: "input" | "output",
  payload: PreparedToolPayload,
  policy: CapturePolicy,
): Record<string, unknown> {
  const absent = payload.bytesState === "absent";
  const captureState = absent
    ? "absent"
    : payload.bytesState === "unknown" && policy.captureToolIo
      ? "unknown"
      : policy.captureToolIo
        ? "captured"
        : "redacted";
  const bytesState = absent
    ? "absent"
    : policy.captureToolIoBytes || (policy.captureToolIo && payload.bytesState !== "available")
      ? payload.bytesState
      : "unavailable";

  return {
    toolPayloadBytesVersion: TOOL_PAYLOAD_BYTES_VERSION,
    [`${direction}CaptureState`]: captureState,
    [`${direction}BytesState`]: bytesState,
    ...(policy.captureToolIoBytes && payload.bytes !== undefined
      ? { [`${direction}Bytes`]: payload.bytes }
      : {}),
  };
}

export async function startToolObservation(event: Record<string, unknown>) {
  if (state.isTracingDisabled || !state.agentState?.root) {
    return;
  }

  const toolCallId = getToolCallId(event);
  if (!toolCallId || state.agentState.activeTools.has(toolCallId)) {
    return;
  }

  try {
    const toolName = getToolName(event);
    const policy = getCapturePolicy();
    const preparedInput = prepareToolPayload(getToolInput(event), getLimits().maxToolPayload);
    const inputByteMetadata = payloadByteMetadata("input", preparedInput, policy);
    const captured = applyCapturePolicy(
      {
        toolInput: preparedInput.value,
        metadata: { toolName, toolCallId },
      },
      policy,
    );
    const parent = state.agentState.activeTurn ?? state.agentState.root;
    const tool = await startChildObservation({
      parent,
      runtime: getRuntime,
      name: toolName,
      body: {
        input: captured.toolInput,
        metadata: { ...(captured.metadata ?? {}), ...inputByteMetadata },
      },
      asType: "tool",
    });

    state.toolCallCount++;
    state.agentState.activeTools.set(toolCallId, {
      observation: tool,
      toolName,
      ended: false,
      startedAt: Date.now(),
      inputByteMetadata,
    });
  } catch (e) {
    console.warn("📊 Langfuse: Failed to start tool observation", e);
  }
}

export async function finishToolObservation(event: Record<string, unknown>) {
  if (state.isTracingDisabled || !state.agentState) {
    return;
  }

  const toolCallId = getToolCallId(event);
  if (!toolCallId) {
    return;
  }

  const activeTool = state.agentState.activeTools.get(toolCallId);
  if (!activeTool || activeTool.ended) {
    return;
  }

  const isError = Boolean(event.isError ?? event.error ?? event.status === "error");
  const output =
    extractTextContent(event.content, getLimits().maxToolPayload) ??
    event.output ??
    event.result ??
    event.error ??
    event.content;

  try {
    const policy = getCapturePolicy();
    const preparedOutput = prepareToolPayload(output, getLimits().maxToolPayload);
    const outputByteMetadata = payloadByteMetadata("output", preparedOutput, policy);
    const captured = applyCapturePolicy(
      {
        toolOutput: preparedOutput.value,
        metadata: {
          toolName: activeTool.toolName,
          toolCallId,
          isError,
        },
      },
      policy,
    );
    const durationMs = Math.max(0, Date.now() - activeTool.startedAt);

    activeTool.observation
      .update({
        output: captured.toolOutput,
        level: isError ? "ERROR" : "DEFAULT",
        statusMessage: isError
          ? policy.captureToolIo
            ? redactString(truncate(String(event.error ?? output), 1_000))
            : "Tool execution failed"
          : undefined,
        metadata: {
          ...(captured.metadata ?? {}),
          durationMs,
          ...activeTool.inputByteMetadata,
          ...outputByteMetadata,
        },
      })
      .end();
    activeTool.ended = true;

    if (isError) {
      state.errorCount++;
      await sendScore("tool_is_error", 1, {
        traceId: state.agentState.traceId,
        observationId: activeTool.observation.id,
      });
    }
  } catch (e) {
    console.warn("📊 Langfuse: Failed to finish tool observation", e);
  } finally {
    state.agentState.activeTools.delete(toolCallId);
  }
}

export function closeDanglingObservations(statusMessage: string) {
  if (state.isTracingDisabled || !state.agentState) {
    return;
  }

  for (const activeTool of state.agentState.activeTools.values()) {
    if (!activeTool.ended) {
      activeTool.observation
        .update({ level: "WARNING", statusMessage, metadata: { toolName: activeTool.toolName, cancelled: true } })
        .end();
      activeTool.ended = true;
    }
  }

  for (const generation of state.agentState.activeGenerations.values()) {
    if (!generation.ended) {
      generation.observation.update({ level: "WARNING", statusMessage, metadata: { ...generation.metadata, cancelled: true } }).end();
      generation.ended = true;
    }
  }

  state.agentState.activeTools.clear();
}
