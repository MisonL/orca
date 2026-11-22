/**
 * The join primitive behind §9's exit reading: wait out every scan in flight, then every scan that
 * started in the wake-up window, until a look at the handle comes back empty.
 */

/**
 * Repeatedly await the handle `current()` names until it reports nothing in flight.
 *
 * A single snapshot is not enough: between reading the handle and the awaited scan clearing it, a
 * scan the caller could not see may have been started, and the next forced refresh would join
 * *that* one instead of starting its own. Each round re-reads synchronously after its wake-up, so
 * anything still in flight at return started after this call — and on the reading path, anything
 * that started after the reading began can only have read the transcript after the process it
 * prices ended.
 *
 * `maxRounds` bounds the wait against a continuous scan flood. Returning early is not a
 * correctness break: a scan still in flight after the cap was itself started after this call, so
 * joining it later reads the same post-exit content.
 */
export async function joinInFlightScans(
  current: () => Promise<void> | null,
  maxRounds: number = 8
): Promise<void> {
  for (let round = 0; round < maxRounds; round += 1) {
    const inFlight = current()
    if (inFlight === null) {
      return
    }
    await inFlight
  }
}
