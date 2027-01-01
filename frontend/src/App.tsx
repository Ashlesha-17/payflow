import { useState } from 'react'
import { api } from './api'
import Accounts from './Accounts'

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

  function logout() {
    sessionStorage.removeItem('key')
    setKey('')
    setError('')
    setLoggedIn(false)
  }

  if (loggedIn) {
    return (
      <main>
        <h1>PayFlow</h1>
        <button onClick={logout}>Log out</button>
        <Accounts />
      </main>
    )
  }

  return (
    <form onSubmit={login}>
      <h1>PayFlow</h1>
      <input type="password" placeholder="Admin API key" value={key}
        onChange={e => setKey(e.target.value)} />
      <button>Log in</button>
      {error && <p>{error}</p>}
    </form>
  )
}