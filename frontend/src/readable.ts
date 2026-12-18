// Pure helpers for the BinOutput Readable view: wording for $type nodes, event labels, predicates and
// reverse Polish formulas. Kept free of imports and JSX so `node --test` can load it directly.

export type Rec = Record<string, unknown>
export const isRecord = (value: unknown): value is Rec => typeof value === 'object' && value !== null && !Array.isArray(value)
export const isTyped = (value: unknown): value is Rec & { $type: string } => isRecord(value) && typeof value.$type === 'string'

/** A key or type name left scrambled by the game's obfuscation (11 uppercase letters). */
export const isScrambled = (name: string) => /^[A-Z]{11}$/.test(name)

export type Tone = 'num' | 'str' | 'bool' | 'key' | 'param' | 'target' | 'raw'
export type Seg =
  | { kind: 'text'; text: string; title?: string }
  | { kind: 'chip'; text: string; tone: Tone; title?: string; note?: string }
  /** `elsewhere`: an ability defined in another file, looked up when clicked. */
  | { kind: 'link'; text: string; to: 'modifier' | 'ability'; elsewhere?: boolean }
  | { kind: 'cond'; segs: Seg[]; title?: string }

export interface Context {
  /** The enclosing ability's override params (abilitySpecials). */
  specials?: Rec
  /** Modifier names defined in the file. */
  modifiers: ReadonlySet<string>
  /** Ability names defined in the file. */
  abilities: ReadonlySet<string>
  number: (value: number) => string
  /** Ability names not defined in this file can be looked up in other files. */
  crossFile?: boolean
}

export const plainContext: Context = { modifiers: new Set(), abilities: new Set(), number: value => String(value) }

const text = (value: string, title?: string): Seg => ({ kind: 'text', text: value, title })
const chip = (value: string, tone: Tone, title?: string, note?: string): Seg => ({ kind: 'chip', text: value, tone, title, note })

// ---------------------------------------------------------------- words

