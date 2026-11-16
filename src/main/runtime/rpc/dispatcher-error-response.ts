import { mapBrowserError } from './browser-error-response'
import { InvalidArgumentError, ZodError, formatZodError } from './core'
import type { RpcEnvelopeMeta, RpcRequest, RpcResponse } from './core'
import { computerErrorData, errorResponse, mapEmulatorError, mapRuntimeError } from './errors'
import { PluginHookDeniedError } from '../../plugins/hooks/plugin-hook-dispatch'
import { StewardRpcError } from './steward-read-rpc'

export function invalidArgumentResponse(
  request: RpcRequest,
  meta: RpcEnvelopeMeta,
  message: string
): RpcResponse {
  return errorResponse(
    request.id,
    meta,
    'invalid_argument',
    message,
    request.method.startsWith('computer.') ? computerErrorData('invalid_argument') : undefined
  )
}

export function mapDispatcherError(
  request: RpcRequest,
  meta: RpcEnvelopeMeta,
  error: unknown
): RpcResponse {
  if (error instanceof ZodError) {
    return invalidArgumentResponse(request, meta, formatZodError(error))
  }
  if (error instanceof InvalidArgumentError) {
    return invalidArgumentResponse(request, meta, error.message)
  }
  if (error instanceof PluginHookDeniedError) {
    // Final, not transient: a retry sends the same refused action.
    return errorResponse(request.id, meta, error.code, error.message, error.data)
  }
  if (error instanceof StewardRpcError) {
    // The steward's refusals carry codes its clients match on (`steward_unknown_ref`, ...); folding
    // them into `runtime_error` would make "wrong ref" and "ledger broken" one answer.
    return errorResponse(request.id, meta, error.code, error.message)
  }
  if (request.method.startsWith('browser.')) {
    return mapBrowserError(request.id, meta, error)
  }
  if (request.method.startsWith('emulator.')) {
    return mapEmulatorError(request.id, meta, error)
  }
  return mapRuntimeError(request.id, meta, error)
}
