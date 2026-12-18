import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  childLabel, compileTemplate, describe, eventLabel, fieldSegs, holdsKeyContent, indexAbilities, isAbility, modifierMap, namesEntries, opensByDefault, isOpposite, isScrambled, plainContext,
  predicateSegs, rpnText, segText, sentence, splitWords, summary, TEMPLATES, typeWords, valueSegs,
} from '../src/readable.ts'
import type { Context } from '../src/readable.ts'

const ctx: Context = {
  ...plainContext,
  specials: { Nahida_Cost: 1, Flexible_Stamina: -5 },
  modifiers: new Set(['Avatar_Nahida_FX']),
  abilities: new Set(['Avatar_Nahida_Skill']),
}
const say = (node: Record<string, unknown>) => segText(describe(node, ctx).segs)

test('splits type and key names into words', () => {
  assert.deepEqual(splitWords('AttachToGadgetStateMixin'), ['Attach', 'To', 'Gadget', 'State', 'Mixin'])
  assert.deepEqual(splitWords('ByTargetHPRatio'), ['By', 'Target', 'HP', 'Ratio'])
  assert.deepEqual(splitWords('chargeStateIDs'), ['charge', 'State', 'IDs'])
  assert.equal(sentence('normalizedStateIDList'), 'Normalized state ID list')
  assert.equal(typeWords('AttachToGadgetStateMixin'), 'Attach to gadget state')
  assert.equal(typeWords('ByTargetGlobalValue'), 'Target global value')
  assert.equal(typeWords('CurLocalAvatarMixinV2'), 'Cur local avatar V2')
})

test('labels events and child lists', () => {
  assert.equal(eventLabel('onBeginCharged'), 'When begin charged')
  assert.equal(eventLabel('onAbilityStart'), 'When the ability starts')
  assert.equal(childLabel('successActions'), 'Then')
  assert.equal(childLabel('failActions'), 'Otherwise')
  assert.equal(childLabel('onKill'), 'When kill')
})

test('leaves scrambled names alone', () => {
  assert.ok(isScrambled('ONACPNFMBFG'))
  assert.ok(!isScrambled('SetAnimatorInt'))
  assert.equal(sentence('ONACPNFMBFG'), 'ONACPNFMBFG')
  const described = describe({ $type: 'ELIKPBOAGIL', configIdArray: [1] }, ctx)
  assert.equal(segText(described.segs), 'ELIKPBOAGIL')
  assert.equal(described.templated, false)
})

test('turns reverse Polish arrays into formulas', () => {
  assert.equal(rpnText(['A', 'B', 'MUL', 'C', 'ADD']), 'A × B + C')
  assert.equal(rpnText(['A', 'B', 'C', 'ADD', 'MUL']), 'A × (B + C)')
  assert.equal(rpnText([1, 'CUR', 'MAX', 'DIV', 'SUB']), '1 − CUR ÷ MAX')
  assert.equal(rpnText(['A', 'B', 'C', 'SUB', 'SUB']), 'A − (B − C)')
  assert.equal(rpnText(['A', 'B']), null)
  assert.equal(rpnText(['A', 'MUL', 'B']), null)
  assert.equal(rpnText(['Attack01', 'Attack02', 'ExtraAttack']), null)
})

test('shows override param values in formulas', () => {
  assert.equal(segText(valueSegs(['Nahida_Cost', 2, 'MUL', 'Flexible_Stamina', 'ADD'], ctx)), 'Nahida_Cost (1) × 2 + Flexible_Stamina (-5)')
  assert.equal(segText(valueSegs('%Nahida_Cost', ctx)), '%Nahida_Cost (1)')
})

test('words common actions', () => {
  assert.equal(say({ $type: 'SetAnimatorBool', boolID: 'IsCharging', value: true }), 'Set animation flag IsCharging = true')
  assert.equal(say({ $type: 'SetAnimatorBool', boolID: 'IsCharging' }), 'Set animation flag IsCharging = false')
  assert.equal(say({ $type: 'SetAnimatorTrigger', triggerID: 'DoSkill' }), 'Play animation DoSkill')
  assert.equal(say({ $type: 'SetGlobalValue', key: 'K', value: 1, minValue: 0, maxValue: 0 }), 'Set global value K = 1')
  assert.equal(say({ $type: 'SetGlobalValue', key: 'K', value: 1, minValue: 0, maxValue: 3, useLimitRange: true }), 'Set global value K = 1, limited to 0–3')
  assert.equal(say({ $type: 'ApplyModifier', modifierName: 'Avatar_Nahida_FX' }), 'Apply modifier Avatar_Nahida_FX')
  assert.equal(say({ $type: 'AttachToNormalizedTimeMixin', modifierName: 'M', stateID: 'ExtraAttack', normalizeEnd: 0.85 }),
    'During ExtraAttack to 85%, attach M')
  const keys = describe({ $type: 'SetGlobalValue', key: 'K', value: 1, minValue: 0, maxValue: 0, doOffStage: true }, ctx).consumed
  assert.ok(keys.has('minValue') && keys.has('maxValue') && !keys.has('doOffStage'))
})

