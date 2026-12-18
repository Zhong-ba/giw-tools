import { useEffect, useImperativeHandle, useRef, useState } from 'react'
import type { Ref } from 'react'
import { CaseSensitive, ChevronRight, FileText, LoaderCircle, Regex, Search, WholeWord } from 'lucide-react'
import { api, message } from './api'

export interface FindMatch { line: number; column: number; text: string; preview: string; start: number; end: number; prefix: boolean; suffix: boolean }
interface FindFile { key: string; matches: FindMatch[]; more: boolean }
interface FindResult { files: FindFile[]; matches: number; truncated: boolean; timed_out: boolean; engine: string; elapsed: number }
interface Options { case: boolean; word: boolean; regex: boolean }
type Request = { query: string } & Options
export interface FindHandle { seed: (text: string) => void }

const toggles = [
  { id: 'case', label: 'Match Case', icon: CaseSensitive },
  { id: 'word', label: 'Match Whole Word', icon: WholeWord },
  { id: 'regex', label: 'Use Regular Expression', icon: Regex },
] as const
const plural = (count: number, word: string) => `${count.toLocaleString()} ${word}${count === 1 ? '' : 's'}`

/**
 * Find in Files across the selected dataset's BinOutput. Searches run when the user presses Enter or
 * changes an option (not on every keystroke), since each one scans gigabytes on the server.
 * `ref.seed(text)` focuses the box and, given text, fills in and runs that search (Ctrl+Shift+F).
 */
export function FindInFiles({ ref, hidden, selected, onOpen }: {
  ref: Ref<FindHandle>; hidden: boolean; selected: string; onOpen: (key: string, match: FindMatch) => void
}) {
  const [query, setQuery] = useState('')
  const [options, setOptions] = useState<Options>({ case: false, word: false, regex: false })
  const [request, setRequest] = useState<Request | null>(null)
  const [result, setResult] = useState<{ request: Request; found: FindResult } | null>(null)
  const [failure, setFailure] = useState<{ request: Request; message: string } | null>(null)
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set())
  const [active, setActive] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const submit = (text: string, chosen: Options) => setRequest(text.trim() ? { query: text, ...chosen } : null)
  useImperativeHandle(ref, () => ({
    seed: (text: string) => {
      if (text) { setQuery(text); setRequest({ query: text, ...options }) }
      requestAnimationFrame(() => input.current?.select())
    },
  }), [options])
  useEffect(() => {
    if (!request) return
    const controller = new AbortController()
    const params = new URLSearchParams({ query: request.query, case: String(request.case), word: String(request.word), regex: String(request.regex) })
    api<FindResult>(`/binoutput/find?${params}`, { signal: controller.signal }).then(found => {
      if (controller.signal.aborted) return
      setResult({ request, found }); setCollapsed(new Set())
    }).catch(reason => {
      if (!controller.signal.aborted) setFailure({ request, message: message(reason) })
    })
    return () => controller.abort()
  }, [request])
  const error = request && failure?.request === request ? failure.message : ''
  const running = !!request && result?.request !== request && !error
  const found = request && result?.request === request ? result.found : null
  const toggle = (id: keyof Options) => {
    const next = { ...options, [id]: !options[id] }
    setOptions(next)
    if (request) submit(query, next)
  }
  return <div className="binoutput-find" hidden={hidden}>
    <div className="binoutput-find-box" role="search">
      <Search size={13} />
      <input ref={input} aria-label="Find in BinOutput" placeholder="Find in Files (Enter)" value={query} maxLength={200}
        onChange={event => setQuery(event.target.value)}
        onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); submit(query, options) } }} />
      {toggles.map(({ id, label, icon: Icon }) => <button key={id} type="button" className={`icon-button${options[id] ? ' selected' : ''}`}
        aria-pressed={options[id]} aria-label={label} title={label} onClick={() => toggle(id)}><Icon size={15} /></button>)}
    </div>
    <div className="muted binoutput-find-status" role="status">
      {running ? <><LoaderCircle size={12} className="spin" /> Searching...</>
        : error ? '' : found ? <>
          {found.matches ? `${plural(found.matches, 'result')} in ${plural(found.files.length, 'file')}` : 'No results.'}
          {found.truncated && <span> The search stopped at the result limit; refine it to see everything.</span>}
          {found.timed_out && <span> The search took too long and was stopped; results are incomplete.</span>}
        </> : 'Search the text of every BinOutput file. Ctrl+Shift+F searches the selected text.'}
    </div>
    {error && <div className="error-box" role="alert">{error}</div>}
    {found && !running && <div className="binoutput-find-results">
      {found.files.map(file => {
        const open = !collapsed.has(file.key)
        const name = file.key.split('/').pop() ?? file.key
        const folder = file.key.slice(0, -name.length - 1)
        return <div key={file.key}>
          <button type="button" className={`binoutput-find-file${selected === file.key ? ' selected' : ''}`} aria-expanded={open} title={file.key}
            onClick={() => setCollapsed(current => {
              const next = new Set(current)
              if (open) next.add(file.key); else next.delete(file.key)
              return next
            })}>
            <ChevronRight size={13} className={open ? 'expanded' : ''} /><FileText size={13} />
            <span><strong>{name}</strong> {folder && <em>{folder}</em>}</span>
            <span className="binoutput-find-count">{file.matches.length}{file.more ? '+' : ''}</span>
          </button>
          {open && file.matches.map(match => {
            const id = `${file.key}:${match.line}:${match.column}`
            return <button key={id} type="button" className={`binoutput-find-match${active === id ? ' active' : ''}`}
              title={`Line ${match.line}, column ${match.column + 1}`} onClick={() => { setActive(id); onOpen(file.key, match) }}>
              <span>{match.prefix && '…'}{match.preview.slice(0, match.start)}<mark>{match.preview.slice(match.start, match.end)}</mark>{match.preview.slice(match.end)}{match.suffix && '…'}</span>
            </button>
          })}
        </div>
      })}
    </div>}
  </div>
}
