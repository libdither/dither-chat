/** Start both prefetchers after first paint. A slow profile cache needn't delay chat prefetch. */
export function startAhead() {
  const ahead = import('./client/ahead.ts');
  void ahead.then(({ startPrefetching }) => startPrefetching());
  void import('./profileprefetch.ts').then(async ({ startProfilePrefetch }) => {
    const { profileDeps } = await ahead;
    startProfilePrefetch(profileDeps);
  });
}
