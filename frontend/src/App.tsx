import { useState } from 'react'
import { api } from './api'
import Accounts from './Accounts'
import Status from './Status'

export default function App() {
  const [loggedIn, setLoggedIn] = useState(!!sessionStorage.getItem('key'))
  const [key, setKey] = useState('')
  const [error, setError] = useState('')

  async function login(e: { preventDefault(): void }) {
    e.preventDefault()
    sessionStorage.setItem('key', key.trim())
    try {
      await api('/reconciliation/status') // admin-only, so it verifies the key
      setLoggedIn(true)
    } catch (err) {
      sessionStorage.removeItem('key')
      setError((err as Error).message)
    }
  }

  async function tryDemo() {
    setError('')
    try {
      const { apiKey, accounts } = await api('/demo/session', { method: 'POST' })
      sessionStorage.setItem('key', apiKey)
      sessionStorage.setItem('demo', '1')
      localStorage.setItem('accounts', JSON.stringify(accounts))
      setLoggedIn(true)
    } catch (err) {
      setError((err as Error).message)
    }
  }

  function logout() {
    sessionStorage.removeItem('key')
    setKey('')
    setError('')
    setLoggedIn(false)
    sessionStorage.removeItem('demo')
  }

  if (loggedIn) {
    return (
      <main>
        <h1>PayFlow</h1>
        <button onClick={logout}>Log out</button>
        <Accounts />
        {!sessionStorage.getItem('demo') && <Status />}
      </main>
    )
  }

  return (
    <form onSubmit={login}>
      <h1>PayFlow</h1>
      <input type="password" placeholder="Admin API key" value={key}
        onChange={e => setKey(e.target.value)} />
      <button>Log in</button>
      <button type="button" onClick={tryDemo}>Try the demo</button>
      {error && <p>{error}</p>}
    </form>
  )
}