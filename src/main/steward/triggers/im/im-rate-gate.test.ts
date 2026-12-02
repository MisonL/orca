import { describe, expect, it } from 'vitest'
import { createImChatRateGate } from './im-rate-gate'

describe('createImChatRateGate', () => {
  it('allows five events per chat per minute, then refuses the sixth', () => {
    const gate = createImChatRateGate()
    const at = 1_700_000_000_000
    for (let index = 0; index < 5; index += 1) {
      expect(gate.allow('tenant|app|feishu|chat', at)).toBe(true)
    }
    expect(gate.allow('tenant|app|feishu|chat', at)).toBe(false)
  })

  it('opens again once the oldest event leaves the window', () => {
    const gate = createImChatRateGate()
    const at = 1_700_000_000_000
    for (let index = 0; index < 5; index += 1) {
      gate.allow('chat', at)
    }
    expect(gate.allow('chat', at + 59_999)).toBe(false)
    expect(gate.allow('chat', at + 60_001)).toBe(true)
  })

  it('keeps chats independent', () => {
    const gate = createImChatRateGate()
    const at = 1_700_000_000_000
    for (let index = 0; index < 5; index += 1) {
      gate.allow('chat-a', at)
    }
    expect(gate.allow('chat-a', at)).toBe(false)
    expect(gate.allow('chat-b', at)).toBe(true)
  })

  it('reset clears the window', () => {
    const gate = createImChatRateGate()
    const at = 1_700_000_000_000
    for (let index = 0; index < 5; index += 1) {
      gate.allow('chat', at)
    }
    gate.reset()
    expect(gate.allow('chat', at)).toBe(true)
  })
})
