/**
 * The IM secrets file (M4 §5.3): one 0600 JSON document beside the ledger, read by the process that
 * owns the router. Settings name an entry; they never carry the secret themselves.
 *
 * The file is rejected when another user can read it. This module never logs a value, and never
 * includes the secret in an error — a caller only learns which connection failed to load.
 */
import { readFile, stat } from 'node:fs/promises'
import type { ImSource } from './im-types'

export type ImCredentialEntry = {
  source: ImSource
  /** Feishu app secret. */
  appSecret?: string
  /** Slack bot token (xoxb-) and Socket Mode app token (xapp-). */
  botToken?: string
  appToken?: string
  /** WeCom smart-robot secret. */
  botSecret?: string
  /** DingTalk Self-Built App ClientID (AppKey) and ClientSecret (AppSecret): the Stream credentials. */
  clientId?: string
  clientSecret?: string
}

export type ImCredentialFile = {
  version: 1
  entries: Record<string, ImCredentialEntry>
}

export type ImCredentialLoad =
  | { ok: true; credentials: ImCredentialFile }
  | { ok: false; reason: 'missing' | 'unreadable' | 'insecure-mode' | 'malformed' }

export async function loadImCredentials(path: string): Promise<ImCredentialLoad> {
  let mode: number
  try {
    mode = (await stat(path)).mode
  } catch (error) {
    return { ok: false, reason: isMissing(error) ? 'missing' : 'unreadable' }
  }
  // Windows has no POSIX permission bits; the file's ACL is the platform's own concern there.
  if (process.platform !== 'win32' && (mode & 0o777) !== 0o600) {
    return { ok: false, reason: 'insecure-mode' }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return { ok: false, reason: 'malformed' }
  }
  const credentials = asCredentialFile(parsed)
  return credentials === null ? { ok: false, reason: 'malformed' } : { ok: true, credentials }
}

/** The entry named by a connection, only when it belongs to the same platform. */
export function credentialFor(
  file: ImCredentialFile,
  ref: string,
  source: ImSource
): ImCredentialEntry | null {
  const entry = file.entries[ref]
  return entry !== undefined && entry.source === source ? entry : null
}

function asCredentialFile(value: unknown): ImCredentialFile | null {
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.entries)) {
    return null
  }
  const entries: Record<string, ImCredentialEntry> = {}
  for (const [ref, candidate] of Object.entries(value.entries)) {
    if (ref.trim() === '' || !isCredentialEntry(candidate)) {
      return null
    }
    entries[ref] = candidate
  }
  return { version: 1, entries }
}

function isCredentialEntry(value: unknown): value is ImCredentialEntry {
  if (!isRecord(value) || !isSource(value.source)) {
    return false
  }
  return ['appSecret', 'botToken', 'appToken', 'botSecret', 'clientId', 'clientSecret'].every(
    (key) =>
      value[key] === undefined || (typeof value[key] === 'string' && value[key].trim() !== '')
  )
}

function isSource(value: unknown): value is ImSource {
  return value === 'feishu' || value === 'slack' || value === 'wecom' || value === 'dingtalk'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isMissing(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ENOENT'
  )
}
