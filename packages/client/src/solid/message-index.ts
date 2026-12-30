/**
 * Where each loaded message of a session is in its transcript, by ID. Positions are kept relative to a moving start,
 * so an older page costs only its own messages. It also notes the IDs whose place or object changed, until `take`.
 */
export function createMessageIndex(ids: readonly string[] = []) {
  const places = new Map<string, number>()
  const touched = new Set<string>()
  let start = 0
  const set = (id: string, position: number) => {
    places.set(id, position - start)
    touched.add(id)
  }
  ids.forEach(set)

  return {
    has: (id: string) => places.has(id),
    get(id: string) {
      const place = places.get(id)
      return place === undefined ? undefined : place + start
    },
    set,
    delete(id: string) {
      if (places.delete(id)) touched.add(id)
    },
    clear() {
      for (const id of places.keys()) touched.add(id)
      places.clear()
    },
    prepend(ids: readonly string[]) {
      start += ids.length
      ids.forEach(set)
    },
    take() {
      const ids = [...touched]
      touched.clear()
      return ids
    },
  }
}

export type MessageIndex = ReturnType<typeof createMessageIndex>
