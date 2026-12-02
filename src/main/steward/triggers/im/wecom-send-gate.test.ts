import { describe, expect, it } from 'vitest'
import { createWecomSendGate } from './wecom-send-gate'

describe('createWecomSendGate', () => {
  it('allows thirty sends in one minute per chat and refuses the thirty-first', () => {
    const gate = createWecomSendGate()
    for (let index = 0; index < 30; index += 1) {
      expect(gate.allow('chat-1', 1_000 + index)).toBe(true)
    }
    expect(gate.allow('chat-1', 1_100)).toBe(false)
    // Another chat has its own share.
    expect(gate.allow('chat-2', 1_100)).toBe(true)
  })

  it('frees the minute window once those sends are older than a minute', () => {
    const gate = createWecomSendGate()
    for (let index = 0; index < 30; index += 1) {
      gate.allow('chat-1', 1_000 + index)
    }
    expect(gate.allow('chat-1', 61_001)).toBe(true)
  })

  it('refuses past a thousand sends in one hour even when each minute stays under thirty', () => {
    const gate = createWecomSendGate()
    let allowed = 0
    // One send every three seconds: twenty a minute, so only the hourly cap can refuse.
    for (let index = 0; index <= 1_000; index += 1) {
      if (gate.allow('chat-1', index * 3_000)) {
        allowed += 1
      }
    }
    expect(allowed).toBe(1_000)
  })
})