const WORD = /[A-Z]{2,}s(?![a-z])|[A-Z]\d+|[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+(?:\.\d+)?/g

/** `AttachToGadgetStateMixin` → `['Attach', 'To', 'Gadget', 'State', 'Mixin']`; acronyms stay whole. */
export function splitWords(name: string): string[] {
  return name.match(WORD) ?? [name]
}

/** Words as a sentence: first word capitalised, the rest lower case except acronyms. */
export function sentence(name: string): string {
  if (isScrambled(name)) return name
  return splitWords(name).map((word, index) => {
    if (word.length > 1 && word === word.toUpperCase() || /^[A-Z]{2,}s$/.test(word)) return word
    return index === 0 ? word[0].toUpperCase() + word.slice(1).toLowerCase() : word.toLowerCase()
  }).join(' ')
}

/** A $type name as words, without the `Mixin` suffix and `By` predicate prefix. */
export function typeWords(type: string): string {
  if (isScrambled(type)) return type
  const bare = type.replace(/^MoleMole\.Config\./, '').replace(/Mixin(V\d+)?$/, '$1').replace(/^By(?=[A-Z])/, '')
  return sentence(bare || type)
}

/** A heading for a key: field names (`attackInfo`) as words, data keys (names, IDs, scrambled keys) as they are. */
export const keyLabel = (key: string) => /^[a-z][A-Za-z0-9]*$/.test(key) ? sentence(key) : key

const EVENT_LABELS: Record<string, string> = {
  onAbilityStart: 'When the ability starts',
  onThinkInterval: 'Every think interval',
}

/** `onBeginCharged` → `When begin charged`. */
export function eventLabel(key: string): string {
  if (EVENT_LABELS[key]) return EVENT_LABELS[key]
  return `When ${sentence(key.slice(2)).toLowerCase().replace(/\b(hp|ai|id|ui|mp)\b/g, word => word.toUpperCase())}`
}

/** An `onXxx` key that holds a list of actions. */
export const isEventKey = (key: string, value: unknown) =>
  /^on[A-Z]/.test(key) && Array.isArray(value) && value.length > 0 && value.every(isTyped)

const CHILD_LABELS: Record<string, string> = {
  successActions: 'Then', failActions: 'Otherwise', actions: 'Do', enterActions: 'On enter',
  exitActions: 'On exit', succActions: 'Then', actionQueue: 'Actions', actionList: 'Actions',
}

/** Heading for a list of child nodes stored under `key`. */
export function childLabel(key: string): string {
  if (CHILD_LABELS[key]) return CHILD_LABELS[key]
  if (/^on[A-Z]/.test(key)) return eventLabel(key)
  return keyLabel(key)
}

// ---------------------------------------------------------------- formulas

const OPERATORS: Record<string, { symbol: string; rank: number }> = {
  ADD: { symbol: '+', rank: 1 }, SUB: { symbol: '−', rank: 1 }, MUL: { symbol: '×', rank: 2 }, DIV: { symbol: '÷', rank: 2 },
}
export type Expr = { value: string | number } | { op: string; left: Expr; right: Expr }

/** Parses an expression array in reverse Polish notation, or returns null when it is not one. */
export function parseRpn(list: readonly unknown[]): Expr | null {
  if (list.length < 3 || !list.some(item => typeof item === 'string' && item in OPERATORS)) return null
  const stack: Expr[] = []
  for (const item of list) {
    if (typeof item === 'string' && item in OPERATORS) {
      const right = stack.pop(), left = stack.pop()
      if (!left || !right) return null
      stack.push({ op: item, left, right })
    } else if (typeof item === 'string' || typeof item === 'number') stack.push({ value: item })
    else return null
  }
  return stack.length === 1 ? stack[0] : null
}

function formulaParts(expr: Expr, operand: (value: string | number) => Seg[], out: Seg[]) {
  if ('value' in expr) { out.push(...operand(expr.value)); return }
  const { symbol, rank } = OPERATORS[expr.op]
  const side = (child: Expr, right: boolean) => {
    const inner = 'op' in child ? OPERATORS[child.op].rank : 3
    const wrap = inner < rank || right && inner === rank && (expr.op === 'SUB' || expr.op === 'DIV')
    if (wrap) out.push(text('('))
    formulaParts(child, operand, out)
    if (wrap) out.push(text(')'))
  }
  side(expr.left, false)
  out.push(text(` ${symbol} `, expr.op))
  side(expr.right, true)
}

/** `["A", "B", "MUL", "C", "ADD"]` → `A × B + C`, or null when the array is not a formula. */
export function rpnText(list: readonly unknown[]): string | null {
  const expr = parseRpn(list)
  if (!expr) return null
  const out: Seg[] = []
  formulaParts(expr, value => [text(String(value))], out)
  return out.map(seg => seg.kind === 'text' ? seg.text : '').join('')
}

// ---------------------------------------------------------------- values

function stringSegs(value: string, ctx: Context): Seg[] {
  const name = value.startsWith('%') ? value.slice(1) : value
  if (ctx.specials && Object.hasOwn(ctx.specials, name)) {
    const special = ctx.specials[name]
    const shown = typeof special === 'number' ? ctx.number(special) : JSON.stringify(special)
    return [chip(value, 'param', `Override param ${name} = ${shown}`, shown)]
  }
  if (value && ctx.modifiers.has(value)) return [{ kind: 'link', text: value, to: 'modifier' }]
  if (value && ctx.abilities.has(value)) return [{ kind: 'link', text: value, to: 'ability' }]
  return [chip(value === '' ? '""' : value, 'str')]
}

/** Segments for any JSON value: numbers, strings (with param values and links), formulas and short lists. */
export function valueSegs(value: unknown, ctx: Context): Seg[] {
  if (typeof value === 'number') return [chip(ctx.number(value), 'num')]
  if (typeof value === 'boolean') return [chip(String(value), 'bool')]
  if (typeof value === 'string') return stringSegs(value, ctx)
  if (value === null || value === undefined) return [chip(String(value), 'raw')]
  if (Array.isArray(value)) {
    const expr = parseRpn(value)
    if (expr) {
      const out: Seg[] = []
      formulaParts(expr, operand => valueSegs(operand, ctx), out)
      return out
    }
    if (!value.length) return [chip('none', 'raw', 'Empty list')]
    if (value.length <= 12 && value.every(item => item === null || typeof item !== 'object')) return joined(value.map(item => valueSegs(item, ctx)), ', ')
    return [chip(`${value.length} items`, 'raw')]
  }
  if (isRecord(value)) {
    const entries = Object.entries(value)
    if (entries.length <= 4 && entries.every(([, item]) => typeof item === 'number'))
      return [chip(entries.map(([key, item]) => `${key} ${ctx.number(item as number)}`).join(', '), 'num')]
    return [chip(`{${entries.length} fields}`, 'raw')]
  }
  return [chip(String(value), 'raw')]
}

function joined(parts: Seg[][], separator: string): Seg[] {
  return parts.flatMap((part, index) => index ? [text(separator), ...part] : part)
}

const COMPARE: Record<string, string> = {
  Equal: '=', NoneOrEqual: '=', NotEqual: '≠', Greater: '>', MoreThan: '>', GreaterOrEqual: '≥', MoreThanAndEqual: '≥',
  Lesser: '<', LessThan: '<', LesserOrEqual: '≤', LessAndEqual: '≤', Between: 'between',
}
const OPPOSITE: Record<string, string> = {
  Equal: 'NotEqual', GreaterOrEqual: 'Lesser', Greater: 'LesserOrEqual', MoreThan: 'LessAndEqual', MoreThanAndEqual: 'LessThan',
}
for (const [a, b] of Object.entries(OPPOSITE)) OPPOSITE[b] = a

// ---------------------------------------------------------------- templates

type Formatter = (values: unknown[], ctx: Context) => Seg[]
const nameLink = (to: 'modifier' | 'ability'): Formatter => ([value], ctx) => {
  if (typeof value !== 'string' || !value) return valueSegs(value, ctx)
  const known = to === 'modifier' ? ctx.modifiers : ctx.abilities
  if (known.has(value)) return [{ kind: 'link', text: value, to }]
  if (to === 'ability' && ctx.crossFile) return [{ kind: 'link', text: value, to, elsewhere: true }]
  return [chip(value, 'key', `${to === 'modifier' ? 'Modifier' : 'Ability'} not defined in this file`)]
}
const listOf = (separator: string): Formatter => ([value], ctx) =>
  Array.isArray(value) ? joined(value.map(item => valueSegs(item, ctx)), separator) : valueSegs(value, ctx)
const FORMATTERS: Record<string, Formatter> = {
  mod: nameLink('modifier'),
  ab: nameLink('ability'),
  key: ([value], ctx) => typeof value === 'string' ? [chip(value, 'key', 'Global value / key')] : valueSegs(value, ctx),
  list: listOf(', '),
  or: listOf(' or '),
  sec: ([value], ctx) => typeof value === 'number' ? [chip(`${ctx.number(value)}s`, 'num')] : [...valueSegs(value, ctx), text(' s')],
  pct: ([value], ctx) => typeof value === 'number' ? [chip(`${ctx.number(Math.round(value * 1e6) / 1e4)}%`, 'num', String(value))] : valueSegs(value, ctx),
  bool: ([value]) => [chip(String(value === true || value === 1), 'bool')],
  cmp: ([value]) => typeof value === 'string' ? [text(` ${COMPARE[value] ?? sentence(value).toLowerCase()} `, value)] : [text(' ? ')],
  target: ([value], ctx) => typeof value === 'string' ? [chip(value, 'target', 'Target')] : valueSegs(value, ctx),
  preds: ([value], ctx) => Array.isArray(value) ? joined(value.map(item => predicateSegs(item, ctx)), ' and ') : valueSegs(value, ctx),
  anyPreds: ([value], ctx) => Array.isArray(value) ? joined(value.map(item => predicateSegs(item, ctx)), ' or ') : valueSegs(value, ctx),
  /** Paired arrays: `valueSteps` with `modifierNameSteps` and the like. */
  steps: ([values, names], ctx) => {
    if (!Array.isArray(values) || !Array.isArray(names)) return valueSegs(values ?? names, ctx)
    const parts = names.flatMap((name, index) => name === '' || name === undefined ? [] :
      [[...valueSegs(values[index], ctx), text(' → '), ...nameLink('modifier')([name], ctx)]])
    return parts.length ? joined(parts, '; ') : [chip('none', 'raw')]
  },
}

const ABILITY_FIELDS = new Set(['abilityName', 'targetAbilityName'])

/** A field's value; ability names (as in config files' `abilities` lists) become links. */
export function fieldSegs(key: string, value: unknown, ctx: Context): Seg[] {
  return ABILITY_FIELDS.has(key) && typeof value === 'string' && value ? nameLink('ability')([value], ctx) : valueSegs(value, ctx)
}

type Piece = { text: string } | { keys: string[]; format?: string; fallback?: unknown; assumed?: boolean }
interface Part { optional: boolean; when?: string; pieces: Piece[] }
interface Template { guess: boolean; parts: Part[]; keys: string[] }

function parseDefault(raw: string | undefined): unknown {
  if (raw === undefined) return undefined
  if (raw === 'false' || raw === 'true') return raw === 'true'
  return raw !== '' && !Number.isNaN(Number(raw)) ? Number(raw) : raw
}

/**
 * Compiles a sentence template: `{key}` or `{key:format}` or `{key:format=default}` placeholders,
 * `{key=~default}` for a default that is only assumed (marks the wording as a guess when used),
 * `{a,b:format}` for formatters that read several keys, `[ … ]` optional groups dropped when a key
 * they use is missing, and `[?flag …]` groups shown only when `flag` is truthy. A leading `~` marks
 * the wording as a guess.
 */
export function compileTemplate(source: string): Template {
  const guess = source.startsWith('~')
  const body = guess ? source.slice(1) : source
  const parts: Part[] = [], keys = new Set<string>()
  for (const group of body.matchAll(/\[([^\]]*)\]|[^[]+/g)) {
    const optional = group[1] !== undefined
    let inner = optional ? group[1] : group[0]
    let when: string | undefined
    if (optional && inner.startsWith('?')) {
      const space = inner.indexOf(' ')
      when = inner.slice(1, space)
      inner = inner.slice(space + 1)
      keys.add(when)
    }
    const pieces: Piece[] = []
    let last = 0
    for (const match of inner.matchAll(/\{([\w$,]+)(?::(\w+))?(?:=([^}]*))?\}/g)) {
      if (match.index > last) pieces.push({ text: inner.slice(last, match.index) })
      const names = match[1].split(',')
      names.forEach(name => keys.add(name))
      const assumed = match[3]?.startsWith('~') ?? false
      pieces.push({ keys: names, format: match[2], fallback: parseDefault(assumed ? match[3].slice(1) : match[3]), assumed })
      last = match.index + match[0].length
    }
    if (last < inner.length) pieces.push({ text: inner.slice(last) })
    parts.push({ optional, when, pieces })
  }
  return { guess, parts, keys: [...keys] }
}

