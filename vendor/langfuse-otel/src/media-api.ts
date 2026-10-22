import {
  LangfuseAPIError, LANGFUSE_SDK_VERSION, bytesToBase64,
  type GetMediaUploadUrlRequest, type GetMediaUploadUrlResponse, type PatchMediaBody,
} from "@langfuse/core";

interface RequestOptions { abortSignal?: AbortSignal; timeoutInSeconds?: number; maxRetries?: number }
export interface MediaApiClient {
  media: {
    getUploadUrl(body: GetMediaUploadUrlRequest, options?: RequestOptions): PromiseLike<GetMediaUploadUrlResponse>;
    patch(id: string, body: PatchMediaBody, options?: RequestOptions): PromiseLike<void>;
  };
}

/** Narrow adapter for the two media endpoints. The v6 core fetcher's timeout
 * is not cleared when fetch rejects; owning this request scope permits natural
 * process exit after cancellation, including while response bodies stall.
 * Retry policy stays in media-retry.ts, outside this one-attempt transport.
 */
export function createMediaApi(config: {
  baseUrl: string; publicKey?: string; secretKey?: string; additionalHeaders?: Record<string, string>;
}): MediaApiClient {
  const baseUrl = config.baseUrl.replace(/\/+$/, "");
  const headers = new Headers(config.additionalHeaders);
  if (config.publicKey !== undefined && config.secretKey !== undefined) {
    headers.set("Authorization", `Basic ${bytesToBase64(new TextEncoder().encode(`${config.publicKey}:${config.secretKey}`))}`);
  }
  headers.set("X-Langfuse-Sdk-Name", "javascript");
  headers.set("X-Langfuse-Sdk-Version", LANGFUSE_SDK_VERSION);
  if (config.publicKey !== undefined) headers.set("X-Langfuse-Public-Key", config.publicKey);
  if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json");

  async function request(method: string, path: string, body: unknown, options?: RequestOptions): Promise<string> {
    options?.abortSignal?.throwIfAborted();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), (options?.timeoutInSeconds ?? 60) * 1000);
    const signal = options?.abortSignal ? AbortSignal.any([controller.signal, options.abortSignal]) : controller.signal;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const response = await fetch(baseUrl + path, { method, headers, body: JSON.stringify(body), signal, redirect: "manual" });
      if (!response.ok) {
        throw new LangfuseAPIError({
          statusCode: response.status, message: "Media API request failed",
          rawResponse: { headers: response.headers, status: response.status, statusText: response.statusText,
            type: response.type, redirected: response.redirected, url: "" },
        });
      }
      reader = response.body?.getReader();
      const decoder = new TextDecoder();
      let text = "";
      let size = 0;
      while (reader) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > 65_536) throw new Error("Media API response exceeded its byte ceiling");
        text += decoder.decode(chunk.value, { stream: true });
      }
      return text + decoder.decode();
    } catch (error) {
      if (error instanceof LangfuseAPIError) throw error;
      throw new Error("Media API request failed or was cancelled");
    } finally {
      clearTimeout(timer);
      controller.abort();
      reader?.releaseLock();
    }
  }

  return { media: {
    async getUploadUrl(body, options) {
      const text = await request("POST", "/api/public/media", body, options);
      let response: unknown;
      try { response = JSON.parse(text); } catch { throw new Error("Invalid media allocation acknowledgement"); }
      if (!response || typeof response !== "object" || Array.isArray(response)) throw new Error("Invalid media allocation acknowledgement");
      const value = response as Record<string, unknown>;
      if (typeof value.mediaId !== "string" || !value.mediaId || (value.uploadUrl != null && typeof value.uploadUrl !== "string")) {
        throw new Error("Invalid media allocation acknowledgement");
      }
      return { mediaId: value.mediaId, ...(typeof value.uploadUrl === "string" ? { uploadUrl: value.uploadUrl } : {}) };
    },
    async patch(id, body, options) {
      await request("PATCH", `/api/public/media/${encodeURIComponent(id)}`, body, options);
    },
  } };
}
