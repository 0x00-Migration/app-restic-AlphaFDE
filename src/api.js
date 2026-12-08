// Same-origin API client for the app backend.
export class ApiError extends Error {
  constructor(message, code = 'request_failed', status = 0) {
    super(message)
    this.name = 'ApiError'
    this.code = code
    this.status = status
  }
}

export async function api(path, { method = 'GET', body } = {}) {
  let response
  try {
    response = await fetch(path, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch (error) {
    throw new ApiError(`无法连接应用后端：${error.message}。请确认应用后端正在运行。`, 'backend_unreachable')
  }
  let data
  try {
    data = await response.json()
  } catch {
    throw new ApiError(`后端返回了无法解析的响应（HTTP ${response.status}）。`, 'bad_response', response.status)
  }
  if (!response.ok || data?.ok === false) {
    const message = data?.error?.message || `请求失败（HTTP ${response.status}）`
    throw new ApiError(message, data?.error?.code || 'request_failed', response.status)
  }
  return data
}