const present = (value: unknown) => value !== undefined && value !== null && value !== ''

function renderTemplate(template: Template, node: Rec, ctx: Context): { segs: Seg[]; assumed: boolean } {
  const out: Seg[] = []
  let assumed = false
  for (const part of template.parts) {
    if (part.when && !node[part.when]) continue
    if (part.optional && part.pieces.some(piece => 'keys' in piece && piece.fallback === undefined && !present(node[piece.keys[0]]))) continue
    for (const piece of part.pieces) {
      if ('text' in piece) { out.push(text(piece.text)); continue }
      const values = piece.keys.map(key => node[key])
      if (!present(values[0]) && piece.fallback !== undefined) {
        values[0] = piece.fallback
        if (piece.assumed) {
          assumed = true
          out.push(...(piece.format ? FORMATTERS[piece.format] : (items: unknown[], c: Context) => valueSegs(items[0], c))(values, ctx)
            .map(seg => ({ ...seg, title: `${piece.keys[0]} is not set; assumed to be the game default (${String(piece.fallback)}), a guess` })))
          continue
        }
      }
      if (!present(values[0]) && !piece.format?.startsWith('steps')) { out.push(chip('?', 'raw', `${piece.keys[0]} is missing`)); continue }
      out.push(...(piece.format ? FORMATTERS[piece.format] : (items: unknown[], c: Context) => valueSegs(items[0], c))(values, ctx))
    }
  }
  return { segs: out, assumed }
}

