/**
 * What the pairing offer grants (M4 §6.4): a runtime-scoped client must be able to read the steward
 * and answer its cards, or the desktop's remote view has nothing it is allowed to call. A mobile
 * offer grants neither — phones have no steward methods in their allowlist, so a grant there would be
 * a permission with no consumer.
 */
import { describe, expect, it, vi } from 'vitest'
import { buildServePairingReadiness } from './serve-pairing-readiness'

function rpc() {
  const createPairingOffer = vi.fn((_args: { grants?: readonly string[] }) => ({
    available: true as const,
    pairingUrl: 'orca://pair?code=x',
    endpoint: 'ws://127.0.0.1:6768',
    deviceId: 'device-1',
    webClientUrl: null
  }))
  return {
    getWebSocketEndpoint: () => 'ws://127.0.0.1:6768',
    // The mock records its arguments; the shape it returns is the real offer type.
    createPairingOffer: createPairingOffer as unknown as Pick<
      Parameters<typeof buildServePairingReadiness>[1],
      'createPairingOffer'
    >['createPairingOffer'],
    recorded: createPairingOffer
  }
}

function grantsOf(server: ReturnType<typeof rpc>): readonly string[] {
  return server.recorded.mock.calls[0]?.[0].grants ?? []
}

describe('the pairing offer grants', () => {
  it('lets a runtime-scoped client read and answer the steward', async () => {
    const server = rpc()
    await buildServePairingReadiness({}, server)
    const grants = grantsOf(server)
    // Mutation: drop any steward scope from the runtime offer → that remote view is `forbidden`.
    expect(grants).toContain('steward-read')
    expect(grants).toContain('steward-answer')
    // §8.2's pause/resume is a steward scope like the other two: a runtime pairing already holds
    // `workspace` (running commands as this host's user), so withholding it buys nothing.
    expect(grants).toContain('steward-admin')
    // Desktop control stays opt-in: it drives the physical machine, beyond this host's user.
    expect(grants).not.toContain('desktop-control')
  })

  it('keeps desktop control opt-in beside the steward scopes', async () => {
    const server = rpc()
    await buildServePairingReadiness({ grantDesktopControl: true }, server)
    const grants = grantsOf(server)
    expect(grants).toContain('desktop-control')
    expect(grants).toContain('steward-read')
  })

  it('grants a mobile offer nothing, because phones have no steward methods', async () => {
    const server = rpc()
    await buildServePairingReadiness({ mobilePairing: true, grantDesktopControl: true }, server)
    const grants = grantsOf(server)
    // Mutation: hand the steward scopes to the mobile offer too → this is red.
    expect(grants).toEqual([])
  })
})
