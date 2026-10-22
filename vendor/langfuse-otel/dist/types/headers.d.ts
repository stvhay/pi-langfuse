/**
 * Merges HTTP headers so that each override replaces a default with the same
 * name regardless of casing. Fetch-based runtimes join case-insensitive
 * duplicates into one comma-separated value, so both must not be sent.
 *
 * @internal
 */
export declare function withDefaultHeaders(defaults: Record<string, string>, overrides?: Record<string, string>): Record<string, string>;
