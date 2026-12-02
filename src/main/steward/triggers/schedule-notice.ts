/**
 * Handing a fired schedule instant to the host's IM notice hook (M4 §5.3 7H). Kept apart from the
 * pass so the adapter file stays inside its size budget; the pass already recorded and submitted the
 * trigger, so a notice failure is logged and never allowed to stop the next instant.
 */
export type ScheduleFiredNotice = {
  projectId: string
  externalId: string
  text: string
  at: number
}

export function notifyScheduleFired(
  notify: ((input: ScheduleFiredNotice) => Promise<void> | void) | undefined,
  notice: ScheduleFiredNotice
): void {
  if (notify === undefined) {
    return
  }
  try {
    const outcome = notify(notice)
    if (outcome !== undefined) {
      void outcome.catch((error: unknown) => {
        console.error('[steward] schedule IM notice failed:', error)
      })
    }
  } catch (error) {
    console.error('[steward] schedule IM notice failed:', error)
  }
}