const S = 'stateIDs:list'
const RAW_TEMPLATES: Record<string, string> = {
  // Mixins (behaviours)
  AttachToGadgetStateMixin: 'While gadget state is {gadgetState:or=~0}, attach {modifierName:mod}',
  AttachToGadgetStateMutexMixin: 'Attach by gadget state: {gadgetStates,modifierNames:steps}',
  AttachToStateIDMixin: `While in animation state {${S}}, attach {modifierName:mod}`,
  AttachToAnimatorStateIDMixin: `While in animator state[ {${S}}], attach {modifierName:mod}`,
  AttachToNormalizedTimeMixin: 'During {stateID}[ from {normalizeStart:pct}][ to {normalizeEnd:pct}], attach {modifierName:mod}',
  AttachToMultiNormalizedTimeMixin: 'During several animation windows, attach {modifierName:mod}',
  AttachToPoseIDMixin: 'While in pose {poseIDs:list}, attach {modifierName:mod}',
  AttachToAIAlertnessMixin: '~While AI alertness is {alertness:or}, attach {modifierName:mod}',
  AttachToAbilityStateMixin: 'While in ability state {abilityStates:or}, attach {modifierName:mod}',
  AttachModifierToSelfGlobalValueMixin: '~By own global value {globalValueKey:key}, attach {valueSteps,modifierNameSteps:steps}',
  AttachModifierToSelfGlobalValueNoInitMixin: '~By own global value {globalValueKey:key}, attach {valueSteps,modifierNameSteps:steps}',
  AttachModifierToGlobalValueMixin: '~By global value {globalValueKey:key}[ of {globalValueTarget:target}], attach {valueSteps,modifierNameSteps:steps}',
  AttachModifierToHPPercentMixin: '~By HP %, attach {valueSteps,modifierNameSteps:steps}',
  AttachModifierToHPPercentMixinV2: '~By HP %, attach {valueSteps,modifierNameSteps:steps}',
  AttachModifierToPredicateMixin: 'While {predicates:preds}, attach {modifierName:mod}',
  CurLocalAvatarMixin: '~Attach {modifierName:mod} to the character you control',
  CurLocalAvatarMixinV2: '~Attach {modifierName:mod} to the character you control',
  LocalAvatarsMixin: '~Attach {modifierName:mod} to your party\'s characters',
  SteerAttackMixin: `~Turn toward the target during {steerStateIDs:list}[ ({startNormalizedTime:pct}–{endNormalizedTime:pct})][ at {angularSpeed}°/s]`,
  SteerAttackTraceToPosMixin: '~Turn toward position {globalPosKey:key} during {steerStateIDs:list}',
  ModifyDamageMixin: 'Modify damage[ of {attackTags:or} attacks][: damage bonus {damagePercentage}][, damage ratio {damagePercentageRatio}][, extra damage {damageExtra}][, CRIT Rate {bonusCritical}][, CRIT DMG {bonusCriticalHurt}]',
  DoActionOnGlobalValueChangeMixin: 'When global value {globalValueKey:key} changes',
  DoActionByElementReactionMixin: 'On elemental reaction {reactionTypes:or}[ within {range}m]',
  DoActionByAnimatorStateIDMixin: `On entering or leaving animator state {${S}}`,
  DoActionByStateIDMixin: `On entering or leaving animation state {${S}}`,
  DoActionByPoseIDMixin: 'On entering or leaving pose {poseIDs:list}',
  DoActionByEventMixin: '[On event {type}]',
  AttachActionToModifierMixin: '~Run actions when this modifier is added or removed',
  HideActionSlotMixin: 'Hide action slot[ {slotType}]',
  ServerUpdateGlobalValueMixin: '~Keep global value {key:key} in sync with the server',
  OnAvatarUseSkillMixin: 'When the character uses a skill',
  SwitchSkillIDMixin: 'Replace skill[ slot {skillIndex}] with skill {skillID}[ (priority {priority})]',
  ElementShieldMixin: '~Elemental shield[ of {elementType}]',
  TriggerPostProcessEffectMixin: 'Show post-process effect {postEffectAssetName}[ for {duration:sec}]',
  TriggerAudioMixin: 'Play audio',
  // Actions
  ApplyModifier: 'Apply modifier {modifierName:mod}',
  AttachModifier: 'Attach modifier {modifierName:mod}',
  RemoveModifier: 'Remove modifier {modifierName:mod}',
  RemoveUniqueModifier: 'Remove unique modifier {modifierName:mod}',
  SetGlobalValue: 'Set global value {key:key} = {value=0}[?useLimitRange , limited to {minValue}–{maxValue}]',
  SetGlobalValueV2: 'Set global value {key:key} = {value=0}[?useLimitRange , limited to {minValue}–{maxValue}]',
  AddGlobalValue: 'Add {value=0} to global value {key:key}[?useLimitRange , limited to {minValue}–{maxValue}]',
  AddGlobalValueV2: 'Add {value=0} to global value {key:key}[?useLimitRange , limited to {minValue}–{maxValue}]',
  CopyGlobalValue: 'Copy global value {srcKey:key}[ of {srcTarget:target}] to {dstKey:key}[ of {dstTarget:target}]',
  SetOverrideMapValue: 'Set param {overrideMapKey:key}[ of {abilityName:ab}] = {value=0}',
  SetGlobalValueToOverrideMap: 'Copy global value {globalValueKey:key} into param {overrideMapKey:key}[ of {abilityName:ab}]',
  SetSystemValueToOverrideMap: '~Store system value {type} in param {key:key}',
  Predicated: '[If {targetPredicates:preds}]',
  Randomed: 'With {chance:pct} chance',
  FireEffect: 'Play effect[ {effectPattern}]',
  AttachEffect: 'Attach effect[ {effectPattern}]',
  SendEffectTrigger: 'Send {parameter} = {value=0}[ to effect {effectPattern}]',
  TriggerAttackEvent: 'Trigger an attack[ against {targetType}]',
  DamageByAttackValue: 'Deal damage',
  TriggerBullet: 'Fire bullet {bulletID}',
  CreateGadget: 'Create gadget {gadgetID}[ (camp {campTargetType})]',
  KillSelf: 'Kill self[ after {duration:sec}]',
  KillGadget: 'Kill gadget',
  KillGadgetV2: 'Kill gadget',
  ChangeGadgetState: 'Change gadget state to {state=~0}',
  SetAnimatorTrigger: 'Play animation {triggerID}',
  ResetAnimatorTrigger: 'Reset animation trigger {triggerID}',
  SetAnimatorBool: 'Set animation flag {boolID} = {value:bool=false}',
  SetAnimatorInt: 'Set animation number {intID} = {value=0}',
  SetAnimatorFloat: 'Set animation value {floatID} = {value=0}',
  SetPoseBool: 'Set pose flag {boolID} = {value:bool=false}',
  SetPoseInt: 'Set pose number {intID} = {value=0}',
  TriggerAbility: 'Trigger ability {abilityName:ab}',
  DebugLog: 'Debug log {content}',
  ServerLuaCall: 'Call server Lua {funcName}',
  ServerLuaTriggerEvent: 'Trigger server Lua event[ {sourceName}]',
  ExecuteGadgetLua: 'Run gadget Lua[ with {param1}][, {param2}][, {param3}]',
  EnableSceneTransformByName: 'Set scene parts {transformNames:list} enabled = {setEnable:bool=false}',
  EnablePushColliderName: 'Set push colliders {pushColliderNames:list} enabled = {setEnable:bool=false}',
  EnableHitBoxByName: 'Set hitboxes {hitBoxNames:list} enabled = {setEnable:bool=false}',
  TriggerSetRenderersEnable: 'Set renderers {renderNames:list} enabled = {setEnable:bool=false}',
  TriggerSetRenderersEnableV2: 'Set renderers {renderNames:list} enabled = {setEnable:bool=false}',
  TriggerSetVisible: 'Set visible = {visible:bool=false}',
  HideUIBillBoard: 'Hide UI billboard = {hide:bool=false}',
  SetGlobalPos: 'Save a position to {key:key}',
  SetGlobalDir: 'Save a direction to {key:key}',
  SetTargetToTargetKey: 'Save the target to {targetKey:key}',
  SetSelfAttackTarget: 'Set own attack target',
  ChangeTag: '~Change tag {tag}[ (add = {isAdd:bool})]',
  ShowReminder: 'Show reminder {id}',
  AvatarSkillStart: 'Start skill {skillID}[, cooldown ×{cdRatio}][, stamina cost ×{costStaminaRatio}]',
  HealHP: 'Heal[ {amount}][ + {amountByCasterAttackRatio} × caster ATK][ + {amountByCasterMaxHPRatio} × caster max HP][ + {amountByTargetMaxHPRatio} × target max HP]',
  LoseHP: 'Lose HP[ {amount}][ + {amountByTargetMaxHPRatio} × max HP]',
  AddElementDurability: '~Add {value=0} element durability to modifier {modifierName:mod}',
  ActCameraShake: 'Shake the camera',
  TriggerThinkInterval: 'Run the think interval now',
  // Predicates (shown inside "if …" pills)
  ByTargetGlobalValue: 'global value {key:key}{compareType:cmp=NoneOrEqual}{value=0}',
  ByEntityTypes: 'entity type is {entityTypes:or}',
  ByNot: 'not ({predicates:preds})',
  ByAny: 'any of ({predicates:anyPreds})',
  ByAnd: 'all of ({predicates:preds})',
  ByAttackTags: 'attack tag is {attackTags:or}',
  ByHasModifier: 'has modifier {modifierName:mod}',
  ByTargetPositionToSelfPosition: '~distance to target[ (axes {compareType})]{logic:cmp=~Greater}{value=0}',
  ByTargetAltitude: 'altitude{logic:cmp=~Greater}{value=0}',
  ByTargetGadgetState: 'gadget state is {gadgetState:or=~0}',
  ByHitElement: 'hit element is {element}',
  ByUnlockTalentParam: 'talent {talentParam} is unlocked',
  ByHasFeatureTag: 'has feature tag {featureTagIDs:or}',
  ByAnimatorFloat: 'animation value {parameter}{logic:cmp=~Greater}{value=0}',
  ByAnimatorInt: 'animation number {parameter}{logic:cmp=~Greater}{value=0}',
  ByAnimatorBool: 'animation flag {parameter} = {value:bool=false}',
  ByHasTag: 'has tag {tag}',
  ByTargetHPRatio: 'HP{logic:cmp=~Greater}{hpRatio:pct}',
  ByHasElement: 'has element {element}',
  ByHitDamage: 'hit damage{logic:cmp=~Greater}{damage}',
  ByHasAttackTarget: 'has an attack target',
  ByEntityIsAlive: 'is alive',
  ByAvatarElementType: 'character element is {elementType}',
  ByTargetElement: 'element is {elementType}',
  ByBigTeamHasElementType: '~team has{logic:cmp=~Greater}{number} {elementType} characters',
  ByTargetOverrideMapValue: 'param {targetKey:key}[ of {targetAbilityName:ab}]{logic:cmp=~Greater}{targetValue}',
  ByIsLocalAvatar: 'is the character you control',
  ByHasAbilityState: 'has ability state {abilityState}',
  ByLocalAvatarStamina: 'stamina{logic:cmp=~Greater}{stamina}',
  ByIsCombat: 'is in combat',
  BySkillReady: '~skill {skillID} is ready',
  ByHitStrikeType: 'strike type is {strikeType}',
  ByAttackType: 'attack type is {attackType}',
  ByTargetIsSelf: 'target is self',
  ByTargetIsCaster: 'target is the caster',
}

