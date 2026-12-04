import { describe, expect, it } from 'vitest'
import { toSafeHeaderValue } from '@dsh-hub/muse-agent-acp'

describe('toSafeHeaderValue', () => {
  it('keeps plain ASCII names unchanged', () => {
    expect(toSafeHeaderValue('Muse-1', 'muse-main')).toBe('Muse-1')
  })

  it('strips CJK characters the Hub may issue in display names', () => {
    // Node rejects non-Latin-1 header values with ERR_INVALID_CHAR; the
    // Hub-issued "Muse-竹子" used to crash the node on every reconnect.
    expect(toSafeHeaderValue('Muse-竹子', 'muse-main')).toBe('Muse-')
    // "·" (U+00B7) is Latin-1, so it survives — only CJK is stripped.
    expect(toSafeHeaderValue('竹子 · Muse', 'muse-main')).toBe('· Muse')
  })

  it('falls back to the node id when nothing usable remains', () => {
    expect(toSafeHeaderValue('竹子', 'muse-main')).toBe('muse-main')
  })
})
