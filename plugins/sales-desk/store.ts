import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { type Desk, newDesk } from './domain.ts'

/**
 * The desk's data on disk: one JSON file, read once, written whole through a temporary file and a rename after every change that succeeded. One process uses it, one change runs at a time (the queue), and a change
 * that throws (a refusal) leaves the file and the data as they were. A file that cannot be read is put aside under its own name (never overwritten) and the desk starts again from its seed.
 */
export interface DeskStore {
  /** Runs one change against the desk and, when it returns, keeps the result. A throw keeps nothing. */
  change<T>(work: (desk: Desk) => T): Promise<T>
  /** The desk as it is now, for a page: a copy that nothing can change. */
  read(): Desk
}

const copy = (desk: Desk): Desk => structuredClone(desk)

export function memoryStore(initial: Desk = newDesk()): DeskStore {
  let desk = initial
  let tail: Promise<unknown> = Promise.resolve()

  return {
    change<T>(work: (d: Desk) => T): Promise<T> {
      const run = tail.then(() => {
        const draft = copy(desk)
        const result = work(draft)

        desk = draft

        return result
      })

      tail = run.catch(() => undefined)

      return run
    },
    read: () => copy(desk),
  }
}

export function fileStore(file: string, now: () => number = Date.now): DeskStore {
  const load = (): Desk => {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Desk

      if (parsed.version !== 1 || !Array.isArray(parsed.inventory) || !Array.isArray(parsed.invoices)) throw new Error('not a desk')

      return parsed
    } catch (error) {
      if ((error as { code?: string }).code !== 'ENOENT') {
        // unreadable: kept for a person to look at, and a new desk is made
        try {
          renameSync(file, `${file}.unreadable-${String(now())}`)
        } catch {
          // nothing to put aside
        }
      }

      return newDesk()
    }
  }
  const inner = memoryStore(load())

  return {
    change: (work) =>
      inner.change((desk) => {
        const result = work(desk)

        // written before the change counts: a disk that refuses makes the change fail, not vanish at the next start
        mkdirSync(dirname(file), { recursive: true })
        writeFileSync(`${file}.tmp`, JSON.stringify(desk), { mode: 0o600 })
        renameSync(`${file}.tmp`, file)

        return result
      }),
    read: inner.read,
  }
}