export const TEMPLATES: Record<string, Template> = Object.fromEntries(
  Object.entries(RAW_TEMPLATES).map(([type, source]) => [type, compileTemplate(source)]))

/** Wording the template language cannot express (either/or phrasing). */
const CUSTOM: Record<string, { keys: string[]; guess: boolean; say: (node: Rec, ctx: Context) => Seg[] }> = {
  ButtonHoldChargeMixin: {
    keys: ['skillID', 'chargeTime', 'secondChargeTime', 'chargeStateIDs'], guess: false,
    say: (node, ctx) => [
      text('Hold '), ...present(node.skillID) ? [text('skill '), ...valueSegs(node.skillID, ctx)] : [text('Normal Attack')], text(' to charge'),
      ...present(node.chargeTime) ? [text(' for '), ...FORMATTERS.sec([node.chargeTime], ctx)] : [],
      ...present(node.secondChargeTime) ? [text(', second charge at '), ...FORMATTERS.sec([node.secondChargeTime], ctx)] : [],
      ...Array.isArray(node.chargeStateIDs) && node.chargeStateIDs.length ? [text(' in '), ...FORMATTERS.list([node.chargeStateIDs], ctx)] : [],
    ],
  },
}

/** Keys shown in a node's sentence or elsewhere in the row, so they are not repeated as fields. */
const ALWAYS_SHOWN = new Set(['$type', 'predicates', 'predicatesForeach', 'target'])

