import { readRequiredSeed, SeedUnavailableError } from './required-seed';
import { markNoCacheResponse, setResponseHeader } from './response-headers';

/** A typed empty RPC is usable by callers, but is not proof of a quiet feed. */
export async function readOptionalSeed<T>(
  request: Request,
  key: string,
  decode: (value: unknown) => T | undefined,
): Promise<T | undefined> {
  try {
    return await readRequiredSeed(key, (value) => {
      const status = value as { error?: unknown; fallback?: unknown; dataAvailable?: unknown } | null;
      if (status?.error || status?.fallback || status?.dataAvailable === false) return undefined;
      return decode(value);
    });
  } catch (error) {
    if (!(error instanceof SeedUnavailableError)) throw error;
    markNoCacheResponse(request);
    setResponseHeader(request, 'X-Data-Status', 'unavailable');
    return undefined;
  }
}
