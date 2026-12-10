import { useId, useState, useSyncExternalStore, type CSSProperties, type FormEvent } from 'react'
import type { JSX } from 'react/jsx-runtime'

const namespace = 'acp-node'
const slot = 'plugins.bundle.config'
const packageName = '@dsh-hub/dsh-plugin-acp'
const keyFields = ['apiKey', 'hubToken'] as const
type Field = 'hubUrl' | typeof keyFields[number]
type SettingsOp =
  | { op: 'set'; path: [Field]; value: string }
  | { op: 'set'; path: ['reconnectToggle']; value: boolean }
  | { op: 'unset'; path: [Field] }

// Browser-facing subset of DSH 0.2.2's configuration and slot services.
// Secrets are absent from value; the Host ships only their presence separately.
interface SettingsView {
  view?: {
    writable: boolean
    namespaces: readonly {
      ns: string
      value?: { hubUrl?: string; reconnectToggle?: boolean }
      revision: number
      secrets: readonly { path: readonly string[]; set: boolean }[]
    }[]
  }
}

interface ConfigForms {
  describe(): {
    getSnapshot(): SettingsView
    subscribe(listener: () => void): () => void
  }
  get(name: string): {
    mutate(ops: readonly SettingsOp[], revision: number): Promise<boolean>
  }
}

interface ClientContext {
  configForms: ConfigForms
  effect(register: () => () => void, label?: string): void
  slots: {
    inject(name: string, register: () => () => void): () => void
    register(options: { name: string; key: string }, render: () => JSX.Element): () => void
  }
}

export const inject = ['slots', 'configForms']

export function apply(ctx: ClientContext): void {
  const forms = ctx.configForms
  const describe = forms.describe()
  const form = forms.get(namespace)
  const subscribe = (listener: () => void) => describe.subscribe(listener)
  const getSnapshot = () => describe.getSnapshot()
  ctx.effect(() => ctx.slots.inject(slot, () => ctx.slots.register({ name: slot, key: packageName }, () => (
    <ConnectionSettings subscribe={subscribe} getSnapshot={getSnapshot} save={(ops, revision) => form.mutate(ops, revision)} />
  ))), 'mais-acp: connection settings page')
}

interface Draft {
  revision: number
  hubUrl: string
  apiKey: string
  resetKey: boolean
}

export function connectionOps(draft: Omit<Draft, 'revision'>, savedUrl: string, keySet: boolean): SettingsOp[] {
  const hubUrl = draft.hubUrl.trim()
  const apiKey = draft.apiKey.trim()
  if (draft.resetKey && apiKey) throw new Error('请在替换与清除密钥之间选择一项。')
  const ops: SettingsOp[] = []
  if (hubUrl !== savedUrl.trim()) {
    if (hubUrl) {
      let url: URL | undefined
      try { url = new URL(hubUrl) } catch { /* Do not echo invalid input. */ }
      if (!url || !['https:', 'http:', 'wss:', 'ws:'].includes(url.protocol)
        || !url.hostname || url.username || url.password || url.search || url.hash) {
        throw new Error('请输入有效的 Mais 服务地址（不能包含用户名、密码、查询参数或片段）。')
      }
      if (keySet && !apiKey) throw new Error('更换服务地址时，请填写新 Mais 服务签发的 API Key。')
    }
    // An empty override explicitly disconnects even if the bundle supplied a URL.
    ops.push({ op: 'set', path: ['hubUrl'], value: hubUrl })
  }
  if (draft.resetKey) {
    for (const key of keyFields) ops.push({ op: 'unset', path: [key] })
  } else if (apiKey) {
    ops.push({ op: 'set', path: ['apiKey'], value: apiKey })
  }
  return ops
}

const fieldStyle: CSSProperties = {
  display: 'block',
  width: '100%',
  boxSizing: 'border-box',
  color: 'inherit',
  background: 'var(--dsw-alias-bg-layer-1)',
  border: '1px solid var(--dsw-alias-border-l2)',
  borderRadius: 6,
  padding: '6px 8px',
  font: 'inherit',
}

