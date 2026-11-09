/**
 * The crash matrix's evidence rule, made testable.
 *
 * The matrix may only signal pids whose environment names this round's profile. One shape never
 * carries that value in its own environ: the POSIX provider supervisor, which Orca starts as
 * `Electron -e "<script>" -- <provider…>` and which then spawns the provider itself. Its environ
 * holds `ORCA_PROVIDER_SUPERVISOR_SPEC` (base64 JSON) but not the profile variables, because those
 * are handed to the provider it spawns. Refusing it would abort the teardown of a run that never
 * lets the app quit — but it must not open a hole either.
 *
 * The rule below keeps the guarantee that matters: a pid is only ever trusted when its evidence
 * chains back to *this round's* runner. A supervisor is trusted only when the spec's `ownerPid` has
 * already been verified against the profile, i.e. its owner is an Orca of this round. A production
 * Orca cannot satisfy that, because it never carries the profile and so never becomes the owner of a
 * verified pid inside this runner's tree.
 */

const SUPERVISOR_SPEC_ENV = 'ORCA_PROVIDER_SUPERVISOR_SPEC'

/** The supervisor spec an environ line carries, decoded, or null when it carries none. */
export function readSupervisorSpec(environmentLine) {
  if (typeof environmentLine !== 'string') {
    return null
  }
  const marker = `${SUPERVISOR_SPEC_ENV}=`
  const index = environmentLine.indexOf(marker)
  if (index === -1) {
    return null
  }
  const rest = environmentLine.slice(index + marker.length)
  // The environ is space-separated, and a base64 alphabet never emits a space.
  const encoded = rest.split(/\s/)[0]
  if (encoded === '') {
    return null
  }
  let parsed
  try {
    parsed = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'))
  } catch {
    return null
  }
  return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
}

/**
 * Why this pid's environ proves it belongs to this round, or the reason it does not.
 *
 * `isVerifiedOwner(pid)` is true only for a pid that already passed the same check, so the chain
 * terminates at a process the profile really owns. Order matters for the message: the profile is
 * checked first so a normal Orca process reads the same error it always did.
 */
export function evidenceVerdict({ environmentLine, profileDir, isVerifiedOwner }) {
  if (environmentLine === null) {
    return { trusted: false, reason: 'no environment line' }
  }
  const needles = [`ORCA_DEV_USER_DATA_PATH=${profileDir}`, `ORCA_USER_DATA_PATH=${profileDir}`]
  if (needles.some((needle) => environmentLine.includes(needle))) {
    return { trusted: true, via: 'profile' }
  }
  const spec = readSupervisorSpec(environmentLine)
  if (spec !== null && typeof spec.ownerPid === 'number' && isVerifiedOwner(spec.ownerPid)) {
    return { trusted: true, via: 'supervisor-spec', ownerPid: spec.ownerPid }
  }
  return { trusted: false, reason: 'no profile evidence and no supervisor owned by a verified pid' }
}
