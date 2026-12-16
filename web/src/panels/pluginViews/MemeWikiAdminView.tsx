import { useCallback, useEffect, useRef, useState } from 'react'
import { BookOpen, ChevronLeft, ChevronRight, MessageSquareText, Pencil, Plus, Save, Search, Trash2 } from 'lucide-react'
import { StatusPill, StudioButton, StudioCard, StudioInput, StudioSwitch, StudioTextarea } from '../../ui/primitives'
import type { PluginAdminViewProps } from './index'

type Entry = { title: string; matchTitle?: boolean; aliases: string[]; meaning: string; example: string }
type ListedEntry = Entry & { revision: string }
type Page = { total: number; filtered: number; page: number; pageSize: number; items: ListedEntry[] }
type Hits = { query: string; autoHits: Entry[]; explicitHits: Entry[] }
type Call = PluginAdminViewProps['callAdmin']

const record = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const count = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
const entries = (v: unknown, max: number): v is Entry[] => Array.isArray(v) && v.length <= max &&
  v.every(e => record(e) && typeof e.title === 'string' && typeof e.meaning === 'string' && typeof e.example === 'string' &&
    (e.matchTitle === undefined || typeof e.matchTitle === 'boolean') &&
    Array.isArray(e.aliases) && e.aliases.every(a => typeof a === 'string'))
const isPage = (v: unknown): v is Page => record(v) && count(v.total) && count(v.filtered) && v.filtered <= v.total &&
  count(v.page) && v.page > 0 && count(v.pageSize) && v.pageSize > 0 && v.pageSize <= 50 && entries(v.items, v.pageSize) &&
  v.items.every(e => 'revision' in e && typeof e.revision === 'string' && /^[a-f0-9]{64}$/u.test(e.revision))
const isHits = (v: unknown): v is Hits => record(v) && typeof v.query === 'string' && entries(v.autoHits, 2) && entries(v.explicitHits, 2)
const isSaved = (v: unknown): v is { total: number } => record(v) && count(v.total)

