import type { OrcaRuntimeRpcServer } from '../runtime/runtime-rpc'
import type { RuntimeDeviceGrant } from '../runtime/rpc/rpc-method-permission'
import { resolveAdvertisedPairingEndpoint } from '../runtime/pairing-endpoint'
import { assertServeProjectRoot, renderServePairingQr } from './serve-pairing-output'
import type { ServeReadiness, ServeReadinessOutput } from './serve-readiness'

/**
 * What a fresh pairing offer grants, by scope (M4 §6.4). A runtime client can read the steward,
 * answer its cards and pause/resume it (§8.2's `steward.control`) — without these scopes the
 * desktop's remote view has nothing it may call, and a viewer that sees a stalled steward could not
 * stop it. None of them is a privilege escalation: a runtime pairing already holds `workspace`,
 * i.e. running commands as this host's user, which strictly dominates all three. A phone has no
 * steward method in its allowlist, so its offer grants nothing rather than a permission with no
 * consumer.
 */
function pairingGrants(options: {
  mobilePairing?: boolean
  grantDesktopControl?: boolean
}): readonly RuntimeDeviceGrant[] {
  if (options.mobilePairing) {
    return []
  }
  return [
    ...(options.grantDesktopControl ? (['desktop-control'] as const) : []),
    'steward-read',
    'steward-answer',
    'steward-admin'
  ]
}

export async function buildServePairingReadiness(
  options: {
    pairingAddress?: string | null
    noPairing?: boolean
    mobilePairing?: boolean
    grantDesktopControl?: boolean
  },
  rpc: Pick<OrcaRuntimeRpcServer, 'getWebSocketEndpoint' | 'createPairingOffer'>
): Promise<Pick<ServeReadiness, 'boundEndpoint' | 'advertisedEndpoint' | 'pairing'>> {
  const boundEndpoint = rpc.getWebSocketEndpoint()
  const advertised = boundEndpoint
    ? resolveAdvertisedPairingEndpoint(boundEndpoint, options.pairingAddress)
    : null
  const offer = options.noPairing
    ? ({
        available: false,
        reason: 'disabled_by_operator',
        guidance: 'Restart without --no-pairing to create a client pairing offer.'
      } as const)
    : rpc.createPairingOffer({
        address: options.pairingAddress,
        name: `${options.mobilePairing ? 'Mobile' : 'CLI'} ${new Date().toLocaleDateString()}`,
        scope: options.mobilePairing ? 'mobile' : 'runtime',
        grants: pairingGrants(options)
      })

  return {
    boundEndpoint,
    advertisedEndpoint: advertised?.ok ? advertised.endpoint : null,
    pairing: offer.available
      ? {
          available: true,
          url: offer.pairingUrl,
          endpoint: offer.endpoint,
          deviceId: offer.deviceId,
          webClientUrl: offer.webClientUrl,
          scope: options.mobilePairing ? 'mobile' : 'runtime',
          qr: options.mobilePairing ? await renderServePairingQr(offer.pairingUrl) : null
        }
      : offer
  }
}

export function servePublishMode(options: {
  recipeJson?: boolean
  projectRoot?: string | null
  json?: boolean
}): ServeReadinessOutput {
  return options.recipeJson && options.projectRoot
    ? { mode: 'recipe-json', projectRoot: assertServeProjectRoot(options.projectRoot) }
    : { mode: options.json ? 'json' : 'human' }
}
