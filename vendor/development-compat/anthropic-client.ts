import Anthropic from "@anthropic-ai/sdk";

// Pi's createClient/withOptions paths pass nullable header records, not SDK
// private header containers. Keep that boundary explicit instead of importing
// unsupported SDK internals.
type PiOptions = Omit<NonNullable<ConstructorParameters<typeof Anthropic>[0]>, "defaultHeaders"> & {
  defaultHeaders?: Record<string, string | null | undefined>;
};

/** Embedded into Pi's private client class by the verified projection. */
export class PiAnthropic extends Anthropic {
  constructor(options: PiOptions = {}) {
    super({
      ...options,
      // Pi/Langfuse owns tracing and privacy; env must not enable a second
      // content-capturing instrumentation path after the SDK upgrade.
      openTelemetry: false,
      defaultHeaders: { "anthropic-version": "2023-06-01", ...options.defaultHeaders },
    });
  }

  protected override _shouldResolveDefaultCredentials(): boolean {
    return false;
  }

  protected override async apiKeyAuth(options: Parameters<Anthropic["apiKeyAuth"]>[0]) {
    const headers = await super.apiKeyAuth(options);
    if (headers && this.apiKey !== null) {
      // Preserve Pi's prior API-key wire contract. Explicit caller headers
      // merge later in the SDK; OAuth/federated bearer auth is untouched.
      headers.values.delete("authorization");
      headers.values.set("x-api-key", this.apiKey);
    }
    return headers;
  }
}
