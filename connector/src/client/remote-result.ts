export type RemoteResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown }

export function remoteValue<T>(reply: RemoteResult<T>): T {
  if (reply.ok !== true) throw Error('desktop_remote_unavailable')
  return reply.value
}