function useRequest<T>(callAdmin: Call, valid: (data: unknown) => data is T, interrupted?: string) {
  const current = useRef<AbortController | null>(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const cancel = useCallback(() => {
    if (current.current && interrupted) setError(interrupted)
    current.current?.abort()
    current.current = null
    setPending(false)
  }, [interrupted])
  useEffect(() => cancel, [callAdmin, cancel])
  const run = useCallback(async (action: string, payload: unknown) => {
    current.current?.abort()
    const controller = new AbortController()
    current.current = controller
    setPending(true)
    setError('')
    try {
      const reply = await callAdmin(action, payload, controller.signal)
      if (controller.signal.aborted) return
      if (!reply.ok) setError(reply.error)
      else if (!valid(reply.data)) setError('词库返回格式异常，请检查插件版本。')
      else return reply.data
    } finally {
      if (current.current === controller) {
        current.current = null
        setPending(false)
      }
    }
  }, [callAdmin, valid])
  return { pending, error, run, cancel, clearError: () => setError('') }
}

function MatchTest({ locked, callAdmin, revision }: Pick<PluginAdminViewProps, 'locked' | 'callAdmin'> & { revision: number }) {
  const [text, setText] = useState('')
  const [sc, setSc] = useState(false)
  const [result, setResult] = useState<{ hits: Hits; revision: number }>()
  const hits = result?.revision === revision ? result.hits : undefined
  const test = useRequest(callAdmin, isHits)
  const disabled = locked || test.pending
  function changeInput(text: string, sc: boolean) {
    setText(text)
    setSc(sc)
    setResult(undefined)
    test.clearError()
  }
  return <StudioCard title="弹幕 / SC 试匹配" icon={<MessageSquareText />} className="plugin-card">
    <form className="flex flex-col gap-2" onSubmit={async event => {
      event.preventDefault()
      if (disabled || !text.trim()) return
      const hits = await test.run('test', { text, sc })
      setResult(hits ? { hits, revision } : undefined)
    }}>
      <StudioInput aria-label="测试文本" placeholder={sc ? '醒目留言（￥30）：行波管很难过' : '输入弹幕，看看会命中哪些梗'}
        value={text} maxLength={512} disabled={disabled} onChange={e => changeInput(e.target.value, sc)} />
      <div className="plugin-actions">
        <StudioSwitch label="按 SC 匹配" checked={sc} disabled={disabled} onChange={value => changeInput(text, value)} />
        <StudioButton size="sm" type="submit" disabled={disabled || !text.trim()}>
          {test.pending ? '匹配中…' : '测试命中'}
        </StudioButton>
      </div>
    </form>
    {test.error && <p className="studio-error" role="alert">{test.error}</p>}
    {hits && <div aria-live="polite" className="flex flex-col gap-2">
      {sc && <p className="plugin-help">去掉前缀后 · {hits.query || '空文本'}</p>}
      {([['自动上下文命中', hits.autoHits], ['模型工具显式查询', hits.explicitHits]] as const).map(([label, matches]) =>
        <div key={label} className="rounded-xl bg-[var(--well)] p-3">
          <StatusPill label={label + (matches.length ? ` · ${matches.length} 条` : ' · 未命中')} tone={matches.length ? 'ok' : 'muted'} />
          {matches.map((hit, i) => <p key={i} className="mt-1"><strong>{hit.title}</strong> · {hit.meaning}</p>)}
        </div>)}
    </div>}
  </StudioCard>
}

function EntryForm({ original, locked, save, cancel, error, clearError }: {
  original?: Entry; locked: boolean; save: (entry: Entry) => void; cancel?: () => void; error: string; clearError: () => void
}) {
  const [title, setTitle] = useState(original?.title ?? '')
  const [matchTitle, setMatchTitle] = useState(original?.matchTitle !== false)
  const [lines, setLines] = useState(original?.aliases.join('\n') ?? '')
  const [meaning, setMeaning] = useState(original?.meaning ?? '')
  const [example, setExample] = useState(original?.example ?? '')
  const aliases = lines.split(/\r?\n/u).map(s => s.trim()).filter(Boolean)
  const complete = title.trim() && aliases.length && meaning.trim() && example.trim()
  const form = useRef<HTMLFormElement>(null)
  useEffect(() => {
    form.current?.scrollIntoView({ block: 'nearest' })
  }, [])
  return <form ref={form} className="flex flex-col gap-3" onChange={clearError} onSubmit={event => {
    event.preventDefault()
    if (complete && !locked) save({
      title: title.trim(), ...(!matchTitle ? { matchTitle: false } : {}), aliases,
      meaning: meaning.trim(), example: example.trim(),
    })
  }}>
    <h4 className="font-semibold">{original ? '编辑词条' : '新增词条'}</h4>
    <label>标题 <span className="plugin-help float-right">{title.length}/32</span>
      <StudioInput autoFocus required maxLength={32} value={title} disabled={locked} onChange={e => setTitle(e.target.value)} />
    </label>
    <StudioSwitch label="允许整句标题直接匹配" checked={matchTitle} disabled={locked}
      onChange={value => { setMatchTitle(value); clearError() }} />
    <label>别名 <span className="plugin-help">· 每行一条，至少一条</span>
      <span className="plugin-help float-right">已填 {aliases.length} 条</span>
      <StudioTextarea rows={3} required value={lines} disabled={locked} onChange={e => setLines(e.target.value)} />
    </label>
    {([['释义', meaning, setMeaning], ['例句', example, setExample]] as const).map(([label, value, change]) =>
      <label key={label}>{label} <span className="plugin-help float-right">{value.length}/100</span>
        <StudioTextarea rows={2} required maxLength={100} value={value} disabled={locked} onChange={e => change(e.target.value)} />
      </label>)}
    {error ? <p className="studio-error" role="alert">{error}</p> :
      !complete && <p className="plugin-help">请填写标题、别名、释义和例句。</p>}
    <div className="flex justify-end gap-2">
      <StudioButton variant="ghost" disabled={!cancel} onClick={cancel}>取消</StudioButton>
      <StudioButton variant="primary" type="submit" disabled={locked || !complete}><Save size={15} />保存并热生效</StudioButton>
    </div>
  </form>
}

function Dictionary({ actions, ready, locked, callAdmin, changed }: {
  actions: string[]; ready: boolean; locked: boolean; callAdmin: Call; changed: () => void
}) {
  const canList = actions.includes('list')
  const canEdit = actions.includes('upsert')
  const canDelete = actions.includes('delete')
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState({ query: '', page: 1 })
  const [page, setPage] = useState<Page>()
  const [editor, setEditor] = useState<{ original?: ListedEntry } | null>(null)
  const [confirm, setConfirm] = useState<ListedEntry | null>(null)
  const [message, setMessage] = useState('')
  const searchForm = useRef<HTMLFormElement>(null)
  const { run: load, cancel: cancelLoad, pending, error } = useRequest(callAdmin, isPage)
  const write = useRequest(callAdmin, isSaved, '插件状态已变化，写入结果未知，请重新检索词条后再操作。')
  const disabled = locked || pending || write.pending
  useEffect(() => {
    setConfirm(null)
    setMessage('')
  }, [callAdmin])
  useEffect(() => {
    if (!canList || locked || editor) return
    void load('list', { ...filter, pageSize: 10 }).then(result => {
      if (!result) return
      const last = Math.max(1, Math.ceil(result.filtered / result.pageSize))
      if (filter.page > last) setFilter({ ...filter, page: last })
      else setPage(result)
    })
    return cancelLoad
  }, [canList, locked, editor, filter, load, cancelLoad])

  function browse(query: string, page = 1) {
    write.clearError()
    setSearch(query)
    setFilter({ query, page })
    setConfirm(null)
    setMessage('')
    searchForm.current?.scrollIntoView({ block: 'nearest' })
  }
  function edit(original?: ListedEntry) {
    write.clearError()
    setMessage('')
    setConfirm(null)
    setEditor({ original })
  }
  async function commit(action: 'upsert' | 'delete', title: string, entry?: Entry) {
    const saved = await write.run(action, entry
      ? { originalTitle: editor?.original?.title, revision: editor?.original?.revision, entry }
      : { title, revision: confirm?.revision })
    if (!saved) return
    setConfirm(null)
    setEditor(null)
    setMessage(`「${title}」已${entry ? '保存' : '删除'}，本次修改已生效。`)
    if (entry && title !== editor?.original?.title) {
      setSearch(title)
      setFilter({ query: title, page: 1 })
    } else setFilter({ ...filter })
    changed()
  }

  const confirming = (item: ListedEntry) => confirm?.title === item.title && confirm.revision === item.revision
  const pages = page ? Math.max(1, Math.ceil(page.filtered / page.pageSize)) : 1
  const pager = page && <div className="plugin-actions text-xs tabular-nums">
    <StudioButton size="xs" disabled={disabled || page.page <= 1} onClick={() => browse(filter.query, page.page - 1)}>
      <ChevronLeft size={14} />上一页
    </StudioButton>
    第 {page.page} / {pages} 页
    <StudioButton size="xs" disabled={disabled || page.page >= pages} onClick={() => browse(filter.query, page.page + 1)}>
      下一页<ChevronRight size={14} />
    </StudioButton>
  </div>
  return <StudioCard title="梗百科词库" icon={<BookOpen />} className="plugin-card" badge={
    ready && canEdit && !editor && <StudioButton size="sm" variant="primary" disabled={disabled} onClick={() => edit()}>
      <Plus size={15} />新增词条
    </StudioButton>
  }>
    {!ready && <p>请先启用并启动插件，运行后即可管理词条、测试命中。</p>}
    {!editor && write.error && <p role="alert" className="studio-error">{write.error}</p>}
    {editor ? <EntryForm original={editor.original} locked={locked || write.pending} error={write.error} clearError={write.clearError}
      save={entry => void commit('upsert', entry.title, entry)}
      cancel={write.pending ? undefined : () => { write.clearError(); setEditor(null) }} /> : ready && <>
      {canList ? <form ref={searchForm} className="flex flex-wrap gap-2" onSubmit={event => {
        event.preventDefault()
        if (!disabled) browse(search.trim())
      }}>
        <StudioInput type="search" className="min-w-32 flex-1" aria-label="检索词库" placeholder="搜标题、别名、释义或例句"
          value={search} onChange={e => setSearch(e.target.value)} disabled={disabled} />
        <StudioButton type="submit" disabled={disabled}><Search size={15} />搜索</StudioButton>
        <StudioButton variant="ghost" disabled={disabled} onClick={() => browse('')}>重置</StudioButton>
      </form> : <p className="plugin-help">当前清单未授权检索词库。</p>}
      {message && <p className="text-emerald-300" role="status">{message}</p>}
      {pending && <p role="status">正在读取词库…</p>}
      {error ? <p className="studio-error" role="alert">{error}</p> : page && <>
          <p className="plugin-help" role="status">共 {page.total} 条 · 筛选后 {page.filtered} 条</p>
          {pager}
          {!page.items.length && <p>未找到匹配的词条。</p>}
          {page.items.map(item => <article key={item.title} className="flex flex-col gap-2 border-t border-[var(--line)] pt-3">
            <div className="plugin-actions">
              <div className="flex flex-wrap items-center gap-2">
                <strong className="text-sm">{item.title}</strong>
                {item.matchTitle === false && <StatusPill label="仅别名触发" tone="info" />}
              </div>
              <div className="flex gap-1">
                {confirming(item) ? <>
                  <StudioButton size="xs" variant="danger" disabled={disabled}
                    onClick={() => void commit('delete', item.title)}>确认删除</StudioButton>
                  <StudioButton size="xs" variant="ghost" disabled={disabled}
                    onClick={() => { write.clearError(); setConfirm(null) }}>取消</StudioButton>
                </> : <>
                  {canEdit && <StudioButton size="xs" variant="ghost" disabled={disabled} onClick={() => edit(item)}>
                    <Pencil size={13} />编辑
                  </StudioButton>}
                  {canDelete && <StudioButton size="xs" variant="ghost" disabled={disabled} onClick={() => {
                    write.clearError()
                    setMessage('')
                    setConfirm(item)
                  }}>
                    <Trash2 size={13} />删除
                  </StudioButton>}
                </>}
              </div>
            </div>
            <div className="plugin-grants">{item.aliases.map((alias, i) => <span key={i}>{alias}</span>)}</div>
            <p>{item.meaning}</p>
            <p className="plugin-help">例句 · {item.example}</p>
          </article>)}
          {pages > 1 && page.items.length > 3 && pager}
        </>}
    </>}
  </StudioCard>
}

export function MemeWikiAdminView({ plugin, locked, callAdmin }: PluginAdminViewProps) {
  const [revision, setRevision] = useState(0)
  const ready = plugin.state === 'ready'
  const actions = plugin.admin?.actions ?? []
  return <>
    {ready && actions.includes('test') && <MatchTest key={plugin.pid} revision={revision} locked={locked} callAdmin={callAdmin} />}
    {(!ready || actions.some(a => a !== 'test')) && <Dictionary actions={actions} ready={ready} locked={locked || !ready} callAdmin={callAdmin}
      changed={() => setRevision(v => v + 1)} />}
  </>
}
