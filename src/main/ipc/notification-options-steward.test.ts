/**
 * The steward notification's copy (§6.5, §12.1): ≤100 words, one line, built from the decision the
 * renderer named rather than from ledger detail. The renderer already localizes the sentence; main
 * is the last place that can hold the length promise, so the clamp is asserted here.
 */
import { describe, expect, it, vi } from 'vitest'
import type { NotificationDispatchRequest } from '../../shared/notification-settings-types'

vi.mock('electron', () => ({ app: { getLocale: () => 'en-US' } }))

import { buildNotificationOptions } from './notification-options'

function wordCount(value: string): number {
  return value.split(/\s+/).filter(Boolean).length
}

const NOTICE: NotificationDispatchRequest = {
  source: 'steward-decision',
  stewardNotice: {
    title: 'A decision needs you',
    body: 'A session in orca stopped for a person (Exited with code 3). Open Steward → Needs your call to answer.'
  }
}

describe('buildNotificationOptions for steward decisions', () => {
  it('shows the notice the renderer composed', () => {
    expect(buildNotificationOptions(NOTICE)).toEqual({
      title: 'A decision needs you',
      body: NOTICE.stewardNotice?.body
    })
  })

  it('holds the 100-word promise even when handed a runaway sentence', () => {
    const notice = buildNotificationOptions({
      source: 'steward-decision',
      stewardNotice: {
        title: `T ${'t '.repeat(120)}`,
        body: `${'word '.repeat(400)}tail`
      }
    })

    expect(wordCount(notice.title)).toBeLessThanOrEqual(100)
    expect(wordCount(notice.body)).toBeLessThanOrEqual(100)
  })

  it('keeps the banner to one readable line', () => {
    const notice = buildNotificationOptions({
      source: 'steward-decision',
      stewardNotice: {
        title: 'A decision needs you',
        body: 'line one\nline two\r\nline three'
      }
    })

    expect(notice.body).not.toContain('\n')
    expect(notice.body).not.toContain('\r')
  })

  it('still says where to go when the renderer sends nothing', () => {
    const notice = buildNotificationOptions({ source: 'steward-decision' })

    expect(notice.title).not.toBe('')
    expect(notice.body).toContain('Steward')
  })
})
