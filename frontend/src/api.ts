// Development: the Vite proxy forwards /api to http://localhost:3000.
// Production: set VITE_API_URL, for example https://your-api.example.com
const BASE = import.meta.env.VITE_API_URL ?? '/api'

export async function api(path: string, options: RequestInit = {}) {
  const res = await fetch(BASE + path, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${sessionStorage.getItem('key')}`,
      ...options.headers,
    },
  })
  const data = await res.json().catch(() => null)
  if (!res.ok) {
    throw Object.assign(new Error(data?.error?.message ?? 'Request failed'), { status: res.status })
  }
  return data
}