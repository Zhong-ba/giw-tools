import { useEffect, useMemo, useRef, useState } from 'react'
import type { DragEvent, FormEvent } from 'react'
import { Check, CircleAlert, Film, Image, LoaderCircle, Play, Trash2, Upload } from 'lucide-react'
import { api, message, request } from './api'
import type { Parameters, PickerItem } from './api'
import { detectSubject, formatProblem, guessKind, imageExtension, nameProblem, uploadName } from './previewNames'
import type { Named, PreviewType } from './previewNames'

// Images have a format instead of a frame rate and length.
interface Uploaded { id: string; width: number; height: number; image?: 'png' | 'jpeg'; fps?: number; duration?: number }
type Kind = 'preview' | 'idle'
interface Conventions {
  name: string; subject: string; subjects: string[]; files: string[]
  categories: Record<Kind | 'image', { title: string; exists: boolean }[]>
}
interface Clip {
  key: number; file: File; status: 'waiting' | 'uploading' | 'ready' | 'failed'; uploaded: Uploaded | null; error: string
  name: string; kind: Kind
  /** Of a still image, which is posted as it is; '' for an MP4. */
  extension: string
}

const MAX_FILES = 20
const MAX_BYTES = 95_000_000
const WIKI_BYTES = 10_485_760
const megabytes = (bytes: number) => bytes < 1048576 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1048576).toFixed(1)} MB`

/** How the wiki files previews under a name, looked up once typing pauses. */
function useConventions(type: PreviewType, name: string, exact = false) {
  const key = `${type}:${name}`
  const [state, setState] = useState<{ key: string; result: Conventions | null; error: string } | null>(null)
  useEffect(() => {
    if (!name) return
    const controller = new AbortController()
    const timer = setTimeout(() => {
      api<Conventions>(`/previews?${new URLSearchParams({ type, name, exact: String(exact) })}`, { signal: controller.signal })
        .then(result => setState({ key, result, error: '' }))
        .catch(reason => { if (!controller.signal.aborted) setState({ key, result: null, error: message(reason) }) })
    }, 500)
    return () => { clearTimeout(timer); controller.abort() }
  }, [key, type, name, exact])
  return state?.key === key ? state : null
}

export function PreviewGif({ submitting, error, onSubmit, onClose }: {
  submitting: boolean; error: string; onSubmit: (parameters: Parameters) => void; onClose: () => void
}) {
  const [enemies, setEnemies] = useState<string[]>([])
  const [talents, setTalents] = useState<Record<string, string[]>>({})
  const [listError, setListError] = useState('')
  const [type, setType] = useState<PreviewType>('character')
  const [name, setName] = useState('')
  const [subject, setSubject] = useState<string | null>(null)
  const [createPages, setCreatePages] = useState(true)
  const [clips, setClips] = useState<Clip[]>([])
  const [note, setNote] = useState('')
  const [dragging, setDragging] = useState(false)
  const nextKey = useRef(0)
  const picker = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const controller = new AbortController()
    api<PickerItem[]>('/enemies', { signal: controller.signal })
      .then(items => setEnemies([...new Set(items.map(item => item.name))]))
      .catch(reason => { if (!controller.signal.aborted) setListError(message(reason)) })
    api<Record<string, string[]>>('/character-talents', { signal: controller.signal }).then(setTalents)
      .catch(reason => { if (!controller.signal.aborted) setListError(message(reason)) })
    return () => controller.abort()
  }, [])

  const chosen = name.trim().replace(/\s+/g, ' ')
  const conventions = useConventions(type, chosen)
  const wiki = conventions?.result ?? null
  const typedSubject = subject?.trim().replace(/\s+/g, ' ') ?? ''
  // A subject typed by hand has categories of its own, or redirects to those in use.
  const custom = !!typedSubject && typedSubject !== wiki?.subject
  const own = useConventions(type, custom ? typedSubject : '', true)
  const filed = custom ? own?.result : wiki
  const category = filed?.subject || typedSubject || chosen

  // Files are matched to a character or enemy until one is chosen, also when they were added before the lists loaded.
  const known = useMemo(() => {
    const list: Named[] = enemies.map(enemy => ({ type: 'enemy', name: enemy, start: enemy }))
    for (const [character, names] of Object.entries(talents)) {
      list.push({ type: 'character', name: character, start: `Idle ${character}` }, { type: 'character', name: character, start: character })
      for (const talent of names) list.push({ type: 'character', name: character, start: talent })
    }
    return list
  }, [enemies, talents])
  const detected = useMemo(() => {
    for (const clip of clips) { const found = detectSubject(clip.file.name, known); if (found) return found }
    return null
  }, [clips, known])
  const touched = useRef(false)
  useEffect(() => {
    if (!detected || touched.current) return
    const start = setTimeout(() => { if (!touched.current) { setType(detected.type); setName(detected.name) } }, 0)
    return () => clearTimeout(start)
  }, [detected])

  // One upload at a time; the server checks each file before the next starts.
  const uploading = useRef(false)
  const uploads = useRef(new Set<string>())
  const closed = useRef(false)
  const discard = (id: string) => { uploads.current.delete(id); void request(`/uploads/${id}`, { method: 'DELETE' }).catch(() => undefined) }
  useEffect(() => {
    closed.current = false
    const held = uploads.current
    return () => { closed.current = true; for (const id of held) void request(`/uploads/${id}`, { method: 'DELETE' }).catch(() => undefined) }
  }, [])
  const patch = (key: number, change: Partial<Clip>) => setClips(previous => previous.map(clip => clip.key === key ? { ...clip, ...change } : clip))
  const removed = useRef(new Set<number>())
  const waiting = clips.find(clip => clip.status === 'waiting')
  useEffect(() => {
    if (!waiting || uploading.current) return
    uploading.current = true
    const { key, file } = waiting
    const send = async () => {
      setClips(previous => previous.map(clip => clip.key === key ? { ...clip, status: 'uploading' } : clip))
      try {
        const response = await request('/uploads', { method: 'POST', body: file, headers: { 'Content-Type': file.type || 'application/octet-stream' } })
        const uploaded = await response.json() as Uploaded
        if (closed.current || removed.current.has(key)) { discard(uploaded.id); return }
        const wrong = formatProblem(file.name, uploaded.image)
        if (wrong) { discard(uploaded.id); throw new Error(wrong) }
        uploads.current.add(uploaded.id)
        patch(key, { status: 'ready', uploaded })
      } catch (reason) { patch(key, { status: 'failed', error: message(reason) }) }
      finally { uploading.current = false; setClips(previous => [...previous]) }
    }
    void send()
  }, [waiting, clips])

  const add = (files: FileList | null) => {
    if (!files?.length) return
    const list = [...files]
    const usable = list.filter(file => /\.mp4$/i.test(file.name) || imageExtension(file.name))
    const accepted = usable.slice(0, MAX_FILES - clips.length)
    const notes = []
    const skipped = list.length - usable.length
    if (skipped) notes.push(`Skipped ${skipped} that ${skipped === 1 ? 'is' : 'are'} not MP4, PNG or JPG.`)
    if (accepted.length < usable.length) notes.push(`At most ${MAX_FILES} files fit in one job.`)
    setNote(notes.join(' '))
    setClips(previous => [...previous, ...accepted.map(file => {
      const large = file.size > MAX_BYTES
      return { key: nextKey.current++, file, status: large ? 'failed' as const : 'waiting' as const, uploaded: null,
        error: large ? `Larger than ${MAX_BYTES / 1e6} MB.` : '', name: uploadName(file.name), kind: guessKind(file.name), extension: imageExtension(file.name) }
    })])
  }
  const drop = (event: DragEvent) => { event.preventDefault(); setDragging(false); add(event.dataTransfer.files) }
  const remove = (clip: Clip) => {
    removed.current.add(clip.key)
    if (clip.uploaded) discard(clip.uploaded.id)
    setClips(previous => previous.filter(item => item.key !== clip.key))
  }

  const ready = clips.filter(clip => clip.status === 'ready')
  // An image may share its name with a video.
  const same = (one: Clip, other: Clip) => one.name.toLowerCase() === other.name.toLowerCase() && !one.extension === !other.extension
  const problem = (clip: Clip) => nameProblem(clip.name) ||
    (ready.filter(other => same(clip, other)).length > 1 ? 'Another file has this name. Remove one of them.' : '')
  const busy = clips.some(clip => clip.status === 'waiting' || clip.status === 'uploading')
  const looking = !!chosen && !conventions || custom && !own
  // Before any file is added, the lookup is about the usual kind.
  const kinds = (['preview', 'idle', 'image'] as const).filter(kind => ready.some(clip => (clip.extension ? 'image' : clip.kind) === kind) || kind === 'preview' && !ready.length)
  const missing = filed ? [...new Set(kinds.flatMap(kind => filed.categories[kind]).filter(item => !item.exists).map(item => item.title))] : []
  const onWiki = new Set(filed?.files.map(file => file.replace(/_/g, ' ').toLowerCase()))
  const posted = (clip: Clip) => (clip.extension ? [clip.extension] : ['gif', 'mp4']).some(extension => onWiki.has(`${clip.name.replace(/_/g, ' ')}.${extension}`.toLowerCase()))
  const converting = !ready.length || ready.some(clip => !clip.extension)
  const lookupError = conventions?.error || (custom ? own?.error : '')
  const submit = (event: FormEvent) => {
    event.preventDefault()
    onSubmit({
      type, name: chosen, subject: category, category_pages: createPages ? missing : [],
      clips: ready.map(clip => ({ upload: clip.uploaded!.id, name: clip.name, kind: clip.kind, extension: clip.extension })),
    } as unknown as Parameters)
  }
  return <form onSubmit={submit}>
    <div className="dialog-body form-fields">
      <div className={`drop-zone${dragging ? ' over' : ''}`} onDragOver={event => { event.preventDefault(); setDragging(true) }}
        onDragLeave={() => setDragging(false)} onDrop={drop}>
        <input ref={picker} type="file" accept="video/mp4,image/png,image/jpeg,.mp4,.png,.jpg,.jpeg" multiple hidden aria-label="MP4, PNG or JPG files"
          onChange={event => { add(event.target.files); event.target.value = '' }} />
        <button type="button" className="button secondary" disabled={clips.length >= MAX_FILES} onClick={() => picker.current?.click()}><Upload size={15} /> Choose Files</button>
        <small>or drop MP4s, PNGs or JPGs here. Up to {MAX_FILES} files, {MAX_BYTES / 1e6} MB and 2 minutes each.</small>
        {note && <small className="field-error" role="alert">{note}</small>}
      </div>
      <div className="field-row preview-enemy">
        <div className="field"><label htmlFor="preview-type">Previews Of</label>
          <select id="preview-type" value={type} onChange={event => { touched.current = true; setType(event.target.value as PreviewType); setName(''); setSubject(null) }}>
            <option value="character">Character</option><option value="enemy">Enemy</option>
          </select>
        </div>
        <div className="field"><label htmlFor="preview-name">{type === 'character' ? 'Character' : 'Enemy'}<span className="required"> *</span></label>
          <input id="preview-name" list="preview-names" required maxLength={120} autoComplete="off" value={name} placeholder={type === 'character' ? 'e.g. Kaeya' : 'e.g. Hilichurl'}
            onChange={event => { touched.current = true; setName(event.target.value); setSubject(null) }} />
          <datalist id="preview-names">{(type === 'character' ? Object.keys(talents) : enemies).map(item => <option key={item} value={item} />)}</datalist>
          {listError && <small>The name list is unavailable; type the name as on the wiki.</small>}
        </div>
        <div className="field"><label htmlFor="preview-subject">Category Name</label>
          <input id="preview-subject" list="preview-subjects" maxLength={120} autoComplete="off" value={subject ?? wiki?.subject ?? chosen}
            onChange={event => setSubject(event.target.value)} />
          <datalist id="preview-subjects">{wiki?.subjects.map(name => <option key={name} value={name} />)}</datalist>
        </div>
      </div>
      {lookupError && <div className="notice"><CircleAlert size={18} /><p>{lookupError} The name above is used for the category; check it before posting.</p></div>}
      {looking && <div className="notice"><LoaderCircle size={18} className="spin" /><p>Checking the wiki...</p></div>}
      {!looking && filed && <div className="notice">{missing.length ? <CircleAlert size={18} /> : <Check size={18} />}<p>{!missing.length
        ? <>Matches the wiki{filed.files.length > 0 && <>: {filed.files.length} files there, such as <strong>{filed.files[0]}</strong></>}.</>
        : <>The wiki has no files in <strong>{missing.join(', ')}</strong> yet.</>}</p></div>}
      {missing.length > 0 && ready.length > 0 && <label className="check-field">
        <input type="checkbox" checked={createPages} onChange={event => setCreatePages(event.target.checked)} />
        <span><strong>Add New Category Pages</strong><small>Also generates the missing category {missing.length === 1 ? 'page' : 'pages'}, to post along with the files.</small></span>
      </label>}
      {clips.length > 0 && <div className="clip-list" role="group" aria-label="Files">
        {clips.map(clip => <div className="clip-row" key={clip.key}>
          {clip.extension ? <Image size={18} /> : <Film size={18} />}
          <div className="clip-main">
            <strong>{clip.file.name}</strong>
            <small>{clip.status === 'ready' && clip.uploaded
              ? `${clip.uploaded.width}×${clip.uploaded.height} · ${clip.uploaded.image ? 'Image' : `${Math.round((clip.uploaded.fps ?? 0) * 100) / 100} fps · ${(clip.uploaded.duration ?? 0).toFixed(1)} s`} · ${megabytes(clip.file.size)}`
              : clip.status === 'waiting' ? 'Waiting to upload' : clip.status === 'uploading' ? `Uploading ${megabytes(clip.file.size)}...` : ''}</small>
            {clip.error && <small className="field-error" role="alert">{clip.error}</small>}
            {clip.status === 'ready' && problem(clip) && <small className="field-error" role="alert">{problem(clip)}</small>}
            {clip.status === 'ready' && !problem(clip) && posted(clip) && <small className="clip-warning">Already on the wiki: posting adds a new version.</small>}
            {clip.file.size > WIKI_BYTES && clip.status !== 'failed' && <small className="clip-warning">{clip.extension ? "This image is over the wiki's 10 MB limit and cannot be posted." : "This MP4 is over the wiki's 10 MB limit. The GIF will be fine, but the MP4 cannot be posted."}</small>}
          </div>
          {clip.status === 'ready' ? !clip.extension && <select aria-label={`Type of ${clip.file.name}`} value={clip.kind} onChange={event => patch(clip.key, { kind: event.target.value as Clip['kind'] })}>
            <option value="preview">{type === 'enemy' ? 'Attack Preview' : 'Talent Preview'}</option><option value="idle">Idle</option>
          </select> : clip.status !== 'failed' && <LoaderCircle size={16} className="spin" />}
          <button type="button" className="icon-button delete" aria-label={`Remove ${clip.file.name}`} title="Remove" onClick={() => remove(clip)}><Trash2 size={15} /></button>
        </div>)}
      </div>}
      {error && <div className="error-box" role="alert"><CircleAlert size={18} />{error}</div>}
    </div>
    <footer className="dialog-footer"><button type="button" className="button secondary" onClick={onClose}>Cancel</button>
      <button className="button primary" disabled={submitting || busy || looking || !chosen || !ready.length || ready.some(problem)}>
        {submitting ? <LoaderCircle size={16} className="spin" /> : <Play size={15} />} {converting ? 'Convert' : 'Add'}{ready.length > 1 ? ` ${ready.length} Files` : converting ? '' : ' File'}
      </button>
    </footer>
  </form>
}