export interface Description {
  segs: Seg[]
  /** The wording is a guess, not read off the names. */
  guess: boolean
  /** A hand-written template, as opposed to the type name split into words. */
  templated: boolean
  /** Keys the sentence itself shows. */
  uses: ReadonlySet<string>
  /** Keys shown anywhere in the row (the sentence, conditions and target). */
  consumed: ReadonlySet<string>
}

/** The sentence for a $type node, plus the keys it already shows. */
export function describe(node: Rec, ctx: Context): Description {
  const type = typeof node.$type === 'string' ? node.$type : ''
  const template = TEMPLATES[type]
  const consumed = new Set(ALWAYS_SHOWN)
  const custom = CUSTOM[type]
  if (custom) {
    for (const key of custom.keys) consumed.add(key)
    return { segs: custom.say(node, ctx), guess: custom.guess, templated: true, uses: new Set(custom.keys), consumed }
  }
  if (!template) {
    const segs: Seg[] = isScrambled(type) ? [chip(type, 'raw', 'Scrambled type name (not recovered)')] : [text(typeWords(type))]
    return { segs, guess: false, templated: false, uses: new Set(), consumed }
  }
  for (const key of template.keys) consumed.add(key)
  const { segs, assumed } = renderTemplate(template, node, ctx)
  if (!segs.length) return { segs: [text(typeWords(type))], guess: false, templated: false, uses: new Set(), consumed: new Set(ALWAYS_SHOWN) }
  return { segs, guess: template.guess || assumed, templated: true, uses: new Set(template.keys), consumed }
}

