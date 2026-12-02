import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { credentialFor, loadImCredentials } from './im-credentials'

const dirs: string[] = []

async function credentialFile(contents: string, mode = 0o600): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'steward-im-credentials-'))
  dirs.push(dir)
  const path = join(dir, 'im-credentials.json')
  await writeFile(path, contents, 'utf8')
  if (process.platform !== 'win32') {
    await chmod(path, mode)
  }
  return path
}

const VALID = JSON.stringify({
  version: 1,
  entries: {
    'cred-1': { source: 'feishu', appSecret: 'secret' }
  }
})

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('loadImCredentials', () => {
  it('loads a 0600 file and returns the requested entry', async () => {
    const path = await credentialFile(VALID)
    const loaded = await loadImCredentials(path)
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) {
      return
    }
    expect(credentialFor(loaded.credentials, 'cred-1', 'feishu')).toMatchObject({
      source: 'feishu',
      appSecret: 'secret'
    })
  })

  it('refuses a file readable by others', async () => {
    const path = await credentialFile(VALID, 0o644)
    const loaded = await loadImCredentials(path)
    if (process.platform === 'win32') {
      expect(loaded.ok).toBe(true)
      return
    }
    expect(loaded).toMatchObject({ ok: false, reason: 'insecure-mode' })
  })

  it('reports a missing file as missing, not malformed', async () => {
    const path = join(tmpdir(), `steward-im-missing-${Date.now()}.json`)
    expect(await loadImCredentials(path)).toMatchObject({ ok: false, reason: 'missing' })
  })

  it('refuses malformed JSON and wrong shapes', async () => {
    expect(await loadImCredentials(await credentialFile('not json'))).toMatchObject({
      ok: false,
      reason: 'malformed'
    })
    expect(
      await loadImCredentials(await credentialFile(JSON.stringify({ version: 2, entries: {} })))
    ).toMatchObject({ ok: false, reason: 'malformed' })
  })

  it('does not hand a credential to a different platform', async () => {
    const path = await credentialFile(VALID)
    const loaded = await loadImCredentials(path)
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) {
      return
    }
    expect(credentialFor(loaded.credentials, 'cred-1', 'slack')).toBeNull()
    expect(credentialFor(loaded.credentials, 'missing', 'feishu')).toBeNull()
  })

  it('keeps the DingTalk ClientID beside the chatbot identity', async () => {
    const path = await credentialFile(
      JSON.stringify({
        version: 1,
        entries: {
          'cred-ding': { source: 'dingtalk', clientId: 'ding-client-id', clientSecret: 's' }
        }
      })
    )
    const loaded = await loadImCredentials(path)
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) {
      return
    }
    expect(credentialFor(loaded.credentials, 'cred-ding', 'dingtalk')).toMatchObject({
      clientId: 'ding-client-id',
      clientSecret: 's'
    })
  })

  it('refuses an empty secret value instead of treating it as present', async () => {
    const path = await credentialFile(
      JSON.stringify({ version: 1, entries: { 'cred-1': { source: 'feishu', appSecret: '  ' } } })
    )
    expect(await loadImCredentials(path)).toMatchObject({ ok: false, reason: 'malformed' })
  })
})