test('links modifier and ability names defined in the file', () => {
  const segs = describe({ $type: 'ApplyModifier', modifierName: 'Avatar_Nahida_FX' }, ctx).segs
  assert.ok(segs.some(seg => seg.kind === 'link' && seg.to === 'modifier'))
  const missing = describe({ $type: 'ApplyModifier', modifierName: 'Elsewhere' }, ctx).segs
  assert.ok(!missing.some(seg => seg.kind === 'link'))
  const ability = describe({ $type: 'TriggerAbility', abilityName: 'Avatar_Nahida_Skill' }, ctx).segs
  assert.ok(ability.some(seg => seg.kind === 'link' && seg.to === 'ability'))
})

test('marks guessed wording', () => {
  assert.equal(describe({ $type: 'ButtonHoldChargeMixin' }, ctx).guess, false)
  assert.equal(describe({ $type: 'SteerAttackMixin', steerStateIDs: ['Attack01'] }, ctx).guess, true)
  assert.equal(describe({ $type: 'SetAnimatorTrigger', triggerID: 'A' }, ctx).guess, false)
})

test('words the hold-to-charge mixin', () => {
  assert.equal(say({ $type: 'ButtonHoldChargeMixin', chargeTime: 0.12, chargeStateIDs: ['Attack01', 'Attack02'] }),
    'Hold Normal Attack to charge for 0.12s in Attack01, Attack02')
  assert.equal(say({ $type: 'ButtonHoldChargeMixin', skillID: 10561, chargeTime: 0.3 }), 'Hold skill 10561 to charge for 0.3s')
})

test('words predicates', () => {
  const stamina = { $type: 'ByLocalAvatarStamina', logic: 'GreaterOrEqual', stamina: ['Nahida_Cost', 'Flexible_Stamina', 'ADD'] }
  assert.equal(segText(predicateSegs(stamina, ctx)), 'stamina ≥ Nahida_Cost (1) + Flexible_Stamina (-5)')
  assert.equal(segText(predicateSegs({ $type: 'ByTargetGlobalValue', key: 'K', value: 1 }, ctx)), 'global value K = 1')
  assert.equal(segText(predicateSegs({ $type: 'ByNot', predicates: [{ $type: 'ByHasAttackTarget' }] }, ctx)), 'not (has an attack target)')
  assert.equal(segText(predicateSegs({ $type: 'ByHasModifier', modifierName: 'M', target: 'Caster' }, ctx)), 'has modifier M (of Caster)')
  assert.equal(segText(predicateSegs({ $type: 'ByAnimatorInt', parameter: 'ComboCount', logic: 'Equal', value: 0 }, ctx)), 'animation number ComboCount = 0')
  // Unknown predicates fall back to the type name and their fields.
  assert.equal(segText(predicateSegs({ $type: 'ByHitBoxName', hitBoxNames: ['Head'] }, ctx)), 'Hit box name, hitBoxNames Head')
})

test('pairs opposite predicates as if / otherwise', () => {
  const at = (logic: string) => [{ $type: 'ByLocalAvatarStamina', logic, stamina: ['A', 'B', 'MUL'] }]
  assert.ok(isOpposite(at('GreaterOrEqual'), at('Lesser')))
  assert.ok(!isOpposite(at('GreaterOrEqual'), at('Equal')))
  const has = { $type: 'ByHasAttackTarget' }
  assert.ok(isOpposite([has], [{ $type: 'ByNot', predicates: [has] }]))
  assert.ok(!isOpposite([has], [has]))
  assert.ok(!isOpposite(undefined, [has]))
})

test('finds abilities and their modifiers', () => {
  const file = [
    { Default: { $type: 'ConfigAbility', abilityName: 'A', modifiers: { M1: {}, M2: {} }, abilityMixins: [{ $type: 'X' }] } },
    { Default: { abilityName: 'B', onAbilityStart: [{ $type: 'TriggerAbility', abilityName: 'A' }] } },
  ]
  const index = indexAbilities(file)
  assert.deepEqual([...index.abilities], ['A', 'B'])
  assert.deepEqual([...index.modifiers], ['M1', 'M2'])
  assert.equal(index.modifierOwners.get('M1')?.[0], index.byName.get('A'))
  assert.ok(!isAbility({ $type: 'TriggerAbility', abilityName: 'A' }))
  assert.equal(summary(file[0].Default), '1 behaviour · 2 modifiers')
})

