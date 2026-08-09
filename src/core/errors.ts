/** Error hierarchy for the payment engine. */

/** Base class for every error thrown by this library. */
export class NoaError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** A payment provider API call failed. */
export class ProviderError extends NoaError {
  readonly provider: string;
  readonly status?: number;
  readonly body?: unknown;

  constructor(provider: string, message: string, details?: { status?: number; body?: unknown; cause?: unknown }) {
    super(`[${provider}] ${message}`, { cause: details?.cause });
    this.provider = provider;
    this.status = details?.status;
    this.body = details?.body;
  }
}

/** The rate oracle could not produce a price. */
export class OracleError extends NoaError {}

/** An incoming webhook failed signature verification. */
export class WebhookSignatureError extends NoaError {}
