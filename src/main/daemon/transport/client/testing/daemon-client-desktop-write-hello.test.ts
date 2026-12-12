import { EventEmitter } from 'node:events'
import { expect, it, vi } from 'vitest'
import { DaemonClient } from '../daemon-client'
import type * as socketConnect from '../daemon-client-socket-connect'

const routing = vi.hoisted(() => ({ connect: vi.fn() }))
vi.mock('../daemon-client-token', () => ({ readDaemonClientToken: () => 'fake-hello-token' }))
vi.mock('../daemon-client-socket-connect', async (original) => ({
  ...(await original<typeof socketConnect>()),
  connectDaemonSocket: routing.connect
}))

class HelloPipe extends EventEmitter {
  destroyed = false
  constructor(
    private readonly capability?: number,
    private readonly keyboard?: number,
    private readonly passive?: number
  ) {
    super()
  }
  pause() {}
  resume() {}
  read() {
    return null
  }
  write(line: string): boolean {
    expect(JSON.parse(line)).toMatchObject({ type: 'hello', version: 55 })
    this.emit(
      'data',
      Buffer.from(
        `${JSON.stringify({
          type: 'hello',
          ok: true,
          daemonIdentity: { pid: 123, startedAtMs: 456, launchNonce: 'fake-daemon-identity' },
          desktopInputWriteVersion: this.capability,
          keyboardCompanionVersion: this.keyboard,
          passiveRestoreVersion: this.passive
        })}\n`
      )
    )
    return true
  }
  destroy() {
    if (!this.destroyed) {
      this.destroyed = true
      this.emit('close')
    }
  }
}

it('requires the exact version from both authenticated HELLOs and clears it on pair retirement', async () => {
  const client = new DaemonClient({
    socketPath: 'unused',
    tokenPath: 'unused',
    protocolVersion: 55
  })
  const setPair = (
    controlVersion?: number,
    streamVersion?: number,
    controlKeyboard?: number,
    streamKeyboard?: number,
    controlRestore?: number,
    streamRestore?: number
  ) => {
    const stream = new HelloPipe(streamVersion, streamKeyboard, streamRestore)
    routing.connect
      .mockResolvedValueOnce(new HelloPipe(controlVersion, controlKeyboard, controlRestore))
      .mockResolvedValueOnce(stream)
    return stream
  }
  try {
    const supportedStream = setPair(1, 1, 1, 1, 1, 1)
    await client.ensureConnected()
    expect(client.supportsPassiveRestore).toBe(true)
    expect(client.supportsFencedDesktopInput).toBe(true)
    expect(client.supportsKeyboardCompanion).toBe(true)
    const original = client.captureConnectedPair()
    expect(original?.()).toBe(true)
    supportedStream.destroy()
    expect(client.supportsPassiveRestore).toBe(false)
    expect(client.supportsFencedDesktopInput).toBe(false)
    expect(client.supportsKeyboardCompanion).toBe(false)
    expect(original?.()).toBe(false)
    setPair(1, 2, 1, 2, 1, 2)
    await client.ensureConnected()
    expect(client.supportsPassiveRestore).toBe(false)
    expect(client.supportsFencedDesktopInput).toBe(false)
    expect(original?.()).toBe(false)
    expect(client.supportsKeyboardCompanion).toBe(false)
    client.disconnect()
    setPair(1, 1, 1, undefined, undefined, 1)
    await client.ensureConnected()
    expect(client.supportsPassiveRestore).toBe(false)
    expect(client.supportsFencedDesktopInput).toBe(true)
    expect(client.supportsKeyboardCompanion).toBe(false)
    client.disconnect()
    setPair()
    await client.ensureConnected()
    expect(client.isConnected()).toBe(true)
    expect(client.supportsFencedDesktopInput).toBe(false)
  } finally {
    client.disconnect()
  }
})
