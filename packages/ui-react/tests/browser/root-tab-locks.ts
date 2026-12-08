/**
 * The `brain-ui:work-tab:root::<tab>` Web Locks this document holds (#5300).
 *
 * Every ui-react copy a document evaluates builds its own `defaultRoot`
 * (`packages/ui-react/src/default-root.ts`), and each one's `createLocalWork`
 * holds one tab lock for the scope `root:`. One lock means one copy. A second
 * copy (source plus the built package) loses the claim and rewrites the shared
 * `brain-ui:work-tab:root:` session key from its lock callback, racing the
 * isolation check's file baseline. Same-origin test frames share one lock
 * manager, so only locks held by this document's client count.
 */
export async function heldRootTabLocks(): Promise<string[]> {
  const probe = `brain-kit-test:lock-client:${crypto.randomUUID()}`;
  return navigator.locks.request(probe, async () => {
    const { held = [] } = await navigator.locks.query();
    const client = held.find((lock) => lock.name === probe)?.clientId;
    if (!client) throw new Error("this document's lock client is not in the held locks");
    return held
      .filter(
        (lock) => lock.clientId === client && lock.name?.startsWith("brain-ui:work-tab:root::"),
      )
      .map((lock) => lock.name!);
  });
}
