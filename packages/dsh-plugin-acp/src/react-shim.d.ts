// React is provided by DSH's browser module table, not by the Host package.
declare module 'react' {
  export type CSSProperties = Record<string, string | number | undefined>
  export type FormEvent = { preventDefault(): void }
  export function useId(): string
  export function useState<T>(initial: T): [T, (value: T | ((current: T) => T)) => void]
  export function useState<T>(): [T | undefined, (value: T | undefined | ((current: T | undefined) => T | undefined)) => void]
  export function useSyncExternalStore<T>(subscribe: (listener: () => void) => () => void, getSnapshot: () => T, getServerSnapshot?: () => T): T
}

declare module 'react/jsx-runtime' {
  export namespace JSX {
    type Element = unknown
    interface IntrinsicElements {
      input: Record<string, unknown> & { onChange?: (event: { target: HTMLInputElement }) => void }
      [element: string]: Record<string, unknown>
    }
  }
}
