import { afterEach, expect, it, vi } from 'vitest'
import type { TerminalMirrorApi } from '../shared/terminal/replay/terminal-mirror'

const bridge = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn<(name: string, api: TerminalMirrorApi) => void>(),
  invoke: vi.fn(),
  send: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn()
}))
vi.mock('electron', () => ({ contextBridge: bridge, ipcRenderer: bridge }))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
  vi.clearAllMocks()
})

it('exposes only the view protocol on the top frame and never forwards the raw IPC event', async () => {
  vi.stubGlobal('process', { ...process, isMainFrame: true })
  await import('./terminal-mirror')
  expect(bridge.exposeInMainWorld).toHaveBeenCalledOnce()
  const [name, api] = bridge.exposeInMainWorld.mock.calls[0]!
  expect(name).toBe('terminalMirror')
  expect(Object.keys(api).sort()).toEqual(['onUpdate', 'painted', 'start'])
  await api.start()
  api.painted(3)
  expect(bridge.invoke).toHaveBeenCalledExactlyOnceWith('terminalMirror:start')
  expect(bridge.send).toHaveBeenCalledExactlyOnceWith('terminalMirror:painted', 3)
  const receive = vi.fn()
  const dispose = api.onUpdate(receive)
  const [channel, listener] = bridge.on.mock.calls[0]!
  expect(channel).toBe('terminalMirror:update')
  listener({ sender: { privileged: true } }, { type: 'unavailable' })
  expect(receive).toHaveBeenCalledExactlyOnceWith({ type: 'unavailable' })
  dispose()
  expect(bridge.removeListener).toHaveBeenCalledExactlyOnceWith(channel, listener)
})

it('does not introduce any preload authority in a subframe', async () => {
  vi.stubGlobal('process', { ...process, isMainFrame: false })
  await import('./terminal-mirror')
  expect(bridge.exposeInMainWorld).not.toHaveBeenCalled()
})
