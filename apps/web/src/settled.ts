/** What came of each request: its data, null where it failed. */
export type Settled<T extends Record<string, Promise<unknown>>> = {
  [K in keyof T]: Awaited<T[K]> | null;
};

/**
 * Wait for all the requests, each on its own: one that fails gives null instead of taking the
 * others down with it (as Promise.all would). Its error goes to `onError`.
 */
export async function settled<T extends Record<string, Promise<unknown>>>(
  requests: T,
  onError: (error: unknown) => void,
): Promise<Settled<T>> {
  const parts = await Promise.all(
    Object.entries(requests).map(async ([name, request]) => {
      try {
        return [name, await request] as const;
      } catch (error) {
        onError(error);
        return [name, null] as const;
      }
    }),
  );
  return Object.fromEntries(parts) as Settled<T>;
}
