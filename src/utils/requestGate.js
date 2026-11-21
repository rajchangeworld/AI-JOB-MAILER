/**
 * "Latest wins" for a list that is both polled and patched locally.
 *   const t = gate.start();  …await the request…  if (gate.isCurrent(t)) use the answer
 *   gate.invalidate()  — after a local change (e.g. a regenerated draft): every request already in flight was
 *   answered from the DB before that change, so its answer is ignored instead of putting the old data back.
 */
export function createRequestGate() {
  let seq = 0;
  return {
    start: () => ++seq,
    isCurrent: (ticket) => ticket === seq,
    invalidate: () => {
      seq++;
    },
  };
}
