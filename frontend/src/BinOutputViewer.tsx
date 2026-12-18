import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Braces, Check, ChevronRight, Copy, FileText, FolderOpen, LoaderCircle, Search, X } from 'lucide-react'
import { api, datasetChoice, message } from './api'
import type { Character, PickerItem } from './api'
import { cleanFloat32, findJson, JSON_HIGHLIGHTS, sortKeys } from './json'
import { JsonView } from './JsonView'
import type { JsonHit } from './JsonView'
import { FindInFiles } from './FindInFiles'
import { ReadableView } from './ReadableView'
import type { ReadableEntry } from './ReadableView'
import type { FindHandle, FindMatch } from './FindInFiles'
import { useFindShortcut } from './search'
import { SearchBar } from './SearchBar'
import { updateToolQuery } from './toolUrl'

interface ReferenceFile { key: string; relative: string; group: string; name: string; size: number; reasons: string[]; legacyKey?: string }
interface References { character: string; files: ReferenceFile[]; warnings: string[] }
interface TreeEntry { key: string; name: string; directory: boolean; size: number | null }
type Source = { kind: 'all' } | { kind: 'character' | 'enemy' | 'gadget'; id: number } | { kind: 'job'; id: string }
type Filter = 'all' | 'attackInfo' | 'elemBall'
export interface SkillReference { path: string; snapshot: string; kind: string; focus: string; pointer?: string[]; section?: string[]; attackInfo?: boolean }
const publicScopes = ['character', 'enemy', 'gadget'] as const
const defaultHighlights = JSON_HIGHLIGHTS.map(rule => rule.id)
const toolId = 'binoutput-viewer'
const filenameTerms = (name: string) => name.trim().toLowerCase().split(/\s+/).filter(Boolean)

