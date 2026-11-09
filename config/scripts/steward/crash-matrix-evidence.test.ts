// @vitest-environment node

/**
 * The evidence rule in front of every signal the crash matrix sends. These tests are the safety
 * model, so the negative cases matter more than the positive ones: a pid without this round's
 * profile, or a supervisor whose owner was never verified, must still be refused.
 */

import { describe, expect, it } from 'vitest'
import { evidenceVerdict, readSupervisorSpec } from './crash-matrix-evidence.mjs'

const PROFILE = '/tmp/orca-dev-crash-x/r1/profile'

function specLine(spec) {
  const encoded = Buffer.from(JSON.stringify(spec)).toString('base64')
  return `/Applications/Orca.app/Electron -e <script> ORCA_PROVIDER_SUPERVISOR_SPEC=${encoded} ELECTRON_RUN_AS_NODE=1`
}

describe('readSupervisorSpec', () => {
  it('decodes the spec a supervisor carries in its environ', () => {
    const spec = { cwd: '/w', ownerPid: 4242, lifetime: 'session' }
    expect(readSupervisorSpec(specLine(spec))).toMatchObject({ ownerPid: 4242 })
  })

  it('reads nothing from a process that carries no spec', () => {
    expect(readSupervisorSpec('node server.js PORT=9487')).toBeNull()
    expect(readSupervisorSpec(null)).toBeNull()
  })

  it('reads nothing from a spec that does not decode to an object', () => {
    expect(readSupervisorSpec('x ORCA_PROVIDER_SUPERVISOR_SPEC=bm90LWpzb24=')).toBeNull()
    expect(readSupervisorSpec('x ORCA_PROVIDER_SUPERVISOR_SPEC=')).toBeNull()
  })
})

describe('evidenceVerdict', () => {
  const verified = new Set([100])

  it('trusts a process whose environ names this round profile', () => {
    expect(
      evidenceVerdict({
        environmentLine: `node app.js ORCA_DEV_USER_DATA_PATH=${PROFILE}`,
        profileDir: PROFILE,
        isVerifiedOwner: () => false
      })
    ).toMatchObject({ trusted: true, via: 'profile' })
  })

  it('trusts a supervisor whose owner is already verified', () => {
    expect(
      evidenceVerdict({
        environmentLine: specLine({ ownerPid: 100 }),
        profileDir: PROFILE,
        isVerifiedOwner: (pid) => verified.has(pid)
      })
    ).toMatchObject({ trusted: true, via: 'supervisor-spec', ownerPid: 100 })
  })

  it('refuses a supervisor whose owner was never verified', () => {
    // The hole this rule must not open: a spec alone is no proof, because any process can print one.
    expect(
      evidenceVerdict({
        environmentLine: specLine({ ownerPid: 9999 }),
        profileDir: PROFILE,
        isVerifiedOwner: (pid) => verified.has(pid)
      })
    ).toMatchObject({ trusted: false })
  })

  it('refuses a supervisor of a different round, whose owner is outside this round', () => {
    // Another round's supervisor points at another round's Electron, so that owner is not in the set
    // verified against this profile and the chain does not reach this runner.
    const otherOwner = 500
    expect(
      evidenceVerdict({
        environmentLine: specLine({ ownerPid: otherOwner }),
        profileDir: '/tmp/other-profile',
        isVerifiedOwner: (pid) => verified.has(pid)
      })
    ).toMatchObject({ trusted: false })
  })

  it('refuses a process with neither the profile nor a usable spec', () => {
    expect(
      evidenceVerdict({
        environmentLine: 'Orca /Applications/Orca.app',
        profileDir: PROFILE,
        isVerifiedOwner: () => true
      })
    ).toMatchObject({ trusted: false })
    expect(
      evidenceVerdict({
        environmentLine: null,
        profileDir: PROFILE,
        isVerifiedOwner: () => true
      })
    ).toMatchObject({ trusted: false })
  })

  it('refuses a spec whose ownerPid is not a number', () => {
    expect(
      evidenceVerdict({
        environmentLine: specLine({ ownerPid: '100' }),
        profileDir: PROFILE,
        isVerifiedOwner: () => true
      })
    ).toMatchObject({ trusted: false })
  })
})