test('finds a modifier map stored under a scrambled key', () => {
  const ability = { abilityName: 'A', modifiers: { elementDurability: 100, BHCGKKFIPLM: true },
    PGMKHCKJIKM: { Buff: { elementDurability: 100, onAdded: [{ $type: 'SetGlobalValue', key: 'K' }] } } }
  assert.deepEqual(modifierMap(ability), { key: 'PGMKHCKJIKM', map: ability.PGMKHCKJIKM })
  assert.deepEqual([...indexAbilities([ability]).modifiers], ['Buff'])
  assert.equal(modifierMap({ abilityName: 'B', modifiers: {} }), null)
})

test('compiles template groups', () => {
  const template = compileTemplate('~Do {a}[ with {b:sec}][?flag , flagged {c}]')
  assert.equal(template.guess, true)
  assert.deepEqual(template.keys.sort(), ['a', 'b', 'c', 'flag'])
  for (const [type, compiled] of Object.entries(TEMPLATES))
    assert.ok(compiled.parts.length > 0, `${type} has no wording`)
})

test('links ability names to other files when lookups are on', () => {
  const offline = fieldSegs('abilityName', 'Avatar_Klee_Attack', ctx)
  assert.ok(!offline.some(seg => seg.kind === 'link'))
  const online = { ...ctx, crossFile: true }
  assert.deepEqual(fieldSegs('abilityName', 'Avatar_Klee_Attack', online), [{ kind: 'link', text: 'Avatar_Klee_Attack', to: 'ability', elsewhere: true }])
  // Defined in this file: an in-file link, not a lookup.
  assert.deepEqual(fieldSegs('abilityName', 'Avatar_Nahida_Skill', online), [{ kind: 'link', text: 'Avatar_Nahida_Skill', to: 'ability' }])
  assert.ok(describe({ $type: 'TriggerAbility', abilityName: 'Elsewhere' }, online).segs.some(seg => seg.kind === 'link' && seg.elsewhere))
  // Other fields and modifiers are never looked up elsewhere.
  assert.ok(!fieldSegs('abilityID', 'Avatar_Klee_Attack', online).some(seg => seg.kind === 'link'))
  assert.ok(!describe({ $type: 'ApplyModifier', modifierName: 'Elsewhere' }, online).segs.some(seg => seg.kind === 'link'))
})

test('opens sections that lead to attack data', () => {
  const big = Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`field${index}`, index]))
  const atk = { attackInfo: { attackTag: 'NormalAttack_01', attackProperty: { ...big } }, ...big }
  const arrow = { common: { ...big }, combat: { beHit: { ...big }, animEvents: { ATK01: atk } }, emotion: { ...big } }
  // Small sections open; large plain ones stay closed.
  assert.ok(opensByDefault('direction', { x: 1, y: 2 }))
  assert.ok(!opensByDefault('emotion', arrow.emotion))
  // Key content, and every section on the way to it, opens.
  assert.ok(opensByDefault('combat', arrow.combat))
  assert.ok(opensByDefault('animEvents', arrow.combat.animEvents))
  assert.ok(opensByDefault('ATK01', atk))
  assert.ok(opensByDefault('attackInfo', atk.attackInfo))
  assert.ok(!opensByDefault('beHit', arrow.combat.beHit))
  // An only nested entry opens.
  assert.ok(opensByDefault('property', { ...big }, { only: true }))
  // In a file of many gadgets, gadgets stay closed even though they hold attacks.
  assert.ok(!opensByDefault('Ambor_Arrow_01', arrow, { top: true }))
  assert.ok(opensByDefault('Ambor_Arrow_01', arrow, { top: true, only: true }))
  assert.ok(holdsKeyContent(arrow) && !holdsKeyContent(arrow.emotion))
  // Key names only count when they hold data.
  assert.ok(!holdsKeyContent({ ...big, abilities: null }))
})

test('tells files of named entries from single configs', () => {
  assert.ok(namesEntries(['Ambor_Arrow_01', 'Ambor_Arrow_02', 'Ambor_Baron']))
  assert.ok(!namesEntries(['common', 'abilities', 'combat', 'EEGPBFJBLPD', 'BOPJAJCBLIN']))
  assert.ok(!namesEntries(['Ambor_Arrow_01']))
})
