import type { ReactNode } from 'react'
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { LucideIcon } from 'lucide-react'
import {
  Box, Braces, ChevronRight, CircleHelp, Clapperboard, Filter, GitBranch, Layers, Play, Repeat, ScrollText, Server,
  Skull, Sparkles, Swords, Variable, Zap,
} from 'lucide-react'
import { cleanFloat32 } from './json'
import type { AbilityIndex, Context, Rec, Seg } from './readable'
import {
  childLabel, describe, eventLabel, fieldSegs, iconFor, indexAbilities, opensByDefault, namesEntries, isAbility, isEventKey, isOpposite, isRecord, isTyped, keyLabel,
  modifierId, modifierMap, predicateSegs, segText, summary, valueSegs,
} from './readable'

const ICONS: Record<string, LucideIcon> = {
  mixin: Repeat, predicate: Filter, branch: GitBranch, modifier: Layers, value: Variable, animation: Clapperboard,
  effect: Sparkles, attack: Swords, kill: Skull, gadget: Box, ability: Zap, server: Server, log: ScrollText, action: Play,
}
const PAGE = 100
const GUESS = 'This wording is a guess: the game ships no definitions for this type. Click the row to check it against the data.'

// ---------------------------------------------------------------- open state

/** Open/closed state of cards and sections, kept outside React state so a link can open a card far away. */
function createStore() {
  const open = new Map<string, boolean>()
  const listeners = new Set<() => void>()
  return {
    get: (id: string) => open.get(id),
    set(ids: [string, boolean][]) {
      for (const [id, value] of ids) open.set(id, value)
      for (const listener of listeners) listener()
    },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
}
type Store = ReturnType<typeof createStore>

interface Shared {
  store: Store
  index: AbilityIndex
  number: (value: number) => string
  json: (value: unknown) => string
  reveal: (to: 'modifier' | 'ability', name: string, from?: string) => void
  /** Opens the file that defines an ability this file only names. */
  openAbility?: (name: string) => void
}
const SharedContext = createContext<Shared | null>(null)
/** The enclosing ability: its element id and override params. */
const AbilityContext = createContext<{ id?: string; specials?: Rec }>({})

function useShared() {
  const shared = useContext(SharedContext)
  if (!shared) throw new Error('ReadableView context is missing')
  return shared
}

function useOpen(id: string | undefined, initial: boolean): [boolean, (value: boolean) => void] {
  const { store } = useShared()
  const [local, setLocal] = useState(initial)
  const stored = useSyncExternalStore(store.subscribe, () => id ? store.get(id) : undefined)
  const set = useCallback((value: boolean) => id ? store.set([[id, value]]) : setLocal(value), [id, store])
  return [id ? stored ?? initial : local, set]
}

function useDescribeContext(): Context {
  const { index, number, openAbility } = useShared()
  const { specials } = useContext(AbilityContext)
  return useMemo(() => ({ specials, modifiers: index.modifiers, abilities: index.abilities, number, crossFile: !!openAbility }),
    [specials, index, number, openAbility])
}

// ---------------------------------------------------------------- pieces

function Segs({ segs }: { segs: readonly Seg[] }) {
  const { reveal, openAbility } = useShared()
  const ability = useContext(AbilityContext)
  return <>{segs.map((seg, index) => {
    if (seg.kind === 'text') return <span key={index} title={seg.title}>{seg.text}</span>
    if (seg.kind === 'chip') return <code key={index} className={`rd-chip rd-${seg.tone}`} title={seg.title}>
      {seg.text}{seg.note !== undefined && <small> = {seg.note}</small>}
    </code>
    if (seg.kind === 'link') return <button key={index} type="button" className={`rd-link${seg.elsewhere ? ' rd-link-out' : ''}`}
      title={seg.elsewhere ? `Open the ability ${seg.text} in the file that defines it` : `Go to the ${seg.to} ${seg.text}`}
      onClick={event => {
        event.stopPropagation()
        if (seg.elsewhere) openAbility?.(seg.text)
        else reveal(seg.to, seg.text, ability.id)
      }}>{seg.text}</button>
    return <span key={index} className="rd-if" title={seg.title}><b>if</b> <Segs segs={seg.segs} /></span>
  })}</>
}

function Raw({ value }: { value: unknown }) {
  const { json } = useShared()
  return <pre className="rd-json" onClick={event => event.stopPropagation()}>{json(value)}</pre>
}

/** Text the user has selected inside `element`: a click that ends a selection should not toggle anything. */
const selecting = () => !!window.getSelection()?.toString()

function Section({ id, title, className = '', initial, count, children }: {
  id?: string; title: ReactNode; className?: string; initial: boolean; count?: number; children: () => ReactNode
}) {
  const [open, setOpen] = useOpen(id, initial)
  return <div className={`rd-section ${className}`}>
    <button type="button" className="rd-section-head" aria-expanded={open} onClick={() => setOpen(!open)}>
      <ChevronRight size={13} className={open ? 'expanded' : ''} />{title}{count !== undefined && <span className="rd-count">{count}</span>}
    </button>
    {open && <div className="rd-section-body">{children()}</div>}
  </div>
}

const isScalar = (value: unknown) => value === null || typeof value !== 'object'
const isScalarList = (value: unknown) => Array.isArray(value) && value.every(isScalar)

// ---------------------------------------------------------------- nodes

function Field({ name, value }: { name: string; value: unknown }) {
  const ctx = useDescribeContext()
  return <span className="rd-field"><span className="rd-key" title={name}>{name}</span> <Segs segs={fieldSegs(name, value, ctx)} /></span>
}

/** Fields that are plain values, then a section per nested value. */
function Fields({ node, skip, labels, top }: { node: Rec; skip?: ReadonlySet<string>; labels?: Record<string, string>; top?: boolean }) {
  const entries = Object.entries(node).filter(([key]) => !skip?.has(key))
  const plain = entries.filter(([, value]) => isScalar(value) || isScalarList(value) && (value as unknown[]).length <= 12)
  const nested = entries.filter(entry => !plain.includes(entry))
  // A file of many named entries lists them closed; a single entity's top-level fields open as usual.
  const collection = !!top && namesEntries(nested.map(([key]) => key))
  return <>
    {plain.length > 0 && <div className="rd-fields">{plain.map(([key, value]) => <Field key={key} name={key} value={value} />)}</div>}
    {nested.map(([key, value]) => <Nested key={key} name={key} value={value} label={labels?.[key]} top={collection} only={nested.length === 1} />)}
  </>
}

/** A nested value under `name`: an action list, an ability, a typed node or a plain object/array. */
function Nested({ name, value, label = keyLabel(name), top, only }: {
  name: string; value: unknown; label?: string
  /** At the file's top level, and the only nested entry of its parent: see opensByDefault. */
  top?: boolean; only?: boolean
}) {
  if (isAbility(value)) return <AbilityCard node={value} variant={name === 'Default' ? undefined : name} />
  if (Array.isArray(value) && value.length && value.every(isTyped))
    return <Section title={<span className={isEventKey(name, value) ? 'rd-when' : 'rd-label'}>{childLabel(name)}</span>}
      className={isEventKey(name, value) ? 'rd-event' : ''} initial count={value.length}>{() => <ActionList items={value} />}</Section>
  if (isTyped(value)) return <div className="rd-nested"><span className="rd-label" title={name}>{label}</span><TypedRow node={value} /></div>
  const size = Array.isArray(value) ? value.length : isRecord(value) ? Object.keys(value).length : 0
  return <Section title={<span className="rd-label" title={name}>{label}</span>} count={size}
    initial={opensByDefault(name, value, { top, only })}>{() => <Value value={value} />}</Section>
}

function Value({ value, top }: { value: unknown; top?: boolean }) {
  const ctx = useDescribeContext()
  if (isAbility(value)) return <AbilityCard node={value} />
  if (isTyped(value)) return <TypedRow node={value} />
  if (Array.isArray(value)) return <ArrayItems items={value} top={top} />
  if (isRecord(value)) {
    const values = Object.entries(value)
    if (values.length && values.every(([, item]) => isAbility(item)))
      return <>{values.map(([key, item]) => <AbilityCard key={key} node={item as Rec & { abilityName: string }} variant={key === 'Default' ? undefined : key} />)}</>
    return <Fields node={value} top={top} />
  }
  return <Segs segs={valueSegs(value, ctx)} />
}

function ArrayItems({ items, top }: { items: unknown[]; top?: boolean }) {
  const [shown, setShown] = useState(PAGE)
  if (items.every(isTyped)) return <ActionList items={items} />
  if (isScalarList(items)) return <div className="rd-fields">{items.slice(0, shown).map((item, index) => <Field key={index} name={`#${index}`} value={item} />)}</div>
  // Small flat entries (such as a config's `abilities` list) read best as one row each.
  if (items.every(item => isRecord(item) && Object.keys(item).length <= 6 && Object.values(item).every(isScalar)))
    return <div className="rd-rows">{items.slice(0, shown).map((item, index) => <div key={index} className="rd-fields rd-entry">
      <span className="rd-index">#{index}</span>{Object.entries(item as Rec).map(([key, value]) => <Field key={key} name={key} value={value} />)}
    </div>)}
      {shown < items.length && <button type="button" className="rd-more" onClick={() => setShown(shown + PAGE)}>
        Show {Math.min(PAGE, items.length - shown)} more of {items.length - shown}</button>}
    </div>
  const abilities = items.some(item => isAbility(item) || isRecord(item) && Object.values(item).some(isAbility))
  const limit = abilities ? items.length : shown
  return <>
    {items.slice(0, limit).map((item, index) => abilities || isAbility(item) ? <Value key={index} value={item} />
      : <Section key={index} title={<span className="rd-label">#{index}</span>} initial={opensByDefault(null, item, { top, only: items.length === 1 })}>{() => <Value value={item} />}</Section>)}
    {limit < items.length && <button type="button" className="rd-more" onClick={() => setShown(shown + PAGE)}>
      Show {Math.min(PAGE, items.length - limit)} more of {items.length - limit}</button>}
  </>
}

function ActionList({ items }: { items: unknown[] }) {
  const [shown, setShown] = useState(PAGE)
  return <div className="rd-list">
    {items.slice(0, shown).map((item, index) => isTyped(item)
      ? <TypedRow key={index} node={item} otherwise={index > 0 && isRecord(items[index - 1]) && isOpposite((items[index - 1] as Rec).predicates, item.predicates)} />
      : <Value key={index} value={item} />)}
    {shown < items.length && <button type="button" className="rd-more" onClick={() => setShown(shown + PAGE)}>
      Show {Math.min(PAGE, items.length - shown)} more of {items.length - shown}</button>}
  </div>
}

/** One $type node: icon, sentence, conditions and extra fields; click to see its JSON. */
function TypedRow({ node, otherwise = false }: { node: Rec & { $type: string }; otherwise?: boolean }) {
  const ctx = useDescribeContext()
  const [raw, setRaw] = useState(false)
  const description = describe(node, ctx)
  const Icon = ICONS[iconFor(node.$type)] ?? Play
  const conditions = (key: string, label: string) => {
    const list = node[key]
    if (!Array.isArray(list) || !list.length || description.uses.has(key)) return null
    const segs = list.flatMap((item, index) => [...(index ? [{ kind: 'text', text: ' and ' } as Seg] : []), ...predicateSegs(item, ctx)])
    if (key === 'predicates' && otherwise) return <span className="rd-if rd-otherwise" title={`if ${segText(segs)}`}><b>otherwise</b></span>
    return <span className="rd-if"><b>{label}</b> <Segs segs={segs} /></span>
  }
  const extras: [string, unknown][] = [], children: [string, unknown][] = []
  for (const [key, value] of Object.entries(node)) {
    if (description.consumed.has(key)) continue
    if (isScalar(value) || isScalarList(value) && (value as unknown[]).length <= 12) extras.push([key, value])
    else children.push([key, value])
  }
  return <div className={`rd-node${iconFor(node.$type) === 'mixin' ? ' rd-mixin' : ''}`}>
    <div className="rd-row" role="button" tabIndex={0} aria-expanded={raw} title="Click to show this node's JSON"
      onClick={() => { if (!selecting()) setRaw(!raw) }}
      onKeyDown={event => { if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); setRaw(!raw) } }}>
      <Icon size={14} className={`rd-icon rd-icon-${iconFor(node.$type)}`} />
      <span className="rd-text">
        <span className={description.guess ? 'rd-guess' : undefined} title={description.guess ? GUESS : undefined}><Segs segs={description.segs} /></span>
        {description.guess && <CircleHelp size={12} className="rd-guess-icon" aria-label="Uncertain wording" />}
        {typeof node.target === 'string' && <> <span className="rd-on">on</span> <code className="rd-chip rd-target">{node.target}</code></>}
        {conditions('predicates', 'if')}
        {conditions('predicatesForeach', 'for each, if')}
        {extras.map(([key, value]) => <Field key={key} name={key} value={value} />)}
      </span>
      <span className="rd-type" title={description.templated ? 'Type name' : 'Type name (no wording yet, shown as words)'}>{node.$type}</span>
    </div>
    {raw && <Raw value={node} />}
    {children.length > 0 && <div className="rd-children">{children.map(([key, value]) => <Nested key={key} name={key} value={value} />)}</div>}
  </div>
}

// ---------------------------------------------------------------- abilities

function CardHead({ open, onToggle, kind, name, info, raw, onRaw }: {
  open: boolean; onToggle: () => void; kind: string; name: string; info: string; raw: boolean; onRaw: () => void
}) {
  return <div className="rd-card-head">
    <button type="button" className="rd-card-toggle" aria-expanded={open} onClick={onToggle}>
      <ChevronRight size={14} className={open ? 'expanded' : ''} /><span className="rd-kind">{kind}</span>
      <span className="rd-name">{name ? name.split('_').map((part, index) => index ? [<wbr key={index} />, `_${part}`] : part) : '(unnamed)'}</span>{info && <span className="rd-summary">{info}</span>}
    </button>
    <button type="button" className="icon-button rd-raw-toggle" aria-pressed={raw} onClick={onRaw} title="Show this definition's JSON"><Braces size={14} /></button>
  </div>
}

const ABILITY_PARTS = new Set(['$type', 'abilityName', 'abilitySpecials', 'abilityMixins'])

function AbilityCard({ node, variant }: { node: Rec & { abilityName: string }; variant?: string }) {
  const { index } = useShared()
  const id = index.ids.get(node)
  const [open, setOpen] = useOpen(id, index.ids.size === 1)
  const [raw, setRaw] = useState(false)
  const specials = isRecord(node.abilitySpecials) ? node.abilitySpecials : undefined
  const ability = useMemo(() => ({ id, specials }), [id, specials])
  const events = Object.keys(node).filter(key => isEventKey(key, node[key]))
  const modifiers = modifierMap(node)
  const modifierNames = modifiers ? Object.keys(modifiers.map) : []
  const rest = new Set([...ABILITY_PARTS, ...events, ...modifiers ? [modifiers.key] : []])
  return <AbilityContext.Provider value={ability}>
    <article id={id} className="rd-card rd-ability">
      <CardHead open={open} onToggle={() => setOpen(!open)} kind={variant ? `Ability · ${variant}` : 'Ability'} name={node.abilityName}
        info={summary(node)} raw={raw} onRaw={() => setRaw(!raw)} />
      {raw && <Raw value={node} />}
      {open && <div className="rd-card-body">
        {specials && Object.keys(specials).length > 0 && <Section title={<span className="rd-label">Override params</span>} count={Object.keys(specials).length}
          initial={Object.keys(specials).length <= 8}>{() => <Fields node={specials} />}</Section>}
        {Array.isArray(node.abilityMixins) && node.abilityMixins.length > 0 && <Section title={<span className="rd-label">Behaviours</span>}
          count={node.abilityMixins.length} initial>{() => <ActionList items={node.abilityMixins as unknown[]} />}</Section>}
        {events.map(key => <Section key={key} title={<span className="rd-when">{eventLabel(key)}</span>} className="rd-event"
          count={(node[key] as unknown[]).length} initial>{() => <ActionList items={node[key] as unknown[]} />}</Section>)}
        {modifiers && <Section id={`${id}-modifiers`}
          title={<span className="rd-label" title={modifiers.key === 'modifiers' ? undefined : `Stored under ${modifiers.key}`}>Modifiers</span>}
          count={modifierNames.length} initial>
          {() => Object.entries(modifiers.map).map(([name, modifier]) =>
            <ModifierCard key={name} name={name} node={modifier as Rec} id={id ? modifierId(id, name) : undefined} initial={modifierNames.length <= 2} />)}
        </Section>}
        <Fields node={node} skip={rest}
          labels={modifiers && modifiers.key !== 'modifiers' ? { modifiers: 'modifiers (as named in this data; not the modifier map)' } : undefined} />
      </div>}
    </article>
  </AbilityContext.Provider>
}

const MODIFIER_PARTS = new Set(['$type', 'modifierMixins', 'modifierName'])

function ModifierCard({ name, node, id, initial }: { name: string; node: Rec; id?: string; initial: boolean }) {
  const [open, setOpen] = useOpen(id, initial)
  const [raw, setRaw] = useState(false)
  const events = Object.keys(node).filter(key => isEventKey(key, node[key]))
  const skip = new Set([...MODIFIER_PARTS, ...events])
  if (node.modifierName === name) skip.add('modifierName')
  return <article id={id} className="rd-card rd-modifier">
    <CardHead open={open} onToggle={() => setOpen(!open)} kind="Modifier" name={name} info={summary(node)} raw={raw} onRaw={() => setRaw(!raw)} />
    {raw && <Raw value={node} />}
    {open && <div className="rd-card-body">
      {Array.isArray(node.modifierMixins) && node.modifierMixins.length > 0 && <Section title={<span className="rd-label">Behaviours</span>}
        count={node.modifierMixins.length} initial>{() => <ActionList items={node.modifierMixins as unknown[]} />}</Section>}
      {events.map(key => <Section key={key} title={<span className="rd-when">{eventLabel(key)}</span>} className="rd-event"
        count={(node[key] as unknown[]).length} initial>{() => <ActionList items={node[key] as unknown[]} />}</Section>)}
      <Fields node={node} skip={skip} />
    </div>}
  </article>
}

// ---------------------------------------------------------------- view

export interface ReadableEntry { label?: string; value: unknown }

/**
 * BinOutput JSON as cards and sentences: abilities and modifiers as cards, mixins as behaviours,
 * `onXxx` lists as "When …" groups, predicates as "if …" pills and formulas in infix. Everything
 * renders lazily from the parsed JSON, so large files open collapsed.
 */
export function ReadableView({ entries, cleanDecimals, openAbility, focus }: {
  entries: ReadableEntry[]; cleanDecimals: boolean
  /** Opens another file's ability; without it, abilities this file only names are plain values. */
  openAbility?: (name: string) => void
  /** An ability to open and scroll to once the view shows. */
  focus?: { name: string } | null
}) {
  const [store] = useState(createStore)
  const index = useMemo(() => indexAbilities(entries.map(entry => entry.value)), [entries])
  const shared = useMemo<Shared>(() => {
    const number = (value: number) => String(cleanDecimals ? cleanFloat32(value) : value)
    return {
      store, index, number, openAbility,
      json: value => JSON.stringify(value, (_, item: unknown) => cleanDecimals && typeof item === 'number' ? cleanFloat32(item) : item, 2),
      reveal(to, name, from) {
        let target: string | undefined
        const opens: [string, boolean][] = []
        if (to === 'ability') target = index.byName.get(name)
        else {
          const owners = index.modifierOwners.get(name) ?? []
          const owner = from && owners.includes(from) ? from : owners[0]
          if (owner) { target = modifierId(owner, name); opens.push([owner, true], [`${owner}-modifiers`, true]) }
        }
        if (!target) return
        opens.push([target, true])
        store.set(opens)
        requestAnimationFrame(() => {
          const element = document.getElementById(target)
          if (!element) return
          element.scrollIntoView({ block: 'start', behavior: 'smooth' })
          element.classList.remove('rd-flash')
          void element.offsetWidth
          element.classList.add('rd-flash')
        })
      },
    }
  }, [store, index, cleanDecimals, openAbility])
  const latest = useRef(shared)
  useEffect(() => { latest.current = shared })
  // Only a new focus scrolls; later changes (such as Clean Decimals) leave the view where it is.
  useEffect(() => { if (focus) latest.current.reveal('ability', focus.name) }, [focus])
  return <SharedContext.Provider value={shared}>
    <div className="readable-view">
      <p className="rd-note"><CircleHelp size={12} /> Wording is inferred from type and field names; dotted text is a guess. Click any row to see its JSON.</p>
      {entries.map((entry, position) => entry.label !== undefined
        ? <Section key={position} title={<span className="rd-label">{entry.label}</span>} initial={entries.length <= 3}>{() => <Value value={entry.value} />}</Section>
        : <Value key={position} value={entry.value} top />)}
    </div>
  </SharedContext.Provider>
}
