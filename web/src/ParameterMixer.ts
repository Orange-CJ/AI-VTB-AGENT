import type { FrameState } from './FrameState'
export type Offsets = Record<string, number | undefined>
export interface Layer {
  readonly name: string
  readonly priority: number
  readonly parameters: readonly string[]
  readonly blend: 'add' | 'multiply' | 'override'
  update(state: FrameState): Offsets
}
export interface CoreModel {
  parameters: {
    ids: string[]
    values: Float32Array
    minimumValues: Float32Array
    maximumValues: Float32Array
    defaultValues: Float32Array
  }
}
export interface Binding {
  id: string
  index: number
  min: number
  max: number
  default: number
  isEyelid: boolean
}
export class ParameterMixer {
  readonly layers: Layer[]
  readonly bindings: Binding[]
  readonly missing: string[]
  private readonly bindingIndex = new Map<string, number>()
  private readonly offsets: Float64Array
  private readonly factors: Float64Array
  constructor(layers: Layer[], core: CoreModel, physicsInputs?: ReadonlyMap<string, string>) {
    this.layers = layers.toSorted((a, b) => a.priority - b.priority)
    if (new Set(layers.map(l => l.priority)).size !== layers.length)
      throw new Error('duplicate Layer priority')
    this.bindings = []
    this.missing = []
    const parameters = new Set(layers.flatMap(layer => [...layer.parameters]))
    const { ids, minimumValues, maximumValues, defaultValues } = core.parameters
    for (const id of parameters) {
      let index = ids.indexOf(id)
      if (index < 0) {
        this.missing.push(id)
        continue
      }
      // Never displace an explicit layer binding or send degrees to a normalized input.
      const input = physicsInputs?.get(id)
      if (input && !parameters.has(input)) {
        const source = ids.indexOf(input)
        if (
          source >= 0 && minimumValues[source] === minimumValues[index] &&
          maximumValues[source] === maximumValues[index] && defaultValues[source] === defaultValues[index]
        ) index = source
      }
      this.bindingIndex.set(id, this.bindings.length)
      this.bindings.push({
        id,
        index,
        min: minimumValues[index],
        max: maximumValues[index],
        default: defaultValues[index],
        isEyelid: id === 'ParamEyeLOpen' || id === 'ParamEyeROpen',
      })
    }
    this.offsets = new Float64Array(this.bindings.length)
    this.factors = new Float64Array(this.bindings.length)
  }
  tick(core: CoreModel, state: FrameState): void {
    const offsets = this.offsets,
      factors = this.factors
    offsets.fill(0)
    factors.fill(1)
    for (let i = 0; i < this.layers.length; i++) {
      const layer = this.layers[i]
      const patch = layer.update(state)
      for (const key of Object.keys(patch)) {
        const slot = this.bindingIndex.get(key)
        if (slot === undefined) continue
        const value = patch[key]
        if (value === undefined) continue
        if (layer.blend === 'add') offsets[slot] += value
        else if (layer.blend === 'override') offsets[slot] = value
        else factors[slot] *= 1 + value
      }
    }
    for (let i = 0; i < this.bindings.length; i++) {
      const b = this.bindings[i]
      const pose = (b.default + offsets[i]) * factors[i]
      const value = b.isEyelid ? Math.min(pose, b.max) * state.eyeGate : pose
      core.parameters.values[b.index] = Math.max(b.min, Math.min(b.max, value))
    }
  }
}
