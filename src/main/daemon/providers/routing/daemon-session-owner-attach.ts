import type {
  IPtyProvider,
  DesktopInputEndpoint,
  PtySpawnOptions,
  PtySpawnResult
} from '../../../providers/pty-provider-contract'
import {
  SessionNotFoundError,
  TerminalSessionOwnerUnverifiedError
} from '../../protocol/daemon-errors'
import type { DaemonSessionOwnerResolver } from './daemon-session-owner-resolution'
import { writeRefused } from '../../../../shared/terminal/pty/lifecycle/pty-write-settlement'

export function captureRoutedDesktopInput(
  resolver: Pick<
    DaemonSessionOwnerResolver<IPtyProvider>,
    'getVerifiedRoute' | 'getRouteIncarnation'
  >,
  id: string,
  incarnationId: string | undefined
): DesktopInputEndpoint | null {
  const route = resolver.getVerifiedRoute(id)
  if (!route || resolver.getRouteIncarnation(id) !== incarnationId) {
    return null
  }
  const endpoint = route.captureDesktopInputEpoch?.(id, incarnationId)
  if (!endpoint) {
    return null
  }
  const isCurrent = () =>
    resolver.getVerifiedRoute(id) === route &&
    resolver.getRouteIncarnation(id) === incarnationId &&
    endpoint.isCurrent()
  const write = (data: string) => isCurrent() && endpoint.write(data)
  return endpoint.legacy
    ? { legacy: true, isCurrent, write }
    : {
        isCurrent,
        write,
        settle: (data) =>
          isCurrent() ? endpoint.settle(data) : writeRefused('provider_unavailable')
      }
}

function assertClientConnected(signal: PtySpawnOptions['signal']): void {
  if (signal?.aborted) {
    throw new Error('client_disconnected')
  }
}

export async function spawnDaemonAttachOnly<T extends IPtyProvider>(
  opts: PtySpawnOptions & { sessionId: string },
  providers: readonly T[],
  routes: ReadonlyMap<string, IPtyProvider>,
  routeIncarnations: ReadonlyMap<string, string | undefined>,
  resolver: Pick<DaemonSessionOwnerResolver<T>, 'resolve' | 'recordRoute' | 'forgetRoute'>
): Promise<PtySpawnResult> {
  assertClientConnected(opts.signal)
  const routed = providers.find((provider) => provider === routes.get(opts.sessionId))
  const direct = routed ?? (providers.length === 1 ? providers[0] : undefined)
  const routedIncarnation = routeIncarnations.get(opts.sessionId)
  const routeNeedsAuthoritativeResolution =
    direct &&
    routed &&
    opts.expectedIncarnationIsAuthoritative === true &&
    routedIncarnation !== opts.expectedIncarnationId
  if (direct && !routeNeedsAuthoritativeResolution) {
    try {
      const result = await direct.spawn(opts)
      if (
        !result.exitedBeforeSpawnReply &&
        result.id === opts.sessionId &&
        result.isReattach === true
      ) {
        resolver.recordRoute(result.id, direct, result.incarnationId)
      }
      return result
    } catch (error) {
      if (!(error instanceof SessionNotFoundError) || providers.length === 1) {
        throw error
      }
      if (routed && routes.get(opts.sessionId) === routed) {
        resolver.forgetRoute(opts.sessionId, routed)
      }
    }
  }

  assertClientConnected(opts.signal)
  const resolution = await resolver.resolve(
    opts.sessionId,
    opts.expectedIncarnationId,
    opts.expectedIncarnationIsAuthoritative
  )
  assertClientConnected(opts.signal)
  if (resolution.kind === 'unknown') {
    throw new TerminalSessionOwnerUnverifiedError(opts.sessionId)
  }
  if (resolution.kind === 'absent') {
    throw new SessionNotFoundError(opts.sessionId)
  }
  try {
    const result = await resolution.provider.spawn(opts)
    if (
      !result.exitedBeforeSpawnReply &&
      result.id === opts.sessionId &&
      result.isReattach === true
    ) {
      resolver.recordRoute(result.id, resolution.provider, result.incarnationId)
    }
    return result
  } catch (error) {
    if (error instanceof SessionNotFoundError && providers.length > 1) {
      throw new TerminalSessionOwnerUnverifiedError(opts.sessionId)
    }
    throw error
  }
}

export async function captureRoutedKeyboardCompanion(
  resolver: Pick<
    DaemonSessionOwnerResolver<IPtyProvider>,
    'getVerifiedRoute' | 'getRouteIncarnation'
  >,
  id: string,
  incarnationId: string
) {
  const route = resolver.getVerifiedRoute(id)
  const routed = () =>
    resolver.getVerifiedRoute(id) === route && resolver.getRouteIncarnation(id) === incarnationId
  if (!route || !routed()) {
    return null
  }
  const grant = await route.captureKeyboardCompanion?.(id, incarnationId)
  if (!grant || !routed() || !grant.isCurrent()) {
    return null
  }
  const isCurrent = () => routed() && grant.isCurrent()
  return {
    ...grant,
    isCurrent,
    read: async () => {
      const frame = isCurrent() ? await grant.read() : null
      return isCurrent() ? frame : null
    },
    write: (frame: Parameters<typeof grant.write>[0], data: string) =>
      isCurrent() ? grant.write(frame, data) : Promise.resolve(false),
    reportCursorPosition: (row: number, col: number) => {
      if (isCurrent()) {
        grant.reportCursorPosition(row, col)
      }
    }
  }
}