export function ConnectionSettings({ subscribe, getSnapshot, save }: {
  subscribe: (listener: () => void) => () => void
  getSnapshot: () => SettingsView
  save: (ops: readonly SettingsOp[], revision: number) => Promise<boolean>
}) {
  const { view } = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const entry = view?.namespaces.find(namespaceView => namespaceView.ns === namespace)
  const savedUrl = entry?.value?.hubUrl ?? ''
  const keySet = entry?.secrets.some(({ path, set }) =>
    set && path.length === 1 && (path[0] === 'apiKey' || path[0] === 'hubToken')) ?? false
  const [draft, setDraft] = useState<Draft>()
  const [pending, setPending] = useState<'save' | 'reconnect'>()
  const [message, setMessage] = useState('')
  const id = useId()
  const writable = Boolean(entry && view?.writable && !pending)

  const edit = (change: Partial<Omit<Draft, 'revision'>>) => {
    if (!entry || !writable) return
    setMessage('')
    setDraft(current => ({
      ...(current ?? { revision: entry.revision, hubUrl: savedUrl, apiKey: '', resetKey: false }),
      ...change,
    }))
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!writable || !draft || !entry) return
    if (entry.revision !== draft.revision) {
      setMessage('配置已在其他位置修改。请放弃编辑，查看最新配置后重试。')
      return
    }
    let ops: SettingsOp[]
    try {
      ops = connectionOps(draft, savedUrl, keySet)
    } catch (error) {
      setMessage((error as Error).message)
      return
    }
    if (!ops.length) {
      setDraft(undefined)
      return
    }
    setPending('save')
    setMessage('')
    try {
      if (await save(ops, draft.revision)) {
        setDraft(undefined)
        setMessage('配置已保存。')
      } else {
        setMessage('DSH 未接受修改。请检查配置后重试。')
      }
    } catch {
      setMessage('无法确认保存结果。请查看最新配置后重试。')
    } finally {
      setPending(undefined)
    }
  }

  const canReconnect = writable && !draft && Boolean(savedUrl.trim() && keySet)
  const reconnect = async () => {
    if (!canReconnect || !entry) return
    setPending('reconnect')
    setMessage('')
    try {
      const accepted = await save([
        { op: 'set', path: ['reconnectToggle'], value: !entry.value?.reconnectToggle },
      ], entry.revision)
      setMessage(accepted ? '已发起重连。' : 'DSH 未接受重连请求。请检查配置后重试。')
    } catch {
      setMessage('无法确认重连请求是否提交。请重试。')
    } finally {
      setPending(undefined)
    }
  }

  return (
    <form aria-labelledby={id + '-title'} onSubmit={submit} style={{ display: 'grid', gap: 10 }}>
      <h3 id={id + '-title'} style={{ margin: 0 }}>Mais 连接配置</h3>
      {entry ? (
        <>
          <p style={{ margin: 0 }}>
            保存服务地址和 API Key 后，插件会尝试连接 Mais；清空服务地址可断开连接。保存或放弃编辑后，可使用已保存的配置重新连接。
          </p>
          <label>
            Mais 服务地址
            <input type="url" style={fieldStyle} autoComplete="off" spellCheck={false}
              placeholder="留空断开连接" value={draft?.hubUrl ?? savedUrl}
              disabled={!writable} onChange={event => edit({ hubUrl: event.target.value })} />
          </label>
          <label>
            API Key
            <input type="password" style={fieldStyle} autoComplete="new-password"
              placeholder={keySet ? '已配置，留空保留' : '填写 Mais 签发的 API Key'}
              value={draft?.apiKey ?? ''} disabled={!writable || draft?.resetKey}
              onChange={event => edit({ apiKey: event.target.value })} />
          </label>
          {keySet ? (
            <label>
              <input type="checkbox" checked={draft?.resetKey ?? false} disabled={!writable}
                onChange={event => edit({ resetKey: event.target.checked, apiKey: '' })} />
              清除密钥覆盖（恢复为插件默认配置）
            </label>
          ) : null}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            <button type="submit" disabled={!writable || !draft}>{pending === 'save' ? '保存中…' : '保存配置'}</button>
            <button type="button" disabled={!writable || !draft}
              onClick={() => { setDraft(undefined); setMessage('') }}>放弃编辑</button>
            <button type="button" disabled={!canReconnect} onClick={reconnect}>
              {pending === 'reconnect' ? '正在发起重连…' : '重新连接'}
            </button>
          </div>
          <div role="status" aria-live="polite">{message || (view?.writable ? '' : '当前配置为只读。')}</div>
        </>
      ) : <p role="status">{view ? '请启用 Mais ACP 组件后再配置。' : '正在读取 DSH 配置…'}</p>}
    </form>
  )
}