/** Wording for one predicate, for "if …" pills. */
export function predicateSegs(node: unknown, ctx: Context): Seg[] {
  if (!isTyped(node)) return valueSegs(node, ctx)
  const { segs, consumed } = describe(node, ctx)
  const out = [...segs]
  if (typeof node.target === 'string' && node.target !== 'Target') out.push(text(' (of '), chip(node.target, 'target'), text(')'))
  for (const [key, value] of Object.entries(node)) {
    if (consumed.has(key) || value === null || typeof value === 'object' && !Array.isArray(value)) continue
    if (Array.isArray(value) && value.some(item => typeof item === 'object' && item !== null)) continue
    out.push(text(`, ${key} `), ...valueSegs(value, ctx))
  }
  return out
}

/** Plain text of segments, for titles and tests. */
export function segText(segs: readonly Seg[]): string {
  return segs.map(seg => seg.kind === 'cond' ? segText(seg.segs) : seg.kind === 'chip' && seg.note ? `${seg.text} (${seg.note})` : seg.text).join('')
}

// ---------------------------------------------------------------- predicates

const stable = (value: unknown): string => JSON.stringify(value, (_, item: unknown) =>
  isRecord(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : 1)) : item)

function oppositePredicate(a: unknown, b: unknown): boolean {
  if (!isTyped(a) || !isTyped(b)) return false
  const negates = (not: Rec, other: unknown) => not.$type === 'ByNot' && Array.isArray(not.predicates) &&
    not.predicates.length === 1 && stable(not.predicates[0]) === stable(other)
  if (negates(a, b) || negates(b, a)) return true
  if (a.$type !== b.$type) return false
  for (const field of ['logic', 'compareType']) {
    const left = a[field], right = b[field]
    if (typeof left === 'string' && typeof right === 'string' && OPPOSITE[left] === right)
      return stable({ ...a, [field]: '' }) === stable({ ...b, [field]: '' })
  }
  return false
}

/** Two single-predicate lists that test opposite things, so the second action reads as "otherwise". */
export function isOpposite(a: unknown, b: unknown): boolean {
  return Array.isArray(a) && Array.isArray(b) && a.length === 1 && b.length === 1 && oppositePredicate(a[0], b[0])
}

// ---------------------------------------------------------------- abilities

/** An ability definition: has an `abilityName` and ability parts, and is not an action naming one. */
export function isAbility(value: unknown): value is Rec & { abilityName: string } {
  if (!isRecord(value) || typeof value.abilityName !== 'string') return false
  if (typeof value.$type === 'string') return /ConfigAbility$/.test(value.$type)
  return 'modifiers' in value || 'abilityMixins' in value || 'abilitySpecials' in value || Object.keys(value).some(key => isEventKey(key, value[key]))
}

const MODIFIER_FIELDS = /^(on[A-Z]\w*|modifierMixins|duration|stacking|elementDurability|properties|isUnique|tags)$/

/** Whether `value` is a map of modifier definitions: plain objects that look like modifiers unless `named` so. */
function isModifierMap(value: unknown, named: boolean): value is Rec {
  if (!isRecord(value)) return false
  const items = Object.values(value)
  return items.length > 0 && items.every(item => isRecord(item) && !isTyped(item)) &&
    (named || items.some(item => Object.keys(item as Rec).some(key => MODIFIER_FIELDS.test(key))))
}

/**
 * An ability's modifier map and the key it sits under. Found by shape as well as by name, since in
 * partly unscrambled data the `modifiers` key can be scrambled or name something else.
 */
export function modifierMap(ability: Rec): { key: string; map: Rec } | null {
  if (isModifierMap(ability.modifiers, true)) return { key: 'modifiers', map: ability.modifiers }
  for (const [key, value] of Object.entries(ability)) if (key !== 'abilitySpecials' && isModifierMap(value, false)) return { key, map: value }
  return null
}

export interface AbilityIndex {
  /** Element id of each ability definition. */
  ids: Map<Rec, string>
  /** First definition of each ability name. */
  byName: Map<string, string>
  /** Abilities (by id) that define each modifier name. */
  modifierOwners: Map<string, string[]>
  abilities: Set<string>
  modifiers: Set<string>
}

/** Ability definitions near the top of a file (where ability files keep them), and their modifiers. */
export function indexAbilities(root: unknown): AbilityIndex {
  const index: AbilityIndex = { ids: new Map(), byName: new Map(), modifierOwners: new Map(), abilities: new Set(), modifiers: new Set() }
  const walk = (value: unknown, depth: number) => {
    if (depth > 6) return
    if (Array.isArray(value)) { for (const item of value) walk(item, depth + 1); return }
    if (!isRecord(value)) return
    if (isAbility(value)) {
      const id = `rd-ability-${index.ids.size}`
      index.ids.set(value, id)
      index.abilities.add(value.abilityName)
      if (!index.byName.has(value.abilityName)) index.byName.set(value.abilityName, id)
      const modifiers = modifierMap(value)
      if (modifiers) for (const name of Object.keys(modifiers.map)) {
        index.modifiers.add(name)
        const owners = index.modifierOwners.get(name)
        if (owners) owners.push(id)
        else index.modifierOwners.set(name, [id])
      }
      return
    }
    for (const item of Object.values(value)) walk(item, depth + 1)
  }
  walk(root, 0)
  return index
}

