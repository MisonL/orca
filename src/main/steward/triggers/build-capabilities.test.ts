/**
 * The build's capability record (C-M4-21). This file is the gate's claim about itself: §6.3 续跑协议 5's
 * two acceptance runs passed on the test machine on 2026-11-29 — the daemon form kept its worker across a
 * same-path bundle swap, and the window form resumed with `--resume` and was labelled by the pre-quit
 * hook through the real updater chain (`check` → `available` → `quitAndInstall` → `pre_quit_cleanup`).
 * So every prerequisite `ADMISSION_PREREQUISITES` lists is in place.
 *
 * Mutation: re-add the `update-continuity` filter → every due schedule and external event is recorded
 * and refused again; this test is the one that turns red first.
 */
import { describe, expect, it } from 'vitest'
import { thisBuildPrerequisites } from './build-capabilities'
import { ADMISSION_PREREQUISITES, missingPrerequisites } from './trigger-model'

describe('thisBuildPrerequisites', () => {
  it('records every admission prerequisite as in place', () => {
    const capabilities = thisBuildPrerequisites()
    expect(capabilities.known).toBe(true)
    if (!capabilities.known) {
      throw new Error('the build must record its prerequisites, not leave them unknown')
    }
    expect(missingPrerequisites(capabilities.available)).toEqual([])
    expect(capabilities.available.size).toBe(ADMISSION_PREREQUISITES.length)
  })
})
