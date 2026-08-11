import { setTimeout as delay } from "node:timers/promises";

import { PhotoSourceError } from "./photo-source.js";

export interface RetryCoordinator {
  notBefore: number;
}

export async function retrySourceOperation<T>(
  operation: () => Promise<T>,
  coordinator: RetryCoordinator,
  signal?: AbortSignal,
): Promise<T> {
  const maximumAttempts = 3;

  for (let attempt = 1; attempt <= maximumAttempts; attempt += 1) {
    const sharedDelay = coordinator.notBefore - Date.now();

    if (sharedDelay > 0) {
      await delay(sharedDelay, undefined, signal ? { signal } : undefined);
    }

    try {
      return await operation();
    } catch (error) {
      if (
        !(error instanceof PhotoSourceError) ||
        !error.retryable ||
        attempt === maximumAttempts
      ) {
        throw error;
      }

      if (error.code === "rate-limited" && error.retryAfterMs !== undefined) {
        coordinator.notBefore = Math.max(
          coordinator.notBefore,
          Date.now() + error.retryAfterMs,
        );
      } else {
        const waitMilliseconds =
          error.retryAfterMs ?? 500 * Math.pow(2, attempt - 1);
        await delay(
          waitMilliseconds,
          undefined,
          signal ? { signal } : undefined,
        );
      }
    }
  }

  throw new Error("Unreachable retry state");
}
