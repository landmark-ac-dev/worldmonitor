/** Preserve last-good browser data when an RPC gracefully serves an unseeded empty. */
export async function fetchSeededRpc(...args: Parameters<typeof fetch>): Promise<Response> {
  const response = await globalThis.fetch(...args);
  if (response.headers.get('X-Data-Status') === 'unavailable') {
    throw new Error('Seeded data unavailable');
  }
  return response;
}
