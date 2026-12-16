export const shutdownMs = Object.freeze({
  controlDrain: 5_000,
  turn: 2_000,
  workerStop: 2_000,
  taskkill: 2_500,
  workerDrain: 2_500,
  auditCapture: 3_000,
  auditTap: 2_000,
  finalWrites: 3_000,
})

// Control drain precedes input shutdown. Turn and audio shutdown run alongside them.
// Leave time for memory.drain() and its delayed retry even on the Windows kill-tree path.
export function kernelGraceMs(audit = false) {
  const ms = shutdownMs
  return Math.max(ms.controlDrain, ms.turn) + ms.workerStop + ms.taskkill + ms.workerDrain +
    (audit ? ms.auditCapture + ms.auditTap : 0) + ms.finalWrites
}