function readViewerLink(jobId?: string) {
  const params = new URLSearchParams(jobId ? '' : location.search)
  const scope = publicScopes.flatMap(kind => {
    const raw = params.get(`${kind}_id`)
    const id = Number(raw)
    return raw && /^\d+$/.test(raw) && Number.isSafeInteger(id) && id > 0 ? [{ kind, id }] : []
  })[0]
  const rawFilter = params.get('filter')
  const filter: Filter = rawFilter === 'attackInfo' || rawFilter === 'elemBall' ? rawFilter : 'all'
  const path = params.get('path') ?? ''
  const highlights = params.get('highlights')
  return { scope, path: path.length <= 4096 ? path : '', name: (params.get('name') ?? '').slice(0, 120),
    filter,
    cleanDecimals: params.get('clean_decimals') !== 'false',
    highlights: highlights === null ? defaultHighlights : defaultHighlights.filter(id => highlights.split(',').includes(id)) }
}
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const filters: { id: Exclude<Filter, 'all'>; label: string; title: string; field: string
  pick: (key: string | null, value: unknown) => unknown }[] = [
  { id: 'attackInfo', label: 'Attack Info', title: 'Only the attackInfo blocks', field: 'attackInfo',
    pick: (key, value) => key === 'attackInfo' ? value : undefined },
  { id: 'elemBall', label: 'GenerateElemBall', title: 'Only the actions that generate elemental particles', field: 'action',
    pick: (_, value) => isRecord(value) && value.$type === 'GenerateElemBall' ? value : undefined },
]
const scopeQuery = (source: Source) => source.kind !== 'all' && source.kind !== 'job' ? `${source.kind}_id=${source.id}` : ''
const encodePath = (path: string) => path.split('/').map(encodeURIComponent).join('/')
const size = (bytes: number | null) => bytes === null ? '' : bytes < 1024 ? `${bytes} B` : bytes < 1048576 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1048576).toFixed(1)} MB`
const PICKER_ROW_HEIGHT = 32
type ViewMode = 'readable' | 'raw'
const VIEW_KEY = 'binoutput-view'
function storedView(): ViewMode | null {
  try { const value = localStorage.getItem(VIEW_KEY); return value === 'readable' || value === 'raw' ? value : null }
  catch { return null }
}
/** Ability files open in the Readable view unless the user picked a view; other files open as JSON. */
const defaultView = (path: string): ViewMode => /(^|\/)Ability\//.test(path) ? 'readable' : 'raw'

/**
 * Which case-insensitive occurrence of a Find in Files match's text the match is, counted in the raw
 * file, so the viewer's own search can step to the same one in the formatted view.
 */
function occurrence(text: string, match: FindMatch) {
  let offset = 0
  for (let number = 1; number < match.line && offset !== -1; number++) {
    const next = text.indexOf('\n', offset)
    offset = next === -1 ? -1 : next + 1
  }
  const target = offset === -1 ? text.length : offset + match.column
  const needle = match.text.toLowerCase(), lower = text.toLowerCase()
  let index = 0
  for (let at = lower.indexOf(needle); at !== -1 && at < target; at = lower.indexOf(needle, at + needle.length)) index++
  return index
}

function FilterPicker({ label, value, options, onChange }: {
  label: string; value: string; options: { value: string; label: string }[] | null; onChange: (value: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const [top, setTop] = useState(0)
  const [height, setHeight] = useState(PICKER_ROW_HEIGHT)
  const id = useId()
  const picker = useRef<HTMLDivElement>(null)
  const popup = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const matches = useMemo(() => {
    const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean)
    return (options ?? []).filter(option => terms.every(term => option.label.toLowerCase().includes(term)))
  }, [options, query])
  const first = Math.max(0, Math.floor(top / PICKER_ROW_HEIGHT) - 6)
  const last = Math.min(matches.length, Math.ceil((top + height) / PICKER_ROW_HEIGHT) + 6)
  useEffect(() => {
    if (!open) return
    input.current?.focus()
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !picker.current?.contains(event.target)) setOpen(false)
    }
    document.addEventListener('pointerdown', dismiss, true)
    return () => document.removeEventListener('pointerdown', dismiss, true)
  }, [open])
  useLayoutEffect(() => {
    if (!open || !popup.current || !list.current) return
    const update = () => {
      const panel = popup.current, element = list.current
      if (!panel || !element) return
      const viewport = window.visualViewport
      let bottom = viewport ? viewport.offsetTop + viewport.height : window.innerHeight
      for (let ancestor = panel.parentElement; ancestor; ancestor = ancestor.parentElement) {
        if (getComputedStyle(ancestor).overflowY !== 'visible')
          bottom = Math.min(bottom, ancestor.getBoundingClientRect().bottom)
      }
      const bounds = element.getBoundingClientRect()
      const footer = panel.getBoundingClientRect().bottom - bounds.bottom
      setHeight(Math.max(PICKER_ROW_HEIGHT, Math.floor(bottom - bounds.top - footer - 8)))
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(popup.current)
    if (picker.current) observer.observe(picker.current)
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    window.visualViewport?.addEventListener('resize', update)
    window.visualViewport?.addEventListener('scroll', update)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
      window.visualViewport?.removeEventListener('resize', update)
      window.visualViewport?.removeEventListener('scroll', update)
    }
  }, [open])
  const close = () => { setOpen(false); button.current?.focus() }
  const choose = (selected: string) => { onChange(selected); close() }
  return <div ref={picker} className="binoutput-picker" onBlur={event => {
    if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false)
  }}>
    <button ref={button} type="button" aria-label={`BinOutput ${label}`} aria-haspopup="listbox" aria-expanded={open}
      disabled={!options} onClick={() => { setQuery(''); setActive(0); setTop(0); setOpen(!open) }}>
      <span>{options ? options.find(option => option.value === value)?.label ?? `Select ${label === 'Enemy' ? 'an' : 'a'} ${label}` : `Loading ${label}...`}</span>
      <ChevronRight size={13} className={open ? 'expanded' : ''} />
    </button>
    {open && <div ref={popup} className="binoutput-picker-popup">
      <input ref={input} role="combobox" aria-label={`Search ${label}`} aria-autocomplete="list" aria-expanded="true"
        aria-controls={id} aria-activedescendant={active >= first && active < last ? `${id}-${active}` : undefined}
        placeholder="Search by Name, ID, or Type" value={query} onChange={event => {
          setQuery(event.target.value); setActive(0); setTop(0)
          if (list.current) list.current.scrollTop = 0
        }}
        onKeyDown={event => {
          if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close() }
          else if (event.key === 'Enter') { event.preventDefault(); if (matches[active]) choose(matches[active].value) }
          else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault()
            const next = Math.max(0, Math.min(matches.length - 1, active + (event.key === 'ArrowDown' ? 1 : -1)))
            setActive(next)
            const element = list.current, y = next * PICKER_ROW_HEIGHT
            if (element) {
              if (y < element.scrollTop) element.scrollTop = y
              else if (y + PICKER_ROW_HEIGHT > element.scrollTop + element.clientHeight)
                element.scrollTop = y + PICKER_ROW_HEIGHT - element.clientHeight
              setTop(element.scrollTop)
            }
          }
        }} />
      <div ref={list} id={id} role="listbox" aria-label={`${label} Options`}
        style={{ height: Math.min(height, matches.length * PICKER_ROW_HEIGHT) }}
        onScroll={event => setTop(event.currentTarget.scrollTop)}>
        <div role="presentation" style={{ position: 'relative', height: matches.length * PICKER_ROW_HEIGHT }}>
          {matches.slice(first, last).map((option, offset) => {
            const index = first + offset
            return <button key={option.value} id={`${id}-${index}`} type="button" role="option"
              aria-selected={value === option.value} aria-setsize={matches.length} aria-posinset={index + 1}
              tabIndex={-1} className={active === index ? 'active' : ''}
              style={{ position: 'absolute', top: index * PICKER_ROW_HEIGHT, height: PICKER_ROW_HEIGHT }}
              title={option.label} onMouseDown={event => { if (event.button === 0) event.preventDefault() }}
              onClick={event => { if (event.button === 0) choose(option.value) }}>
              {option.label}
            </button>
          })}
        </div>
      </div>
      <div className="muted" role="status">{!matches.length ? 'No matches.'
        : `${matches.length.toLocaleString()} ${matches.length === 1 ? 'match' : 'matches'}`}</div>
    </div>}
  </div>
}

function Directory({ path, name, selected, expanded, load, onSelect }: {
  path: string; name: string; selected: string; load: (path: string, signal: AbortSignal) => Promise<TreeEntry[]>
  expanded: boolean; onSelect: (key: string) => void
}) {
  const [open, setOpen] = useState(expanded || !path || selected.startsWith(`${path}/`))
  const [entries, setEntries] = useState<TreeEntry[] | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    load(path, controller.signal).then(result => {
      if (!controller.signal.aborted) { setEntries(result); setError('') }
    }).catch(reason => {
      if (!controller.signal.aborted) setError(message(reason))
    })
    return () => controller.abort()
  }, [open, path, load])
  return <div className="binoutput-directory">
    {path && <button className="binoutput-folder" aria-expanded={open} onClick={() => setOpen(!open)} title={path}>
      <ChevronRight size={13} className={open ? 'expanded' : ''} /><FolderOpen size={14} /><span>{name}</span>
    </button>}
    {open && <div className={path ? 'binoutput-children' : ''}>
      {error ? <div className="error-box" role="alert">{error}</div> : !entries ? <span className="binoutput-tree-loading"><LoaderCircle size={13} className="spin" /> Loading...</span> :
        entries.length === 0 ? <span className="muted">No JSON files.</span> : entries.map(entry => entry.directory
          ? <Directory key={entry.key} path={entry.key} name={entry.name} selected={selected} expanded={expanded} load={load} onSelect={onSelect} />
          : <button key={entry.key} className={`binoutput-file${selected === entry.key ? ' selected' : ''}`}
            aria-current={selected === entry.key ? 'true' : undefined} onClick={() => onSelect(entry.key)} title={`${entry.key}\n${size(entry.size)}`}>
            <FileText size={13} /><span>{entry.name}</span>
          </button>)}
    </div>}
  </div>
}

function Browser({ source, highlights, cleanDecimals, filename, link, listings, skillReference }: {
  source: Source; highlights: string[]; cleanDecimals: boolean; filename: string
  link?: ReturnType<typeof readViewerLink>; listings: Map<string, TreeEntry[]>
  skillReference?: SkillReference
}) {
  const [references, setReferences] = useState<References | null>(null)
  const [selected, setSelected] = useState(skillReference?.path ?? link?.path ?? '')
  const [text, setText] = useState('')
  const [filter, setFilter] = useState<Filter>(() => {
    if (!skillReference) return link?.filter ?? 'all'
    const showAttackInfo = skillReference.attackInfo ?? (skillReference.kind !== 'Monster skill record')
    return showAttackInfo ? 'attackInfo' : 'all'
  })
  const [loading, setLoading] = useState(source.kind !== 'all' || !!link?.path || !!skillReference)
  const [error, setError] = useState('')
  const [foundNames, setFoundNames] = useState<{ term: string; entries: { key: string; name: string }[]; truncated: boolean; error?: string }>()
  const [copiedMode, setCopiedMode] = useState<boolean | null>(null)
  const [focus, setFocus] = useState<{ line: number } | null>(null)
  const [searching, setSearching] = useState(false)
  const [query, setQuery] = useState('')
  const [hitIndex, setHitIndex] = useState(0)
  const [viewChoice, setViewChoice] = useState(storedView)
  // Searching works on the JSON, so it shows Raw JSON until the next file or view choice.
  const [rawForSearch, setRawForSearch] = useState(false)
  const searchInput = useRef<HTMLInputElement>(null)
  const findable = source.kind === 'all' && !skillReference
  const [panel, setPanel] = useState<'files' | 'find'>('files')
  const find = useRef<FindHandle>(null)
  // A Find in Files result to show once its file has loaded.
  const pendingMatch = useRef<{ key: string; match: FindMatch } | null>(null)
  // An ability to scroll to once its file has loaded (from an ability link in the Readable view).
  const pendingAbility = useRef<{ key: string; name: string } | null>(null)
  const [abilityFocus, setAbilityFocus] = useState<{ name: string } | null>(null)
  const [lookup, setLookup] = useState('')
  const queryString = scopeQuery(source)
  const jobId = source.kind === 'job' ? source.id : null
  const legacyKey = references?.files.find(file => file.key === selected)?.legacyKey
  const related = source.kind !== 'all'
  const linkedPath = link?.path ?? ''
  const term = filename.trim()
  useEffect(() => {
    if (!link) return
    updateToolQuery(toolId, { path: selected || undefined, name: term || undefined, filter: filter === 'all' ? undefined : filter })
  }, [link, selected, filter, term])
  useEffect(() => {
    if (!term || related) return
    const controller = new AbortController()
    const start = setTimeout(() => {
      api<{ entries: { key: string; name: string }[]; truncated: boolean }>(
        `/binoutput/search?${new URLSearchParams({ name: term })}`, { signal: controller.signal },
      ).then(result => { if (!controller.signal.aborted) setFoundNames({ ...result, term }) })
        .catch(reason => {
          if (!controller.signal.aborted) setFoundNames({ term, entries: [], truncated: false, error: message(reason) })
        })
    }, 250)
    return () => { clearTimeout(start); controller.abort() }
  }, [term, related])
  const nameResults = useMemo(() => {
    if (!term) return undefined
    if (!related) return foundNames?.term === term ? foundNames : undefined
    if (!references) return undefined
    const terms = filenameTerms(term)
    const entries = references.files.flatMap(file => {
      const name = file.key.split('/').pop() ?? file.name
      return terms.every(part => name.toLowerCase().includes(part)) ? [{ key: file.key, name }] : []
    })
    return { entries: entries.slice(0, 100), truncated: entries.length > 100, error: undefined }
  }, [term, related, foundNames, references])
  useEffect(() => {
    if (!related) return
    const controller = new AbortController()
    const endpoint = jobId ? `/jobs/${jobId}/references` : `/binoutput/references?${queryString}`
    api<References>(endpoint, { signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return
      setReferences({ ...result, files: result.files.map(file => ({ ...file, key: file.relative, legacyKey: jobId ? file.key : undefined })) })
      if (linkedPath && !result.files.some(file => file.relative === linkedPath)) {
        setError('The linked file is not available in this scope.')
        setLoading(false)
      } else {
        setSelected(linkedPath || result.files[0]?.relative || '')
        if (!result.files.length) setLoading(false)
      }
    }).catch(reason => { if (!controller.signal.aborted) { setError(message(reason)); setLoading(false) } })
    return () => controller.abort()
  }, [jobId, queryString, related, linkedPath])
  // Steps the viewer's own search to the occurrence a Find in Files result points at.
  const showMatch = (body: string, match: FindMatch) => {
    setFilter('all'); setFocus(null); setQuery(match.text); setHitIndex(occurrence(body, match)); setSearching(true); setRawForSearch(true)
  }
  const canLoadFile = !related || !!references?.files.some(file => file.key === selected)
  useEffect(() => {
    if (!selected || !canLoadFile) return
    const controller = new AbortController()
    const endpoint = jobId ? `/jobs/${jobId}/references/${encodePath(legacyKey ?? selected)}`
      : `/binoutput/file?path=${encodeURIComponent(selected)}${queryString ? `&${queryString}` : ''}${skillReference ? `&snapshot=${skillReference.snapshot}` : ''}`
    api<{ text: string }>(endpoint, { signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return
      setText(result.text)
      if (pendingAbility.current?.key === selected) {
        setAbilityFocus({ name: pendingAbility.current.name })
        pendingAbility.current = null
      }
      const pending = pendingMatch.current
      if (pending?.key === selected) {
        pendingMatch.current = null
        showMatch(result.text, pending.match)
      }
    })
      .catch(reason => { if (!controller.signal.aborted) setError(message(reason)) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [jobId, selected, queryString, legacyKey, canLoadFile, skillReference])
  const tree = useMemo(() => {
    const result = new Map<string, Map<string, TreeEntry>>()
    result.set('', new Map())
    for (const file of references?.files ?? []) {
      const parts = file.key.split('/')
      parts.forEach((name, index) => {
        const parent = parts.slice(0, index).join('/'), key = parts.slice(0, index + 1).join('/')
        if (!result.has(parent)) result.set(parent, new Map())
        result.get(parent)?.set(key, { key, name, directory: index < parts.length - 1, size: index === parts.length - 1 ? file.size : null })
      })
    }
    return result
  }, [references])
  const load = useCallback(async (path: string, signal: AbortSignal) => {
    if (!related) {
      const key = `${datasetChoice() ?? ''}:${path}`
      const cached = listings.get(key)
      if (cached) return cached
      const { entries } = await api<{ entries: TreeEntry[] }>(`/binoutput/tree?path=${encodeURIComponent(path)}`, { signal })
      if (!signal.aborted) {
        if (listings.size >= 64) listings.clear()
        listings.set(key, entries)
      }
      return entries
    }
    return [...(tree.get(path)?.values() ?? [])].map(entry => {
      let compact = entry
      while (compact.directory) {
        const children = [...(tree.get(compact.key)?.values() ?? [])]
        if (children.length !== 1 || !children[0].directory) break
        compact = { ...children[0], name: `${compact.name} / ${children[0].name}` }
      }
      return compact
    }).sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name))
  }, [related, tree, listings])
  const parsed = useMemo(() => {
    if (!text) return { value: undefined, error: '' }
    try {
      const value: unknown = JSON.parse(text)
      if (!skillReference) return { value, error: '' }
      if (skillReference.kind === 'Monster source file') return { value, error: '' }
      const at = (node: unknown, key: string) => isRecord(node) && Object.hasOwn(node, key) ? node[key] : undefined
      const definition = skillReference.pointer
        ? skillReference.pointer.reduce<unknown>(at, value)
        : findJson(value, (_, node) => isRecord(node) && node.abilityName === skillReference.focus ? node : undefined)
          .map(match => match.value)
      const focused = skillReference.section && Array.isArray(definition)
        ? definition.flatMap(node => {
          const section = skillReference.section?.reduce<unknown>(at, node)
          return section === undefined ? [] : [section]
        })
        : definition
      if (focused === undefined || Array.isArray(focused) && !focused.length)
        return { value: undefined, error: 'The referenced JSON section could not be found.' }
      return { value: focused, error: '' }
    }
    catch (reason) { return { value: undefined, error: `Could not parse JSON: ${message(reason)}` } }
  }, [text, skillReference])
  const matches = useMemo(() => Object.fromEntries(filters.map(item =>
    [item.id, parsed.value === undefined ? [] : findJson(parsed.value, item.pick)])), [parsed])
  const current = parsed.value === undefined ? undefined : filters.find(item => item.id === filter)
  const view = useMemo(() => {
    const toc: { label: string; line: number; count: number }[] = []
    const replacer = (key: string, value: unknown) => cleanDecimals && typeof value === 'number' ? cleanFloat32(value)
      : key === 'attackInfo' ? sortKeys(value) : value
    if (!current) {
      const body = parsed.value === undefined ? text
        : JSON.stringify(parsed.value, replacer, 2)
      return { lines: body.split('\n'), toc }
    }
    const lines = ['['], all = matches[current.id]
    all.forEach((match, index) => {
      const entry = { ...(match.ability ? { ability: match.ability } : {}), path: match.path,
        [current.field]: match.value }
      const body = JSON.stringify(entry, replacer, 2).split('\n').map(line => `  ${line}`)
      if (index < all.length - 1) body[body.length - 1] += ','
      const label = match.ability ?? match.path.replace(/\.attackInfo$/, '').replace(/(^|\.)combat\.animEvents\./, '$1').replaceAll('.', ' › ')
      const previous = toc[toc.length - 1]
      if (previous?.label === label) previous.count++
      else toc.push({ label, line: lines.length, count: 1 })
      for (const line of body) lines.push(line)
    })
    lines.push(']')
    return { lines, toc }
  }, [current, matches, parsed, text, cleanDecimals])
  const gadgetFocus = useMemo(() => {
    if (source.kind !== 'gadget' || current || !references) return null
    const prefix = `  ${JSON.stringify(references.character)}:`
    const line = view.lines.findIndex(value => value.startsWith(prefix))
    return line === -1 ? null : { line }
  }, [source.kind, current, references, view])
  const needle = searching ? query.toLowerCase() : ''
  const hits = useMemo(() => {
    const found: JsonHit[] = []
    if (needle) view.lines.forEach((line, number) => {
      const lower = line.toLowerCase()
      for (let at = lower.indexOf(needle); at !== -1 && found.length < 100000; at = lower.indexOf(needle, at + needle.length)) found.push({ line: number, start: at })
    })
    return found
  }, [needle, view])
  const activeHit = hits.length ? hits[Math.min(hitIndex, hits.length - 1)] : undefined
  const step = (direction: number) => { if (hits.length) setHitIndex((Math.min(hitIndex, hits.length - 1) + direction + hits.length) % hits.length) }
  const openSearch = useCallback((selection = '') => {
    if (selection) { setQuery(selection); setHitIndex(0) }
    setRawForSearch(true)
    setSearching(true); requestAnimationFrame(() => searchInput.current?.select())
  }, [])
  const openFind = useCallback((selection: string) => {
    setPanel('find'); find.current?.seed(selection)
  }, [])
  useFindShortcut(true, openSearch, findable ? openFind : undefined)
  const chooseFilter = (value: Filter) => { setCopiedMode(null); setFocus(null); setHitIndex(0); setFilter(value) }
  const openMatch = (key: string, match: FindMatch) => {
    if (key === selected && text && !loading) { pendingMatch.current = null; showMatch(text, match); return }
    pendingMatch.current = { key, match }
    chooseFile(key)
  }
  const chooseFile = (value: string) => {
    if (value === selected) return
    setCopiedMode(null); setFocus(null); setHitIndex(0); setText(''); setError(''); setLoading(true); setSelected(value); setRawForSearch(false)
    setAbilityFocus(null)
  }
  // Ability links: find the file that defines the ability, open it and scroll to the ability.
  const openAbilityNow = async (name: string) => {
    setLookup(name); setError('')
    try {
      const { files } = await api<{ files: string[] }>(`/binoutput/ability?${new URLSearchParams({ name })}`)
      const key = files[0]
      if (related && !references?.files.some(file => file.key === key)) {
        setError(`${name} is defined in ${key}, which is not among this filter's files. Set Filter By to None to open it.`)
        return
      }
      setFilter('all')
      if (key === selected) { setAbilityFocus({ name }); return }
      pendingAbility.current = { key, name }
      chooseFile(key)
    }
    catch (reason) { setError(`Could not open ${name}: ${message(reason)}`) }
    finally { setLookup('') }
  }
  const openAbilityLatest = useRef(openAbilityNow)
  useEffect(() => { openAbilityLatest.current = openAbilityNow })
  // Stable, so the Readable view does not rebuild its links on every render.
  const openAbility = useCallback((name: string) => { void openAbilityLatest.current(name) }, [])
  const viewMode = rawForSearch ? 'raw' : viewChoice ?? defaultView(selected)
  const readable = viewMode === 'readable' && parsed.value !== undefined
  const chooseView = (value: ViewMode) => {
    setViewChoice(value); setRawForSearch(false)
    if (value === 'readable') setSearching(false)
    try { localStorage.setItem(VIEW_KEY, value) } catch { /* storage unavailable */ }
  }
  const readableEntries = useMemo<ReadableEntry[]>(() => parsed.value === undefined ? [] : current
    ? matches[current.id].map(match => ({ label: match.ability ? `${match.ability} · ${match.path}` : match.path, value: match.value }))
    : [{ value: parsed.value }], [parsed, current, matches])
  const copy = async () => {
    setCopiedMode(null); setError('')
    try { await navigator.clipboard.writeText(view.lines.join('\n')); setCopiedMode(cleanDecimals) }
    catch (reason) { setError(`Could not copy: ${message(reason)}`) }
  }
  const selectedFile = references?.files.find(file => file.key === selected)
  return <div className={`binoutput-layout${skillReference ? ' ai-reference-layout' : ''}`}>
    {!skillReference && <aside className="binoutput-tree" aria-label="BinOutput File Tree">
      {findable ? <div className="binoutput-tree-tabs" role="tablist" aria-label="BinOutput Sidebar">
        <button role="tab" aria-selected={panel === 'files'} onClick={() => setPanel('files')}><FolderOpen size={13} />Files</button>
        <button role="tab" aria-selected={panel === 'find'} onClick={() => openFind('')} title="Find in Files (Ctrl+Shift+F)"><Search size={13} />Search</button>
      </div> : <div className="binoutput-tree-title">{related ? `${references?.character ?? 'Relevant Files'}${references ? ` (${references.files.length})` : ''}` : 'BinOutput'}</div>}
      {findable && <FindInFiles ref={find} hidden={panel !== 'find'} selected={selected} onOpen={openMatch} />}
      {findable && panel === 'find' ? null : term ? nameResults?.error ? <div className="error-box" role="alert">{nameResults.error}</div>
        : !nameResults ? <span className="muted" role="status">{related && error ? 'Could not load filenames.' : 'Searching filenames...'}</span>
        : <>
          {!nameResults.entries.length && <span className="muted" role="status">No matching filenames.</span>}
          {nameResults.entries.map(entry => <button key={entry.key} className={`binoutput-file${selected === entry.key ? ' selected' : ''}`}
            aria-current={selected === entry.key ? 'true' : undefined} onClick={() => chooseFile(entry.key)} title={entry.key}>
            <FileText size={13} /><span>{entry.key}</span>
          </button>)}
          {nameResults.truncated && <span className="muted" role="status">Showing the first 100 matches. Refine the filename to narrow results.</span>}
        </> : (!related || references) && <Directory path="" name="BinOutput" selected={selected} expanded={related} load={load} onSelect={chooseFile} />}
      {references && references.warnings.length > 0 && <details className="binoutput-warnings"><summary>Discovery Notes ({references.warnings.length})</summary>
        <ul>{references.warnings.map(warning => <li key={warning}>{warning}</li>)}</ul>
      </details>}
    </aside>}
    <div className="preview-panel binoutput-preview">
      <div className="preview-header"><span title={selectedFile?.reasons.join('\n') ?? selected}>{selected || 'Select a JSON File'}</span><div>
        {text && !loading && parsed.value !== undefined && <div className="view-switch" role="radiogroup" aria-label="File view">
          {(['readable', 'raw'] as const).map(value => <button key={value} role="radio" aria-checked={viewMode === value}
            className={viewMode === value ? 'selected' : ''} onClick={() => chooseView(value)}
            title={value === 'readable' ? 'Show the file as cards and sentences' : 'Show the JSON'}>{value === 'readable' ? 'Readable' : 'Raw JSON'}</button>)}
        </div>}
        {text && !loading && <button className="icon-button" onClick={() => openSearch()} aria-label="Search game data" title="Search (Ctrl+F)"><Search size={16} /></button>}
        {text && !loading && <button className="icon-button" onClick={() => { void copy() }} aria-label="Copy game data" title={current ? 'Copy filtered data' : 'Copy'}>{copiedMode === cleanDecimals ? <Check size={16} /> : <Copy size={16} />}</button>}
      </div></div>
      {text && !loading && parsed.value !== undefined && <div className="reference-filters" role="group" aria-label="Filter game data">
        <button className={!current ? 'selected' : ''} aria-pressed={!current} onClick={() => chooseFilter('all')}>{skillReference && skillReference.kind !== 'Monster source file' ? 'Referenced Section' : 'Full File'}</button>
        {filters.map(item => <button key={item.id} className={current?.id === item.id ? 'selected' : ''} aria-pressed={current?.id === item.id}
          title={item.title} onClick={() => chooseFilter(item.id)}>{item.label} <span>{matches[item.id].length}</span></button>)}
      </div>}
      {searching && <SearchBar inputRef={searchInput} label="Search game data" query={query} count={hits.length} index={hitIndex}
        onQuery={value => { setQuery(value); setHitIndex(0) }} onStep={step} onClose={() => setSearching(false)} />}
      {(error || parsed.error) && <div className="error-box" role="alert">{error || parsed.error}</div>}
      {lookup && <div className="binoutput-lookup muted" role="status"><LoaderCircle size={13} className="spin" /> Finding {lookup}...</div>}
      {current?.id === 'attackInfo' && !readable && view.toc.length > 0 && !loading && <details className="reference-toc" open>
        <summary>Contents <span>{view.toc.length}</span></summary>
        <ol>{view.toc.map(entry => <li key={entry.line}><button onClick={() => setFocus({ line: entry.line })} title={entry.label}>
          {entry.label}{entry.count > 1 && <span>{entry.count}</span>}
        </button></li>)}</ol>
      </details>}
      {loading ? <div className="empty"><LoaderCircle className="spin" />Loading BinOutput...</div> :
        !selected ? <div className="empty"><Braces size={28} /><p>{references?.files.length === 0 ? 'No relevant JSON files found.' : 'Select a JSON file from the tree.'}</p></div> :
          current && !matches[current.id].length ? <div className="empty"><Braces size={28} /><p>No {current.label} in this file.</p></div> :
            text && readable ? <ReadableView key={`${selected}:${current?.id ?? 'all'}`} entries={readableEntries} cleanDecimals={cleanDecimals}
              openAbility={skillReference ? undefined : openAbility} focus={abilityFocus} /> :
            text && (!skillReference || !parsed.error) && <JsonView key={`${selected}:${current?.id ?? 'all'}`} lines={view.lines} query={needle} active={activeHit} focus={focus ?? gadgetFocus} highlights={highlights} />}
    </div>
  </div>
}