// ---------------------------------------------------------------- open by default

/** Keys that hold what people open a file for; sections holding them start open. */
export const KEY_CONTENT = new Set(['attackInfo', 'animEvents', 'attackPattern', 'abilities'])

/** Rough node count, stopping past `limit`. */
export function weight(value: unknown, limit = 60): number {
  let count = 0
  const walk = (item: unknown) => {
    if (count > limit) return
    count++
    if (Array.isArray(item)) item.forEach(walk)
    else if (isRecord(item)) Object.values(item).forEach(walk)
  }
  walk(value)
  return count
}

/** Whether `value` has a KEY_CONTENT key within `depth` levels, looking at no more than `budget` nodes. */
export function holdsKeyContent(value: unknown, depth = 5, budget = 3000): boolean {
  let seen = 0
  const walk = (item: unknown, level: number): boolean => {
    if (level > depth || ++seen > budget) return false
    if (Array.isArray(item)) return item.some(child => walk(child, level + 1))
    if (!isRecord(item)) return false
    return Object.entries(item).some(([key, child]) => KEY_CONTENT.has(key) && child !== null && typeof child === 'object' || walk(child, level + 1))
  }
  return walk(value, 0)
}

/**
 * Whether a nested section starts open: small ones always, and those that are or hold key content
 * (with the sections on the way to it), or are their parent's only nested entry. `top` marks the
 * entries of a file of many named entries (see namesEntries): those open only when small, key
 * content or alone, so a file of many gadgets lists them closed.
 */
export function opensByDefault(key: string | null, value: unknown, { top = false, only = false } = {}): boolean {
  if (weight(value) <= 12 || only || key !== null && KEY_CONTENT.has(key)) return true
  return !top && holdsKeyContent(value)
}

/**
 * Whether an object's keys are names of entries (`Ambor_Arrow_01`), as in a gadget file holding many
 * gadgets, rather than field names (`combat`). Scrambled keys are ignored.
 */
export function namesEntries(keys: readonly string[]): boolean {
  const readable = keys.filter(key => !isScrambled(key))
  return readable.length > 1 && readable.filter(key => !/^[a-z][A-Za-z0-9]*$/.test(key)).length * 2 > readable.length
}

/** Element id of a modifier card inside an ability card. */
export const modifierId = (abilityId: string, name: string) => `${abilityId}-modifier-${name}`

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`

/** "3 behaviours · 4 modifiers · 2 events" for an ability or modifier. */
export function summary(node: Rec): string {
  const parts: string[] = []
  const mixins = Array.isArray(node.abilityMixins) ? node.abilityMixins : Array.isArray(node.modifierMixins) ? node.modifierMixins : []
  if (mixins.length) parts.push(`${mixins.length} behaviour${mixins.length === 1 ? '' : 's'}`)
  const modifiers = typeof node.abilityName === 'string' ? modifierMap(node) : null
  if (modifiers) parts.push(plural(Object.keys(modifiers.map).length, 'modifier'))
  const events = Object.keys(node).filter(key => isEventKey(key, node[key]))
  if (events.length) parts.push(plural(events.length, 'event'))
  if (isRecord(node.abilitySpecials) && Object.keys(node.abilitySpecials).length) parts.push(plural(Object.keys(node.abilitySpecials).length, 'param'))
  if (typeof node.duration === 'number' || typeof node.duration === 'string') parts.push(`duration ${node.duration}`)
  if (typeof node.stacking === 'string') parts.push(node.stacking.toLowerCase())
  return parts.join(' · ')
}

/** Icon family for a $type, picked from words in its name. */
export function iconFor(type: string): string {
  if (/Mixin(V\d+)?$/.test(type)) return 'mixin'
  if (/^By[A-Z]/.test(type)) return 'predicate'
  if (/^(Predicated|Randomed)$/.test(type)) return 'branch'
  if (/Modifier/.test(type)) return 'modifier'
  if (/GlobalValue|OverrideMap|SystemValue|GlobalPos|GlobalDir|TargetKey/.test(type)) return 'value'
  if (/Animator|Pose/.test(type)) return 'animation'
  if (/Effect|Audio|Camera|Renderer|Visible|Material|PostProcess|Shader|BillBoard|Reminder/.test(type)) return 'effect'
  if (/Attack|Damage|Bullet|HP|Shield|Durability/.test(type)) return 'attack'
  if (/Kill/.test(type)) return 'kill'
  if (/Gadget/.test(type)) return 'gadget'
  if (/Ability|Skill/.test(type)) return 'ability'
  if (/Lua|Server/.test(type)) return 'server'
  if (/Log/.test(type)) return 'log'
  return 'action'
}