export function SkillReferenceViewer({ reference }: { reference: SkillReference }) {
  const [listings] = useState(() => new Map<string, TreeEntry[]>())
  return <section className="binoutput-panel enemy-ai-code" aria-label="BinOutput Viewer">
    <Browser key={JSON.stringify(reference)} source={{ kind: 'all' }} filename="" listings={listings}
      highlights={defaultHighlights} cleanDecimals skillReference={reference} />
  </section>
}

export function BinOutputViewer({ jobId, onClose, characters: initialCharacters = [] }: {
  jobId?: string; onClose?: () => void; characters?: Character[]
}) {
  const [initial] = useState(() => readViewerLink(jobId))
  const [link, setLink] = useState(initial)
  const [filename, setFilename] = useState(initial.name)
  const [listings] = useState(() => new Map<string, TreeEntry[]>())
  const [mode, setMode] = useState<'all' | 'character' | 'enemy' | 'gadget' | 'job'>(jobId ? 'job' : initial.scope?.kind ?? 'all')
  const linkedId = (kind: typeof publicScopes[number]) => initial.scope?.kind === kind ? String(initial.scope.id) : ''
  const [character, setCharacter] = useState(() => linkedId('character'))
  const [enemy, setEnemy] = useState(() => linkedId('enemy'))
  const [gadget, setGadget] = useState(() => linkedId('gadget'))
  const [characters, setCharacters] = useState(initialCharacters)
  const [enemies, setEnemies] = useState<PickerItem[] | null>(null)
  const [gadgets, setGadgets] = useState<PickerItem[] | null>(null)
  const [error, setError] = useState('')
  const [highlights, setHighlights] = useState(initial.highlights)
  const [cleanDecimals, setCleanDecimals] = useState(initial.cleanDecimals)
  const scopeId = useId()
  const characterMode = mode === 'character'
  const scopeValue = mode === 'character' ? character : mode === 'enemy' ? enemy : mode === 'gadget' ? gadget : ''
  const highlightParam = defaultHighlights.filter(id => highlights.includes(id)).join(',')
  useEffect(() => {
    if (jobId) return
    updateToolQuery(toolId, { character_id: mode === 'character' ? scopeValue || undefined : undefined,
      enemy_id: mode === 'enemy' ? scopeValue || undefined : undefined, gadget_id: mode === 'gadget' ? scopeValue || undefined : undefined,
      clean_decimals: cleanDecimals ? undefined : 'false',
      highlights: highlightParam === defaultHighlights.join(',') ? undefined : highlightParam })
  }, [jobId, mode, scopeValue, cleanDecimals, highlightParam])
  const resetFileLink = () => {
    setLink({ ...initial, path: '', name: '', filter: 'all' })
    setFilename('')
    if (!jobId) updateToolQuery(toolId, { path: undefined, name: undefined, filter: undefined })
  }
  useEffect(() => {
    if (mode === 'all' || characterMode && characters.length || mode === 'enemy' && enemies || mode === 'gadget' && gadgets) return
    const controller = new AbortController()
    if (characterMode) api<Character[]>('/characters', { signal: controller.signal }).then(setCharacters)
      .catch(reason => { if (!controller.signal.aborted) setError(message(reason)) })
    else if (mode === 'enemy') api<PickerItem[]>('/enemies', { signal: controller.signal }).then(setEnemies)
      .catch(reason => { if (!controller.signal.aborted) setError(message(reason)) })
    else if (mode === 'gadget') api<PickerItem[]>('/gadgets', { signal: controller.signal }).then(setGadgets)
      .catch(reason => { if (!controller.signal.aborted) setError(message(reason)) })
    return () => controller.abort()
  }, [mode, characterMode, characters.length, enemies, gadgets])
  const characterOptions = useMemo(() => [
    ...characters.map(item => ({ value: String(item.id),
      label: `${item.name}${item.id === 10000005 ? ' (Aether)' : item.id === 10000007 ? ' (Lumine)' : ''} · ${item.id}` })),
  ], [characters])
  const enemyOptions = useMemo(() => enemies?.map(item => ({ value: String(item.id),
    label: `${item.name} · ${item.id}${item.internal ? ` · ${item.internal}` : ''}` })) ?? null, [enemies])
  const gadgetOptions = useMemo(() => gadgets?.map(item => ({ value: String(item.id),
    label: `${item.name} · ${item.id}${item.internal ? ` · ${item.internal}` : ''}` })) ?? null, [gadgets])
  let source: Source | null = null
  if (mode === 'all') source = { kind: 'all' }
  if (mode === 'job' && jobId) source = { kind: 'job', id: jobId }
  if (mode === 'character' && character) source = { kind: 'character', id: Number(character) }
  if (mode === 'enemy' && enemy) source = { kind: 'enemy', id: Number(enemy) }
  if (mode === 'gadget' && gadget) source = { kind: 'gadget', id: Number(gadget) }
  return <section className={`binoutput-panel${jobId ? ' reference-panel' : ' binoutput-tool'}`} aria-label="BinOutput Viewer">
    <div className="binoutput-toolbar">
      {!jobId && <div className="binoutput-scope" role="radiogroup" aria-label="Filter By"><span>Filter By</span>
        {(['all', 'character', 'enemy', 'gadget'] as const).map(value => <label key={value}>
          <input type="radio" name={`${scopeId}-scope`} value={value}
            checked={value === 'character' ? characterMode : mode === value} onChange={() => {
              resetFileLink(); setError(''); setMode(value)
            }} />{value === 'all' ? 'None' : value === 'character' ? 'Character' : value === 'enemy' ? 'Enemy' : 'Gadget'}
        </label>)}
      </div>}
      {characterMode && <FilterPicker label="Character" value={character}
        options={characterOptions} onChange={value => {
        if (value !== character) { resetFileLink(); setCharacter(value) }
      }} />}
      {mode === 'enemy' && <FilterPicker label="Enemy" value={enemy} options={enemyOptions} onChange={value => {
        if (value !== enemy) { resetFileLink(); setEnemy(value) }
      }} />}
      {mode === 'gadget' && <FilterPicker label="Gadget" value={gadget} options={gadgetOptions} onChange={value => {
        if (value !== gadget) { resetFileLink(); setGadget(value) }
      }} />}
      <label className="binoutput-filename">Filter by Filename
        <input type="search" value={filename} maxLength={120} disabled={!source} onChange={event => setFilename(event.target.value)} />
      </label>
      <label title="Remove float32 extraction noise from displayed and copied numbers without changing the source files.">
        <input type="checkbox" checked={cleanDecimals} onChange={event => setCleanDecimals(event.target.checked)} />Clean Decimals
      </label>
      <details className="binoutput-highlights"><summary>Row Highlights ({highlights.length}/{JSON_HIGHLIGHTS.length})</summary>
        <div role="group" aria-label="Row Highlights">
          <div className="binoutput-highlight-actions"><button onClick={() => setHighlights(JSON_HIGHLIGHTS.map(rule => rule.id))}>All</button><button onClick={() => setHighlights([])}>None</button></div>
          {JSON_HIGHLIGHTS.map(rule => <label key={rule.id}><input type="checkbox" checked={highlights.includes(rule.id)}
            onChange={event => setHighlights(current => event.target.checked ? [...current, rule.id] : current.filter(id => id !== rule.id))} />{rule.label}</label>)}
        </div>
      </details>
      {onClose && <button className="icon-button" onClick={onClose} aria-label="Hide game data" title="Hide game data"><X size={16} /></button>}
    </div>
    {error && <div className="error-box" role="alert">{error}</div>}
    {source ? <Browser key={JSON.stringify(source)} source={source} highlights={highlights} cleanDecimals={cleanDecimals} filename={filename}
      link={jobId ? undefined : link} listings={listings} /> :
      <div className="empty"><Braces size={28} /><p>Select {mode === 'enemy' ? 'an' : 'a'} {mode} to find its BinOutput files.</p></div>}
  </section>
}
